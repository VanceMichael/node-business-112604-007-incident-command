import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { once } from 'node:events';

async function start(dataDir, port = '0') {
  const child = spawn(process.execPath, ['src/server.mjs'], {
    env: { ...process.env, DRILL_DATA_DIR: dataDir, DRILL_PORT: port, DRILL_HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines = readline.createInterface({ input: child.stdout });
  const failed = new Promise((_, reject) => child.once('exit', code => reject(new Error('服务提前退出：' + code))));
  const line = await Promise.race([once(lines, 'line').then(([v]) => v), failed]);
  const base = 'http://127.0.0.1:' + JSON.parse(line).port;
  return {
    base,
    stop: async () => { const ended = once(child, 'exit'); child.kill('SIGTERM'); await ended; lines.close(); },
  };
}

const H = { 'content-type': 'application/json', 'x-drill-key': 'local-synthetic-drill' };
const call = (base, method, route, body, headers = H) =>
  fetch(base + route, { method, headers, body: body ? JSON.stringify(body) : undefined }).then(async r => ({ status: r.status, body: await r.json() }));

test('HTTP 端到端：鉴权、并发派车只有一个有效、查询视图可用', { timeout: 20000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'drill-http-'));
  const server = await start(path.join(dir, 'state'));
  try {
    assert.equal((await fetch(server.base + '/health')).status, 200);
    assert.equal((await call(server.base, 'GET', '/api/incidents', null, { 'x-drill-key': 'wrong' })).status, 401);

    await call(server.base, 'POST', '/api/operators', { operatorId: 'lead-1', name: '负责人', role: 'lead' });
    await call(server.base, 'POST', '/api/operators', { operatorId: 'disp-1', name: '调度甲', role: 'dispatch' });
    await call(server.base, 'POST', '/api/operators', { operatorId: 'disp-2', name: '调度乙', role: 'dispatch' });
    await call(server.base, 'POST', '/api/operators', { operatorId: 'cmd-1', name: '指挥', role: 'command' });
    await call(server.base, 'POST', '/api/units', { unitId: 'u1', capabilities: ['height'] });
    await call(server.base, 'POST', '/api/incidents', { operatorId: 'lead-1', incidentId: 'i1', title: '楼' });

    // 两名调度同时派同一辆车：恰好一个 200，一个 409。
    const results = await Promise.all([
      call(server.base, 'POST', '/api/dispatches', { operatorId: 'disp-1', incidentId: 'i1', unitId: 'u1', missionId: 'm1', requiredCapabilities: ['height'] }),
      call(server.base, 'POST', '/api/dispatches', { operatorId: 'disp-2', incidentId: 'i1', unitId: 'u1', missionId: 'm2', requiredCapabilities: ['height'] }),
    ]);
    const statuses = results.map(r => r.status);
    assert.equal(statuses.filter(s => s === 200).length, 1, '只有一个派车有效');
    assert.equal(statuses.filter(s => s === 409).length, 1, '另一个必须冲突');
    const conflict = results.find(r => r.status === 409);
    assert.equal(conflict.body.code, 'UNIT_NOT_AVAILABLE');

    // 送达后车辆待查明
    const delivered = results.find(r => r.status === 200).body.result.missionId;
    const d = await call(server.base, 'POST', `/api/dispatches/${delivered}/delivered`, { operatorId: 'disp-1', externalEventId: 'e1' });
    assert.equal(d.status, 200);
    const unit = await call(server.base, 'GET', '/api/units/u1');
    assert.equal(unit.body.status.status, 'unverified');

    // 按警情查询能看到待确认与负责人
    const view = await call(server.base, 'GET', '/api/incidents/i1');
    assert.equal(view.status, 200);
    assert.ok(view.body.pending.some(p => p.kind === 'unit-attention'));
  } finally {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('重启后从事件日志接续，未完成事实不丢', { timeout: 20000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'drill-restart-'));
  const statePath = path.join(dir, 'state');
  let server = await start(statePath);
  try {
    await call(server.base, 'POST', '/api/operators', { operatorId: 'lead-1', name: '负责人', role: 'lead' });
    await call(server.base, 'POST', '/api/operators', { operatorId: 'call-1', name: '接警', role: 'call' });
    await call(server.base, 'POST', '/api/units', { unitId: 'u1', capabilities: ['height'] });
    await call(server.base, 'POST', '/api/incidents', { operatorId: 'lead-1', incidentId: 'i9', title: '续' });
    await call(server.base, 'POST', '/api/calls', { operatorId: 'call-1', incidentId: 'i9', callId: 'c9', contact: '110', description: '有人', address: '楼' });
    await server.stop();
    server = await start(statePath);
    const incidents = await call(server.base, 'GET', '/api/incidents');
    assert.ok(incidents.body.incidents.some(i => i.id === 'i9'));
    const view = await call(server.base, 'GET', '/api/incidents/i9');
    assert.equal(view.body.calls[0].contact, '110');
    assert.ok((await readFile(path.join(statePath, 'events.log'), 'utf8')).trim().length > 0);
  } finally {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
