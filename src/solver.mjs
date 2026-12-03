// Exact rational linear constraint solver.
//
// The allocation question is a small linear polytope: source amounts are
// conserved, batch quantities are fixed, ratio promises are linear
// inequalities, and confirmed mixing adds shared-composition equalities.
//
// We use Fourier-Motzkin elimination with BigInt rationals so every reported
// "provable range" is an exact projection of the feasible set (no float drift).
// Rows are canonicalized to primitive integer form and elimination order is
// chosen to keep pairwise growth manageable for the synthetic scale here.

import { Rat, ZERO } from './rational.mjs';

/** Constraint normalized to  coeff[*] . x <= rhs  (coeff is Rat[V]). */
export function cstr(coeff, rhs) {
  return { coeff: coeff.map(c => (c instanceof Rat ? c : Rat.from(c))), rhs: rhs instanceof Rat ? rhs : Rat.from(rhs) };
}
export const le = (coeff, rhs) => cstr(coeff, rhs);
export const ge = (coeff, rhs) => cstr(coeff.map(c => (c instanceof Rat ? c.neg() : Rat.from(c).neg())), (rhs instanceof Rat ? rhs : Rat.from(rhs)).neg());
export const eq = (coeff, rhs) => [le(coeff, rhs), ge(coeff, rhs)];

const bigGcd = (a, b) => {
  a = a < 0n ? -a : a; b = b < 0n ? -b : b;
  while (b) [a, b] = [b, a % b];
  return a || 1n;
};
const bigLcm = (a, b) => (a * b) / bigGcd(a, b);

/** Convert a rational row to primitive integer coefficients (same inequality). */
function canonical(c) {
  const rats = [...c.coeff, c.rhs];
  let L = 1n;
  for (const r of rats) L = bigLcm(L, r.d);
  const ints = c.coeff.map(r => r.n * (L / r.d));
  const rhsInt = c.rhs.n * (L / c.rhs.d);
  let g = 0n;
  for (const v of [...ints, rhsInt]) g = bigGcd(g, v);
  if (g > 1n) {
    return { coeff: ints.map(v => new Rat(v / g, 1n)), rhs: new Rat(rhsInt / g, 1n) };
  }
  return { coeff: ints.map(v => new Rat(v, 1n)), rhs: new Rat(rhsInt, 1n) };
}

function rowKey(c) {
  return c.coeff.map(r => r.n + '/' + r.d).join(',') + '|' + c.rhs.n + '/' + c.rhs.d;
}

function dedup(cs) {
  const seen = new Set();
  const out = [];
  for (const raw of cs) {
    const c = canonical(raw);
    const k = rowKey(c);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(c);
  }
  return out;
}

/** Drop trivially-true rows and detect hard contradictions. */
function simplify(cs) {
  const out = [];
  for (const c of cs) {
    if (c.coeff.every(r => r.isZero)) {
      if (c.rhs.sign < 0) return { contradiction: true, constraints: [] };
      continue; // 0 <= rhs with rhs >= 0
    }
    out.push(c);
  }
  return { contradiction: false, constraints: dedup(out) };
}

function partition(cs, k) {
  const Z = [], P = [], N = [];
  for (const c of cs) {
    const ck = c.coeff[k];
    if (ck.isZero) Z.push(c);
    else if (ck.sign > 0) P.push(c);
    else N.push(c);
  }
  return { Z, P, N };
}

function eliminateVariable(cs, k) {
  const { Z, P, N } = partition(cs, k);
  const out = Z.map(c => ({ coeff: c.coeff.slice(), rhs: c.rhs }));
  for (const p of P) {
    for (const n of N) {
      // wP * p + wN * n cancels x_k: wP = -n.coeff[k], wN = p.coeff[k]
      const wP = n.coeff[k].abs();
      const wN = p.coeff[k];
      const coeff = new Array(p.coeff.length);
      for (let j = 0; j < coeff.length; j++) {
        coeff[j] = wP.mul(p.coeff[j]).add(wN.mul(n.coeff[j]));
      }
      out.push({ coeff, rhs: wP.mul(p.rhs).add(wN.mul(n.rhs)) });
    }
  }
  return simplify(out);
}

/** Pick the variable whose elimination creates the fewest pair combinations. */
function chooseElimination(cs, V, forbidden) {
  let best = null;
  let bestCost = Infinity;
  for (let k = 0; k < V; k++) {
    if (forbidden.has(k)) continue;
    const { P, N } = partition(cs, k);
    const cost = P.length * N.length + P.length + N.length;
    if (cost < bestCost) { bestCost = cost; best = k; }
  }
  return best;
}

/**
 * Project the system onto `keep` variable indices by eliminating every other
 * variable (growth-aware order). Returns projected constraints.
 */
export function project(constraints, V, keep) {
  const keepSet = new Set(keep);
  let cs = dedup(constraints.map(c => ({ coeff: c.coeff.slice(), rhs: c.rhs })));
  const eliminated = new Set();
  for (let step = 0; step < V - keep.length; step++) {
    const forbidden = new Set([...keepSet, ...eliminated]);
    const k = chooseElimination(cs, V, forbidden);
    if (k === null) break; // no variables left to eliminate
    const result = eliminateVariable(cs, k);
    if (result.contradiction) return { constraints: [], contradiction: true };
    cs = result.constraints;
    eliminated.add(k);
    if (cs.length > 200000) {
      throw new Error(`solver: constraint explosion after eliminating ${k} (${cs.length} rows)`);
    }
  }
  const check = simplify(cs);
  return { constraints: check.constraints, contradiction: check.contradiction };
}

export function isFeasible(constraints, V) {
  return !project(constraints, V, []).contradiction;
}

function boundsFromProjected(projected, t) {
  let lo = null, hi = null;
  for (const c of projected) {
    const ct = c.coeff[t];
    if (ct.isZero) continue;
    const bound = c.rhs.div(ct);
    if (ct.sign > 0) hi = hi === null ? bound : hi.min(bound);
    else lo = lo === null ? bound : lo.max(bound);
  }
  return { lo, hi };
}

/**
 * Exact tight bounds [lo, hi] of the requested variables (default: all).
 * Returns { feasible, bounds: Map<index,{lo:Rat|null,hi:Rat|null}> }.
 */
export function variableBounds(constraints, V, targets = null) {
  const want = targets ?? Array.from({ length: V }, (_, i) => i);
  const bounds = new Map();
  let feasible = true;
  for (const t of want) {
    const { constraints: projected, contradiction } = project(constraints, V, [t]);
    if (contradiction) { feasible = false; break; }
    bounds.set(t, boundsFromProjected(projected, t));
  }
  return { feasible, bounds };
}

export { ZERO };
