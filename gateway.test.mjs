import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startGateway } from './src/gateway.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const raw = JSON.parse(await readFile(join(here, 'inputs', 'case.json'), 'utf8'));

const gw = await startGateway(raw, { port: 0, host: '127.0.0.1' });
test.after(() => new Promise(resolve => gw.server.close(resolve)));
const base = `http://127.0.0.1:${gw.port}`;

async function post(path, body) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

test('gateway health and analysis endpoints', async () => {
  const health = await (await fetch(base + '/health')).json();
  assert.equal(health.ok, true);
  assert.equal(health.chainValid, true);

  const analysis = await (await fetch(base + '/api/analysis')).json();
  assert.equal(analysis.format, 'water-drill-report/1');
  assert.equal(analysis.analysis.contract.jointCommitmentsFeasible, false);
  assert.equal(analysis.analysis.actualMixed.commonFraction.lo, '5/9');
  assert.ok(analysis.summary.findings.some(f => f.code === 'JOINT_COMMITMENTS_INFEASIBLE'));
});

test('gateway ingests a live event and flow-box report', async () => {
  const ev = await post('/api/events', ['recheck', 'B']);
  assert.equal(ev.status, 200);
  assert.equal(ev.json.accepted, true);
  assert.equal(ev.json.type, 'recheck');

  const rep = await post('/api/reports', {
    deviceId: 'fb-live-1', kind: 'outlet', poolId: 'main', orderId: 'B',
    route: 'right', cumulative: [7, 7], sample: { span: [5, 6] },
  });
  assert.equal(rep.status, 200);
  assert.equal(rep.json.deviceId, 'fb-live-1');

  const records = await (await fetch(base + '/api/records')).json();
  assert.equal(records.chainValid, true);
  assert.ok(records.records.some(r => r.kind === 'recheck'));
  assert.ok(records.deviceReports.some(r => r.deviceId === 'fb-live-1'));
});

test('gateway onboards a new pool and a new order', async () => {
  const pool = await post('/api/pools', {
    id: 'Z', sources: [{ id: 'red', amount: 3, purity: 1 }],
  });
  assert.equal(pool.status, 200);
  assert.equal(pool.json.poolId, 'Z');

  const order = await post('/api/orders', {
    id: 'Z1', poolId: 'Z', size: 3, minRed: '1',
  });
  assert.equal(order.status, 200);
  assert.equal(order.json.orderId, 'Z1');

  const analysis = await (await fetch(base + '/api/analysis')).json();
  assert.ok(analysis.scenario.pools.some(p => p.id === 'Z'));
  assert.ok(analysis.scenario.orders.some(o => o.id === 'Z1'));
});

test('gateway computes a plan and rejects bad bodies / routes', async () => {
  const plan = await post('/api/plan', { mode: 'contract', policy: 'acceptance-order' });
  assert.equal(plan.status, 200);
  assert.ok(plan.json.lots.some(l => l.orderId === 'A' && l.ratio === '2/3'));

  const bad = await fetch(base + '/api/events', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json',
  });
  assert.equal(bad.status, 400);

  const missing = await fetch(base + '/nope');
  assert.equal(missing.status, 404);
});
