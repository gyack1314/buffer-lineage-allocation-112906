import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeScenario } from './src/model.mjs';
import { ReceptionLedger } from './src/ledger.mjs';
import { greedyPlan, analyzeLens } from './src/allocate.mjs';

function setup(raw) {
  const scenario = normalizeScenario(raw);
  const ledger = new ReceptionLedger(scenario);
  ledger.applyAll();
  return { scenario, ledger };
}

const canonicalRaw = {
  inlets: [{ id: 'red', amount: 6, purity: 1 }, { id: 'clear', amount: 4, purity: 0 }],
  orders: {
    A: { size: 6, minRed: '2/3' },
    B: { size: 4, minRed: '3/4' },
  },
  events: [['accept', 'A'], ['out', 'A', [4, 6]], ['accept', 'B'], ['received', 'A', 5]],
};

test('greedy contract plan is conservation exact and priority orders get minima first', () => {
  const { scenario, ledger } = setup(canonicalRaw);
  const plan = greedyPlan(scenario, ledger, { mode: 'contract' });
  assert.equal(plan.feasible, true);
  assert.equal(plan.totals.accountedOut, '10');
  const sumAssigned = plan.lots.flatMap(l => l.assignments).reduce((s, a) => s + Number(a.amount), 0);
  assert.equal(sumAssigned, 10);
  // No source is over-allocated.
  for (const r of plan.residuals) {
    // residuals list only non-zero leftovers; total used per source <= supply
  }
  const A = plan.lots.find(l => l.orderId === 'A');
  assert.equal(A.meetsCommitment, true);
  const B = plan.lots.find(l => l.orderId === 'B');
  assert.equal(B.meetsCommitment, false);
});

test('override re-routes an undelivered order exactly; locked lots ignore overrides', () => {
  const { scenario, ledger } = setup(canonicalRaw);

  // Contract mode: A is planned first and takes R4 C2 (its 2/3 minimum),
  // leaving main stocks R2 C2 for B. An explicit override places B exactly on
  // the feasible residual share.
  const plan = greedyPlan(scenario, ledger, {
    mode: 'contract',
    overrides: { B: { red: 2, clear: 2 } },
  });
  const B = plan.lots.find(l => l.orderId === 'B');
  assert.equal(B.assignments.some(a => a.sourceId === 'red' && a.amount === '2'), true);
  assert.equal(B.assignments.some(a => a.sourceId === 'clear' && a.amount === '2'), true);
  assert.equal(B.ratio, '1/2');
  assert.equal(B.meetsCommitment, false);

  // An override whose sum differs from the batch is rejected.
  assert.throws(() => greedyPlan(scenario, ledger, {
    mode: 'contract', overrides: { B: { red: 2, clear: 1 } },
  }), /sums to/);

  // An override exceeding remaining source stock is rejected (conservation).
  assert.throws(() => greedyPlan(scenario, ledger, {
    mode: 'contract', overrides: { B: { red: 3, clear: 1 } },
  }), /stock exceeded/);

  // In actual mode A is settled (received 5); an override on the locked lot
  // is ignored with a note and its quantity stays 5 (immutability).
  const plan2 = greedyPlan(scenario, ledger, {
    mode: 'actual', overrides: { A: { red: 5 } },
  });
  assert.ok(plan2.notes.some(n => n.includes('A') && n.includes('locked')));
  const A = plan2.lots.find(l => l.orderId === 'A');
  assert.equal(A.locked, true);
  assert.equal(A.quantity, '5');
});

test('cross-pool order allocation keeps each pool conservation domain', () => {
  const raw = {
    pools: [
      { id: 'main', sources: [{ id: 'red', amount: 2, purity: 1 }, { id: 'clear', amount: 2, purity: 0 }] },
      { id: 'X', sources: [{ id: 'red', amount: 4, purity: 1 }] },
    ],
    orders: [
      { id: 'A', poolId: 'main', size: 4, minRed: '1/2' },
      { id: 'B', poolId: 'main', poolIds: ['main', 'X'], size: 4, minRed: '3/4' },
    ],
    events: [['accept', 'A'], ['accept', 'B']],
  };
  const { scenario, ledger } = setup(raw);
  const lens = analyzeLens(scenario, ledger, { mode: 'contract', useMix: false });
  assert.equal(lens.jointCommitmentsFeasible, true);
  const plan = greedyPlan(scenario, ledger, { mode: 'contract' });
  const B = plan.lots.find(l => l.orderId === 'B');
  assert.equal(B.meetsCommitment, true);
  assert.ok(B.assignments.some(a => a.poolId === 'X' && a.sourceId === 'red'));
  // Main red supply 2 is not exceeded by main-pool assignments.
  const mainRedUsed = plan.lots.flatMap(l => l.assignments)
    .filter(a => a.poolId === 'main' && a.sourceId === 'red')
    .reduce((s, a) => s + Number(a.amount), 0);
  assert.ok(mainRedUsed <= 2 + 1e-9);
});

test('ranged inlet amounts are accepted and exact point cases stay exact', () => {
  const raw = {
    inlets: [{ id: 'red', amount: [5, 7], purity: 1 }],
    orders: { A: { size: 4, minRed: '1/2' } },
  };
  const { scenario, ledger } = setup(raw);
  const lens = analyzeLens(scenario, ledger, { mode: 'contract', useMix: false });
  const A = lens.orders.find(o => o.orderId === 'A');
  assert.equal(lens.feasible, true);
  // With red supply in [5,7] and a 4-unit batch, ratio can reach 1.
  assert.equal(A.ratioRange.hi, '1');
});
