import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Application } from '../src/app.mjs';

async function newApp() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'drill-conc-'));
  return { app: await new Application(dir).load(), dir };
}

async function seed(app) {
  await app.execute('registerOperator', { operatorId: 'lead-1', name: 'L', role: 'lead' });
  await app.execute('registerOperator', { operatorId: 'd1', name: 'D1', role: 'dispatch' });
  await app.execute('registerOperator', { operatorId: 'd2', name: 'D2', role: 'dispatch' });
  await app.execute('registerOperator', { operatorId: 'call-1', name: 'C', role: 'call' });
  await app.execute('registerUnit', { unitId: 'u1', capabilities: ['height'] });
  await app.execute('registerUnit', { unitId: 'u2', capabilities: ['height'] });
  await app.execute('intakeIncident', { operatorId: 'lead-1', incidentId: 'i', title: 't' });
}

test('并发派同一辆车：恰好一个有效任务，另一个收到 UNIT_NOT_AVAILABLE', async () => {
  const { app, dir } = await newApp();
  try {
    await seed(app);
    const outcomes = await Promise.allSettled([
      app.execute('proposeDispatch', { operatorId: 'd1', incidentId: 'i', unitId: 'u1', missionId: 'm1', requiredCapabilities: ['height'] }),
      app.execute('proposeDispatch', { operatorId: 'd2', incidentId: 'i', unitId: 'u1', missionId: 'm2', requiredCapabilities: ['height'] }),
      app.execute('proposeDispatch', { operatorId: 'd1', incidentId: 'i', unitId: 'u1', missionId: 'm3', requiredCapabilities: ['height'] }),
    ]);
    const fulfilled = outcomes.filter(o => o.status === 'fulfilled');
    const rejected = outcomes.filter(o => o.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 2);
    assert.ok(rejected.every(o => o.reason.code === 'UNIT_NOT_AVAILABLE'));
    // 不同车辆互不影响
    const other = await app.execute('proposeDispatch', { operatorId: 'd1', incidentId: 'i', unitId: 'u2', missionId: 'm4', requiredCapabilities: ['height'] });
    assert.equal(other.result.missionId, 'm4');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('commandId 同号异内容冲突，同号同内容幂等', async () => {
  const { app, dir } = await newApp();
  try {
    await seed(app);
    const body = { commandId: 'c-1', operatorId: 'd1', incidentId: 'i', unitId: 'u1', missionId: 'm9', requiredCapabilities: ['height'] };
    const first = await app.execute('proposeDispatch', body);
    const second = await app.execute('proposeDispatch', body);
    assert.equal(second.idempotent, true);
    assert.equal(first.result.missionId, second.result.missionId);
    await assert.rejects(
      app.execute('proposeDispatch', { ...body, missionId: 'm10' }),
      e => e.code === 'COMMAND_CONFLICT');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('拆分后新警情线程为空：旧版本迟到确认被拒，重新发布后才能确认', async () => {
  const { app, dir } = await newApp();
  try {
    await seed(app);
    await app.execute('registerOperator', { operatorId: 'cmd-1', name: 'CMD', role: 'command' });
    await app.execute('receiveCall', { operatorId: 'call-1', incidentId: 'i', callId: 'c1', contact: 'p', description: 'd', address: '楼' });
    await app.execute('intakeIncident', { operatorId: 'lead-1', incidentId: 'i2', title: 't2' });
    await app.execute('receiveCall', { operatorId: 'call-1', incidentId: 'i2', callId: 'c2', contact: 'p2', description: 'd2', address: '楼' });
    await app.execute('mergeIncidents', { confirmedBy: 'lead-1', incidentIds: ['i', 'i2'] });
    await app.execute('openContactTask', { operatorId: 'call-1', callId: 'c1', taskId: 't1', personLabel: '被困者' });
    await app.execute('openContactTask', { operatorId: 'call-1', callId: 'c2', taskId: 't2', personLabel: '被困者2' });
    await app.execute('proposeDispatch', { operatorId: 'd1', incidentId: 'i', unitId: 'u1', missionId: 'm1', requiredCapabilities: ['height'] });
    const v1 = await app.execute('publishInstruction', { operatorId: 'cmd-1', incidentId: 'i', content: { area: 'A' } });
    await app.execute('confirmInstruction', { operatorId: 'd1', missionId: 'm1', instructionVersion: v1.result.version, contentHash: v1.result.contentHash });
    await app.execute('reviewSplit', { operatorId: 'lead-1', incidentId: 'i', reason: '误合并',
      groups: [
        { title: 'g1', taskIds: ['t1'], callIds: ['c1'], missionIds: ['m1'] },
        { title: 'g2', taskIds: ['t2'], callIds: ['c2'], missionIds: [] },
      ] });
    const split = await app.execute('confirmSplit', { confirmedBy: 'lead-1', incidentId: 'i',
      groups: [
        { incidentId: 'i-new', title: 'g1', taskIds: ['t1'], callIds: ['c1'], missionIds: ['m1'] },
        { incidentId: 'i-new2', title: 'g2', taskIds: ['t2'], callIds: ['c2'], missionIds: [] },
      ] });
    const newId = split.result.newIncidents[0];
    // 旧版本号在新线程里不存在 → 拒绝
    await assert.rejects(
      app.execute('confirmInstruction', { operatorId: 'd1', missionId: 'm1', instructionVersion: 1 }),
      e => e.code === 'VERSION_UNKNOWN');
    const nv1 = await app.execute('publishInstruction', { operatorId: 'cmd-1', incidentId: newId, content: { area: 'B' } });
    assert.equal(nv1.result.version, 1, '新警情指令版本从 v1 重新起算');
    const ok = await app.execute('confirmInstruction', { operatorId: 'd1', missionId: 'm1', instructionVersion: 1, contentHash: nv1.result.contentHash });
    assert.equal(ok.result.confirmed, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
