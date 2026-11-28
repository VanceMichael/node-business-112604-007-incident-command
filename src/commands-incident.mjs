import { fail, ERROR_STATUS } from './errors.mjs';
import { newId } from './ids.mjs';
import { Domain, requireString, optionalString, requireArray } from './domain-base.mjs';

// 返回 { events, result }；事件经应用层落账后才对外可见。
export class CommandService extends Domain {
  // ---------- 值班员 / 车辆档案 ----------
  registerOperator(body) {
    const operatorId = requireString(body, 'operatorId', 60);
    const name = requireString(body, 'name', 60);
    const role = requireString(body, 'role', 20);
    if (!['call', 'dispatch', 'command', 'lead'].includes(role)) {
      fail('VALIDATION', '角色须为 call/dispatch/command/lead', ERROR_STATUS.VALIDATION);
    }
    if (this.state.operators.has(operatorId)) fail('OPERATOR_EXISTS', '值班员已登记', ERROR_STATUS.CONFLICT);
    const event = this.buildEvent('operator.registered', { operatorId, name, role });
    return { events: [event], result: { operatorId, role } };
  }

  deactivateOperator(body) {
    const operatorId = requireString(body, 'operatorId', 60);
    this.operator(operatorId);
    const event = this.buildEvent('operator.deactivated', { operatorId });
    return { events: [event], result: { operatorId, active: false } };
  }

  registerUnit(body) {    const unitId = requireString(body, 'unitId', 60);
    const name = optionalString(body, 'name', 60) || unitId;
    const capabilities = requireArray(body, 'capabilities');
    for (const cap of capabilities) if (typeof cap !== 'string' || !cap.trim()) fail('VALIDATION', '能力标签必须为字符串', ERROR_STATUS.VALIDATION);
    if (this.state.units.has(unitId)) fail('UNIT_EXISTS', '车辆已登记', ERROR_STATUS.CONFLICT);
    const event = this.buildEvent('unit.registered', { unitId, name, capabilities: [...new Set(capabilities)] });
    return { events: [event], result: { unitId, capabilities } };
  }

  // ---------- 接警 ----------
  intakeIncident(body) {
    this.requireRole(requireString(body, 'operatorId'), ['call', 'lead']);
    const incidentId = requireString(body, 'incidentId', 60);
    if (this.state.incidents.has(incidentId)) fail('INCIDENT_EXISTS', '警情编号已存在', ERROR_STATUS.CONFLICT);
    const title = requireString(body, 'title');
    const threadId = newId('thread');
    const event = this.buildEvent('incident.intake', { incidentId, title, threadId });
    return { events: [event], result: { incidentId, threadId } };
  }

  receiveCall(body) {
    this.requireRole(requireString(body, 'operatorId'), ['call', 'lead']);
    const incidentId = requireString(body, 'incidentId');
    this.requireActiveIncident(incidentId);
    const callId = requireString(body, 'callId', 60);
    if (this.state.calls.has(callId)) fail('CALL_EXISTS', '来电编号已存在', ERROR_STATUS.CONFLICT);
    const contact = requireString(body, 'contact');
    const description = requireString(body, 'description', 2000);
    const address = requireString(body, 'address');
    const room = optionalString(body, 'room', 60) || null;
    const event = this.buildEvent('call.received', {
      callId, incidentId, contact, description, address, room,
      receivedBy: body.operatorId,
    });
    const result = { callId, incidentId };
    // 每通来电独立建档；自动识别地址相近只形成“待核线索”，绝不自动合并。
    const events = [event];
    const nearby = [...this.state.calls.values()].filter(c =>
      c.incidentId !== incidentId && c.address === address);
    for (const other of nearby) {
      events.push(this.buildEvent('address.lead.linked', {
        incidentId, callId, otherCallId: other.id, otherIncidentId: other.incidentId,
        reason: '同地址待核线索（不代表同一警情）',
      }));
    }
    return { events, result };
  }

  updateCall(body) {
    this.requireRole(requireString(body, 'operatorId'), ['call', 'lead']);
    const callId = requireString(body, 'callId');
    const call = this.call(callId);
    this.requireActiveIncident(call.incidentId);
    const payload = { callId };
    for (const f of ['description', 'address', 'room']) {
      const v = optionalString(body, f, f === 'description' ? 2000 : 200);
      if (v !== undefined) payload[f] = v;
    }
    return { events: [this.buildEvent('call.updated', payload)], result: { callId } };
  }

  // ---------- 被困人员联络任务 ----------
  openContactTask(body) {
    this.requireRole(requireString(body, 'operatorId'), ['call', 'lead']);
    const callId = requireString(body, 'callId');
    const call = this.call(callId);
    this.requireActiveIncident(call.incidentId);
    const taskId = requireString(body, 'taskId', 60);
    if (this.state.tasks.has(taskId)) fail('TASK_EXISTS', '联络任务已存在', ERROR_STATUS.CONFLICT);
    const personLabel = requireString(body, 'personLabel');
    const locationHint = optionalString(body, 'locationHint') || null;
    const trappedCount = body.trappedCount === undefined ? null : Number(body.trappedCount);
    if (body.trappedCount !== undefined && (!Number.isInteger(trappedCount) || trappedCount < 0)) {
      fail('VALIDATION', '被困人数须为非负整数', ERROR_STATUS.VALIDATION);
    }
    const event = this.buildEvent('contact.task.opened', {
      taskId, callId, incidentId: call.incidentId, personLabel, locationHint,
      trappedCount, owner: body.operatorId,
    });
    return { events: [event], result: { taskId, incidentId: call.incidentId, owner: body.operatorId } };
  }

  updateContactTask(body) {
    this.requireRole(requireString(body, 'operatorId'), ['call', 'lead', 'command']);
    const taskId = requireString(body, 'taskId');
    const task = this.task(taskId);
    this.requireActiveIncident(task.incidentId);
    if (task.closedAt) fail('TASK_CLOSED', '联络任务已闭合，不能再补充', ERROR_STATUS.CONFLICT);
    const payload = { taskId, by: body.operatorId, note: optionalString(body, 'note', 1000) || '' };
    if (body.locationHint !== undefined) payload.locationHint = requireString(body, 'locationHint');
    if (body.trappedCount !== undefined) {
      const n = Number(body.trappedCount);
      if (!Number.isInteger(n) || n < 0) fail('VALIDATION', '被困人数须为非负整数', ERROR_STATUS.VALIDATION);
      payload.trappedCount = n;
    }
    return { events: [this.buildEvent('contact.task.updated', payload)], result: { taskId } };
  }

  closeContactTask(body) {
    this.requireRole(requireString(body, 'operatorId'), ['call', 'lead', 'command']);
    const taskId = requireString(body, 'taskId');
    const task = this.task(taskId);
    if (task.closedAt) fail('TASK_CLOSED', '联络任务已闭合', ERROR_STATUS.CONFLICT);
    const outcome = requireString(body, 'outcome', 30);
    if (!['confirmed-safe', 'exception'].includes(outcome)) fail('VALIDATION', 'outcome 须为 confirmed-safe/exception', ERROR_STATUS.VALIDATION);
    let exception = null;
    if (outcome === 'exception') {
      exception = {
        basis: requireString(body, 'basis', 1000),
        followOwner: requireString(body, 'followOwner', 60),
      };
      this.operator(exception.followOwner);
    }
    const event = this.buildEvent('contact.task.closed', { taskId, outcome, exception, by: body.operatorId });
    return { events: [event], result: { taskId, outcome } };
  }

  // ---------- 合并 ----------
  mergeIncidents(body) {
    // 只有接警负责人（lead）可以确认合并；地址相近只是线索。
    this.requireRole(requireString(body, 'confirmedBy'), ['lead']);
    const incidentIds = requireArray(body, 'incidentIds').map(String);
    if (incidentIds.length < 2) fail('VALIDATION', '合并至少需要两个警情', ERROR_STATUS.VALIDATION);
    if (new Set(incidentIds).size !== incidentIds.length) fail('VALIDATION', '警情编号重复', ERROR_STATUS.VALIDATION);
    const targetId = incidentIds[0];
    const target = this.requireActiveIncident(targetId);
    if (target.status === 'splitting') fail('INCIDENT_SPLITTING', '目标警情处于拆分审核中，不能合并', ERROR_STATUS.CONFLICT);
    const sourceIds = incidentIds.slice(1);
    for (const sid of sourceIds) {
      const src = this.incident(sid);
      if (src.status !== 'active') fail('INCIDENT_NOT_ACTIVE', `警情 ${sid} 状态 ${src.status}，不能参与合并`, ERROR_STATUS.CONFLICT);
    }
    // 未完成联络随来源警情全部带入目标，任务 id 不变，责任人不丢。
    const carriedTasks = sourceIds.flatMap(sid => this.openTasksOf(sid).map(t => t.id));
    const carriedMissions = sourceIds.flatMap(sid => this.activeMissionsOf(sid).map(m => m.id));
    const event = this.buildEvent('incident.merged', {
      targetIncidentId: target.id, sourceIncidentIds: sourceIds,
      confirmedBy: body.confirmedBy, basis: optionalString(body, 'basis', 1000) || '负责人确认合并',
      carriedTasks, carriedMissions,
    });
    return { events: [event], result: { targetIncidentId: target.id, sourceIncidentIds: sourceIds, carriedTasks, carriedMissions } };
  }

  // ---------- 误合并拆分 ----------
  reviewSplit(body) {
    this.requireRole(requireString(body, 'operatorId'), ['lead']);
    const incidentId = requireString(body, 'incidentId');
    const inc = this.requireActiveIncident(incidentId);
    const reason = requireString(body, 'reason', 1000);
    const groups = requireArray(body, 'groups');
    if (groups.length < 2) fail('VALIDATION', '拆分至少需要两组', ERROR_STATUS.VALIDATION);
    // 明确每组：人员（联络任务）、来电；调派单独核对，允许进入争议。
    const allTaskIds = [];
    for (const g of groups) {
      if (!g.title || typeof g.title !== 'string') fail('VALIDATION', '每组需要 title', ERROR_STATUS.VALIDATION);
      if (!Array.isArray(g.taskIds)) fail('VALIDATION', '每组需要 taskIds 数组', ERROR_STATUS.VALIDATION);
      allTaskIds.push(...g.taskIds);
    }
    const openTaskIds = this.openTasksOf(incidentId).map(t => t.id);
    for (const tid of openTaskIds) {
      if (!allTaskIds.includes(tid)) fail('SPLIT_TASK_UNASSIGNED', `联络任务 ${tid} 未明确归属，不能拆分`, ERROR_STATUS.CONFLICT);
    }
    if (new Set(allTaskIds).size !== allTaskIds.length) fail('SPLIT_TASK_DUPLICATED', '联络任务被重复分配', ERROR_STATUS.CONFLICT);
    const event = this.buildEvent('incident.split.reviewed', { incidentId, reason, groups, by: body.operatorId });
    return { events: [event], result: { incidentId, preview: this._splitPreview(incidentId, groups) } };
  }

  _splitPreview(incidentId, groups) {
    const inc = this.incident(incidentId);
    const missions = this.activeMissionsOf(incidentId);
    const assigned = new Set(groups.flatMap(g => g.missionIds || []));
    const disputed = missions.filter(m => !assigned.has(m.id)).map(m => ({
      missionId: m.id, unitId: m.unitId, owner: m.owner, reason: '归属有争议：拆分期间仍保留责任人，不清空',
    }));
    return {
      groups: groups.map(g => ({
        title: g.title,
        taskIds: g.taskIds,
        callIds: g.callIds || [],
        missionIds: g.missionIds || [],
      })),
      disputedMissions: disputed,
      openTasks: this.openTasksOf(incidentId).map(t => ({ taskId: t.id, owner: t.owner, personLabel: t.personLabel })),
    };
  }

  confirmSplit(body) {
    this.requireRole(requireString(body, 'confirmedBy'), ['lead']);
    const incidentId = requireString(body, 'incidentId');
    const inc = this.requireActiveIncident(incidentId);
    if (inc.status !== 'splitting') fail('NO_SPLIT_REVIEW', '需要先提交拆分审核', ERROR_STATUS.CONFLICT);
    const preview = inc.pendingSplit;
    const groups = requireArray(body, 'groups');
    // 以确认提交的分组为准，但必须覆盖全部未完成联络。
    const allTaskIds = groups.flatMap(g => g.taskIds || []);
    const openTaskIds = this.openTasksOf(incidentId).map(t => t.id);
    for (const tid of openTaskIds) {
      if (!allTaskIds.includes(tid)) fail('SPLIT_TASK_UNASSIGNED', `联络任务 ${tid} 未明确归属`, ERROR_STATUS.CONFLICT);
    }
    const assignedMissions = new Set(groups.flatMap(g => g.missionIds || []));
    const allActive = this.activeMissionsOf(incidentId).map(m => m.id);
    const disputedMissionIds = allActive.filter(mid => !assignedMissions.has(mid));
    const splitId = newId('split');
    const builtGroups = groups.map((g, i) => {
      const newIncidentId = g.incidentId || `${incidentId}-split-${i + 1}`;
      if (this.state.incidents.has(newIncidentId)) fail('INCIDENT_EXISTS', `新警情编号 ${newIncidentId} 已存在`, ERROR_STATUS.CONFLICT);
      return {
        incidentId: newIncidentId, title: g.title,
        callIds: g.callIds || [], taskIds: g.taskIds || [],
        assignedMissionIds: g.missionIds || [], threadId: newId('thread'),
      };
    });
    const event = this.buildEvent('incident.split', {
      splitId, incidentId, groups: builtGroups, disputedMissionIds,
      confirmedBy: body.confirmedBy,
    });
    return {
      events: [event],
      result: { splitId, sourceIncidentId: incidentId, newIncidents: builtGroups.map(g => g.incidentId), disputedMissionIds },
    };
  }

  resolveDispute(body) {
    this.requireRole(requireString(body, 'operatorId'), ['lead', 'command']);
    const missionId = requireString(body, 'missionId');
    const incidentId = requireString(body, 'incidentId');
    const m = this.mission(missionId);
    if (!m.ownershipDispute) fail('NOT_DISPUTED', '该调派不存在归属争议', ERROR_STATUS.CONFLICT);
    this.incident(incidentId);
    const event = this.buildEvent('dispute.resolved', {
      missionId, incidentId, by: body.operatorId, basis: requireString(body, 'basis', 1000),
    });
    return { events: [event], result: { missionId, incidentId } };
  }
}
