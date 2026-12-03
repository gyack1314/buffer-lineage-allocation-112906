// Zero-dependency HTTP device-access / reception gateway (设备接入与接收).
//
//   GET  /health          -> liveness
//   GET  /api/analysis    -> current full analysis report (JSON)
//   GET  /api/records     -> append-only independent ledger records + chain
//   POST /api/events      -> ingest one timeline event (case DSL array or object)
//   POST /api/reports     -> ingest one flow-box telemetry report
//   POST /api/pools       -> onboard a new pool
//   POST /api/orders      -> onboard a new order
//   POST /api/plan        -> {mode, policy, overrides} -> allocation plan
//
// The gateway keeps one live ReceptionLedger over one normalized scenario;
// every ingestion is recorded in the hash-chained independent record log.

import http from 'node:http';
import { normalizeScenario, normalizeEvent } from './model.mjs';
import { ReceptionLedger } from './ledger.mjs';
import { buildReport } from './analyze.mjs';
import { greedyPlan } from './allocate.mjs';

function sendJSON(res, status, body) {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf-8');
      if (!text.trim()) return resolve({});
      try { resolve(JSON.parse(text)); } catch (error) { reject(new Error('invalid JSON: ' + error.message)); }
    });
    req.on('error', reject);
  });
}

export function createGateway(initialRaw, options = {}) {
  const scenario = normalizeScenario(initialRaw, { sourceFile: options.sourceFile ?? null });
  const ledger = new ReceptionLedger(scenario);
  ledger.applyEvents(scenario.events);
  let eventSeq = scenario.events.length;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    try {
      if (req.method === 'GET' && path === '/health') {
        return sendJSON(res, 200, { ok: true, service: 'water-drill-gateway', chainValid: ledger.verifyChain() });
      }

      if (req.method === 'GET' && path === '/api/analysis') {
        return sendJSON(res, 200, buildReport(scenario, ledger));
      }

      if (req.method === 'GET' && path === '/api/records') {
        return sendJSON(res, 200, ledger.toJSON());
      }

      if (req.method === 'POST' && path === '/api/events') {
        const body = await readBody(req);
        const ev = normalizeEvent(Array.isArray(body) ? body : (body.event ?? body), eventSeq++);
        const result = ledger.applyEvent(ev);
        ledger.reconcile();
        return sendJSON(res, 200, { accepted: true, seq: ev.seq, type: ev.type, record: result ? { id: result.id ?? null, kind: result.kind ?? ev.type } : null, chainValid: ledger.verifyChain() });
      }

      if (req.method === 'POST' && path === '/api/reports') {
        const body = await readBody(req);
        const report = body.report ?? body;
        const ev = normalizeEvent({ type: 'flowbox', report }, eventSeq++);
        ledger.applyEvent(ev);
        ledger.reconcile();
        return sendJSON(res, 200, { accepted: true, deviceId: report.deviceId ?? null, seq: ev.seq, chainValid: ledger.verifyChain() });
      }

      if (req.method === 'POST' && path === '/api/pools') {
        const body = await readBody(req);
        const pool = body.pool ?? body;
        const ev = normalizeEvent({ type: 'addPool', pool }, eventSeq++);
        ledger.applyEvent(ev);
        return sendJSON(res, 200, { accepted: true, poolId: pool.id, chainValid: ledger.verifyChain() });
      }

      if (req.method === 'POST' && path === '/api/orders') {
        const body = await readBody(req);
        const order = body.order ?? body;
        const ev = normalizeEvent({ type: 'addOrder', order }, eventSeq++);
        ledger.applyEvent(ev);
        return sendJSON(res, 200, { accepted: true, orderId: order.id, chainValid: ledger.verifyChain() });
      }

      if (req.method === 'POST' && path === '/api/plan') {
        const body = await readBody(req);
        const plan = greedyPlan(scenario, ledger, {
          mode: body.mode ?? 'actual',
          policy: body.policy ?? 'acceptance-order',
          overrides: body.overrides ?? {},
        });
        return sendJSON(res, 200, plan);
      }

      if (req.method === 'GET' && path === '/') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end('water-drill device gateway: GET /health, /api/analysis, /api/records; POST /api/events, /api/reports, /api/pools, /api/orders, /api/plan\n');
      }

      return sendJSON(res, 404, { error: `unknown route ${req.method} ${path}` });
    } catch (error) {
      return sendJSON(res, 400, { error: error.message });
    }
  });

  return { server, scenario, ledger };
}

export function startGateway(raw, { port = 8787, host = '127.0.0.1', sourceFile = null } = {}) {
  const gateway = createGateway(raw, { sourceFile });
  return new Promise((resolve, reject) => {
    gateway.server.on('error', reject);
    gateway.server.listen(port, host, () => {
      const address = gateway.server.address();
      resolve({ ...gateway, port: typeof address === 'object' && address ? address.port : port });
    });
  });
}
