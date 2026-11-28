#!/usr/bin/env node
// 可重现的全流程演练：合并 → 误合并拆分（含争议车辆）→ 指令未明 → 交班相遇 → 现场结束与结案。
// 用法：node support/drill-scenario.mjs [dataDir] [baseUrl]
//   不传 baseUrl 时直接在进程内驱动应用（不经过 HTTP），数据落到 dataDir 的事件日志，重启可接续。
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { Application, Queries } from '../src/app.mjs';

const dataDir = path.resolve(process.argv[2] || path.join(process.cwd(), '.local', 'drill-scenario'));
const reset = process.argv.includes('--reset');
if (reset) await rm(dataDir, { recursive: true, force: true });

const app = await new Application(dataDir).load();
const q = new Queries(app);
const log = (step, detail) => console.log(`\n【${step}】${detail ?? ''}`);
const show = (label, value) => console.log(`  - ${label}: ${JSON.stringify(value)}`);

// 已有事件日志：仅验证重启接续，不重复办理（已合并/结案的警情不能再走流程）。
if (app.state.seq > 0) {
  console.log(`检测到既有事件日志（stateSeq=${app.state.seq}），执行重启接续校验：`);
  for (const inc of q.listIncidents()) show('警情', inc);
  for (const u of q.listUnits()) show('车辆', { id: u.id, status: u.status.status });
  const closed = q.listIncidents().filter(i => i.status === 'closed');
  if (closed.length === 0) throw new Error('接续校验失败：未找到上次演练的结案警情');
  console.log(`\n✔ 接续成功：${closed.length} 起警情保持结案状态，全部事实由事件日志重建。加 --reset 可从头重现。`);
  process.exit(0);
}

// 接续运行时已落账的种子/事实直接跳过，保证脚本可重复执行。
const run = async (name, body, expectFail) => {
  try {
    const r = await app.execute(name, body);
    return r.result;
  } catch (e) {
    if (['OPERATOR_EXISTS', 'UNIT_EXISTS', 'INCIDENT_EXISTS', 'CALL_EXISTS', 'TASK_EXISTS', 'MISSION_EXISTS'].includes(e.code)) {
      return null;
    }
    if (expectFail) { console.log(`  · 被阻止（${e.code}）：${e.message}${e.details ? ' ' + JSON.stringify(e.details) : ''}`); return null; }
    throw e;
  }
};

log('0', '初始化值班员、车辆档案');
await run('registerOperator', { operatorId: 'lead-1', name: '接警负责人', role: 'lead' });
await run('registerOperator', { operatorId: 'call-1', name: '接警员', role: 'call' });
await run('registerOperator', { operatorId: 'disp-a', name: '调度员甲', role: 'dispatch' });
await run('registerOperator', { operatorId: 'disp-b', name: '调度员乙', role: 'dispatch' });
await run('registerOperator', { operatorId: 'cmd-1', name: '现场指挥', role: 'command' });
await run('registerUnit', { unitId: '登高1号', capabilities: ['height', 'medical'] });
await run('registerUnit', { unitId: '登高2号', capabilities: ['height'] });
await run('registerUnit', { unitId: '登高备用', capabilities: ['height', 'medical'] });
await run('registerUnit', { unitId: '水罐1号', capabilities: ['water'] });

log('1', '同一栋楼两通独立来电（地址相同，仅生成待核线索，不自动合并）');
await run('intakeIncident', { operatorId: 'call-1', incidentId: 'INC-301', title: '演练楼甲301' });
await run('intakeIncident', { operatorId: 'call-1', incidentId: 'INC-302', title: '演练楼甲302' });
await run('receiveCall', { operatorId: 'call-1', incidentId: 'INC-301', callId: 'CALL-1', contact: '138-0001', description: '301 室有人员被困', address: '演练楼甲', room: '301' });
await run('receiveCall', { operatorId: 'call-1', incidentId: 'INC-302', callId: 'CALL-2', contact: '138-0002', description: '302 室呼救', address: '演练楼甲', room: '302' });
show('INC-302 待核线索', q.incidentView('INC-302').addressLeads.map(l => l.reason));

log('2', '建立被困人员联络、调派力量；能力不足的派车被阻止并说明缺口');
await run('openContactTask', { operatorId: 'call-1', callId: 'CALL-1', taskId: 'TASK-1', personLabel: '301 被困者', trappedCount: 1 });
await run('openContactTask', { operatorId: 'call-1', callId: 'CALL-2', taskId: 'TASK-2', personLabel: '302 被困者', trappedCount: 2 });
await run('proposeDispatch', { operatorId: 'disp-a', incidentId: 'INC-301', unitId: '登高1号', missionId: 'M-1', requiredCapabilities: ['height', 'medical'] });
await run('proposeDispatch', { operatorId: 'disp-a', incidentId: 'INC-302', unitId: '登高2号', missionId: 'M-2', requiredCapabilities: ['height'] });
await run('proposeDispatch', { operatorId: 'disp-a', incidentId: 'INC-301', unitId: '水罐1号', missionId: 'M-BAD', requiredCapabilities: ['height'] }, true);

log('3', '负责人确认合并；未完成联络与已派力量全部带入，车辆不空闲');
await run('mergeIncidents', { confirmedBy: 'lead-1', incidentIds: ['INC-301', 'INC-302'], basis: '核实为同一栋楼连通火灾' });
show('合并后警情联络', q.incidentView('INC-301').contactTasks.map(t => t.id));
show('合并后力量', q.incidentView('INC-301').missions.map(m => `${m.id}:${m.unitId}:${m.status}`));
await run('proposeDispatch', { operatorId: 'disp-b', incidentId: 'INC-301', unitId: '登高1号', missionId: 'M-DUP', requiredCapabilities: ['height'] }, true);

log('4', '指令发布与车端确认：版本指纹隔离，迟到旧版本确认不会冒充新版本');
const v1 = await run('publishInstruction', { operatorId: 'cmd-1', incidentId: 'INC-301', content: { area: '301', priority: '搜救' } });
await run('markDelivered', { operatorId: 'disp-a', missionId: 'M-1', externalEventId: 'EVT-DELIV-1' });
await run('confirmInstruction', { operatorId: 'disp-a', missionId: 'M-1', instructionVersion: v1.version, contentHash: v1.contentHash });
const v2 = await run('publishInstruction', { operatorId: 'cmd-1', incidentId: 'INC-301', content: { area: '302', priority: '人员联络优先' } });
show('v2 未确认力量', q.incidentView('INC-301').instructionThread.versions.find(x => x.version === 2).unconfirmedMissionIds);
await run('confirmInstruction', { operatorId: 'disp-a', missionId: 'M-1', instructionVersion: 2, contentHash: 'wrong-hash' }, true);
await run('confirmInstruction', { operatorId: 'disp-a', missionId: 'M-1', instructionVersion: 99 }, true);
await run('confirmInstruction', { operatorId: 'disp-a', missionId: 'M-1', instructionVersion: v2.version, contentHash: v2.contentHash });

log('5', '发现误合并，发起拆分：联络必须全归属，归属有争议的出动车辆保留责任人');
const review = await run('reviewSplit', { operatorId: 'lead-1', incidentId: 'INC-301', reason: '两户互不连通，系两起独立警情',
  groups: [
    { title: '301 组', taskIds: ['TASK-1'], callIds: ['CALL-1'], missionIds: ['M-1'] },
    { title: '302 组', taskIds: ['TASK-2'], callIds: ['CALL-2'], missionIds: [] },
  ] });
show('拆分预览中的争议车辆', review.preview.disputedMissions);
await run('confirmSplit', { confirmedBy: 'lead-1', incidentId: 'INC-301',
  groups: [
    { incidentId: 'INC-301-NEW1', title: '301 组', taskIds: ['TASK-1'], callIds: ['CALL-1'], missionIds: ['M-1'] },
    { incidentId: 'INC-301-NEW2', title: '302 组', taskIds: ['TASK-2'], callIds: ['CALL-2'], missionIds: [] },
  ] });
show('争议车辆责任未清空', { mission: q.unitView('登高2号').activeMission.missionId, owner: q.unitView('登高2号').activeMission.owner, dispute: q.unitView('登高2号').activeMission.ownershipDispute });
await run('resolveDispute', { operatorId: 'lead-1', missionId: 'M-2', incidentId: 'INC-301-NEW2', basis: '核实 M-2 属 302 警情' });

log('6', '故障替换：撤回未确认须显式区分接替/重复出动，能力缺口被阻止，原记录保留');
await run('markFault', { operatorId: 'disp-a', unitId: '登高1号', reason: '液压故障' });
await run('requestRecall', { operatorId: 'disp-a', missionId: 'M-1' });
await run('replaceUnit', { operatorId: 'disp-a', oldMissionId: 'M-1', newUnitId: '水罐1号', newMissionId: 'M-1-R1', mode: 'takeover', explicitMode: true }, true);
const replace = await run('replaceUnit', { operatorId: 'disp-a', oldMissionId: 'M-1', newUnitId: '登高备用', newMissionId: 'M-1-R2', mode: 'duplicate', explicitMode: true });
show('替换结果', { mode: replace.mode, 原车记录: q.incidentView('INC-301-NEW1').missions.find(m => m.id === 'M-1').status, 新车: replace.newMissionId });

log('7', '交班相遇：未明车辆与未完成联络逐项接手，未全部确认不能交班');
const handover = await run('openHandover', { fromOperatorId: 'disp-a', toOperatorId: 'disp-b', scope: '调度班次交接' });
show('交班清单项数', handover.items.length);
await run('completeHandover', { operatorId: 'disp-b', handoverId: handover.handoverId }, true);
for (const item of handover.items) {
  await run('acknowledgeHandoverItem', { operatorId: 'disp-b', handoverId: handover.handoverId, itemId: item.itemId });
}
await run('completeHandover', { operatorId: 'disp-b', handoverId: handover.handoverId });
show('接班后 M-1-R2 责任人', q.unitView('登高备用').activeMission.owner);

log('8', '现场结束不等于可再派/已安全；结案清单逐项处理后方可结案');
const targetIncident = 'INC-301-NEW2';
await run('endScene', { operatorId: 'cmd-1', incidentId: targetIncident, note: '明火扑灭，进入清点' });
// 现场结束不自动放车：M-2 需调度显式撤回并确认。
await run('requestRecall', { operatorId: 'disp-b', missionId: 'M-2' });
await run('confirmRecall', { operatorId: 'disp-b', missionId: 'M-2' });
show('结案清单', q.incidentView(targetIncident).closureChecklist.map(i => ({ key: i.key, owner: i.owner })));
await run('closeContactTask', { operatorId: 'call-1', taskId: 'TASK-2', outcome: 'confirmed-safe' });
const checklist = q.incidentView(targetIncident).closureChecklist;
for (const item of checklist) {
  await run('resolveClosureItem', { operatorId: 'lead-1', incidentId: targetIncident, itemId: item.key });
}
await run('closeIncident', { operatorId: 'lead-1', incidentId: targetIncident });
show('结案状态', q.incidentView(targetIncident).incident.status);

console.log(`\n✔ 全流程演练完成，事件日志：${path.join(dataDir, 'events.log')}（stateSeq=${app.state.seq}）`);
console.log('  重新运行本脚本即从同一日志接续；加 --reset 可从头重现。');
