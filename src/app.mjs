import { createHash } from 'node:crypto';
import { EventStore } from './store.mjs';
import { createEmptyState, reduce } from './state.mjs';
import { DomainError } from './errors.mjs';
import { CommandService } from './commands-incident.mjs';
import { DispatchService } from './commands-dispatch.mjs';
import { HandoverClosureService } from './commands-handover.mjs';

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, stable(value[k])]));
  }
  return value;
}
const digestOf = value => createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');

// 应用服务：持有事件库与内存投影，所有命令串行执行并先落账后生效。
export class Application {
  constructor(dataDir) {
    this.store = new EventStore(dataDir);
    this.state = createEmptyState();
    this._chain = Promise.resolve();
    this._seq = 0;
  }

  async load() {
    this.store.ensure();
    for await (const envelope of this.store.readAll()) {
      reduce(this.state, envelope);
      this._seq = Math.max(this._seq, envelope.seq);
    }
    return this;
  }

  // 串行化：两名调度同时操作同一车辆时，按落账顺序只有一个能成功。
  // 链条本身永远 resolve，单个命令的错误只在该调用自己的 Promise 上抛出。
  execute(commandName, body) {
    const run = this._chain.then(() => this._run(commandName, body));
    this._chain = run.then(() => undefined, () => undefined);
    return run;
  }

  async _run(commandName, body) {
    const commandId = body.commandId;
    const digest = digestOf({ commandName, body });
    // 命令级幂等：重放同一 commandId 直接返回既有结果。
    if (commandId) {
      const seen = this.state.commandLog.get(commandId);
      if (seen) {
        if (seen.digest !== digest) throw new DomainError('COMMAND_CONFLICT', `命令号 ${commandId} 已用于不同内容`, 409);
        return { ...seen.result, idempotent: true };
      }
    }
    if (!this._services().includes(commandName)) {
      throw new DomainError('UNKNOWN_COMMAND', `未知命令 ${commandName}`, 404);
    }
    const service = this._service(commandName);
    const { events, result } = service[commandName](body);
    const envelopes = [];
    for (const event of events) {
      const envelope = { seq: ++this._seq, ...event };
      await this.store.append(envelope);       // 先持久化
      reduce(this.state, envelope);            // 再投影生效
      envelopes.push({ seq: envelope.seq, id: envelope.id, type: envelope.type, at: envelope.at });
    }
    const out = { result, events: envelopes, stateSeq: this._seq };
    if (commandId) this.state.commandLog.set(commandId, { digest, result: out });
    return out;
  }

  _service(name) {
    if (Object.prototype.hasOwnProperty.call(CommandService.prototype, name)) return new CommandService(this.state);
    if (Object.prototype.hasOwnProperty.call(DispatchService.prototype, name)) return new DispatchService(this.state);
    if (Object.prototype.hasOwnProperty.call(HandoverClosureService.prototype, name)) return new HandoverClosureService(this.state);
    throw new DomainError('UNKNOWN_COMMAND', `未知命令 ${name}`, 404);
  }

  _services() {
    const pick = proto => Object.getOwnPropertyNames(proto)
      .filter(n => n !== 'constructor' && typeof proto[n] === 'function');
    return [
      ...pick(CommandService.prototype),
      ...pick(DispatchService.prototype),
      ...pick(HandoverClosureService.prototype),
    ];
  }
}

// ---------------- 查询视图（只读） ----------------
export class Queries {
  constructor(app) { this.state = app.state; }

  // 按警情看当前事实、各项待确认及负责人。
  incidentView(incidentId) {
    const s = this.state;
    const inc = s.incidents.get(incidentId);
    if (!inc) throw new DomainError('INCIDENT_NOT_FOUND', `警情 ${incidentId} 不存在`, 404);
    const thread = s.threads.get(inc.threadId);
    const missions = inc.missions.map(id => s.missions.get(id)).filter(Boolean).map(m => this._missionView(m));
    return {
      incident: {
        id: inc.id, title: inc.title, status: inc.status,
        sceneEnded: inc.sceneEnded, sceneEndedAt: inc.sceneEndedAt,
        closure: inc.closure, lineage: inc.lineage,
        mergeHistory: inc.mergeHistory, splitHistory: inc.splitHistory,
        disputes: inc.disputes,
      },
      calls: inc.calls.map(id => s.calls.get(id)).filter(Boolean).map(c => ({
        id: c.id, contact: c.contact, address: c.address, room: c.room,
        description: c.description, receivedBy: c.receivedBy, createdAt: c.createdAt,
      })),
      addressLeads: inc.addressLeads,
      contactTasks: inc.tasks.map(id => s.tasks.get(id)).filter(Boolean).map(t => ({
        id: t.id, callId: t.callId, personLabel: t.personLabel, locationHint: t.locationHint,
        trappedCount: t.trappedCount ?? null, status: t.status, owner: t.owner,
        closedAt: t.closedAt, exception: t.exception, updates: t.updates,
      })),
      missions,
      instructionThread: this._threadView(thread),
      pending: this._pendingOf(inc),
      closureChecklist: inc.status === 'closed' ? [] : this._closureChecklist(inc),
    };
  }

  _missionView(m) {
    const us = this.state.unitStatus.get(m.unitId);
    return {
      id: m.id, unitId: m.unitId, incidentId: m.incidentId, status: m.status,
      requiredCapabilities: m.requiredCapabilities, commanderRequirement: m.commanderRequirement,
      owner: m.owner, replacementOf: m.replacementOf, replacementMode: m.replacementMode,
      ownershipDispute: m.ownershipDispute, dispute: m.dispute,
      unitStatus: us?.status, lifecycle: m.lifecycle,
    };
  }

  _threadView(thread) {
    if (!thread) return null;
    return {
      id: thread.id, incidentId: thread.incidentId, currentVersion: thread.currentVersion,
      versions: thread.versions.map(v => ({
        version: v.version, publishedBy: v.publishedBy, at: v.at,
        content: v.content, contentHash: v.contentHash,
        appliesToMissionIds: v.appliesToMissionIds,
        superseded: !!v.superseded,
        confirmations: v.confirmations,
        // 未确认的新指令要持续可见；适用力量里尚未确认的车辆。
        unconfirmedMissionIds: v.appliesToMissionIds.filter(
          mid => !v.confirmations.some(c => c.missionId === mid)),
      })),
    };
  }

  _pendingOf(inc) {
    const s = this.state;
    const pending = [];
    for (const mId of inc.missions) {
      const m = s.missions.get(mId);
      if (!m) continue;
      const us = s.unitStatus.get(m.unitId);
      if (['reserved', 'unverified', 'faulted'].includes(us?.status) || m.status === 'recall-requested') {
        pending.push({ kind: 'unit-attention', missionId: m.id, unitId: m.unitId,
          unitStatus: us.status, missionStatus: m.status, owner: m.owner });
      }
    }
    for (const tId of inc.tasks) {
      const t = s.tasks.get(tId);
      if (t && !t.closedAt) pending.push({ kind: 'open-contact', taskId: t.id, owner: t.owner, personLabel: t.personLabel });
    }
    const thread = s.threads.get(inc.threadId);
    if (thread) {
      for (const v of thread.versions) {
        const unconfirmed = v.appliesToMissionIds.filter(mid => !v.confirmations.some(c => c.missionId === mid));
        if (unconfirmed.length) pending.push({ kind: 'unconfirmed-instruction', version: v.version, missionIds: unconfirmed });
      }
    }
    return pending;
  }

  _closureChecklist(inc) {
    const s = this.state;
    const handled = new Set((inc.closureItems || []).map(i => i.key));
    const items = [];
    for (const t of s.tasks.values()) {
      if (t.incidentId !== inc.id) continue;
      if (!t.closedAt) items.push({ key: `task:${t.id}`, kind: 'contact-task', owner: t.owner, label: `未闭合联络：${t.personLabel}` });
      else if (t.status === 'exception' && !handled.has(`task-exception:${t.id}`)) {
        items.push({ key: `task-exception:${t.id}`, kind: 'contact-task-exception', owner: t.exception.followOwner, label: `联络例外承接：${t.personLabel}` });
      }
    }
    for (const mId of inc.missions) {
      const m = s.missions.get(mId);
      if (m && ['proposed', 'delivered', 'departed', 'arrived', 'recall-requested', 'faulted'].includes(m.status)) {
        items.push({ key: `mission:${m.id}`, kind: 'withdrawal', owner: m.owner, unitId: m.unitId, label: `力量未撤回：${m.unitId}（${m.status}）` });
      }
    }
    for (const d of inc.disputes) {
      const m = s.missions.get(d.missionId);
      if (m?.ownershipDispute) items.push({ key: `dispute:${m.id}`, kind: 'dispute', owner: m.owner, label: `归属争议车辆：${m.unitId}` });
    }
    for (const c of inc.closureItems || []) {
      if (!c.resolved && !c.exception && !handled.has(c.key)) items.push({ key: c.key, kind: c.kind, owner: c.owner, label: c.label });
    }
    return items;
  }

  // 按车辆看正在履行的指令。
  unitView(unitId) {
    const s = this.state;
    const unit = s.units.get(unitId);
    if (!unit) throw new DomainError('UNIT_NOT_FOUND', `车辆 ${unitId} 不存在`, 404);
    const us = s.unitStatus.get(unitId);
    const missions = [...s.missions.values()].filter(m => m.unitId === unitId).map(m => {
      const inc = s.incidents.get(m.incidentId);
      const thread = inc ? s.threads.get(inc.threadId) : null;
      const activeVersion = thread?.versions.find(v => v.version === thread.currentVersion);
      const confirmedVersions = thread ? thread.versions
        .filter(v => v.confirmations.some(c => c.missionId === m.id))
        .map(v => v.version) : [];
      return {
        missionId: m.id, incidentId: m.incidentId, missionStatus: m.status,
        replacementOf: m.replacementOf, replacementMode: m.replacementMode,
        ownershipDispute: m.ownershipDispute, owner: m.owner,
        currentInstruction: activeVersion ? {
          version: activeVersion.version, content: activeVersion.content,
          publishedBy: activeVersion.publishedBy,
          confirmedByThisUnit: activeVersion.confirmations.some(c => c.missionId === m.id),
        } : null,
        confirmedVersions,
        pendingNewerVersions: thread ? thread.versions
          .filter(v => !v.confirmations.some(c => c.missionId === m.id))
          .map(v => ({ version: v.version, publishedBy: v.publishedBy, at: v.at })) : [],
      };
    });
    return {
      unit: { id: unit.id, name: unit.name, capabilities: unit.capabilities },
      status: us,
      missions,
      activeMission: missions.find(m => ['proposed', 'delivered', 'departed', 'arrived', 'recall-requested', 'faulted'].includes(m.missionStatus)) || null,
    };
  }

  listIncidents() {
    return [...this.state.incidents.values()].map(i => ({
      id: i.id, title: i.title, status: i.status, sceneEnded: i.sceneEnded,
      calls: i.calls.length, tasks: i.tasks.length, missions: i.missions.length,
    }));
  }
  listUnits() {
    return [...this.state.units.values()].map(u => ({ id: u.id, name: u.name, capabilities: u.capabilities, status: this.state.unitStatus.get(u.id) }));
  }
  async listEvents({ limit = 200 } = {}) {
    const all = [];
    for await (const envelope of this.store.readAll()) {
      all.push({ seq: envelope.seq, id: envelope.id, type: envelope.type, at: envelope.at, payload: envelope.payload });
    }
    return all.slice(-Number(limit));
  }
  handoverView(handoverId) {
    const h = this.state.handovers.get(handoverId);
    if (!h) throw new DomainError('HANDOVER_NOT_FOUND', '交班单不存在', 404);
    return { ...h, pendingItems: h.items.filter(i => !h.acknowledgedItems.includes(i.itemId)) };
  }
}
