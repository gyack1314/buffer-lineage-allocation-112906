import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Rat } from './src/rational.mjs';
import { variableBounds, isFeasible } from './src/solver.mjs';

const R = v => Rat.from(v);

function row(entries, rhs) {
  const coeff = new Array(entries.V ?? 0).fill(R(0));
  return { coeff, rhs: R(rhs) };
}

test('FM finds exact bounds for the canonical common-fraction polytope', () => {
  // vars: 0 aAred 1 aAclear 2 aBred 3 aBclear 4 f ; qA=5 qB=4 ; R=6 C=4
  const V = 5;
  const C = [];
  const push = (entries, rhs) => {
    const coeff = new Array(V).fill(R(0));
    for (const [i, v] of entries) coeff[i] = R(v);
    C.push({ coeff, rhs: R(rhs) });
  };
  const eq = (entries, rhs) => { push(entries, rhs); push(entries.map(([i, v]) => [i, -R(v)]), -rhs); };
  eq([[0, 1], [1, 1]], 5);
  eq([[2, 1], [3, 1]], 4);
  for (const i of [0, 1, 2, 3]) push([[i, -1]], 0);
  push([[4, -1]], 0);
  push([[4, 1]], 1);
  push([[0, 1], [2, 1]], 6);   // red conservation
  push([[1, 1], [3, 1]], 4);   // clear conservation
  eq([[0, 1], [4, -5]], 0);    // A red = 5f
  eq([[2, 1], [4, -4]], 0);    // B red = 4f

  const res = variableBounds(C, V, [4]);
  assert.equal(res.feasible, true);
  const f = res.bounds.get(4);
  assert.equal(f.lo.toString(), '5/9');
  assert.equal(f.hi.toString(), '2/3');
});

test('joint minimum commitments 4+3 > 6 red is infeasible', () => {
  // Contract view qA=6 (min 2/3 -> rhoA>=2/3), qB=4 (min 3/4 -> rhoB>=3/4),
  // two pure sources R=6 C=4, no mixing coupling.
  const V = 6; // 0 aAR 1 aAC 2 aBR 3 aBC 4 rhoA 5 rhoB
  const C = [];
  const push = (entries, rhs) => {
    const coeff = new Array(V).fill(R(0));
    for (const [i, v] of entries) coeff[i] = R(v);
    C.push({ coeff, rhs: R(rhs) });
  };
  const eq = (entries, rhs) => { push(entries, rhs); push(entries.map(([i, v]) => [i, -v]), -rhs); };
  eq([[0, 1], [1, 1]], 6);
  eq([[2, 1], [3, 1]], 4);
  for (const i of [0, 1, 2, 3, 4, 5]) push([[i, -1]], 0);
  push([[4, 1]], 1); push([[5, 1]], 1);
  push([[0, 1], [2, 1]], 6);
  push([[1, 1], [3, 1]], 4);
  eq([[0, 1], [4, -6]], 0); // redA = 6 rhoA
  eq([[2, 1], [5, -4]], 0); // redB = 4 rhoB
  push([[4, -1]], '-2/3');  // rhoA >= 2/3
  push([[5, -1]], '-3/4');  // rhoB >= 3/4
  assert.equal(isFeasible(C, V), false);

  // Without the commitment inequalities the system is feasible.
  const base = C.slice(0, C.length - 2);
  assert.equal(isFeasible(base, V), true);
});

test('trivial contradiction 0 <= -1 is detected', () => {
  const C = [{ coeff: [R(0)], rhs: R(-1) }];
  assert.equal(isFeasible(C, 1), false);
});

test('range of a single bounded variable', () => {
  const V = 1;
  const C = [
    { coeff: [R(1)], rhs: R(3) },   // x <= 3
    { coeff: [R(-1)], rhs: R(-1) }, // x >= 1
  ];
  const res = variableBounds(C, V);
  assert.equal(res.feasible, true);
  const b = res.bounds.get(0);
  assert.equal(b.lo.toString(), '1');
  assert.equal(b.hi.toString(), '3');
});
