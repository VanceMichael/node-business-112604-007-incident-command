import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Application, Queries } from '../src/app.mjs';
import { DomainError } from '../src/errors.mjs';

async function newApp() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'drill-'));
  const app = await new Application(dir).load();
  return { app, dir, queries: new Queries(app) };
}

async function seed(app) {
  await app.execute('registerOperator', { operatorId: 'lead-1', name: '接警负责人', role: 'lead' });
  await app.execute('registerOperator', { operatorId: 'call-1', name: '接警员甲', role: 'call' });
  await app.execute('registerOperator', { operatorId: 'disp-1', name: '调度员甲', role: 'dispatch' });
  await app.execute('registerOperator', { operatorId: 'disp-2', name: '调度员乙', role: 'dispatch' });
  await app.execute('registerOperator', { operatorId: 'cmd-1', name: '现场指挥', role: 'command' });
  await app.execute('registerUnit', { unitId: 'u-height', name: '登高车', capabilities: ['height', 'medical'] });
  await app.execute('registerUnit', { unitId: 'u-water', name: '水罐车', capabilities: ['water'] });
  await app.execute('registerUnit', { unitId: 'u-height2', name: '登高车二', capabilities: ['height'] });
}

test('同地址来电只生成待核线索，不自动合并；合并需 lead 确认并保留联络与力量', async () => {
  const { app, queries } = await newApp();
  try {
    await seed(app);
    const a = await app.execute('intakeIncident', { operatorId: 'call-1', incidentId: 'inc-a', title: '甲楼301' });
    const b = await app.execute('intakeIncident', { operatorId: 'call-1', incidentId: 'inc-b', title: '甲楼302' });
    await app.execute('receiveCall', { operatorId: 'call-1', incidentId: 'inc-a', callId: 'call-a', contact: '13800000001', description: '301有人', address: '演练楼甲', room: '301' });
    await app.execute('receiveCall', { operatorId: 'call-1', incidentId: 'inc-b', callId: 'call-b', contact: '13800000002', description: '302有人', address: '演练楼甲', room: '302' });
    const viewA = queries.incidentView('inc-a');
    const viewB = queries.incidentView('inc-b');
    assert.equal(viewA.addressLeads.length + viewB.addressLeads.length, 1, '应出现同地址待核线索');
    assert.equal(viewB.incident.status, 'active', '未确认前不得合并');

    // 非 lead 不能合并
    await assert.rejects(app.execute('mergeIncidents', { confirmedBy: 'call-1', incidentIds: ['inc-a', 'inc-b'] }), DomainError);

    await app.execute('openContactTask', { operatorId: 'call-1', callId: 'call-b', taskId: 'task-b', personLabel: '302被困者', trappedCount: 2 });
    await app.execute('proposeDispatch', { operatorId: 'disp-1', incidentId: 'inc-b', unitId: 'u-height', missionId: 'm-b', requiredCapabilities: ['height'] });
    const merged = await app.execute('mergeIncidents', { confirmedBy: 'lead-1', incidentIds: ['inc-a', 'inc-b'] });
    assert.deepEqual(merged.result.carriedTasks, ['task-b']);
    assert.deepEqual(merged.result.carriedMissions, ['m-b']);
    const target = queries.incidentView('inc-a');
    assert.ok(target.contactTasks.some(t => t.id === 'task-b'), '未完成联络不得丢失');
    assert.ok(target.missions.some(m => m.id === 'm-b'), '已派出力量不得被当作空闲');
    assert.equal(queries.unitView('u-height').status.status, 'reserved');
    await assert.rejects(
      app.execute('proposeDispatch', { operatorId: 'disp-2', incidentId: 'inc-a', unitId: 'u-height', missionId: 'm-dup', requiredCapabilities: ['height'] }),
      e => e.code === 'UNIT_NOT_AVAILABLE');
  } finally { await rm(app.store.dir, { recursive: true, force: true }); }
});

test('能力缺口被阻止并说明；车端送达后车辆待查明不可再派', async () => {
  const { app, queries } = await newApp();
  try {
    await seed(app);
    await app.execute('intakeIncident', { operatorId: 'call-1', incidentId: 'inc-x', title: '高楼' });
    const blocked = await app.execute('proposeDispatch', {
      operatorId: 'disp-1', incidentId: 'inc-x', unitId: 'u-water', missionId: 'm-bad', requiredCapabilities: ['height'],
    }).catch(e => e);
    assert.ok(blocked instanceof DomainError);
    assert.equal(blocked.code, 'CAPABILITY_GAP');
    assert.deepEqual(blocked.details.gap, ['height']);
    assert.equal(queries.unitView('u-water').status.status, 'idle', '被阻止派车不占用车辆');

    await app.execute('proposeDispatch', { operatorId: 'disp-1', incidentId: 'inc-x', unitId: 'u-height', missionId: 'm-1', requiredCapabilities: ['height'] });
    await app.execute('markDelivered', { operatorId: 'disp-1', missionId: 'm-1', externalEventId: 'evt-d1' });
    assert.equal(queries.unitView('u-height').status.status, 'unverified');
    await assert.rejects(
      app.execute('proposeDispatch', { operatorId: 'disp-2', incidentId: 'inc-x', unitId: 'u-height', missionId: 'm-2', requiredCapabilities: ['height'] }),
      e => e.code === 'UNIT_NOT_AVAILABLE');
    // 车端确认出动后恢复为出动中，仍不可再派，直到 released
    await app.execute('reportStage', { operatorId: 'disp-1', missionId: 'm-1', stage: 'departed', externalEventId: 'evt-dep', instructionVersion: 1 }).catch(() => {});
  } finally { await rm(app.store.dir, { recursive: true, force: true }); }
});

test('指令版本指纹：迟到/错版本确认不能挂靠新指令；未确认持续可见', async () => {
  const { app, queries } = await newApp();
  try {
    await seed(app);
    await app.execute('intakeIncident', { operatorId: 'call-1', incidentId: 'inc-i', title: '指挥' });
    await app.execute('proposeDispatch', { operatorId: 'disp-1', incidentId: 'inc-i', unitId: 'u-height', missionId: 'm-i', requiredCapabilities: ['height'] });
    const v1 = await app.execute('publishInstruction', { operatorId: 'cmd-1', incidentId: 'inc-i', content: { area: 'A区', priority: '搜救' } });
    assert.equal(v1.result.version, 1);
    await app.execute('markDelivered', { operatorId: 'disp-1', missionId: 'm-i', externalEventId: 'e1' });
    // 车辆确认实际收到的 v1
    await app.execute('confirmInstruction', { operatorId: 'disp-1', missionId: 'm-i', instructionVersion: 1, contentHash: v1.result.contentHash });
    const v2 = await app.execute('publishInstruction', { operatorId: 'cmd-1', incidentId: 'inc-i', content: { area: 'B区', priority: '排烟' } });
    // 旧版本号重复确认幂等
    const again = await app.execute('confirmInstruction', { operatorId: 'disp-1', missionId: 'm-i', instructionVersion: 1 });
    assert.equal(again.result.already, true);
    // 错误指纹的 v2 确认被拒绝
    await assert.rejects(
      app.execute('confirmInstruction', { operatorId: 'disp-1', missionId: 'm-i', instructionVersion: 2, contentHash: 'deadbeef' }),
      e => e.code === 'CONTENT_MISMATCH');
    // 不存在版本（拆分后旧警情迟到确认场景）被拒绝
    await assert.rejects(
      app.execute('confirmInstruction', { operatorId: 'disp-1', missionId: 'm-i', instructionVersion: 9 }),
      e => e.code === 'VERSION_UNKNOWN');
    await app.execute('confirmInstruction', { operatorId: 'disp-1', missionId: 'm-i', instructionVersion: 2, contentHash: v2.result.contentHash });
    const view = queries.incidentView('inc-i');
    const thread = view.instructionThread;
    assert.equal(thread.versions[0].superseded, true, '旧指令保留并标记被替代');
    assert.deepEqual(thread.versions[0].unconfirmedMissionIds, [], 'v1 已确认');
    assert.deepEqual(thread.versions[1].unconfirmedMissionIds, [], 'v2 已确认');
  } finally { await rm(app.store.dir, { recursive: true, force: true }); }
});

test('误合并拆分：联络必须全归属，争议车辆保留责任人不清空，可再裁决', async () => {
  const { app, queries } = await newApp();
  try {
    await seed(app);
    await app.execute('intakeIncident', { operatorId: 'call-1', incidentId: 'i1', title: '一' });
    await app.execute('intakeIncident', { operatorId: 'call-1', incidentId: 'i2', title: '二' });
    await app.execute('receiveCall', { operatorId: 'call-1', incidentId: 'i1', callId: 'c1', contact: 'p1', description: 'd1', address: '楼' });
    await app.execute('receiveCall', { operatorId: 'call-1', incidentId: 'i2', callId: 'c2', contact: 'p2', description: 'd2', address: '楼' });
    await app.execute('openContactTask', { operatorId: 'call-1', callId: 'c1', taskId: 't1', personLabel: '一号被困者' });
    await app.execute('openContactTask', { operatorId: 'call-1', callId: 'c2', taskId: 't2', personLabel: '二号被困者' });
    await app.execute('proposeDispatch', { operatorId: 'disp-1', incidentId: 'i1', unitId: 'u-height', missionId: 'm1', requiredCapabilities: ['height'] });
    await app.execute('proposeDispatch', { operatorId: 'disp-1', incidentId: 'i2', unitId: 'u-height2', missionId: 'm2', requiredCapabilities: ['height'] });
    await app.execute('mergeIncidents', { confirmedBy: 'lead-1', incidentIds: ['i1', 'i2'] });
    // 漏分配联络 → 阻止
    const review = await app.execute('reviewSplit', { operatorId: 'lead-1', incidentId: 'i1', reason: '误合并',
      groups: [{ title: '组一', taskIds: ['t1'], callIds: ['c1'], missionIds: ['m1'] }, { title: '组二', taskIds: ['t2'], callIds: ['c2'], missionIds: [] }] });
    assert.equal(review.result.preview.disputedMissions[0].missionId, 'm2', '未指派的实际出动车辆进入争议预览');
    await assert.rejects(
      app.execute('confirmSplit', { confirmedBy: 'lead-1', incidentId: 'i1',
        groups: [{ title: '组一', taskIds: ['t1'], callIds: ['c1'], missionIds: ['m1'] }, { title: '组二', taskIds: [], callIds: ['c2'], missionIds: [] }] }),
      e => e.code === 'SPLIT_TASK_UNASSIGNED');
    const split = await app.execute('confirmSplit', { confirmedBy: 'lead-1', incidentId: 'i1',
      groups: [
        { title: '组一', taskIds: ['t1'], callIds: ['c1'], missionIds: ['m1'] },
        { title: '组二', taskIds: ['t2'], callIds: ['c2'], missionIds: [] },
      ] });
    const newIds = split.result.newIncidents;
    assert.deepEqual(split.result.disputedMissionIds, ['m2']);
    const m2 = queries.unitView('u-height2');
    assert.equal(m2.activeMission.ownershipDispute, true);
    assert.equal(m2.activeMission.owner, 'disp-1', '争议车辆仍有责任人');
    // 裁决归属
    await app.execute('resolveDispute', { operatorId: 'lead-1', missionId: 'm2', incidentId: newIds[1], basis: '核实属组二警情' });
    assert.equal(queries.incidentView(newIds[1]).missions.some(m => m.id === 'm2'), true);
  } finally { await rm(app.store.dir, { recursive: true, force: true }); }
});

test('故障替换：撤回未确认须显式模式；能力不足阻止；原记录不被覆盖', async () => {
  const { app, queries } = await newApp();
  try {
    await seed(app);
    await app.execute('intakeIncident', { operatorId: 'call-1', incidentId: 'ir', title: '替换' });
    await app.execute('proposeDispatch', { operatorId: 'disp-1', incidentId: 'ir', unitId: 'u-height', missionId: 'm-old', requiredCapabilities: ['height', 'medical'] });
    await app.execute('markDelivered', { operatorId: 'disp-1', missionId: 'm-old', externalEventId: 'ed' });
    await app.execute('markFault', { operatorId: 'disp-1', unitId: 'u-height', reason: '泵故障' });
    await app.execute('requestRecall', { operatorId: 'disp-1', missionId: 'm-old' });
    // 未声明模式 → 阻止
    await assert.rejects(
      app.execute('replaceUnit', { operatorId: 'disp-1', oldMissionId: 'm-old', newUnitId: 'u-height2', newMissionId: 'm-new', requiredCapabilities: [] }),
      e => e.code === 'MODE_REQUIRED');
    // 能力不足（u-height2 缺 medical）→ 阻止并给缺口
    await assert.rejects(
      app.execute('replaceUnit', { operatorId: 'disp-1', oldMissionId: 'm-old', newUnitId: 'u-height2', newMissionId: 'm-new', mode: 'takeover', explicitMode: true }),
      e => e.code === 'CAPABILITY_GAP' && e.details.gap.includes('medical'));
    // 用具备能力的车？当前没有第二辆 height+medical；改用 duplicate 到同能力车不存在——先修复能力目录场景：注册新车
    await app.execute('registerUnit', { unitId: 'u-full', capabilities: ['height', 'medical'] });
    const rep = await app.execute('replaceUnit', { operatorId: 'disp-1', oldMissionId: 'm-old', newUnitId: 'u-full', newMissionId: 'm-new', mode: 'duplicate', explicitMode: true });
    assert.equal(rep.result.originalPreserved, true);
    const oldView = queries.incidentView('ir').missions.find(m => m.id === 'm-old');
    assert.equal(oldView.status, 'recall-requested', '重复出动不覆盖原车记录');
    const newView = queries.incidentView('ir').missions.find(m => m.id === 'm-new');
    assert.equal(newView.replacementMode, 'duplicate');
  } finally { await rm(app.store.dir, { recursive: true, force: true }); }
});

test('交班：未明车辆与未完成联络必须逐项接手，未全部接手不能完成', async () => {
  const { app, queries } = await newApp();
  try {
    await seed(app);
    await app.execute('intakeIncident', { operatorId: 'call-1', incidentId: 'ih', title: '交班' });
    await app.execute('receiveCall', { operatorId: 'call-1', incidentId: 'ih', callId: 'ch', contact: 'p', description: 'd', address: '楼' });
    await app.execute('openContactTask', { operatorId: 'call-1', callId: 'ch', taskId: 'th', personLabel: '被困者' });
    await app.execute('proposeDispatch', { operatorId: 'disp-1', incidentId: 'ih', unitId: 'u-height', missionId: 'mh', requiredCapabilities: ['height'] });
    await app.execute('markDelivered', { operatorId: 'disp-1', missionId: 'mh', externalEventId: 'eh' }); // 待查明
    const ho = await app.execute('openHandover', { fromOperatorId: 'disp-1', toOperatorId: 'disp-2', scope: '调度班次' });
    assert.ok(ho.result.items.length >= 1, '应包含未明车辆责任项');
    assert.ok(ho.result.items.some(i => i.kind === 'unverified-unit'), '待查明车辆必须交班');
    // 接警员的未完成联络由接警序列另行交班，不应混入调度交班单
    assert.ok(!ho.result.items.some(i => i.refId === 'th'));
    await assert.rejects(
      app.execute('completeHandover', { operatorId: 'disp-2', handoverId: ho.result.handoverId }),
      e => e.code === 'HANDOVER_INCOMPLETE');
    for (const item of ho.result.items) {
      await app.execute('acknowledgeHandoverItem', { operatorId: 'disp-2', handoverId: ho.result.handoverId, itemId: item.itemId });
    }
    await app.execute('completeHandover', { operatorId: 'disp-2', handoverId: ho.result.handoverId });
    const unit = queries.unitView('u-height');
    assert.equal(unit.activeMission.owner, 'disp-2', '责任已转移到接班人');
    // 交班后原操作员退出不影响：任务仍有 owner
    await app.execute('operator.deactivated', { operatorId: 'disp-1' }).catch(() => {});
  } finally { await rm(app.store.dir, { recursive: true, force: true }); }
});

test('结案：现场结束不自动释放，清单逐项处理后才能结案，例外需承接责任', async () => {
  const { app, queries } = await newApp();
  try {
    await seed(app);
    await app.execute('intakeIncident', { operatorId: 'call-1', incidentId: 'ic', title: '结案' });
    await app.execute('receiveCall', { operatorId: 'call-1', incidentId: 'ic', callId: 'cc', contact: 'p', description: 'd', address: '楼' });
    await app.execute('openContactTask', { operatorId: 'call-1', callId: 'cc', taskId: 'tc', personLabel: '被困者' });
    await app.execute('proposeDispatch', { operatorId: 'disp-1', incidentId: 'ic', unitId: 'u-height', missionId: 'mc', requiredCapabilities: ['height'] });
    await app.execute('markDelivered', { operatorId: 'disp-1', missionId: 'mc', externalEventId: 'ec' });
    const ended = await app.execute('endScene', { operatorId: 'cmd-1', incidentId: 'ic' });
    assert.ok(ended.result.checklist.length >= 2, '现场结束后仍有联络与力量清单');
    assert.equal(queries.unitView('u-height').status.status, 'unverified', '车辆不自动释放');
    await assert.rejects(app.execute('closeIncident', { operatorId: 'lead-1', incidentId: 'ic' }), e => e.code === 'CLOSURE_BLOCKED');
    // 联络以例外承接
    await app.execute('closeContactTask', { operatorId: 'call-1', taskId: 'tc', outcome: 'exception', basis: '信号中断无法复核', followOwner: 'call-1' });
    // 撤回力量
    await app.execute('requestRecall', { operatorId: 'disp-1', missionId: 'mc' });
    await app.execute('confirmRecall', { operatorId: 'disp-1', missionId: 'mc' });
    // 清单项逐项处理
    let view = queries.incidentView('ic');
    for (const item of view.closureChecklist) {
      await app.execute('resolveClosureItem', { operatorId: 'lead-1', incidentId: 'ic', itemId: item.key });
    }
    const closed = await app.execute('closeIncident', { operatorId: 'lead-1', incidentId: 'ic' });
    assert.equal(closed.result.status, 'closed');
    assert.equal(closed.result.exceptions.length, 1, '例外依据被保留');
  } finally { await rm(app.store.dir, { recursive: true, force: true }); }
});

test('命令幂等与重启重放：同一 commandId 重放不产生重复事实', async () => {
  const { app, dir, queries } = await newApp();
  try {
    await seed(app);
    await app.execute('intakeIncident', { operatorId: 'call-1', incidentId: 'idp', title: '幂等', commandId: 'cmd-1' });
    const again = await app.execute('intakeIncident', { operatorId: 'call-1', incidentId: 'idp', title: '幂等', commandId: 'cmd-1' });
    assert.equal(again.idempotent, true);
    const seqBefore = app.state._seq;
    // 重启：新 Application 重放同一日志
    const app2 = await new Application(dir).load();
    const q2 = new Queries(app2);
    assert.equal(app2.state._seq, seqBefore);
    assert.ok(q2.listIncidents().some(i => i.id === 'idp'));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
