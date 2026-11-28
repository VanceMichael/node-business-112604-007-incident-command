import { fail, ERROR_STATUS } from './errors.mjs';
import { newId } from './ids.mjs';
import { Domain, requireString, optionalString, requireArray, contentHashOf } from './domain-base.mjs';

const ACTIVE_MISSION_STAGES = ['proposed', 'delivered', 'departed', 'arrived', 'recall-requested', 'faulted'];

export class DispatchService extends Domain {
  // ---------- 派车 ----------
  proposeDispatch(body) {
    this.requireRole(requireString(body, 'operatorId'), ['dispatch', 'lead']);
    const incidentId = requireString(body, 'incidentId');
    this.requireActiveIncident(incidentId);
    const unitId = requireString(body, 'unitId');
    const requiredCapabilities = requireArray(body, 'requiredCapabilities').map(String);
    const commanderRequirement = optionalString(body, 'commanderRequirement', 500) || null;

    // 规则 1：能力满足（含现场指挥要求作为必须满足项之一）。
    const gap = this.capabilityGap(unitId, requiredCapabilities);
    if (gap.length > 0) {
      const event = this.buildEvent('dispatch.rejected', {
        incidentId, unitId, requiredCapabilities, reason: 'capability-gap', gap,
        by: body.operatorId,
      });
      fail('CAPABILITY_GAP', `车辆 ${unitId} 能力不足，缺口：${gap.join('、')}`, 422,
        { gap, unitCapabilities: this.unit(unitId).capabilities, rejectedEventId: event.id });
    }
    // 规则 2：当前可用。两名调度同时使用同一车辆只能形成一个有效任务。
    const us = this.unitStatus(unitId);
    if (us.status !== 'idle') {
      fail('UNIT_NOT_AVAILABLE', `车辆 ${unitId} 当前 ${us.status}，不能重复派用`, ERROR_STATUS.CONFLICT,
        { unitId, status: us.status, assignmentId: us.assignmentId });
    }
    const missionId = requireString(body, 'missionId', 60);
    if (this.state.missions.has(missionId)) fail('MISSION_EXISTS', '调派编号已存在', ERROR_STATUS.CONFLICT);
    const event = this.buildEvent('dispatch.proposed', {
      missionId, incidentId, unitId, requiredCapabilities,
      commanderRequirement, proposedBy: body.operatorId,
    });
    return { events: [event], result: { missionId, unitId, incidentId, status: 'proposed' } };
  }

  // 车端收到指令（已送达车机，但车辆响应尚未返回）→ 待查明，不能立即再派。
  markDelivered(body) {
    this.requireRole(requireString(body, 'operatorId'), ['dispatch', 'lead']);
    const missionId = requireString(body, 'missionId');
    const m = this.mission(missionId);
    if (m.status === 'delivered') return this._idempotentDelivery(m, body);
    if (!['proposed'].includes(m.status)) {
      fail('MISSION_STAGE', `调派当前 ${m.status}，不能登记送达`, ERROR_STATUS.CONFLICT);
    }
    const externalEventId = requireString(body, 'externalEventId', 100);
    if ([...this.state.missions.values()].some(x => x.lifecycle.some(l => l.externalEventId === externalEventId))) {
      fail('EVENT_DUPLICATED', '车端事件号已登记', ERROR_STATUS.CONFLICT);
    }
    const event = this.buildEvent('dispatch.delivered', { missionId, externalEventId, by: body.operatorId });
    return { events: [event], result: { missionId, unitStatus: 'unverified' } };
  }
  _idempotentDelivery(m, body) {
    return { events: [], result: { missionId, unitStatus: 'unverified', note: '已处于待查明，重复送达登记忽略', already: true } };
  }

  // 确认出动 / 到场 / 结束（车端执行事件，必须带实际收到的指令版本）。
  reportStage(body) {
    this.requireRole(requireString(body, 'operatorId'), ['dispatch', 'command', 'lead']);
    const missionId = requireString(body, 'missionId');
    const m = this.mission(missionId);
    const stage = requireString(body, 'stage', 20);
    if (!['departed', 'arrived', 'released'].includes(stage)) fail('VALIDATION', 'stage 须为 departed/arrived/released', ERROR_STATUS.VALIDATION);
    const externalEventId = requireString(body, 'externalEventId', 100);
    const version = Number(body.instructionVersion);
    if (!Number.isInteger(version) || version < 1) fail('VALIDATION', 'instructionVersion 须为正整数', ERROR_STATUS.VALIDATION);
    const thread = this.threadOfMission(m);
    const targetVersion = thread.versions.find(v => v.version === version);
    if (!targetVersion) fail('VERSION_UNKNOWN', `指令版本 v${version} 不存在，迟到确认不能挂靠新版本`, ERROR_STATUS.CONFLICT);
    // 车辆只能确认自己实际收到的内容：版本内容指纹必须匹配车端回执携带的哈希。
    if (body.contentHash && body.contentHash !== targetVersion.contentHash) {
      const rejected = this.buildEvent('instruction.confirmation.rejected', {
        missionId, version, suppliedHash: body.contentHash, expectedHash: targetVersion.contentHash,
        reason: 'content-mismatch',
      });
      fail('CONTENT_MISMATCH', '回执指令内容与该版本不一致，确认被拒绝', ERROR_STATUS.CONFLICT, { rejectedEventId: rejected.id });
    }
    const order = { proposed: 0, delivered: 1, departed: 2, arrived: 3, released: 4, 'recall-requested': 1, faulted: 2 };
    const currentRank = order[m.status] ?? 0;
    const nextRank = order[stage];
    if (nextRank < currentRank && !(m.status === 'recall-requested' && stage === 'released')) {
      fail('MISSION_STAGE', `不能从 ${m.status} 回退到 ${stage}`, ERROR_STATUS.CONFLICT);
    }
    const unitNow = this.unitStatus(m.unitId);
    if (unitNow.status === 'faulted' && stage !== 'released') {
      fail('UNIT_FAULTED', `车辆处于故障状态，须先修复或替换，不能登记 ${stage}`, ERROR_STATUS.CONFLICT);
    }
    const events = [this.buildEvent('mission.staged', {
      missionId, stage, externalEventId, instructionVersion: version, by: body.operatorId, at: body.occurredAt || undefined,
    })];
    // 执行事件同时构成该车辆对相应指令版本的确认（任何事件都不能替代其他版本确认）。
    if (!targetVersion.confirmations.some(c => c.missionId === missionId)) {
      events.push(this.buildEvent('instruction.confirmed', {
        threadId: thread.id, missionId, unitId: m.unitId, version, externalEventId,
      }));
    }
    return { events, result: { missionId, stage, confirmedVersion: version } };
  }

  threadOfMission(m) {
    const inc = this.incident(m.incidentId);
    return this.thread(inc.threadId);
  }

  // ---------- 撤回 ----------
  requestRecall(body) {
    this.requireRole(requireString(body, 'operatorId'), ['dispatch', 'lead']);
    const missionId = requireString(body, 'missionId');
    const m = this.mission(missionId);
    if (!ACTIVE_MISSION_STAGES.includes(m.status)) fail('MISSION_STAGE', `调派 ${m.status}，不能申请撤回`, ERROR_STATUS.CONFLICT);
    if (m.status === 'recall-requested') return { events: [], result: { missionId, already: true } };
    const event = this.buildEvent('mission.recall.requested', { missionId, by: body.operatorId });
    return { events: [event], result: { missionId, unitStatus: 'unverified' } };
  }

  confirmRecall(body) {
    this.requireRole(requireString(body, 'operatorId'), ['dispatch', 'lead']);
    const missionId = requireString(body, 'missionId');
    const m = this.mission(missionId);
    if (!['recall-requested', 'delivered', 'departed', 'arrived', 'faulted'].includes(m.status)) {
      fail('MISSION_STAGE', `调派 ${m.status}，没有待确认撤回`, ERROR_STATUS.CONFLICT);
    }
    const event = this.buildEvent('mission.recalled', {
      missionId, externalEventId: optionalString(body, 'externalEventId', 100) || null, by: body.operatorId,
    });
    return { events: [event], result: { missionId, unitStatus: 'idle' } };
  }

  // ---------- 故障与替换 ----------
  markFault(body) {
    this.requireRole(requireString(body, 'operatorId'), ['dispatch', 'command', 'lead']);
    const unitId = requireString(body, 'unitId');
    const us = this.unitStatus(unitId);
    const reason = requireString(body, 'reason', 500);
    const missionId = us.assignmentId;
    const event = this.buildEvent('unit.faulted', { unitId, missionId, reason, by: body.operatorId });
    return { events: [event], result: { unitId, status: 'faulted', missionId } };
  }

  repairUnit(body) {
    this.requireRole(requireString(body, 'operatorId'), ['dispatch', 'lead']);
    const unitId = requireString(body, 'unitId');
    const us = this.unitStatus(unitId);
    if (us.status !== 'faulted') fail('UNIT_NOT_FAULTED', '车辆不在故障状态', ERROR_STATUS.CONFLICT);
    const event = this.buildEvent('unit.repaired', { unitId, by: body.operatorId });
    return { events: [event], result: { unitId } };
  }

  // 原车故障后的替换。原车撤回未确认时必须显式区分接替(takeover)/重复出动(duplicate)。
  replaceUnit(body) {
    this.requireRole(requireString(body, 'operatorId'), ['dispatch', 'lead']);
    const oldMissionId = requireString(body, 'oldMissionId');
    const old = this.mission(oldMissionId);
    const newUnitId = requireString(body, 'newUnitId');

    const oldUs = this.unitStatus(old.unitId);
    const recallUnconfirmed = old.status === 'recall-requested' || oldUs.status === 'unverified';
    if (recallUnconfirmed && !body.explicitMode) {
      fail('MODE_REQUIRED', '原车撤回尚未确认，必须显式声明 takeover（接替）或 duplicate（重复出动），原记录不会被覆盖',
        ERROR_STATUS.CONFLICT, { oldMissionId, oldStatus: old.status, unitStatus: oldUs.status });
    }
    const mode = requireString(body, 'mode', 20);
    if (!['takeover', 'duplicate'].includes(mode)) fail('VALIDATION', 'mode 须为 takeover/duplicate', ERROR_STATUS.VALIDATION);
    // 能力不满足的替换被阻止并说明缺口。
    const gap = this.capabilityGap(newUnitId, old.requiredCapabilities);
    if (gap.length > 0) {
      const event = this.buildEvent('dispatch.rejected', {
        incidentId: old.incidentId, unitId: newUnitId, requiredCapabilities: old.requiredCapabilities,
        reason: 'replacement-capability-gap', gap, oldMissionId, by: body.operatorId,
      });
      fail('CAPABILITY_GAP', `替换车辆能力不足，缺口：${gap.join('、')}`, 422,
        { gap, unitCapabilities: this.unit(newUnitId).capabilities, rejectedEventId: event.id });
    }
    const newUs = this.unitStatus(newUnitId);
    if (newUs.status !== 'idle') fail('UNIT_NOT_AVAILABLE', `替换车辆 ${newUnitId} 当前 ${newUs.status}`, ERROR_STATUS.CONFLICT);

    const newMissionId = requireString(body, 'newMissionId', 60);
    if (this.state.missions.has(newMissionId)) fail('MISSION_EXISTS', '新调派编号已存在', ERROR_STATUS.CONFLICT);
    const events = [];
    // duplicate：原车调派记录原样保留，不标 replaced，两条出动并行挂账。
    if (mode === 'takeover') {
      events.push(this.buildEvent('mission.replaced', {
        missionId: oldMissionId, newMissionId, mode, by: body.operatorId,
      }));
      // 接替后原车若仍未确认撤回，保持待查明挂账，责任不消失。
    } else {
      events.push(this.buildEvent('mission.replaced', {
        missionId: oldMissionId, newMissionId, mode: 'duplicate',
        note: '重复出动：原调派记录保留并继续挂账', by: body.operatorId,
      }));
      // duplicate 不改变原车状态；记录一条可区分的留痕。
      events[events.length - 1].payload.keepOriginal = true;
    }
    events.push(this.buildEvent('dispatch.proposed', {
      missionId: newMissionId, incidentId: old.incidentId, unitId: newUnitId,
      requiredCapabilities: [...old.requiredCapabilities],
      commanderRequirement: old.commanderRequirement,
      proposedBy: body.operatorId,
      replacementOf: oldMissionId, replacementMode: mode,
    }));
    return {
      events,
      result: {
        oldMissionId, oldMissionStatus: mode === 'takeover' ? 'replaced' : old.status,
        newMissionId, newUnitId, mode,
        originalPreserved: true,
      },
    };
  }

  // ---------- 指令版本 ----------
  publishInstruction(body) {
    this.requireRole(requireString(body, 'operatorId'), ['command', 'lead']);
    const incidentId = requireString(body, 'incidentId');
    const inc = this.requireActiveIncident(incidentId);
    const thread = this.thread(inc.threadId);
    const content = body.content;
    if (!content || typeof content !== 'object') fail('VALIDATION', 'content 须为指令内容对象', ERROR_STATUS.VALIDATION);
    // 适用力量必须明确；默认对警情下全部在途/在场力量。
    let appliesToMissionIds = body.appliesToMissionIds;
    if (appliesToMissionIds === undefined) {
      appliesToMissionIds = this.activeMissionsOf(incidentId).map(m => m.id);
    }
    appliesToMissionIds = requireArray({ appliesToMissionIds }, 'appliesToMissionIds');
    for (const mid of appliesToMissionIds) {
      const m = this.mission(mid);
      if (m.incidentId !== incidentId) fail('MISSION_WRONG_INCIDENT', `调派 ${mid} 不属于该警情`, ERROR_STATUS.CONFLICT);
    }
    const version = thread.currentVersion + 1;
    const contentHash = contentHashOf(content);
    const event = this.buildEvent('instruction.published', {
      threadId: thread.id, incidentId, version, content, contentHash,
      publishedBy: body.operatorId, appliesToMissionIds,
    });
    return { events: [event], result: { threadId: thread.id, incidentId, version, contentHash, appliesToMissionIds } };
  }

  // 车端对指定版本的显式确认（也可由 reportStage 隐式产生）。
  confirmInstruction(body) {
    this.requireRole(requireString(body, 'operatorId'), ['dispatch', 'command', 'lead']);
    const missionId = requireString(body, 'missionId');
    const m = this.mission(missionId);
    const version = Number(body.instructionVersion);
    const thread = this.threadOfMission(m);
    const v = thread.versions.find(x => x.version === version);
    if (!v) {
      const rej = this.buildEvent('instruction.confirmation.rejected', {
        missionId, version, reason: 'unknown-version-late-confirmation',
      });
      fail('VERSION_UNKNOWN', '旧警情上的迟到确认不能变成新指令已确认', ERROR_STATUS.CONFLICT, { rejectedEventId: rej.id });
    }
    if (body.contentHash && body.contentHash !== v.contentHash) {
      const rej = this.buildEvent('instruction.confirmation.rejected', {
        missionId, version, suppliedHash: body.contentHash, expectedHash: v.contentHash, reason: 'content-mismatch',
      });
      fail('CONTENT_MISMATCH', '确认内容与该版本指纹不符', ERROR_STATUS.CONFLICT, { rejectedEventId: rej.id });
    }
    if (v.confirmations.some(c => c.missionId === missionId)) {
      return { events: [], result: { missionId, version, already: true } };
    }
    const event = this.buildEvent('instruction.confirmed', {
      threadId: thread.id, missionId, unitId: m.unitId, version,
      externalEventId: optionalString(body, 'externalEventId', 100) || null,
    });
    return { events: [event], result: { missionId, version, confirmed: true } };
  }
}
