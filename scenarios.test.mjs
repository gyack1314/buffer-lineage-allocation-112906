import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadScenarioFile, normalizeScenario, normalizeEvent } from './src/model.mjs';
import { ReceptionLedger } from './src/ledger.mjs';
import { analyzeFile } from './src/analyze.mjs';
import { runSimulation, SimulatedFlowBox } from './src/devices.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const scenarioDir = join(here, 'scenarios');

test('disconnect scenario: halved segment reserves the unattributed 3 units for order C', async () => {
  const raw = JSON.parse(await readFile(join(scenarioDir, 'disconnect.json'), 'utf8'));
  const sim = runSimulation(raw);
  assert.equal(sim.emissions.length, 5); // 2 inlets + 3 outlet ticks
  const reserve = sim.ledger.unattributed;
  assert.equal(reserve.length, 1);
  assert.equal(reserve[0].id, 'UNATTR-001');
  assert.equal(reserve[0].orderId, 'C');
  assert.equal(reserve[0].poolId, 'main');
  assert.equal(reserve[0].quantity, '3'); // expected 6 - reported 3 (factor 1/2)
  assert.equal(reserve[0].factor, '1/2');
  assert.ok(sim.ledger.verifyChain());

  const r = sim.report;
  const C = r.analysis.actualMixed.orders.find(o => o.orderId === 'C');
  const D = r.analysis.actualMixed.orders.find(o => o.orderId === 'D');
  assert.equal(C.reserveQuantity, '3');
  // Unresolved reserve composition widens the shared proven range.
  assert.deepEqual(r.analysis.actualMixed.commonFraction, { lo: '5/14', hi: '11/14' });
  assert.equal(C.verdict.status, 'achievable');
  assert.equal(D.verdict.status, 'achievable');
  // The reserve is never assigned to a source line in the plan.
  const planC = r.plans.current.lots.find(l => l.orderId === 'C');
  assert.equal(planC.reserveQuantity, '3');
  assert.equal(planC.attributedQuantity, '7');
  assert.equal(planC.assignments.reduce((s, a) => s + Number(a.amount), 0), 7);
  assert.equal(r.plans.current.totals.reserveQuantity, '3');
  assert.equal(r.plans.current.totals.accountedOut, '14');
});

test('SimulatedFlowBox applies the half-read factor to gap ticks', () => {
  const box = new SimulatedFlowBox({ deviceId: 'fb-x', kind: 'outlet', orderId: 'C', route: 'left' });
  const normal = box.tick({ at: 1, delta: 4, sampleSpan: [1, 2] });
  assert.deepEqual(normal.cumulative, ['4', '4']);
  const gap = box.tick({ at: 2, sampleSpan: [2, 3], gap: { segment: [2, 3], factor: '1/2', actualDelta: 6 } });
  assert.equal(gap.delta[0], '3'); // half of 6 reported
  assert.equal(gap.gap.reportedDelta, '3');
  assert.equal(gap.gap.expectedDelta, '6');
  assert.deepEqual(gap.cumulative, ['7', '7']); // counter sees reported readings only
});

test('new-pool scenario: rich dialect ingests two pools and three orders', async () => {
  const report = await analyzeFile(join(scenarioDir, 'new-pool.json'));
  assert.equal(report.scenario.pools.length, 2);
  assert.deepEqual(report.scenario.pools.map(p => p.id), ['main', 'Y']);
  assert.deepEqual(report.scenario.orders.map(o => o.id), ['E', 'F', 'G']);
  const G = report.plans.current.lots.find(l => l.orderId === 'G');
  assert.equal(G.poolIds[0], 'Y');
  assert.equal(G.ratio, '4/5');
  assert.equal(G.meetsCommitment, true);
  assert.deepEqual(G.assignments.map(a => [a.poolId, a.sourceId, a.amount]), [['Y', 'red', '4'], ['Y', 'clear', '1']]);
  // Pool Y conservation stays independent: its stock is fully used by G only.
  assert.ok(!report.plans.current.residuals.some(r => r.poolId === 'Y'));
  // E received 5 < size 6 -> dispute with evidence chain.
  const d = report.disputes.find(x => x.orderId === 'E' && x.kind === 'short-receipt');
  assert.ok(d);
  assert.equal(d.facts.shortfall, '1');
  assert.equal(report.chainValid, true);
  // F carries the "proven minimum / smaller share" acceptance policy.
  const F = report.scenario.orders.find(o => o.id === 'F');
  assert.equal(F.acceptPolicy, 'min-proven');
  assert.equal(F.acceptProvenMinimum, true);
});

test('ledger flags a receipt that arrives before acceptance', () => {
  const scenario = normalizeScenario({
    name: 'ordering',
    inlets: [{ id: 'red', amount: 1, purity: 1 }],
    orders: { Z: { size: 1, minRed: '1' } },
    events: [
      ['received', 'Z', 1],
      ['accept', 'Z'],
    ],
  });
  const ledger = new ReceptionLedger(scenario);
  ledger.applyAll();
  assert.ok(ledger.disputes.some(d => d.kind === 'receipt-without-accept'));
  assert.ok(ledger.disputes.some(d => d.kind === 'accept-after-receipt'));
  assert.ok(ledger.verifyChain());
});

test('reconcile is idempotent: repeated reconciliation does not duplicate disputes', () => {
  const scenario = normalizeScenario({
    name: 'idempotent',
    inlets: [{ id: 'red', amount: 6, purity: 1 }, { id: 'clear', amount: 4, purity: 0 }],
    orders: { A: { size: 6, minRed: '2/3' } },
    events: [['accept', 'A'], ['received', 'A', 5]],
  });
  const ledger = new ReceptionLedger(scenario);
  ledger.applyAll();
  ledger.reconcile();
  ledger.reconcile();
  const shorts = ledger.disputes.filter(d => d.kind === 'short-receipt' && d.orderId === 'A');
  assert.equal(shorts.length, 1);
});

test('normalizeEvent accepts object-form device and ingest events', () => {
  const ev = normalizeEvent({ type: 'flowbox', report: { deviceId: 'd1', kind: 'inlet', cumulative: [2, 2] } }, 0);
  assert.equal(ev.type, 'flowbox');
  assert.equal(ev.report.deviceId, 'd1');
  assert.equal(ev.report.cumulative.lo.toString(), '2');
  assert.throws(() => normalizeScenario(null), /JSON object/);
});
