// Allocation engine: turns normalized scenario + reception ledger into
// exact proven ranges, commitment verdicts, joint conservation checks and a
// concrete (re)allocation plan for undelivered orders.

import { Rat, ZERO, ONE, ratSum } from './rational.mjs';
import { variableBounds, isFeasible, eq as eqConstr } from './solver.mjs';

export const MODES = ['contract', 'actual'];

export function orderPoolIds(order) {
  if (Array.isArray(order.poolIds) && order.poolIds.length) return order.poolIds.map(String);
  if (Array.isArray(order.pools) && order.pools.length) return order.pools.map(String);
  return [order.poolId];
}

function sourceKey(poolId, sourceId) { return `${poolId}::${sourceId}`; }

/** Rat used for a reported source amount in a concrete plan: the safe lower
 *  edge of the cumulative range (exact points are unaffected). */
export function planSupply(interval) {
  return interval.lo;
}

class Builder {
  constructor() { this.names = []; this.index = new Map(); this.constraints = []; }
  var(name) {
    if (!this.index.has(name)) { this.index.set(name, this.names.length); this.names.push(name); }
    return this.index.get(name);
  }
  vec(entries) {
    const coeff = new Array(this.names.length).fill(ZERO);
    for (const [i, v] of entries) coeff[i] = v instanceof Rat ? v : Rat.from(v);
    return coeff;
  }
  add(entries, rhs) { this.constraints.push({ coeff: this.vec(entries), rhs: Rat.from(rhs) }); }
  addEq(entries, rhs) {
    const r = Rat.from(rhs);
    this.add(entries, r);
    this.add(entries.map(([i, v]) => [i, (v instanceof Rat ? v : Rat.from(v)).neg()]), r.neg());
  }
  get V() { return this.names.length; }
}

/** Sum of explicitly reserved (received-but-source-unresolved) volume per pool. */
export function reserveByPool(ledger) {
  const out = new Map();
  for (const lot of ledger.unattributed) {
    if (lot.quantity == null) continue;
    const q = Rat.from(lot.quantity);
    out.set(lot.poolId, (out.get(lot.poolId) ?? ZERO).add(q));
  }
  return out;
}

/** Reserved sub-lots attached to a specific received order. */
export function reserveByOrder(ledger) {
  const out = new Map();
  for (const lot of ledger.unattributed) {
    if (lot.quantity == null || !lot.orderId) continue;
    const q = Rat.from(lot.quantity);
    out.set(lot.orderId, (out.get(lot.orderId) ?? ZERO).add(q));
  }
  return out;
}

/**
 * Build the linear polytope for one analysis lens.
 *  mode 'contract': batch quantity = contracted order size (promise view).
 *  mode 'actual':   batch quantity = station-confirmed receipt when present,
 *                   otherwise the contracted size as the planned batch.
 * Mix coupling is only installed when a confirmed mix window actually covers
 * the order's sample window in the same pool (never assumed).
 */
export function buildModel(scenario, ledger, { mode = 'actual', useMix = true } = {}) {
  const b = new Builder();
  const poolById = new Map(scenario.pools.map(p => [p.id, p]));
  const reserve = reserveByPool(ledger);
  const reserveOrder = reserveByOrder(ledger);

  // ---- declare variables first (fixed width for every constraint) ----------
  const supplyVar = new Map();   // sourceKey -> var index
  const sourceOfKey = new Map(); // sourceKey -> {poolId, source}
  for (const pool of scenario.pools) {
    // Initial stock is modeled as an extra non-reported source.
    const sources = [...pool.sources];
    if (pool.initial && pool.initial.total.sign > 0) {
      sources.push({
        id: '__initial_stock__', poolId: pool.id,
        amount: { lo: pool.initial.total, hi: pool.initial.total },
        purity: pool.initial.red.div(pool.initial.total),
      });
    }
    for (const s of sources) {
      const key = sourceKey(pool.id, s.id);
      supplyVar.set(key, b.var(`supply:${key}`));
      sourceOfKey.set(key, { poolId: pool.id, source: s });
    }
  }

  const qOf = new Map();
  const allocVar = new Map();    // `${orderId}::${sourceKey}` -> idx
  const rhoVar = new Map();
  const uredVar = new Map();     // unresolved red content of an order-linked reserve
  const reserveQtyOf = new Map();
  const orderSources = new Map();
  const coupled = new Map();

  for (const order of scenario.orders) {
    const st = ledger.orderState.get(order.id);
    let q;
    if (mode === 'actual' && st?.received) q = st.received;
    else q = order.size;
    qOf.set(order.id, q);
    const uo = reserveOrder.get(order.id) ?? ZERO;
    reserveQtyOf.set(order.id, uo);

    const srcs = [];
    for (const pid of orderPoolIds(order)) {
      const pool = poolById.get(pid);
      if (!pool) continue;
      const sources = [...pool.sources];
      if (pool.initial && pool.initial.total.sign > 0) {
        sources.push({ id: '__initial_stock__', amount: { lo: pool.initial.total, hi: pool.initial.total }, purity: pool.initial.red.div(pool.initial.total) });
      }
      for (const s of sources) {
        const key = sourceKey(pid, s.id);
        const ai = b.var(`alloc:${order.id}:${key}`);
        allocVar.set(`${order.id}::${key}`, ai);
        srcs.push({ key, source: s, var: ai });
      }
    }
    orderSources.set(order.id, srcs);
    rhoVar.set(order.id, b.var(`ratio:${order.id}`));
    if (uo.sign > 0) uredVar.set(order.id, b.var(`reserve-red:${order.id}`));

    const coverage = useMix ? ledger.mixCoverageFor(order.id) : [];
    coupled.set(order.id, coverage.some(c => c.covers === true));
  }
  const fVar = [...coupled.values()].some(Boolean) ? b.var('common-mix-fraction') : null;

  // ---- domain + conservation constraints ----------------------------------
  for (const [key, vi] of supplyVar) {
    const { source } = sourceOfKey.get(key);
    b.add([[vi, Rat.from(-1)]], source.amount.lo.neg()); // -S <= -lo  => S >= lo
    b.add([[vi, ONE]], source.amount.hi);                // S <= hi
  }
  for (const [, ai] of allocVar) b.add([[ai, Rat.from(-1)]], ZERO); // a >= 0
  {
    const fi = fVar ?? -1;
    if (fVar !== null) {
      b.add([[fVar, Rat.from(-1)]], ZERO);
      b.add([[fVar, ONE]], ONE);
    }
  }
  for (const [oid, ri] of rhoVar) {
    b.add([[ri, Rat.from(-1)]], ZERO);
    b.add([[ri, ONE]], ONE);
  }
  for (const [oid, ui] of uredVar) {
    const uo = reserveQtyOf.get(oid);
    b.add([[ui, Rat.from(-1)]], ZERO);        // ured >= 0
    b.add([[ui, ONE]], uo);                   // ured <= reserve quantity
  }

  // Per-order quantity equalities and ratio definitions.
  for (const order of scenario.orders) {
    const q = qOf.get(order.id);
    const uo = reserveQtyOf.get(order.id);
    const srcs = orderSources.get(order.id);
    // Named source allocations cover the attributable part of the batch;
    // order-linked disconnect reserve stays outside source assignments.
    const qEntries = srcs.map(x => [x.var, ONE]);
    b.addEq(qEntries, q.sub(uo));

    const ri = rhoVar.get(order.id);
    const ratioEntries = srcs.map(x => [x.var, x.source.purity]);
    const ui = uredVar.get(order.id);
    if (ui !== undefined) ratioEntries.push([ui, ONE]); // + unresolved red
    ratioEntries.push([ri, q.neg()]);                    // redContent - q*rho = 0
    b.addEq(ratioEntries, ZERO);

    // Confirmed homogeneous window -> this batch's ratio equals the common f.
    if (coupled.get(order.id) && fVar !== null) {
      b.addEq([[ri, ONE], [fVar, Rat.from(-1)]], ZERO);
    }
  }

  // Per-source conservation:  sum of named allocations - supply_s <= 0.
  for (const [key, si] of supplyVar) {
    const entries = [[si, Rat.from(-1)]];
    for (const order of scenario.orders) {
      const ai = allocVar.get(`${order.id}::${key}`);
      if (ai !== undefined) entries.push([ai, ONE]);
    }
    b.add(entries, ZERO);
  }

  // Aggregate volume conservation including reserved unattributed lots.
  for (const pool of scenario.pools) {
    const u = reserve.get(pool.id) ?? ZERO;
    const entries = [];
    for (const order of scenario.orders) {
      if (!orderPoolIds(order).includes(pool.id)) continue;
      for (const x of orderSources.get(order.id)) {
        if (sourceOfKey.get(x.key)?.poolId === pool.id) entries.push([x.var, ONE]);
      }
    }
    const supplyEntries = [];
    for (const [key, si] of supplyVar) {
      if (sourceOfKey.get(key).poolId === pool.id) supplyEntries.push([si, ONE]);
    }
    if (entries.length || supplyEntries.length) {
      // namedOut + u <= totalSupply  =>  sum a - sum S <= -u
      for (const [si] of supplyEntries) entries.push([si, Rat.from(-1)]);
      b.add(entries, u.neg());
    }
  }

  return {
    V: b.V, names: b.names, constraints: b.constraints,
    maps: { supplyVar, allocVar, rhoVar, uredVar, fVar, qOf, coupled, orderSources, sourceOfKey, reserve, reserveOrder, reserveQtyOf },
  };
}

/** Attach commitment inequalities rho_o >= minRed_o and test joint feasibility. */
export function checkJointCommitments(model, scenario) {
  const extra = model.constraints.map(c => ({ coeff: c.coeff.slice(), rhs: c.rhs }));
  for (const order of scenario.orders) {
    if (!order.minRed) continue;
    const ri = model.maps.rhoVar.get(order.id);
    // -rho <= -minRed  =>  rho >= minRed
    const coeff = new Array(model.V).fill(ZERO);
    coeff[ri] = Rat.from(-1);
    extra.push({ coeff, rhs: order.minRed.neg() });
  }
  return isFeasible(extra, model.V);
}

function verdictFor(order, range) {
  if (!order.minRed) return { hasCommitment: false };
  const min = order.minRed;
  let status;
  if (range.hi.lt(min)) status = 'impossible';
  else if (range.lo.ge(min)) status = 'guaranteed';
  else if (range.hi.eq(min)) status = 'achievable-at-boundary';
  else status = 'achievable';
  return {
    hasCommitment: true,
    minRed: min.toString(),
    status,
    guaranteed: status === 'guaranteed',
    achievable: status !== 'impossible',
    atBoundary: status === 'achievable-at-boundary',
    provenMinRatio: range.lo.toString(),
    provenMaxRatio: range.hi.toString(),
    meetsProvenMinimum: range.lo.ge(min),
  };
}

/** Conservation arithmetic at contracted quantities (independent of solver). */
export function contractArithmetic(scenario) {
  const supplyRedByPool = new Map();
  for (const pool of scenario.pools) {
    let red = ZERO, total = ZERO;
    const sources = [...pool.sources];
    if (pool.initial?.total?.sign > 0) sources.push({ amount: { lo: pool.initial.total }, purity: pool.initial.red.div(pool.initial.total) });
    for (const s of sources) {
      const amt = s.amount.lo;
      total = total.add(amt);
      red = red.add(amt.mul(s.purity));
    }
    supplyRedByPool.set(pool.id, { red: red.toString(), total: total.toString() });
  }
  const demandRed = ratSum(scenario.orders.map(o => o.minRed ? o.minRed.mul(o.size) : ZERO));
  const demandTotal = ratSum(scenario.orders.map(o => o.size));
  return {
    demandRed: demandRed.toString(),
    demandTotal: demandTotal.toString(),
    supplyByPool: Object.fromEntries(supplyRedByPool),
  };
}

/** Run one lens and return per-order proven ranges + verdicts + joint check. */
export function analyzeLens(scenario, ledger, { mode = 'actual', useMix = true } = {}) {
  const arithmetic = contractArithmetic(scenario);
  const model = buildModel(scenario, ledger, { mode, useMix });
  const targets = [...model.maps.rhoVar.values()];
  if (model.maps.fVar !== null) targets.push(model.maps.fVar);
  const solved = variableBounds(model.constraints, model.V, targets);
  if (!solved.feasible) {
    return {
      mode, feasible: false, useMix,
      orders: [], commonFraction: null,
      jointCommitmentsFeasible: false,
      contractArithmetic: arithmetic,
      model,
    };
  }
  const orders = [];
  for (const order of scenario.orders) {
    const ri = model.maps.rhoVar.get(order.id);
    const rb = solved.bounds.get(ri);
    const q = model.maps.qOf.get(order.id);
    const ratioRange = { lo: rb.lo ?? ZERO, hi: rb.hi ?? ONE };
    const redRange = { lo: ratioRange.lo.mul(q), hi: ratioRange.hi.mul(q) };
    orders.push({
      orderId: order.id,
      poolIds: orderPoolIds(order),
      batchQuantity: q.toString(),
      reserveQuantity: (model.maps.reserveQtyOf?.get(order.id) ?? ZERO).toString(),
      quantityBasis: mode === 'actual' && ledger.orderState.get(order.id)?.received ? 'station-received' : 'contracted-size',
      mixCoupled: model.maps.coupled.get(order.id),
      ratioRange: { lo: ratioRange.lo.toString(), hi: ratioRange.hi.toString() },
      redRange: { lo: redRange.lo.toString(), hi: redRange.hi.toString() },
      verdict: verdictFor(order, ratioRange),
    });
  }
  let commonFraction = null;
  if (model.maps.fVar !== null) {
    const fb = solved.bounds.get(model.maps.fVar);
    commonFraction = { lo: (fb.lo ?? ZERO).toString(), hi: (fb.hi ?? ONE).toString() };
  }
  const joint = checkJointCommitments(model, scenario);

  return {
    mode, feasible: true, useMix,
    orders,
    commonFraction,
    jointCommitmentsFeasible: joint,
    contractArithmetic: arithmetic,
    model,
  };
}

/**
 * Constructive allocation plan with a greedy priority policy (acceptance
 * order by default). Locked lots (station-confirmed receipts) keep their
 * quantity; their composition is assigned at the commitment boundary when
 * possible but never moved to another order. Open orders may be re-routed via
 * `overrides`.
 */
export function greedyPlan(scenario, ledger, options = {}) {
  const { mode = 'contract', policy = 'acceptance-order', overrides = {} } = options;

  const orderRank = new Map();
  scenario.orders.forEach((o, i) => orderRank.set(o.id, i));
  const accepted = [...ledger.orderState.values()]
    .filter(st => st.accepted)
    .sort((a, b) => (a.acceptedSeq ?? 1e9) - (b.acceptedSeq ?? 1e9));
  accepted.forEach((st, i) => orderRank.set(st.id, i));

  const ordered = [...scenario.orders].sort((a, b) => orderRank.get(a.id) - orderRank.get(b.id));

  // Mutable source stocks per pool (lower edge of reported cumulative range).
  const stock = new Map(); // key -> Rat
  for (const pool of scenario.pools) {
    const sources = [...pool.sources];
    if (pool.initial && pool.initial.total.sign > 0) {
      sources.push({ id: '__initial_stock__', amount: { lo: pool.initial.total }, purity: pool.initial.red.div(pool.initial.total) });
    }
    for (const s of sources) stock.set(sourceKey(pool.id, s.id), planSupply(s.amount));
  }
  const supplyTotal = ratSum([...stock.values()]);

  const reserve = reserveByPool(ledger);
  const reserveOrderMap = reserveByOrder(ledger);
  const lots = [];
  const notes = [];
  let assignedTotal = ZERO;

  for (const order of ordered) {
    const st = ledger.orderState.get(order.id);
    const received = st?.received ?? null;
    const q = mode === 'actual' && received ? received : order.size;
    const locked = mode === 'actual' && Boolean(received);
    // Order-linked disconnect reserve is received volume whose source is
    // unresolved; it is held as its own lot and never assigned to a source.
    const linkedReserve = reserveOrderMap.get(order.id) ?? ZERO;
    const assignQty = q.sub(linkedReserve);
    const srcs = [];
    for (const pid of orderPoolIds(order)) {
      const pool = scenario.pools.find(p => p.id === pid);
      if (!pool) continue;
      const sources = [...pool.sources];
      if (pool.initial && pool.initial.total.sign > 0) {
        sources.push({ id: '__initial_stock__', amount: { lo: pool.initial.total }, purity: pool.initial.red.div(pool.initial.total) });
      }
      for (const s of sources) srcs.push({ key: sourceKey(pid, s.id), source: s });
    }

    const assignment = new Map(); // key -> amount
    let unassigned = assignQty;

    const override = overrides[order.id];
    if (override) {
      if (locked) {
        notes.push(`order ${order.id} is already received/locked; override ignored (immutable settled lot)`);
      } else {
        let sum = ZERO;
        for (const [sid, amt] of Object.entries(override)) {
          const match = srcs.find(x => x.source.id === sid || x.key.endsWith('::' + sid));
          if (!match) throw new Error(`plan override for ${order.id}: unknown source ${sid}`);
          const amount = Rat.from(amt);
          if (amount.sign < 0) throw new Error(`plan override for ${order.id}: negative amount`);
          if (amount.gt(stock.get(match.key) ?? ZERO)) throw new Error(`plan override for ${order.id}: source ${sid} stock exceeded`);
          assignment.set(match.key, amount);
          sum = sum.add(amount);
        }
        if (!sum.eq(assignQty)) throw new Error(`plan override for ${order.id}: sums to ${sum} but attributable batch is ${assignQty} (reserve ${linkedReserve})`);
        unassigned = ZERO;
      }
    }

    if (unassigned.sign > 0) {
      const needRed = order.minRed ? order.minRed.mul(q) : ZERO;
      let redSecured = ZERO;
      // Step 1: secure the minimum marker (red) from highest-purity sources.
      const byPurityDesc = [...srcs].sort((a, b) => b.source.purity.cmp(a.source.purity));
      for (const { key, source } of byPurityDesc) {
        if (needRed.sub(redSecured).sign <= 0) break;
        const p = source.purity;
        if (p.isZero) continue;
        const wantRed = needRed.sub(redSecured);
        const volumeForRed = wantRed.div(p);
        const avail = stock.get(key) ?? ZERO;
        const take = volumeForRed.min(avail).min(unassigned);
        if (take.sign > 0) {
          assignment.set(key, (assignment.get(key) ?? ZERO).add(take));
          stock.set(key, avail.sub(take));
          redSecured = redSecured.add(take.mul(p));
          unassigned = unassigned.sub(take);
        }
      }
      // Step 2: fill remaining volume from lowest-purity sources first to
      // conserve marker-rich water for later orders.
      const byPurityAsc = [...srcs].sort((a, b) => a.source.purity.cmp(b.source.purity));
      for (const { key, source } of byPurityAsc) {
        if (unassigned.sign <= 0) break;
        const avail = stock.get(key) ?? ZERO;
        const existing = assignment.get(key) ?? ZERO;
        const free = avail; // stock was already decremented for step 1
        const take = unassigned.min(free);
        if (take.sign > 0) {
          assignment.set(key, existing.add(take));
          stock.set(key, free.sub(take));
          unassigned = unassigned.sub(take);
        }
      }
    } else {
      // Override path: decrement stocks.
      for (const [key, amt] of assignment) stock.set(key, (stock.get(key) ?? ZERO).sub(amt));
    }

    const lines = [];
    let redContent = ZERO;
    for (const { key, source } of srcs) {
      const amt = assignment.get(key) ?? ZERO;
      if (amt.sign <= 0) continue;
      redContent = redContent.add(amt.mul(source.purity));
      lines.push({ sourceKey: key, sourceId: source.id, poolId: key.split('::')[0], amount: amt.toString(), purity: source.purity.toString(), red: amt.mul(source.purity).toString() });
    }
    const attributedRatio = assignQty.sign > 0 ? redContent.div(assignQty) : null;
    // Conservative commitment check: only red actually assigned to named
    // sources counts; order-linked reserve has no proven composition.
    const requiredRed = order.minRed ? order.minRed.mul(q) : null;
    const meets = requiredRed ? redContent.ge(requiredRed) : null;
    const lotAssigned = ratSum(lines.map(l => Rat.from(l.amount)));
    assignedTotal = assignedTotal.add(lotAssigned);
    lots.push({
      orderId: order.id,
      poolIds: orderPoolIds(order),
      quantity: q.toString(),
      reserveQuantity: linkedReserve.toString(),
      attributedQuantity: assignQty.toString(),
      locked,
      acceptedSeq: st?.acceptedSeq ?? null,
      assignments: lines,
      redContent: redContent.toString(),
      ratio: (attributedRatio ?? ZERO).toString(),
      attributedRatio: attributedRatio ? attributedRatio.toString() : null,
      minRed: order.minRed?.toString() ?? null,
      requiredRed: requiredRed?.toString() ?? null,
      meetsCommitment: meets,
      redShortfall: requiredRed ? requiredRed.sub(redContent).max(ZERO).toString() : null,
      unfulfilledQuantity: unassigned.max(ZERO).toString(),
    });
  }

  const residuals = [];
  for (const [key, left] of stock) {
    if (left.sign !== 0) residuals.push({ sourceKey: key, sourceId: key.split('::')[1], poolId: key.split('::')[0], remaining: left.toString() });
  }
  const reserveOut = [...reserve.entries()].map(([poolId, q]) => ({ poolId, quantity: q.toString() }));
  const batchTotal = ratSum(lots.map(l => Rat.from(l.quantity)));
  const reserveTotal = ratSum(reserveOut.map(r => Rat.from(r.quantity)));
  const accountedTotal = assignedTotal.add(reserveTotal);

  return {
    policy, mode,
    feasible: lots.every(l => Rat.from(l.unfulfilledQuantity).isZero) && accountedTotal.le(supplyTotal),
    lots,
    residuals,
    unattributedReserve: reserveOut,
    totals: {
      batchQuantity: batchTotal.toString(),
      assignedQuantity: assignedTotal.toString(),
      reserveQuantity: reserveTotal.toString(),
      accountedOut: accountedTotal.toString(),
      supplyLowerEdge: supplyTotal.toString(),
    },
    notes,
  };
}
