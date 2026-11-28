import { fail, ERROR_STATUS } from './errors.mjs';
import { newId } from './ids.mjs';
import { Domain, requireString, optionalString, requireArray } from './domain-base.mjs';

export class HandoverClosureService extends Domain {
  // 交班清单：未明车辆 + 未完成联络（以及未完结调派责任），必须由接班人逐项明确接手。
  openHandover(body) {
    this.requireRole(requireString(body, 'fromOperatorId'), ['dispatch', 'call', 'lead']);
    const from = this.operator(body.fromOperatorId);
    const to = this.operator(requireString(body, 'toOperatorId'));
    if (from.id === to.id) fail('VALIDATION', '交班人与接班人不能相同', ERROR_STATUS.VALIDATION);

    const items = [];
    // 未明车辆（待查明），按当前责任人归集。
    for (const [unitId, us] of this.state.unitStatus) {
      if (us.status === 'unverified' || us.status === 'faulted') {
        const mission = us.assignmentId ? this.state.missions.get(us.assignmentId) : null;
        if (mission && mission.owner === from.id) {
          items.push({ itemId: newId('ho'), kind: 'unverified-unit', refId: unitId,
            label: `车辆 ${unitId}（${us.status}）`, missionId: mission.id });
        }
      }
    }
    // 未完成联络任务。
    for (const t of this.state.tasks.values()) {
      if (!t.closedAt && t.owner === from.id) {
        items.push({ itemId: newId('ho'), kind: 'contact-task', refId: t.id,
          label: `联络任务 ${t.id}（${t.personLabel}）`, incidentId: t.incidentId });
      }
    }
    // 在途/在场调派责任。
    for (const m of this.state.missions.values()) {
      if (['proposed', 'delivered', 'departed', 'arrived', 'recall-requested', 'faulted'].includes(m.status) && m.owner === from.id) {
        if (!items.some(i => i.kind === 'unverified-unit' && i.missionId === m.id)) {
          items.push({ itemId: newId('ho'), kind: 'mission', refId: m.id,
            label: `调派 ${m.id}（车辆 ${m.unitId}，${m.status}）`, incidentId: m.incidentId });
        }
      }
    }
    if (items.length === 0) fail('NOTHING_TO_HANDOVER', '没有需要交接的责任项', 422);
    const handoverId = newId('handover');
    const event = this.buildEvent('handover.opened', {
      handoverId, fromOperatorId: from.id, toOperatorId: to.id,
      scope: requireString(body, 'scope', 200), items,
    });
    return { events: [event], result: { handoverId, items, mustAcknowledge: items.map(i => i.itemId) } };
  }

  acknowledgeHandoverItem(body) {
    this.requireRole(requireString(body, 'operatorId'), ['dispatch', 'call', 'lead']);
    const h = this._handover(requireString(body, 'handoverId'));
    if (body.operatorId !== h.toOperatorId) fail('FORBIDDEN', '只有接班人可以确认接手', ERROR_STATUS.FORBIDDEN);
    const itemId = requireString(body, 'itemId');
    if (!h.items.some(i => i.itemId === itemId)) fail('ITEM_NOT_FOUND', '交接清单项不存在', ERROR_STATUS.NOT_FOUND);
    if (h.acknowledgedItems.includes(itemId)) return { events: [], result: { itemId, already: true } };
    const event = this.buildEvent('handover.item.acknowledged', { handoverId: h.id, itemId, by: body.operatorId });
    return { events: [event], result: { itemId, acknowledged: true } };
  }

  completeHandover(body) {
    this.requireRole(requireString(body, 'operatorId'), ['dispatch', 'call', 'lead']);
    const h = this._handover(requireString(body, 'handoverId'));
    if (body.operatorId !== h.toOperatorId) fail('FORBIDDEN', '只有接班人可以完成交班', ERROR_STATUS.FORBIDDEN);
    const missing = h.items.map(i => i.itemId).filter(id => !h.acknowledgedItems.includes(id));
    if (missing.length > 0) {
      fail('HANDOVER_INCOMPLETE', '仍有责任项未经接班人明确接手，不能交班', ERROR_STATUS.CONFLICT, { missing });
    }
    const event = this.buildEvent('handover.completed', { handoverId: h.id, by: body.operatorId });
    return { events: [event], result: { handoverId: h.id, transferredItems: h.items.length } };
  }

  _handover(id) {
    const h = this.state.handovers.get(id);
    if (!h) fail('HANDOVER_NOT_FOUND', '交班单不存在', ERROR_STATUS.NOT_FOUND);
    if (h.status !== 'open') fail('HANDOVER_CLOSED', '交班单已完结', ERROR_STATUS.CONFLICT);
    return h;
  }

  // ---------- 现场结束 ----------
  endScene(body) {
    this.requireRole(requireString(body, 'operatorId'), ['command', 'lead']);
    const incidentId = requireString(body, 'incidentId');
    const inc = this.requireActiveIncident(incidentId);
    if (inc.sceneEnded) fail('SCENE_ENDED', '现场已宣布结束', ERROR_STATUS.CONFLICT);
    const event = this.buildEvent('scene.ended', {
      incidentId, by: body.operatorId, note: optionalString(body, 'note', 1000) || '',
    });
    // 现场结束不自动释放车辆、不自动核实人员：返回仍待处理清单。
    return { events: [event], result: { incidentId, checklist: this.closureChecklist(incidentId) } };
  }

  // 结案清单：未闭合联络、力量撤回、归属争议、现场事项，逐项列出负责人。
  closureChecklist(incidentId) {
    const inc = this.incident(incidentId);
    const handled = new Set((inc.closureItems || []).map(i => i.key));
    const items = [];
    for (const t of this.state.tasks.values()) {
      if (t.incidentId !== incidentId) continue;
      if (!t.closedAt) {
        items.push({ key: `task:${t.id}`, kind: 'contact-task', refId: t.id, owner: t.owner,
          label: `未闭合联络：${t.personLabel}`, status: t.status });
      } else if (t.status === 'exception' && !handled.has(`task-exception:${t.id}`)) {
        items.push({ key: `task-exception:${t.id}`, kind: 'contact-task-exception', refId: t.id,
          owner: t.exception?.followOwner || t.owner, label: `联络例外需承接：${t.personLabel}` });
      }
    }
    for (const m of this.activeMissionsOf(incidentId)) {
      items.push({ key: `mission:${m.id}`, kind: 'withdrawal', refId: m.id, owner: m.owner,
        unitId: m.unitId, label: `力量未撤回/未释放：${m.unitId}`, status: m.status });
    }
    for (const m of this.state.missions.values()) {
      if (m.ownershipDispute && inc.disputes.some(d => d.missionId === m.id)) {
        items.push({ key: `dispute:${m.id}`, kind: 'dispute', refId: m.id, owner: m.owner,
          label: `归属争议车辆：${m.unitId}`, status: 'disputed' });
      }
    }
    for (const c of inc.closureItems || []) {
      if (!c.resolved && !c.exception && !handled.has(c.key)) items.push({ key: c.key, kind: c.kind, ...c });
    }
    return items;
  }

  addSceneItem(body) {
    this.requireRole(requireString(body, 'operatorId'), ['command', 'lead']);
    const incidentId = requireString(body, 'incidentId');
    this.requireActiveIncident(incidentId);
    const itemId = newId('sceneitem');
    const event = this.buildEvent('closure.item.resolved', {
      incidentId, itemId, kind: 'scene-item', label: requireString(body, 'label'),
      owner: requireString(body, 'owner'), resolved: false, exception: null,
    });
    return { events: [event], result: { itemId } };
  }

  // 逐项处理结案清单项：resolved=true 闭合，或记录例外依据与承接责任。
  resolveClosureItem(body) {
    this.requireRole(requireString(body, 'operatorId'), ['lead', 'command']);
    const incidentId = requireString(body, 'incidentId');
    const inc = this.requireActiveIncident(incidentId);
    const itemId = requireString(body, 'itemId');
    const checklist = this.closureChecklist(incidentId);
    const target = checklist.find(i => i.key === itemId || i.itemId === itemId || i.refId === itemId);
    if (!target) fail('ITEM_NOT_FOUND', '结案清单项不存在或已处理', ERROR_STATUS.NOT_FOUND);
    inc.closureItems ||= [];
    const exception = body.exception === true ? {
      basis: requireString(body, 'basis', 1000),
      followOwner: requireString(body, 'followOwner', 60),
    } : null;
    if (exception) this.operator(exception.followOwner);
    const event = this.buildEvent('closure.item.resolved', {
      incidentId, itemId: target.itemId || target.refId, key: target.key, kind: target.kind,
      refId: target.refId, owner: target.owner, resolved: exception === null, exception,
      by: body.operatorId,
    });
    return { events: [event], result: { itemId: target.key, resolved: exception === null, exception } };
  }

  closeIncident(body) {
    this.requireRole(requireString(body, 'operatorId'), ['lead']);
    const incidentId = requireString(body, 'incidentId');
    const inc = this.requireActiveIncident(incidentId);
    if (!inc.sceneEnded) fail('SCENE_NOT_ENDED', '现场尚未宣布处置结束', ERROR_STATUS.CONFLICT);
    const remaining = this.closureChecklist(incidentId);
    if (remaining.length > 0) {
      fail('CLOSURE_BLOCKED', '仍有未逐项处理的结案事项，不能凭缺少消息声称完成', ERROR_STATUS.CONFLICT,
        { remaining: remaining.map(i => ({ key: i.key, label: i.label, owner: i.owner })) });
    }
    const exceptions = (inc.closureItems || []).filter(i => i.exception).map(i => ({
      key: i.key, basis: i.exception.basis, followOwner: i.exception.followOwner,
    }));
    // 联络任务自身登记的例外（已随任务闭合）也并入结案例外台账。
    for (const t of this.state.tasks.values()) {
      if (t.incidentId === incidentId && t.status === 'exception' && t.exception) {
        exceptions.push({ key: `task-exception:${t.id}`, basis: t.exception.basis, followOwner: t.exception.followOwner });
      }
    }
    const event = this.buildEvent('incident.closed', {
      incidentId, by: body.operatorId,
      items: inc.closureItems || [], exceptions,
    });
    return { events: [event], result: { incidentId, status: 'closed', exceptions } };
  }
}
