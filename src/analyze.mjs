// Analysis orchestration: normalize -> replay reception ledger -> solve
// evidence-constrained ranges -> plan allocations -> snapshots -> report.

import { normalizeScenario, loadScenarioFile, normalizeEvent } from './model.mjs';
import { ReceptionLedger } from './ledger.mjs';
import { analyzeLens, greedyPlan } from './allocate.mjs';
import { spanContains } from './interval.mjs';
import { traceCommitment } from './trace.mjs';

export function isNormalizedScenario(input) {
  return input && typeof input === 'object' && input.format === 'drill-scenario/1';
}

function stripModel(lens) {
  if (!lens) return lens;
  const { model, ...rest } = lens;
  return rest;
}

export function scenarioView(s) {
  return {
    name: s.name,
    warnings: s.warnings ?? [],
    mixSeed: s.mixSeed ? { span: s.mixSeed.span, status: s.mixSeed.status, mixed: s.mixSeed.mixed } : null,
    pools: s.pools.map(p => ({
      id: p.id,
      initial: p.initial?.total?.sign > 0
        ? { total: p.initial.total.toString(), red: p.initial.red.toString() }
        : null,
      sources: p.sources.map(src => ({
        id: src.id,
        poolId: src.poolId,
        amount: src.amount.toJSON(),
        purity: src.purity.toString(),
        route: src.route ?? null,
        deviceId: src.deviceId ?? null,
        note: src.note ?? null,
      })),
    })),
    orders: s.orders.map(o => ({
      id: o.id,
      poolId: o.poolId,
      poolIds: o.poolIds ?? [o.poolId],
      size: o.size.toString(),
      minRed: o.minRed?.toString() ?? null,
      minRedText: o.minRedText ?? null,
      acceptPolicy: o.acceptPolicy,
      acceptProvenMinimum: Boolean(o.acceptProvenMinimum),
      note: o.note ?? null,
    })),
    outlets: Object.fromEntries(Object.entries(s.outlets).map(([id, d]) => [id, {
      span: d.span, route: d.route, deviceId: d.deviceId, poolId: d.poolId,
    }])),
  };
}

const EVENT_LABELS = {
  accept: '出水站受理订单',
  out: '流量盒回传出水量范围',
  received: '出水站回传实收档',
  mixReport: '补来搅拌读数',
  recheck: '复核订单',
  flowbox: '流量盒报告',
  disconnect: '设备断连',
  gap: '读数缺失段',
  addPool: '接入新池',
  addOrder: '接入新订单',
};

function eventSummary(ev) {
  switch (ev.type) {
    case 'accept': return `受理 ${ev.orderId}`;
    case 'out': return `${ev.orderId} 出水计量范围 ${ev.range.toString()}`;
    case 'received': return `${ev.orderId} 实收 ${ev.amount.toString()}`;
    case 'mixReport': return `搅拌确认 ${ev.mixed ? '充分混合' : '未混合'} 区间 ${JSON.stringify(ev.span)}`;
    case 'recheck': return `复核 ${ev.orderId}`;
    case 'disconnect': return `设备 ${ev.deviceId ?? '?'} 断连，段 ${JSON.stringify(ev.segment)}，读数系数 ${ev.factor}`;
    default: return EVENT_LABELS[ev.type] ?? ev.type;
  }
}

/** Replay the timeline step by step to show how evidence narrows candidates. */
function buildSnapshots(scenario) {
  const snapshots = [];
  for (let i = 0; i < scenario.events.length; i++) {
    const snap = normalizeScenario(scenario.raw, { sourceFile: scenario.sourceFile });
    const led = new ReceptionLedger(snap);
    led.applyEvents(snap.events.slice(0, i + 1));
    const lens = stripModel(analyzeLens(snap, led, { mode: 'actual' }));
    snapshots.push({
      seq: i,
      type: scenario.events[i].type,
      orderId: scenario.events[i].orderId ?? null,
      summary: eventSummary(scenario.events[i]),
      mixConfirmed: led.mixReports.some(m => m.mixed === true),
      disputes: led.disputes.map(d => ({ id: d.id, kind: d.kind, orderId: d.orderId })),
      jointCommitmentsFeasible: lens.jointCommitmentsFeasible,
      feasible: lens.feasible,
      ratios: Object.fromEntries((lens.orders ?? []).map(o => [o.orderId, {
        batchQuantity: o.batchQuantity,
        ratioRange: o.ratioRange,
        mixCoupled: o.mixCoupled,
        verdict: o.verdict?.status ?? null,
      }])),
    });
  }
  return snapshots;
}

function buildControlChecks(scenario, ledger) {
  const c = scenario.controls;
  if (!c || typeof c !== 'object') return null;
  const out = {};

  if (c.separatePool) {
    const sp = c.separatePool;
    const sources = [{ id: 'red', amount: sp.red ?? 0, purity: 1 }];
    if (Number(sp.clear ?? 0) > 0) sources.push({ id: 'clear', amount: sp.clear, purity: 0 });
    const sub = normalizeScenario({
      name: `control-separate-pool-${sp.id}`,
      pools: [{ id: String(sp.id), sources }],
    });
    out.separatePool = {
      poolId: String(sp.id),
      inventory: { red: String(sp.red ?? 0), clear: String(sp.clear ?? 0), total: String(Number(sp.red ?? 0) + Number(sp.clear ?? 0)) },
      conservationDomain: 'separate',
      note: '该池是独立守恒域：可接入、可单独分配，但不能把它的红量静默并入主池来满足主池订单。',
      view: scenarioView(sub),
    };
  }

  if (c.fullHomogeneous?.report) {
    const ev = normalizeEvent(c.fullHomogeneous.report, 0);
    const coverage = {};
    for (const order of scenario.orders) {
      const span = ledger.sampleSpanFor(order.id);
      coverage[order.id] = {
        sampleSpan: span,
        mixSpan: ev.span,
        covered: span ? spanContains(ev.span, span) : null,
      };
    }
    out.fullHomogeneous = {
      report: { type: ev.type, mixed: ev.mixed, span: ev.span, confirmedSameBatch: Boolean(c.fullHomogeneous.confirmedSameBatch) },
      coverage,
      effect: 'confirmed same-batch mixing applies the common ratio range to covered confirmed batches',
    };
  }
  return out;
}

/** Counterfactual: explicitly onboard control.separatePool and route it to B. */
function buildWhatIf(scenario) {
  const x = scenario.controls?.separatePool;
  if (!x) return null;
  const raw = JSON.parse(JSON.stringify(scenario.raw ?? {}));
  const xPool = {
    id: String(x.id),
    sources: [
      { id: 'red', amount: x.red ?? 0, purity: 1 },
      { id: 'clear', amount: x.clear ?? 0, purity: 0 },
    ],
  };
  if (Array.isArray(raw.pools)) {
    raw.pools.push(xPool);
  } else {
    raw.pools = [{ id: raw.poolId ?? 'main', sources: raw.inlets ?? [] }, xPool];
    delete raw.inlets;
  }
  // Route the second order (B in the canonical case) across main + new pool.
  if (raw.orders && typeof raw.orders === 'object' && !Array.isArray(raw.orders)) {
    const ids = Object.keys(raw.orders);
    const targetId = ids.includes('B') ? 'B' : ids[ids.length - 1];
    const target = raw.orders[targetId];
    raw.orders[targetId] = { ...(typeof target === 'object' ? target : { size: target }), poolIds: [raw.pools[0].id, xPool.id] };
    var linkedOrder = targetId;
  } else if (Array.isArray(raw.orders)) {
    const target = raw.orders.find(o => o.id === 'B') ?? raw.orders[raw.orders.length - 1];
    if (target) target.poolIds = [raw.pools[0].id, xPool.id];
    var linkedOrder = target?.id ?? null;
  }
  const variant = normalizeScenario(raw);
  const led = new ReceptionLedger(variant);
  led.applyAll();
  const lens = stripModel(analyzeLens(variant, led, { mode: 'contract', useMix: false }));
  const plan = greedyPlan(variant, led, { mode: 'contract' });
  return {
    description: `反事实：显式接入独立新池 ${x.id}（红 ${x.red ?? 0}/清 ${x.clear ?? 0}）并打通到订单 ${linkedOrder ?? '?'} 的通路`,
    linkedOrder: linkedOrder ?? null,
    jointCommitmentsFeasible: lens.jointCommitmentsFeasible,
    orders: lens.orders,
    plan,
  };
}

function buildFindings(report) {
  const f = [];
  const contract = report.analysis.contract;
  const mainSupply = contract.contractArithmetic?.supplyByPool.main
    ?? Object.values(contract.contractArithmetic?.supplyByPool ?? {})[0];
  if (contract.feasible === false) {
    const supplyDesc = Object.entries(contract.contractArithmetic?.supplyByPool ?? {})
      .map(([id, p]) => `${id} 红${p.red}/总${p.total}`).join('，');
    f.push({
      code: 'CONTRACT_SYSTEM_INFEASIBLE', severity: 'critical',
      message: `合同口径下系统无解：最低红量需求 ${contract.contractArithmetic?.demandRed ?? '?'}、订单总量 ${contract.contractArithmetic?.demandTotal ?? '?'}；各池供给（${supplyDesc}）在联合守恒下不相容，需调整订单、显式接入新池或保留争议记录。`,
      refs: ['analysis.contract'],
    });
  } else if (contract.jointCommitmentsFeasible === false) {
    f.push({
      code: 'JOINT_COMMITMENTS_INFEASIBLE', severity: 'critical',
      message: `两份订单的最低配比不能同时兑现：合同口径最低红量合计 ${contract.contractArithmetic.demandRed}，主池红源只有 ${mainSupply?.red ?? '?'}；多批次必须联合遵守库存守恒，同一批高比例红水不得被两个订单各自重复归属。`,
      refs: ['analysis.contract', 'plans.contract'],
    });
  } else {
    f.push({ code: 'JOINT_COMMITMENTS_FEASIBLE', severity: 'ok', message: '所有订单的最低配比在联合库存守恒下存在共同可行分配。', refs: ['analysis.contract'] });
  }

  for (const d of report.disputes) {
    f.push({ code: `DISPUTE_${d.kind.toUpperCase()}`, severity: 'warning', orderId: d.orderId, message: d.title, recordId: d.recordId, refs: [d.recordId] });
  }

  const before = new Map(report.analysis.actualUnmixed.orders.map(o => [o.orderId, o]));
  for (const o of report.analysis.actualMixed.orders) {
    const b = before.get(o.orderId);
    if (b && JSON.stringify(b.ratioRange) !== JSON.stringify(o.ratioRange)) {
      f.push({
        code: 'MIX_REPORT_NARROWED_RANGE', severity: 'info', orderId: o.orderId,
        message: `补来的搅拌读数把订单 ${o.orderId} 的可证比例范围从 ${b.ratioRange.lo}~${b.ratioRange.hi} 收窄到 ${o.ratioRange.lo}~${o.ratioRange.hi}（共同区间 ${report.analysis.actualMixed.commonFraction?.lo}~${report.analysis.actualMixed.commonFraction?.hi}）；已送走的量不变。`,
        refs: ['analysis.actualUnmixed', 'analysis.actualMixed'],
      });
    }
    const v = o.verdict;
    if (v?.hasCommitment) {
      const map = {
        impossible: [`COMMITMENT_IMPOSSIBLE`, 'critical', `订单 ${o.orderId} 的 ${v.minRed} 承诺在当前证据与守恒下不可兑现：可证比例上限仅 ${v.provenMaxRatio}。`],
        'achievable-at-boundary': ['COMMITMENT_AT_BOUNDARY', 'warning', `订单 ${o.orderId} 的 ${v.minRed} 承诺只能在可证范围边界（比例 ${v.provenMaxRatio}）处兑现，并非被证据保证。`],
        achievable: ['COMMITMENT_ACHIEVABLE', 'ok', `订单 ${o.orderId} 的 ${v.minRed} 承诺存在可行分配；可证比例范围 ${v.provenMinRatio}~${v.provenMaxRatio}。`],
        guaranteed: ['COMMITMENT_GUARANTEED', 'ok', `订单 ${o.orderId} 的 ${v.minRed} 承诺被证据保证：可证下限 ${v.provenMinRatio}。`],
      };
      const [code, severity, message] = map[v.status] ?? map.achievable;
      f.push({ code, severity, orderId: o.orderId, message, refs: ['analysis.actualMixed'] });
    }
  }

  if (report.unattributed.length) {
    const total = report.unattributed.reduce((acc, l) => acc + (l.quantity ? Number(l.quantity) : 0), 0);
    f.push({
      code: 'UNATTRIBUTED_RESERVE', severity: 'warning',
      message: `设备断连少读段留出已实收但未落实来源的份额 ${total}（${report.unattributed.length} 个预留批），该份额单独守恒、不分配给任何订单或来源。`,
      refs: ['unattributed'],
    });
  }
  for (const w of report.scenario.warnings) f.push({ code: 'SCENARIO_WARNING', severity: 'info', message: w });
  return f;
}

function buildHeadline(report) {
  const lines = [];
  const cm = report.analysis.contract;
  const am = report.analysis.actualMixed;
  const supplyDesc = Object.entries(cm.contractArithmetic.supplyByPool)
    .map(([id, p]) => `池 ${id}：红 ${p.red} / 总 ${p.total}`).join('；');
  const jointWord = cm.feasible === false
    ? '合同系统无解（订单总量或配比与库存不相容）'
    : cm.jointCommitmentsFeasible
      ? '各订单的最低配比可同时兑现'
      : '各订单的最低配比不能同时兑现';
  lines.push(`联合守恒（合同口径）：最低红量需求 ${cm.contractArithmetic.demandRed}，订单总量 ${cm.contractArithmetic.demandTotal}；${supplyDesc}。${jointWord}。`);
  for (const o of am.orders) {
    const v = o.verdict;
    if (v?.hasCommitment) {
      lines.push(`订单 ${o.orderId}（约定 ${v.minRed}，实际批次 ${o.batchQuantity}，依据 ${o.quantityBasis}）：可证比例 ${o.ratioRange.lo}~${o.ratioRange.hi}，判定 ${v.status}。`);
    }
  }
  if (am.commonFraction) lines.push(`确认充分混合覆盖的出批共享共同比例范围 ${am.commonFraction.lo}~${am.commonFraction.hi}。`);
  for (const d of report.disputes) lines.push(`争议 ${d.id}（${d.kind}）：${d.title}（独立记录 ${d.recordId}）。`);
  if (report.whatIf?.jointCommitmentsFeasible) {
    lines.push(`反事实：显式接入独立新池 ${report.controlChecks?.separatePool?.poolId ?? 'X'} 并打通到订单 ${report.whatIf.linkedOrder ?? '后单'} 后，联合承诺转为可行（主池单池仍不可行）。`);
  } else if (report.whatIf) {
    lines.push(`反事实：接入独立新池 ${report.controlChecks?.separatePool?.poolId ?? 'X'} 后联合承诺仍不可行。`);
  }
  return lines.join('\n');
}

export function buildReport(scenario, ledger, opts = {}) {
  const contract = stripModel(analyzeLens(scenario, ledger, { mode: 'contract' }));
  const actualMixed = stripModel(analyzeLens(scenario, ledger, { mode: 'actual', useMix: true }));
  const actualUnmixed = stripModel(analyzeLens(scenario, ledger, { mode: 'actual', useMix: false }));
  const contractPlan = greedyPlan(scenario, ledger, { mode: 'contract' });
  const currentPlan = greedyPlan(scenario, ledger, { mode: 'actual' });

  const coverage = {};
  const sampleSpans = {};
  for (const o of scenario.orders) {
    sampleSpans[o.id] = ledger.sampleSpanFor(o.id);
    coverage[o.id] = ledger.mixCoverageFor(o.id);
  }

  const report = {
    format: 'water-drill-report/1',
    name: scenario.name,
    generatedBy: 'water-drill-allocation',
    scenario: scenarioView(scenario),
    coverage,
    sampleSpans,
    chainValid: ledger.verifyChain(),
    ledger: ledger.toJSON(),
    analysis: { contract, actualMixed, actualUnmixed },
    plans: { contract: contractPlan, current: currentPlan },
    snapshots: opts.snapshots === false ? [] : buildSnapshots(scenario),
    controlChecks: buildControlChecks(scenario, ledger),
    whatIf: buildWhatIf(scenario),
    disputes: ledger.disputes,
    unattributed: ledger.unattributed,
  };
  report.summary = { headline: buildHeadline(report), findings: buildFindings(report) };
  return report;
}

export function analyzeScenario(input, opts = {}) {
  const scenario = isNormalizedScenario(input) ? input : normalizeScenario(input);
  const ledger = new ReceptionLedger(scenario);
  ledger.applyAll();
  return buildReport(scenario, ledger, opts);
}

export async function analyzeFile(path, opts = {}) {
  const scenario = await loadScenarioFile(path);
  return analyzeScenario(scenario, opts);
}

export { traceCommitment };
