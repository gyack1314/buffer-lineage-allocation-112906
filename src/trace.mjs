// Lineage trace: from one ratio commitment back through allocation, pool
// conservation, routes, sample windows, mixing evidence, meter ranges and the
// station receipt record to the exact provable range.
//
// Consumes the plain (JSON-serializable) report produced by analyze.mjs.

function step(step, title, detail, refs = []) {
  return { step, title, detail, refs };
}

export function traceCommitment(report, orderId) {
  const order = report.scenario.orders.find(o => o.id === orderId);
  if (!order) throw new Error(`trace: unknown order ${orderId}`);
  const ledger = report.ledger;
  const state = ledger.orderState.find(o => o.id === orderId) ?? null;
  const lens = report.analysis.actualMixed;
  const lensOrder = lens?.orders.find(o => o.orderId === orderId);
  const unmixed = report.analysis.actualUnmixed?.orders.find(o => o.orderId === orderId);
  const planLot = report.plans.current.lots.find(l => l.orderId === orderId);
  const contractLot = report.plans.contract.lots.find(l => l.orderId === orderId);
  const coverage = report.coverage?.[orderId] ?? [];
  const sampleSpan = report.sampleSpans?.[orderId] ?? null;
  const outletDesc = report.scenario.outlets?.[orderId] ?? null;
  const disputes = report.disputes.filter(d => d.orderId === orderId);

  const chain = [];

  chain.push(step('commitment', `订单 ${orderId} 的配比承诺`, {
    size: order.size,
    minRed: order.minRed ?? null,
    requiredRedAtSize: order.minRed && order.size ? String(
      // exact rational product from strings "n/d" * integer
      productText(order.minRed, order.size)) : null,
    acceptPolicy: order.acceptPolicy ?? 'strict',
  }));

  for (const pid of (order.poolIds ?? [order.poolId])) {
    const pool = report.scenario.pools.find(p => p.id === pid);
    if (!pool) continue;
    chain.push(step('inlet-cumulative', `缓冲池 ${pid} 的进水累计（流量盒）`, {
      sources: pool.sources.map(s => ({
        id: s.id,
        cumulativeAmount: s.amount,
        redPurity: s.purity,
        redContribution: redContribution(s.amount, s.purity),
        deviceId: s.deviceId ?? null,
        route: s.route ?? null,
      })),
      initialStock: pool.initial ?? null,
    }, report.ledger.deviceReports.filter(r => r.poolId === pid && r.kind === 'inlet').map(r => r.deviceId)));
  }

  chain.push(step('pool-conservation', '库存守恒（多批次联合约束）', {
    contractArithmetic: report.analysis.contract.contractArithmetic,
    jointContractCommitmentsFeasible: report.analysis.contract.jointCommitmentsFeasible,
    unattributedReserve: ledger.unattributed,
  }));

  chain.push(step('route', '真正通路（流量盒路由）', {
    outletDescriptor: outletDesc ? { span: outletDesc.span, route: outletDesc.route, deviceId: outletDesc.deviceId } : null,
    outReports: (state?.outReports ?? []).map(r => ({ seq: r.seq, range: r.range, route: r.route, span: r.span, recordId: r.recordId })),
  }, (state?.outReports ?? []).map(r => r.recordId).filter(Boolean)));

  chain.push(step('sample-window', '样本区间', { sampleSpan }));

  chain.push(step('mix-evidence', '搅拌状态与补来的搅拌读数', {
    seedStatus: report.scenario.mixSeed?.status ?? null,
    coverage: coverage.map(c => ({ seq: c.seq, span: c.span, coversSample: c.covers, confirmedSameBatch: c.confirmedSameBatch })),
    rule: 'only a confirmed mix report whose window contains this order sample window in the same pool couples the common range; unknown/unproven mixing never implies uniformity',
  }, coverage.map(c => `mix-report@${c.seq}`)));

  chain.push(step('meter-and-receipt', '出水计量与出水站实收档', {
    outRange: state?.outRange ?? null,
    meterConflict: state?.meterConflict ?? false,
    receipts: state?.receipts ?? [],
    received: state?.received ?? null,
    shortfallVsSize: state?.received && order.size ? subText(order.size, state.received) : null,
    disputes: disputes.map(d => ({ id: d.id, kind: d.kind, title: d.title, recordId: d.recordId })),
  }, [
    ...(state?.receipts ?? []).map(r => r.recordId),
    ...disputes.map(d => d.recordId),
  ]));

  chain.push(step('proven-range', '可证明比例范围（精确有理投影）', {
    beforeMixNarrowing: unmixed ? { ratioRange: unmixed.ratioRange, redRange: unmixed.redRange, verdict: unmixed.verdict } : null,
    afterMixEvidence: lensOrder ? {
      batchQuantity: lensOrder.batchQuantity,
      quantityBasis: lensOrder.quantityBasis,
      mixCoupled: lensOrder.mixCoupled,
      ratioRange: lensOrder.ratioRange,
      redRange: lensOrder.redRange,
      verdict: lensOrder.verdict,
      commonFraction: lens?.commonFraction ?? null,
    } : null,
  }));

  chain.push(step('allocation', '实际分配方案（优先级计划）', {
    contractPlanLot: contractLot ?? null,
    currentPlanLot: planLot ?? null,
    note: 'settled received lots are locked; only undelivered destinations may be adjusted',
  }, report.plans.current.notes));

  chain.push(step('independent-records', '可保留的独立记录（哈希链）', {
    chainValid: ledger.chainValid,
    records: ledger.records.filter(r => r.orderId === orderId || r.kind === 'mix-report').map(r => ({
      id: r.id, kind: r.kind, seq: r.seq, digestPrefix: r.digest?.slice(0, 16),
    })),
  }));

  const verdict = lensOrder?.verdict ?? null;
  return {
    orderId,
    commitment: { size: order.size, minRed: order.minRed ?? null },
    conclusion: verdict ? {
      status: verdict.status,
      achievable: verdict.achievable,
      guaranteed: verdict.guaranteed,
      provenRatioRange: [verdict.provenMinRatio, verdict.provenMaxRatio],
    } : null,
    chain,
  };
}

// --- tiny exact-text helpers for pre-serialized rational strings -----------
function parseFrac(text) {
  const s = String(text);
  if (s.includes('/')) { const [n, d] = s.split('/').map(Number); return { n, d }; }
  return { n: Number(s), d: 1 };
}
function productText(minRed, size) {
  const a = parseFrac(minRed), b = parseFrac(size);
  let n = a.n * b.n, d = a.d * b.d;
  const g = gcd(n, d);
  return d / g === 1 ? String(n / g) : `${n / g}/${d / g}`;
}
function subText(a, b) {
  const x = parseFrac(a), y = parseFrac(b);
  let n = x.n * y.d - y.n * x.d, d = x.d * y.d;
  if (n < 0) n = -n; // shortfall magnitude
  const g = gcd(n, d);
  return d / g === 1 ? String(n / g) : `${n / g}/${d / g}`;
}
function redContribution(amountRange, purity) {
  const lo = parseFrac(Array.isArray(amountRange) ? amountRange[0] : amountRange.lo);
  const p = parseFrac(purity);
  let n = lo.n * p.n, d = lo.d * p.d;
  const g = gcd(n, d);
  return d / g === 1 ? String(n / g) : `${n / g}/${d / g}`;
}
function gcd(a, b) { a = Math.abs(a); b = Math.abs(b); while (b) [a, b] = [b, a % b]; return a || 1; }
