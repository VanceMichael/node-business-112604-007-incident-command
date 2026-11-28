import http from 'node:http';
import { Application, Queries } from './app.mjs';
import { DomainError } from './errors.mjs';

// 路由表：[method, pattern, handler]；pattern 段以 : 开头为路径参数。
const json = (res, code, body) => {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
};

export function createServer(app, { authToken = 'local-synthetic-drill' } = {}) {
  const queries = new Queries(app);
  const routes = [];
  const route = (method, pattern, handler) => routes.push({ method, pattern: pattern.split('/').filter(Boolean), handler });

  // ---------------- 办理类接口（POST，命令走事件溯源） ----------------
  route('POST', '/api/operators', (req, body) => app.execute('registerOperator', withActor(body, req)));
  route('POST', '/api/operators/:operatorId/deactivate', (req, body, p) =>
    app.execute('deactivateOperator', { ...body, operatorId: p.operatorId }));
  route('POST', '/api/units', (req, body) => app.execute('registerUnit', body));
  route('POST', '/api/incidents', (req, body) => app.execute('intakeIncident', withActor(body, req)));
  route('POST', '/api/calls', (req, body) => app.execute('receiveCall', withActor(body, req)));
  route('POST', '/api/calls/:callId/updates', (req, body, p) =>
    app.execute('updateCall', withActor({ ...body, callId: p.callId }, req)));
  route('POST', '/api/contact-tasks', (req, body) => app.execute('openContactTask', withActor(body, req)));
  route('POST', '/api/contact-tasks/:taskId/updates', (req, body, p) =>
    app.execute('updateContactTask', withActor({ ...body, taskId: p.taskId }, req)));
  route('POST', '/api/contact-tasks/:taskId/close', (req, body, p) =>
    app.execute('closeContactTask', withActor({ ...body, taskId: p.taskId }, req)));

  route('POST', '/api/incidents/merge', (req, body) => app.execute('mergeIncidents', withActor(body, req, 'confirmedBy')));
  route('POST', '/api/incidents/:incidentId/split-review', (req, body, p) =>
    app.execute('reviewSplit', withActor({ ...body, incidentId: p.incidentId }, req)));
  route('POST', '/api/incidents/:incidentId/split-confirm', (req, body, p) =>
    app.execute('confirmSplit', withActor({ ...body, incidentId: p.incidentId }, req, 'confirmedBy')));
  route('POST', '/api/disputes/:missionId/resolve', (req, body, p) =>
    app.execute('resolveDispute', withActor({ ...body, missionId: p.missionId }, req)));

  route('POST', '/api/dispatches', (req, body) => app.execute('proposeDispatch', withActor(body, req)));
  route('POST', '/api/dispatches/:missionId/delivered', (req, body, p) =>
    app.execute('markDelivered', withActor({ ...body, missionId: p.missionId }, req)));
  route('POST', '/api/dispatches/:missionId/stages', (req, body, p) =>
    app.execute('reportStage', withActor({ ...body, missionId: p.missionId }, req)));
  route('POST', '/api/dispatches/:missionId/recall', (req, body, p) =>
    app.execute('requestRecall', withActor({ ...body, missionId: p.missionId }, req)));
  route('POST', '/api/dispatches/:missionId/recall-confirm', (req, body, p) =>
    app.execute('confirmRecall', withActor({ ...body, missionId: p.missionId }, req)));
  route('POST', '/api/dispatches/:missionId/replace', (req, body, p) =>
    app.execute('replaceUnit', withActor({ ...body, oldMissionId: p.missionId }, req)));

  route('POST', '/api/units/:unitId/fault', (req, body, p) =>
    app.execute('markFault', withActor({ ...body, unitId: p.unitId }, req)));
  route('POST', '/api/units/:unitId/repair', (req, body, p) =>
    app.execute('repairUnit', withActor({ ...body, unitId: p.unitId }, req)));

  route('POST', '/api/incidents/:incidentId/instructions', (req, body, p) =>
    app.execute('publishInstruction', withActor({ ...body, incidentId: p.incidentId }, req)));
  route('POST', '/api/dispatches/:missionId/instruction-confirmations', (req, body, p) =>
    app.execute('confirmInstruction', withActor({ ...body, missionId: p.missionId }, req)));

  route('POST', '/api/handovers', (req, body) => app.execute('openHandover', withActor(body, req, 'fromOperatorId')));
  route('POST', '/api/handovers/:handoverId/acknowledgements', (req, body, p) =>
    app.execute('acknowledgeHandoverItem', withActor({ ...body, handoverId: p.handoverId }, req)));
  route('POST', '/api/handovers/:handoverId/complete', (req, body, p) =>
    app.execute('completeHandover', withActor({ ...body, handoverId: p.handoverId }, req)));

  route('POST', '/api/incidents/:incidentId/scene-end', (req, body, p) =>
    app.execute('endScene', withActor({ ...body, incidentId: p.incidentId }, req)));
  route('POST', '/api/incidents/:incidentId/scene-items', (req, body, p) =>
    app.execute('addSceneItem', withActor({ ...body, incidentId: p.incidentId }, req)));
  route('POST', '/api/incidents/:incidentId/closure-items/resolve', (req, body, p) =>
    app.execute('resolveClosureItem', withActor({ ...body, incidentId: p.incidentId }, req)));
  route('POST', '/api/incidents/:incidentId/close', (req, body, p) =>
    app.execute('closeIncident', withActor({ ...body, incidentId: p.incidentId }, req)));

  // ---------------- 查询类接口（GET，只读当前事实） ----------------
  route('GET', '/api/incidents', () => ({ incidents: queries.listIncidents() }));
  route('GET', '/api/incidents/:incidentId', (req, body, p) => queries.incidentView(p.incidentId));
  route('GET', '/api/units', () => ({ units: queries.listUnits() }));
  route('GET', '/api/units/:unitId', (req, body, p) => queries.unitView(p.unitId));
  route('GET', '/api/handovers/:handoverId', (req, body, p) => queries.handoverView(p.handoverId));
  route('GET', '/api/events', async req => ({ events: await queries.listEvents({ limit: req.urlObj.searchParams.get('limit') || 200 }) }));

  const server = http.createServer(async (req, res) => {
    try {
      if (req.url.split('?')[0] === '/health') return json(res, 200, { ok: true, service: 'incident-collaboration', stateSeq: app.state.seq });
      // 合成演练的简易身份头：隔离用途，不是生产鉴权。
      if (req.headers['x-drill-key'] !== authToken) {
        return json(res, 401, { error: '缺少或错误的演练标识头 x-drill-key' });
      }
      const urlObj = new URL(req.url, 'http://localhost');
      req.urlObj = urlObj;
      const segments = urlObj.pathname.split('/').filter(Boolean).map(decodeURIComponent);
      const match = matchRoute(routes, req.method, segments);
      if (!match) return json(res, 404, { error: '路径不存在' });
      const body = req.method === 'POST' ? await readBody(req) : {};
      const result = await match.route.handler(req, body, match.params);
      return json(res, 200, result);
    } catch (error) {
      if (error instanceof SyntaxError) return json(res, 400, { error: 'JSON 格式无效' });
      if (error instanceof DomainError) {
        return json(res, error.status, { error: error.message, code: error.code, ...(error.details ? { details: error.details } : {}) });
      }
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '服务内部错误' }));
      console.error(error);
    }
  });
  return server;
}

function withActor(body, req, field = 'operatorId') {
  const actor = req.headers['x-operator-id'];
  if (actor && body[field] === undefined) return { ...body, [field]: actor };
  return body;
}

function matchRoute(routes, method, segments) {
  for (const r of routes) {
    if (r.method !== method || r.pattern.length !== segments.length) continue;
    const params = {};
    let ok = true;
    r.pattern.forEach((seg, i) => {
      if (seg.startsWith(':')) params[seg.slice(1)] = segments[i];
      else if (seg !== segments[i]) ok = false;
    });
    if (ok) return { route: r, params };
  }
  return null;
}

async function readBody(req) {
  let data = '';
  for await (const chunk of req) {
    data += chunk;
    if (data.length > 2 * 1024 * 1024) throw new DomainError('PAYLOAD_TOO_LARGE', '请求体过大', 413);
  }
  return data ? JSON.parse(data) : {};
}
