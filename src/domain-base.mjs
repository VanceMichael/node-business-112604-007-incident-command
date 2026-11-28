import { createHash } from 'node:crypto';
import { DomainError, fail, ERROR_STATUS } from './errors.mjs';
import { newId, nowIso } from './ids.mjs';

// 稳定序列化：字段顺序不影响指令内容指纹。
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, stable(value[k])]));
  }
  return value;
}
export const contentHashOf = content =>
  createHash('sha256').update(JSON.stringify(stable(content))).digest('hex');

export const requireString = (body, field, max = 200) => {
  const v = body[field];
  if (typeof v !== 'string' || v.trim() === '') fail('VALIDATION', `字段 ${field} 必须为非空字符串`, ERROR_STATUS.VALIDATION);
  if (v.length > max) fail('VALIDATION', `字段 ${field} 长度超出 ${max}`, ERROR_STATUS.VALIDATION);
  return v.trim();
};
export const optionalString = (body, field, max = 500) => {
  const v = body[field];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') fail('VALIDATION', `字段 ${field} 必须为字符串`, ERROR_STATUS.VALIDATION);
  if (v.length > max) fail('VALIDATION', `字段 ${field} 长度超出 ${max}`, ERROR_STATUS.VALIDATION);
  return v.trim();
};
export const requireArray = (body, field) => {
  const v = body[field];
  if (!Array.isArray(v) || v.length === 0) fail('VALIDATION', `字段 ${field} 必须为非空数组`, ERROR_STATUS.VALIDATION);
  return v;
};

export class Domain {
  constructor(state) { this.state = state; }

  operator(id) {
    const op = this.state.operators.get(id);
    if (!op) fail('OPERATOR_NOT_FOUND', `值班员 ${id} 不存在`, ERROR_STATUS.NOT_FOUND);
    return op;
  }
  requireRole(operatorId, roles) {
    const op = this.operator(operatorId);
    if (!roles.includes(op.role)) {
      fail('FORBIDDEN', `角色 ${op.role} 无权办理，需要 ${roles.join('/')}`, ERROR_STATUS.FORBIDDEN);
    }
    return op;
  }
  incident(id) {
    const inc = this.state.incidents.get(id);
    if (!inc) fail('INCIDENT_NOT_FOUND', `警情 ${id} 不存在`, ERROR_STATUS.NOT_FOUND);
    return inc;
  }
  requireActiveIncident(id) {
    const inc = this.incident(id);
    if (inc.status === 'merged') fail('INCIDENT_MERGED', `警情 ${id} 已并入 ${inc.mergedInto}，请在合并后警情上办理`, ERROR_STATUS.CONFLICT, { mergedInto: inc.mergedInto });
    if (inc.status === 'closed') fail('INCIDENT_CLOSED', `警情 ${id} 已结案`, ERROR_STATUS.CONFLICT);
    return inc;
  }
  unit(id) {
    const unit = this.state.units.get(id);
    if (!unit) fail('UNIT_NOT_FOUND', `车辆 ${id} 不存在`, ERROR_STATUS.NOT_FOUND);
    return unit;
  }
  unitStatus(id) {
    this.unit(id);
    return this.state.unitStatus.get(id);
  }
  mission(id) {
    const m = this.state.missions.get(id);
    if (!m) fail('MISSION_NOT_FOUND', `调派 ${id} 不存在`, ERROR_STATUS.NOT_FOUND);
    return m;
  }
  task(id) {
    const t = this.state.tasks.get(id);
    if (!t) fail('TASK_NOT_FOUND', `联络任务 ${id} 不存在`, ERROR_STATUS.NOT_FOUND);
    return t;
  }
  thread(id) {
    const t = this.state.threads.get(id);
    if (!t) fail('THREAD_NOT_FOUND', `指令线程 ${id} 不存在`, ERROR_STATUS.NOT_FOUND);
    return t;
  }
  call(id) {
    const c = this.state.calls.get(id);
    if (!c) fail('CALL_NOT_FOUND', `来电 ${id} 不存在`, ERROR_STATUS.NOT_FOUND);
    return c;
  }

  // 车辆当前是否可再派：空闲或已释放才可；待查明、出动中、故障、撤回未确认均不可。
  canDispatchUnit(unitId) {
    const us = this.unitStatus(unitId);
    if (us.status !== 'idle') {
      fail('UNIT_NOT_AVAILABLE', `车辆 ${unitId} 当前状态 ${us.status}，不能再派`, ERROR_STATUS.CONFLICT,
        { unitId, status: us.status, assignmentId: us.assignmentId, pendingSince: us.pendingSince });
    }
    return us;
  }

  capabilityGap(unitId, required) {
    const unit = this.unit(unitId);
    return required.filter(cap => !unit.capabilities.includes(cap));
  }

  // 某警情的全部未完成联络（含合并来源继承来的）。
  openTasksOf(incidentId) {
    return [...this.state.tasks.values()].filter(t => t.incidentId === incidentId && !t.closedAt);
  }
  // 某警情未撤回/未释放的力量。
  activeMissionsOf(incidentId) {
    return [...this.state.missions.values()].filter(m =>
      m.incidentId === incidentId &&
      ['proposed', 'delivered', 'departed', 'arrived', 'recall-requested', 'faulted'].includes(m.status));
  }
  unresolvedDisputesOf(incidentId) {
    return [...this.state.missions.values()].filter(m => m.ownershipDispute);
  }

  buildEvent(type, payload) {
    return { id: newId('evt'), type, at: nowIso(), payload };
  }

  // 命令幂等：同一 commandId 重放返回既有结果，绝不产生第二条事实。
  dedupe(commandId, digest) {
    const seen = this.state.commandLog.get(commandId);
    if (seen) {
      if (seen.digest !== digest) {
        fail('COMMAND_CONFLICT', `命令号 ${commandId} 已用于不同内容`, ERROR_STATUS.CONFLICT);
      }
      return seen.result;
    }
    return null;
  }
  remember(commandId, digest, result) {
    this.state.commandLog.set(commandId, { digest, result });
  }
}

export { DomainError };
