// Plain-text / Markdown rendering of analysis reports for the CLI and the
// local simulation explanation.

import { traceCommitment } from './analyze.mjs';

const fmtRange = r => {
  if (r == null) return '?';
  if (Array.isArray(r)) return `${r[0]}~${r[1]}`;
  return `${r.lo}~${r.hi}`;
};

export function renderReportText(report) {
  const out = [];
  out.push(`# 水运演练配比分析：${report.name}`);
  out.push('');
  out.push('## 结论');
  out.push(report.summary.headline.split('\n').map(l => `- ${l}`).join('\n'));
  out.push('');
  out.push('## 关键发现');
  for (const f of report.summary.findings) {
    out.push(`- [${f.severity}] ${f.code}${f.orderId ? `（${f.orderId}）` : ''}：${f.message}`);
  }
  out.push('');

  out.push('## 池与进水累计');
  for (const p of report.scenario.pools) {
    out.push(`- 池 ${p.id}：` + p.sources.map(s =>
      `${s.id} 累计 ${fmtRange(s.amount)}（红纯度 ${s.purity}${s.route ? `，通路 ${s.route}` : ''}）`).join('；'));
  }
  out.push('');

  const lens = report.analysis.actualMixed;
  out.push('## 各订单可证明比例（最终证据：实收 + 补来搅拌读数）');
  out.push('| 订单 | 批次量(依据) | 混合耦合 | 可证红比例 | 可证红量 | 承诺 | 判定 |');
  out.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const o of lens.orders) {
    const v = o.verdict;
    out.push(`| ${o.orderId} | ${o.batchQuantity}（${o.quantityBasis}） | ${o.mixCoupled ? '共同区间' : '未耦合'} | ${fmtRange(o.ratioRange)} | ${fmtRange(o.redRange)} | ${v?.minRed ?? '—'} | ${v?.status ?? '—'} |`);
  }
  if (lens.commonFraction) out.push(`\n确认充分混合的共同比例范围：${fmtRange(lens.commonFraction)}。`);
  out.push('');

  out.push('## 合同口径联合守恒');
  const c = report.analysis.contract;
  out.push(`- 最低红量需求 ${c.contractArithmetic.demandRed} / 总需求 ${c.contractArithmetic.demandTotal}；各池供给 ${JSON.stringify(c.contractArithmetic.supplyByPool)}`);
  out.push(`- 所有订单同时满足最低配比：${c.jointCommitmentsFeasible ? '可行' : '不可行'}`);
  out.push('');

  out.push('## 分配方案（优先级：受理顺序）');
  for (const [kind, plan] of [['合同计划', report.plans.contract], ['当前状态计划', report.plans.current]]) {
    out.push(`### ${kind}（mode=${plan.mode}，feasible=${plan.feasible}）`);
    out.push(`- 总量：${JSON.stringify(plan.totals)}`);
    for (const l of plan.lots) {
      const parts = l.assignments.map(a => `${a.sourceId}=${a.amount}（红 ${a.red}）`).join('，');
      out.push(`- 订单 ${l.orderId}：批次 ${l.quantity}${l.locked ? '（已实收锁定）' : '（未发可调）'}${l.reserveQuantity !== '0' ? `，断连预留 ${l.reserveQuantity}` : ''}；分配 ${parts || '—'}；归属比例 ${l.ratio}；承诺 ${l.minRed ?? '—'} 达成=${l.meetsCommitment === null ? '无承诺' : l.meetsCommitment ? '是' : '否'}${l.redShortfall && l.redShortfall !== '0' ? `；红缺口 ${l.redShortfall}` : ''}`);
    }
    if (plan.residuals.length) out.push(`- 池内剩余：${plan.residuals.map(r => `${r.poolId}/${r.sourceId}=${r.remaining}`).join('，')}`);
    if (plan.unattributedReserve.length) out.push(`- 未落实来源预留：${plan.unattributedReserve.map(r => `${r.poolId}:${r.quantity}`).join('，')}`);
    for (const n of plan.notes) out.push(`- 备注：${n}`);
  }
  out.push('');

  if (report.snapshots?.length) {
    out.push('## 时间线候选收窄');
    for (const s of report.snapshots) {
      const ratios = Object.entries(s.ratios).map(([id, r]) => `${id}:${fmtRange(r.ratioRange)}${r.mixCoupled ? '[混]' : ''}`).join(' ');
      out.push(`- #${s.seq} ${s.summary}${s.mixConfirmed ? '（已有混合确认）' : ''} → ${ratios}`);
    }
    out.push('');
  }

  if (report.disputes.length) {
    out.push('## 争议与独立记录');
    for (const d of report.disputes) {
      out.push(`- ${d.id} [${d.kind}] 订单 ${d.orderId}：${d.title}；独立记录 ${d.recordId}`);
    }
    out.push(`- 记录哈希链校验：${report.chainValid ? '通过' : '失败'}（共 ${report.ledger.records.length} 条）`);
    out.push('');
  }

  if (report.unattributed.length) {
    out.push('## 断连预留份额');
    for (const u of report.unattributed) {
      out.push(`- ${u.id} 池 ${u.poolId}${u.orderId ? ` 订单 ${u.orderId}` : ''} 设备 ${u.deviceId ?? '?'} 段 ${JSON.stringify(u.segment)}：预留 ${u.quantity ?? '未知'}（系数 ${u.factor}），记录 ${u.evidenceRecord ?? '—'}`);
    }
    out.push('');
  }

  if (report.controlChecks) {
    out.push('## 内置控制项');
    if (report.controlChecks.separatePool) {
      const sp = report.controlChecks.separatePool;
      out.push(`- 独立新池 ${sp.poolId}：库存 ${JSON.stringify(sp.inventory)}；${sp.note}`);
    }
    if (report.controlChecks.fullHomogeneous) {
      const fh = report.controlChecks.fullHomogeneous;
      out.push(`- 充分混合控制 ${JSON.stringify(fh.report)}；覆盖 ${JSON.stringify(fh.coverage)}`);
    }
    out.push('');
  }

  if (report.whatIf) {
    out.push('## 反事实：接入新池并打通通路');
    out.push(`- ${report.whatIf.description}`);
    out.push(`- 联合承诺可行：${report.whatIf.jointCommitmentsFeasible}`);
    for (const l of report.whatIf.plan.lots) {
      out.push(`  - 订单 ${l.orderId}：比例 ${l.ratio}，达成 ${l.meetsCommitment ? '是' : '否'}；${l.assignments.map(a => `${a.poolId}/${a.sourceId}=${a.amount}`).join('，')}`);
    }
    out.push('');
  }

  out.push('## 追踪');
  out.push('使用 `node drill.mjs trace <case.json> <订单号>` 可从一项配比承诺逐步追到进水累计、通路、样本区间、混合证据、计量、实收档与可证明范围。');
  return out.join('\n');
}

export function renderTraceText(trace) {
  const out = [];
  out.push(`# 配比承诺追踪：订单 ${trace.orderId}（约定 ${trace.commitment.minRed} / 批次 ${trace.commitment.size}）`);
  if (trace.conclusion) {
    out.push(`判定：${trace.conclusion.status}；可证比例范围 ${trace.conclusion.provenRatioRange[0]}~${trace.conclusion.provenRatioRange[1]}（achievable=${trace.conclusion.achievable}, guaranteed=${trace.conclusion.guaranteed}）`);
  }
  out.push('');
  for (const c of trace.chain) {
    out.push(`## ${c.step} — ${c.title}`);
    out.push('```json');
    out.push(JSON.stringify(c.detail, null, 2));
    out.push('```');
    if (c.refs?.length) out.push(`证据引用：${c.refs.join(', ')}`);
    out.push('');
  }
  return out.join('\n');
}

export function renderTraceFor(report, orderId) {
  return renderTraceText(traceCommitment(report, orderId));
}
