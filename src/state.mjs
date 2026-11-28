// 投影：把只追加事件流折叠成当前事实。纯函数式 reducer，重启时完整重放。
// 所有“当前状态”均由事件推导，不在任何地方另行存可变业务状态。

export function createEmptyState() {
  return {
    seq: 0,
    operators: new Map(),    // operatorId -> { id, name, role, active, handover }
    units: new Map(),        // unitId -> 单位静态档案 { id, name, capabilities }
    unitStatus: new Map(),   // unitId -> { status, assignmentId, pendingSince, faultReason, versioned }
    incidents: new Map(),    // incidentId -> 聚合
    calls: new Map(),        // callId -> 来电事实
    tasks: new Map(),        // taskId -> 被困人员联络任务
    missions: new Map(),     // missionId -> 调派（有效任务）
    threads: new Map(),      // threadId -> 指令线程
    handovers: new Map(),    // handoverId
    commandLog: new Map(),   // commandId -> 命令幂等记录 { digest, result }
    eventIndex: new Map(),   // 外部回执 eventId / 业务去重键 -> envelopeId
  };
}

export function reduce(state, envelope) {
  const { type, payload, at, id } = envelope;
  state.seq = envelope.seq;
  switch (type) {
    // ---------- 人员与车辆档案 ----------
    case 'operator.registered': {
      state.operators.set(payload.operatorId, {
        id: payload.operatorId, name: payload.name, role: payload.role,
        active: true, handover: null,
      });
      break;
    }
    case 'operator.deactivated': {
      const op = state.operators.get(payload.operatorId);
      if (op) op.active = false;
      break;
    }
    case 'unit.registered': {
      state.units.set(payload.unitId, {
        id: payload.unitId, name: payload.name, capabilities: [...payload.capabilities],
      });
      state.unitStatus.set(payload.unitId, {
        unitId: payload.unitId, status: 'idle', assignmentId: null,
        pendingSince: null, faultReason: null,
      });
      break;
    }

    // ---------- 警情与来电 ----------
    case 'incident.intake': {
      state.incidents.set(payload.incidentId, {
        id: payload.incidentId,
        title: payload.title,
        status: 'active',                 // active | splitting | closed
        calls: [],
        tasks: [],
        missions: [],
        threadId: payload.threadId,
        mergeHistory: [],                 // 被并入的来源警情
        splitHistory: [],
        lineage: [payload.incidentId],    // 合并/拆分谱系
        sceneEnded: false,
        sceneEndedAt: null,
        closure: null,
        addressLeads: [],
        disputes: [],
        createdAt: at,
      });
      state.threads.set(payload.threadId, {
        id: payload.threadId, incidentId: payload.incidentId,
        versions: [], currentVersion: 0,
      });
      break;
    }
    case 'call.received': {
      state.calls.set(payload.callId, {
        id: payload.callId, incidentId: payload.incidentId,
        contact: payload.contact, description: payload.description,
        address: payload.address, room: payload.room,
        receivedBy: payload.receivedBy, createdAt: at,
      });
      state.incidents.get(payload.incidentId)?.calls.push(payload.callId);
      break;
    }
    case 'call.updated': {
      const call = state.calls.get(payload.callId);
      if (!call) break;
      if (payload.description !== undefined) call.description = payload.description;
      if (payload.address !== undefined) call.address = payload.address;
      if (payload.room !== undefined) call.room = payload.room;
      break;
    }
    case 'address.lead.linked': {
      const inc = state.incidents.get(payload.incidentId);
      inc?.addressLeads.push({ ...payload, at });
      break;
    }

    // ---------- 被困人员联络任务 ----------
    case 'contact.task.opened': {
      state.tasks.set(payload.taskId, {
        id: payload.taskId, callId: payload.callId, incidentId: payload.incidentId,
        personLabel: payload.personLabel, locationHint: payload.locationHint || null,
        status: 'open',                   // open | updating | confirmed-safe | exception
        owner: payload.owner, updates: [],
        openedAt: at, closedAt: null, exception: null,
      });
      state.incidents.get(payload.incidentId)?.tasks.push(payload.taskId);
      break;
    }
    case 'contact.task.updated': {
      const task = state.tasks.get(payload.taskId);
      if (!task) break;
      if (payload.locationHint !== undefined) task.locationHint = payload.locationHint;
      if (payload.trappedCount !== undefined) task.trappedCount = payload.trappedCount;
      task.updates.push({ by: payload.by, note: payload.note, at });
      task.status = 'updating';
      break;
    }
    case 'contact.task.closed': {
      const task = state.tasks.get(payload.taskId);
      if (!task) break;
      task.status = payload.outcome;      // confirmed-safe | exception
      task.closedAt = at;
      task.exception = payload.exception || null;
      break;
    }

    // ---------- 合并 / 拆分 ----------
    case 'incident.merged': {
      const target = state.incidents.get(payload.targetIncidentId);
      for (const sourceId of payload.sourceIncidentIds) {
        const source = state.incidents.get(sourceId);
        if (!source || !target) continue;
        source.status = 'merged';
        source.mergedInto = payload.targetIncidentId;
        target.mergeHistory.push({ sourceIncidentId: sourceId, at, by: payload.confirmedBy });
        target.lineage.push(...source.lineage);
        for (const list of ['calls', 'tasks', 'missions']) {
          for (const ref of source[list]) if (!target[list].includes(ref)) target[list].push(ref);
        }
        for (const tId of source.tasks) {
          const t = state.tasks.get(tId);
          if (t) t.incidentId = target.id;
        }
        for (const mId of source.missions) {
          const m = state.missions.get(mId);
          if (m) m.incidentId = target.id;
        }
        for (const cId of source.calls) {
          const c = state.calls.get(cId);
          if (c) c.incidentId = target.id;
        }
        const sourceThread = state.threads.get(source.threadId);
        if (sourceThread) sourceThread.incidentId = target.id;
      }
      break;
    }
    case 'incident.split.reviewed': {
      const inc = state.incidents.get(payload.incidentId);
      if (inc) {
        inc.status = 'splitting';
        inc.pendingSplit = { groups: payload.groups, reason: payload.reason, at };
      }
      break;
    }
    case 'incident.split': {
      const source = state.incidents.get(payload.incidentId);
      if (!source) break;
      source.status = 'active';
      source.pendingSplit = null;
      source.splitHistory.push({ splitId: payload.splitId, at, by: payload.confirmedBy, groups: payload.groups });
      for (const group of payload.groups) {
        state.incidents.set(group.incidentId, {
          id: group.incidentId, title: group.title, status: 'active',
          calls: [...group.callIds], tasks: [...group.taskIds],
          missions: [...group.assignedMissionIds], threadId: group.threadId,
          mergeHistory: [], splitHistory: [], lineage: [group.incidentId],
          sceneEnded: false, sceneEndedAt: null, closure: null,
          addressLeads: [], disputes: [], splitFrom: payload.incidentId, createdAt: at,
        });
        state.threads.set(group.threadId, {
          id: group.threadId, incidentId: group.incidentId, versions: [], currentVersion: 0,
        });
        for (const cId of group.callIds) {
          const c = state.calls.get(cId);
          if (c) c.incidentId = group.incidentId;
        }
        for (const tId of group.taskIds) {
          const t = state.tasks.get(tId);
          if (t) t.incidentId = group.incidentId;
        }
        for (const mId of group.assignedMissionIds) {
          const m = state.missions.get(mId);
          if (m) m.incidentId = group.incidentId;
        }
      }
      for (const d of payload.disputedMissionIds) {
        const m = state.missions.get(d);
        if (m) {
          m.ownershipDispute = true;
          m.dispute = { splitId: payload.splitId, groups: payload.groups.map(g => g.incidentId), at };
          source.disputes.push({ missionId: d, at });
          source.missions = source.missions.filter(x => x !== d);
          // 争议车辆仍留在来源警情挂账，责任人不被清空。
          source.missions.push(d);
        }
      }
      break;
    }
    case 'dispute.resolved': {
      const m = state.missions.get(payload.missionId);
      if (m) {
        m.ownershipDispute = false;
        m.dispute = null;
        m.incidentId = payload.incidentId;
        const inc = state.incidents.get(payload.incidentId);
        if (inc && !inc.missions.includes(payload.missionId)) inc.missions.push(payload.missionId);
        for (const other of state.incidents.values()) {
          if (other.id !== payload.incidentId) {
            other.missions = other.missions.filter(x => x !== payload.missionId);
            other.disputes = other.disputes.filter(x => x.missionId !== payload.missionId);
          }
        }
      }
      break;
    }

    // ---------- 调派 ----------
    case 'dispatch.proposed': {
      state.missions.set(payload.missionId, {
        id: payload.missionId, incidentId: payload.incidentId, unitId: payload.unitId,
        requiredCapabilities: [...payload.requiredCapabilities],
        commanderRequirement: payload.commanderRequirement || null,
        proposedBy: payload.proposedBy, owner: payload.proposedBy,
        status: 'proposed',               // proposed|delivered|departed|arrived|released|recall-requested|recalled|faulted|replaced
        instructionVersion: 1,
        lifecycle: [{ stage: 'proposed', at, by: payload.proposedBy }],
        replacementOf: payload.replacementOf || null,
        replacementMode: payload.replacementMode || null,
        capabilityGap: null,
        ownershipDispute: false, dispute: null,
      });
      state.incidents.get(payload.incidentId)?.missions.push(payload.missionId);
      const us = state.unitStatus.get(payload.unitId);
      us.assignmentId = payload.missionId;
      // 调派一旦成立即预留车辆：非空闲，其他调度不能重复派用。
      us.status = 'reserved';
      break;
    }
    case 'dispatch.rejected': {
      // 被阻止的派车也留痕（能力缺口等），不形成有效任务，车辆保持原状态。
      break;
    }
    case 'dispatch.delivered': {
      const m = state.missions.get(payload.missionId);
      if (m) {
        m.status = 'delivered';
        m.lifecycle.push({ stage: 'delivered', at, externalEventId: payload.externalEventId });
        const us = state.unitStatus.get(m.unitId);
        us.status = 'unverified';
        us.pendingSince = at;
      }
      break;
    }
    case 'mission.staged': {
      const m = state.missions.get(payload.missionId);
      if (!m) break;
      m.lifecycle.push({ stage: payload.stage, at, by: payload.by, externalEventId: payload.externalEventId || null });
      if (payload.stage === 'departed') m.status = 'departed';
      if (payload.stage === 'arrived') m.status = 'arrived';
      if (payload.stage === 'released') m.status = 'released';
      const us = state.unitStatus.get(m.unitId);
      if (payload.stage === 'departed' || payload.stage === 'arrived') {
        us.status = 'engaged';
        us.pendingSince = null;
      }
      if (payload.stage === 'released') {
        us.status = 'idle';
        us.assignmentId = null;
        us.pendingSince = null;
        us.faultReason = null;
      }
      break;
    }
    case 'mission.recall.requested': {
      const m = state.missions.get(payload.missionId);
      if (m) {
        m.status = 'recall-requested';
        m.lifecycle.push({ stage: 'recall-requested', at, by: payload.by });
        // 撤回未确认：车辆不空闲，进入待查明。
        const us = state.unitStatus.get(m.unitId);
        us.status = 'unverified';
        us.pendingSince = at;
      }
      break;
    }
    case 'mission.recalled': {
      const m = state.missions.get(payload.missionId);
      if (m) {
        m.status = 'recalled';
        m.lifecycle.push({ stage: 'recalled', at, externalEventId: payload.externalEventId || null });
        const us = state.unitStatus.get(m.unitId);
        us.status = 'idle';
        us.assignmentId = null;
        us.pendingSince = null;
        us.faultReason = null;
      }
      break;
    }
    case 'unit.faulted': {
      const us = state.unitStatus.get(payload.unitId);
      if (us) { us.status = 'faulted'; us.faultReason = payload.reason; us.pendingSince = at; }
      const m = state.missions.get(payload.missionId);
      if (m) { m.status = 'faulted'; m.lifecycle.push({ stage: 'faulted', at, reason: payload.reason }); }
      break;
    }
    case 'unit.repaired': {
      const us = state.unitStatus.get(payload.unitId);
      if (us) {
        us.faultReason = null;
        // 修复后若无任务则回到空闲；有待查明任务则仍待查明。
        const activeMission = [...state.missions.values()].find(x =>
          x.unitId === payload.unitId && ['proposed', 'delivered', 'departed', 'arrived', 'recall-requested'].includes(x.status));
        us.status = activeMission ? 'unverified' : 'idle';
        us.pendingSince = activeMission ? at : null;
      }
      break;
    }
    case 'mission.replaced': {
      const old = state.missions.get(payload.missionId);
      if (old) {
        if (payload.keepOriginal || payload.mode === 'duplicate') {
          // 重复出动：原车记录与状态原样保留，仅留可区分的接替痕迹。
          old.duplicateReplacedBy = [...(old.duplicateReplacedBy || []), payload.newMissionId];
        } else {
          old.status = 'replaced';
          old.replacedBy = payload.newMissionId;
        }
        old.lifecycle.push({ stage: 'replaced', at, by: payload.by, mode: payload.mode, newMissionId: payload.newMissionId });
      }
      break;
    }

    // ---------- 指令版本 ----------
    case 'instruction.published': {
      const thread = state.threads.get(payload.threadId);
      if (!thread) break;
      const version = {
        version: payload.version, content: payload.content, contentHash: payload.contentHash,
        publishedBy: payload.publishedBy, appliesToMissionIds: [...payload.appliesToMissionIds],
        at, confirmations: [], stale: false,
      };
      thread.versions.push(version);
      thread.currentVersion = payload.version;
      for (const prev of thread.versions.slice(0, -1)) prev.superseded = true;
      break;
    }
    case 'instruction.confirmed': {
      const thread = state.threads.get(payload.threadId);
      const v = thread?.versions.find(x => x.version === payload.version);
      if (v) v.confirmations.push({
        missionId: payload.missionId, unitId: payload.unitId,
        externalEventId: payload.externalEventId, at,
      });
      break;
    }
    case 'instruction.confirmation.rejected': {
      // 迟到/错版本确认留痕，不改变任何版本确认状态。
      break;
    }

    // ---------- 交班 ----------
    case 'handover.opened': {
      state.handovers.set(payload.handoverId, {
        id: payload.handoverId, fromOperatorId: payload.fromOperatorId,
        toOperatorId: payload.toOperatorId, scope: payload.scope,
        status: 'open', items: payload.items, acknowledgedItems: [], createdAt: at, completedAt: null,
      });
      break;
    }
    case 'handover.item.acknowledged': {
      const h = state.handovers.get(payload.handoverId);
      if (h && !h.acknowledgedItems.includes(payload.itemId)) h.acknowledgedItems.push(payload.itemId);
      break;
    }
    case 'handover.completed': {
      const h = state.handovers.get(payload.handoverId);
      if (!h) break;
      h.status = 'completed';
      h.completedAt = at;
      for (const item of h.items) {
        if (item.kind === 'mission') {
          const m = state.missions.get(item.refId);
          if (m) m.owner = h.toOperatorId;
        }
        if (item.kind === 'unverified-unit') {
          const us = state.unitStatus.get(item.refId);
          if (us) us.responsibleOperator = h.toOperatorId;
          // 未明车辆挂在具体调派上，调派责任人同步转移，原操作员退出后仍有人负责。
          const missionId = item.missionId || us?.assignmentId;
          if (missionId) {
            const m = state.missions.get(missionId);
            if (m) m.owner = h.toOperatorId;
          }
        }
        if (item.kind === 'contact-task') {
          const t = state.tasks.get(item.refId);
          if (t) t.owner = h.toOperatorId;
        }
      }
      break;
    }

    // ---------- 现场结束与结案 ----------
    case 'scene.ended': {
      const inc = state.incidents.get(payload.incidentId);
      if (inc) { inc.sceneEnded = true; inc.sceneEndedAt = at; inc.sceneEndNote = payload.note; }
      break;
    }
    case 'closure.item.resolved': {
      const inc = state.incidents.get(payload.incidentId);
      if (!inc) break;
      inc.closureItems ||= [];
      inc.closureItems.push({ ...payload, at });
      break;
    }
    case 'incident.closed': {
      const inc = state.incidents.get(payload.incidentId);
      if (inc) {
        inc.status = 'closed';
        inc.closure = { at, by: payload.by, items: payload.items, exceptions: payload.exceptions };
      }
      break;
    }
    default:
      // 未知事件类型不致命：保证向前兼容的回放不中断。
      break;
  }
  state.eventIndex.set(id, envelope.seq);
  return state;
}
