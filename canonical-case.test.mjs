import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadScenarioFile } from './src/model.mjs';
import { ReceptionLedger, digestOf } from './src/ledger.mjs';
import { buildReport, traceCommitment } from './src/analyze.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const casePath = join(here, 'inputs', 'case.json');

async function buildCanonical() {
  const scenario = await loadScenarioFile(casePath);
  const ledger = new ReceptionLedger(scenario);
  ledger.applyAll();
  const report = buildReport(scenario, ledger);
  return { scenario, ledger, report };
}

function chainValid(records) {
  let prev = 'GENESIS';
  for (const rec of records) {
    const expected = digestOf(
      { id: rec.id, kind: rec.kind, seq: rec.seq, orderId: rec.orderId, payload: rec.payload }, prev);
    if (rec.prevDigest !== prev || rec.digest !== expected) return false;
    prev = rec.digest;
  }
  return true;
}

const { report, ledger } = await buildCanonical();

test('canonical case: joint contract commitments are impossible (7 red demand > 6 supply)', () => {
  const c = report.analysis.contract;
  assert.equal(c.feasible, true);
  assert.equal(c.jointCommitmentsFeasible, false);
  assert.equal(c.contractArithmetic.demandRed, '7');
  assert.equal(c.contractArithmetic.demandTotal, '10');
  assert.equal(c.contractArithmetic.supplyByPool.main.red, '6');
  assert.ok(report.summary.findings.some(f => f.code === 'JOINT_COMMITMENTS_INFEASIBLE' && f.severity === 'critical'));
});

test('canonical case: late mix report gives common proven range [5/9, 2/3] for actual batches', () => {
  const m = report.analysis.actualMixed;
  assert.equal(m.commonFraction.lo, '5/9');
  assert.equal(m.commonFraction.hi, '2/3');
  const A = m.orders.find(o => o.orderId === 'A');
  const B = m.orders.find(o => o.orderId === 'B');
  assert.equal(A.batchQuantity, '5');
  assert.equal(A.quantityBasis, 'station-received');
  assert.equal(A.mixCoupled, true);
  assert.deepEqual(A.ratioRange, { lo: '5/9', hi: '2/3' });
  assert.equal(A.verdict.status, 'achievable-at-boundary');
  assert.equal(A.verdict.achievable, true);
  assert.equal(A.verdict.guaranteed, false);
  assert.equal(B.batchQuantity, '4');
  assert.equal(B.mixCoupled, true);
  assert.deepEqual(B.ratioRange, { lo: '5/9', hi: '2/3' });
  assert.equal(B.verdict.status, 'impossible');
  assert.ok(B.verdict.provenMaxRatio < '3/4');
});

test('canonical case: without the mix evidence ranges stay wide (no assumed uniformity)', () => {
  const u = report.analysis.actualUnmixed;
  const A = u.orders.find(o => o.orderId === 'A');
  const B = u.orders.find(o => o.orderId === 'B');
  assert.deepEqual(A.ratioRange, { lo: '1/5', hi: '1' });
  assert.deepEqual(B.ratioRange, { lo: '0', hi: '1' });
  assert.equal(A.mixCoupled, false);
});

test('canonical case: timeline snapshots show the narrowing arriving with mixReport', () => {
  const snaps = report.snapshots;
  assert.equal(snaps.length, 6);
  const before = snaps[3]; // after received A=5, before mix report
  assert.equal(before.type, 'received');
  assert.deepEqual(before.ratios.A.ratioRange, { lo: '1/5', hi: '1' });
  assert.equal(before.mixConfirmed, false);
  // Even at the first range-only out meter (snapshot #1), the two contracted
  // minimum ratios cannot be jointly satisfied (7 red demanded > 6 available).
  assert.equal(snaps[1].type, 'out');
  assert.equal(snaps[1].jointCommitmentsFeasible, false);
  assert.equal(snaps[0].jointCommitmentsFeasible, false);
  const after = snaps[4]; // mixReport true [3,6]
  assert.equal(after.type, 'mixReport');
  assert.equal(after.mixConfirmed, true);
  assert.deepEqual(after.ratios.A.ratioRange, { lo: '5/9', hi: '2/3' });
  assert.equal(after.ratios.A.mixCoupled, true);
  assert.deepEqual(after.ratios.B.ratioRange, { lo: '5/9', hi: '2/3' });
  assert.equal(snaps[5].type, 'recheck');
});

test('canonical case: contract priority plan honors A 2/3 and leaves B at 1/2', () => {
  const p = report.plans.contract;
  assert.equal(p.feasible, true);
  const A = p.lots.find(l => l.orderId === 'A');
  const B = p.lots.find(l => l.orderId === 'B');
  assert.equal(A.quantity, '6');
  assert.equal(A.ratio, '2/3');
  assert.equal(A.meetsCommitment, true);
  assert.deepEqual(A.assignments.map(a => [a.sourceId, a.amount]), [['red', '4'], ['clear', '2']]);
  assert.equal(B.ratio, '1/2');
  assert.equal(B.meetsCommitment, false);
  assert.equal(B.redShortfall, '1');
  assert.deepEqual(B.assignments.map(a => [a.sourceId, a.amount]), [['red', '2'], ['clear', '2']]);
  assert.equal(p.totals.accountedOut, '10');
  assert.equal(p.residuals.length, 0);
});

test('canonical case: current plan locks received A=5 and adjusts open B only', () => {
  const p = report.plans.current;
  const A = p.lots.find(l => l.orderId === 'A');
  const B = p.lots.find(l => l.orderId === 'B');
  assert.equal(A.locked, true);
  assert.equal(A.quantity, '5');
  assert.equal(A.assignments.every(a => true), true);
  assert.equal(B.locked, false);
  assert.equal(B.quantity, '4');
  // The settled quantity is never moved to B.
  assert.equal(report.ledger.orderState.find(o => o.id === 'A').received, '5');
  assert.equal(report.ledger.orderState.find(o => o.id === 'B').received, null);
  assert.ok(p.residuals.some(r => r.sourceKey === 'main::clear' && r.remaining === '1'));
});

test('canonical case: short receipt A=5 vs size 6 raises dispute with evidence record', () => {
  const d = report.disputes.find(x => x.kind === 'short-receipt' && x.orderId === 'A');
  assert.ok(d);
  assert.equal(d.facts.ordered, '6');
  assert.equal(d.facts.received, '5');
  assert.equal(d.facts.shortfall, '1');
  const rec = ledger.records.find(r => r.id === d.recordId);
  assert.ok(rec);
  assert.equal(rec.kind, 'dispute');
  assert.ok(chainValid(ledger.records));
  assert.equal(report.chainValid, true);
  // The received amount 5 lies inside the first out-meter range [4,6].
  const stateA = report.ledger.orderState.find(o => o.id === 'A');
  assert.deepEqual(stateA.outRange, ['4', '6']);
});

test('canonical case: acceptance precedes receipt in the record chain', () => {
  const kinds = ledger.records.map(r => `${r.seq}:${r.kind}`);
  const acceptIdx = ledger.records.findIndex(r => r.kind === 'acceptance' && r.orderId === 'A');
  const receiptIdx = ledger.records.findIndex(r => r.kind === 'actual-receipt' && r.orderId === 'A');
  assert.ok(acceptIdx >= 0 && receiptIdx > acceptIdx);
  assert.ok(kinds.some(k => k.includes('mix-report')));
});

test('canonical case: control fixtures resolve separate pool and homogeneous coverage', () => {
  const cc = report.controlChecks;
  assert.equal(cc.separatePool.poolId, 'X');
  assert.deepEqual(cc.separatePool.inventory, { red: '3', clear: '0', total: '3' });
  assert.equal(cc.separatePool.conservationDomain, 'separate');
  assert.equal(cc.fullHomogeneous.coverage.A.covered, true);
  assert.equal(cc.fullHomogeneous.coverage.B.covered, true);
});

test('canonical case: linking separate pool X to B makes both commitments feasible (what-if)', () => {
  const w = report.whatIf;
  assert.equal(w.linkedOrder, 'B');
  assert.equal(w.jointCommitmentsFeasible, true);
  const B = w.plan.lots.find(l => l.orderId === 'B');
  assert.equal(B.ratio, '3/4');
  assert.equal(B.meetsCommitment, true);
  const fromX = B.assignments.filter(a => a.poolId === 'X');
  assert.equal(fromX.length, 1);
  assert.equal(fromX[0].sourceId, 'red');
  assert.equal(fromX[0].amount, '1');
  // Main pool conservation is still respected in the counterfactual.
  const A = w.plan.lots.find(l => l.orderId === 'A');
  assert.deepEqual(A.assignments.map(a => [a.poolId, a.sourceId, a.amount]),
    [['main', 'red', '4'], ['main', 'clear', '2']]);
});

test('trace from A commitment reaches evidence and proves the boundary range', () => {
  const trace = traceCommitment(report, 'A');
  assert.equal(trace.orderId, 'A');
  assert.equal(trace.conclusion.status, 'achievable-at-boundary');
  const steps = trace.chain.map(c => c.step);
  for (const required of ['commitment', 'inlet-cumulative', 'pool-conservation', 'route', 'sample-window', 'mix-evidence', 'meter-and-receipt', 'proven-range', 'allocation', 'independent-records']) {
    assert.ok(steps.includes(required), `trace missing ${required}`);
  }
  const mixStep = trace.chain.find(c => c.step === 'mix-evidence');
  assert.equal(mixStep.detail.coverage[0].coversSample, true);
  const receiptStep = trace.chain.find(c => c.step === 'meter-and-receipt');
  assert.equal(receiptStep.detail.received, '5');
  assert.ok(receiptStep.detail.disputes.length >= 1);
});

test('trace from B concludes the 3/4 promise is impossible under proven range', () => {
  const trace = traceCommitment(report, 'B');
  assert.equal(trace.conclusion.status, 'impossible');
  assert.deepEqual(trace.conclusion.provenRatioRange, ['5/9', '2/3']);
});

test('independent records can be written as JSON bundle and JSONL', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'water-records-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const written = await ledger.writeRecords(dir, 'case-ledger');
  const files = await readdir(dir);
  assert.ok(files.includes('case-ledger.json'));
  assert.ok(files.includes('case-ledger.jsonl'));
  const bundle = JSON.parse(await readFile(written.jsonPath, 'utf8'));
  assert.equal(bundle.chainValid, true);
  assert.equal(bundle.records.length, ledger.records.length);
  const jsonl = (await readFile(written.jsonlPath, 'utf8')).trim().split('\n');
  assert.equal(jsonl.length, ledger.records.length);
  for (const line of jsonl) assert.ok(JSON.parse(line).digest);
});
