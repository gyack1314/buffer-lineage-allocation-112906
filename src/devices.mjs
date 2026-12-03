// Local simulated flow boxes (流量盒).
//
// Each simulated device reports the four facts the drill requires:
//   - cumulative in/out totals (进出累计), with running counters;
//   - the true route / physical path (真正通路, e.g. left/right to an order);
//   - mixing state (搅拌状态) and the sample interval (样本区间);
//   - a disconnect/gap segment whose readings are halved (少一半).
//
// A declarative `deviceScript` in a scenario drives the boxes; the canonical
// case dialect gets a script synthesized from its inlets/outlets/events so the
// same pipeline ingests simulated telemetry for the shipped case.

import { Rat } from './rational.mjs';
import { normalizeScenario, normalizeEvent } from './model.mjs';
import { ReceptionLedger } from './ledger.mjs';
import { buildReport } from './analyze.mjs';

export class SimulatedFlowBox {
  constructor(spec = {}) {
    this.deviceId = String(spec.deviceId ?? spec.id ?? 'flowbox');
    this.kind = spec.kind === 'inlet' || spec.direction === 'in' ? 'inlet' : 'outlet';
    this.poolId = String(spec.poolId ?? 'main');
    this.orderId = spec.orderId ?? null;
    this.route = spec.route ?? null;
    this.cumulative = Rat.from(0);
    this.reports = [];
  }

  /** Advance one tick; returns the normalized-ish report object (plain data). */
  tick(tick = {}, seq = 0) {
    const at = tick.at ?? seq;
    let reportedDelta = tick.delta !== undefined && tick.delta !== null ? Rat.from(tick.delta) : null;
    let gap = null;

    if (tick.gap) {
      const g = tick.gap;
      const factor = Rat.from(g.factor ?? g.missingFactor ?? 0.5);
      const actual = g.actualDelta !== undefined ? Rat.from(g.actualDelta)
        : g.expectedDelta !== undefined ? Rat.from(g.expectedDelta) : null;
      let reported = g.reportedDelta !== undefined ? Rat.from(g.reportedDelta)
        : actual !== null ? actual.mul(factor) : reportedDelta;
      if (reportedDelta === null && reported !== null) reportedDelta = reported;
      gap = {
        segment: Array.isArray(g.segment) ? [Number(g.segment[0]), Number(g.segment[1])] : null,
        factor: factor.toString(),
        reportedDelta: reported?.toString() ?? null,
        expectedDelta: actual?.toString() ?? (g.expectedDelta !== undefined ? Rat.from(g.expectedDelta).toString() : null),
      };
    }

    if (reportedDelta !== null) this.cumulative = this.cumulative.add(reportedDelta);

    const report = {
      deviceId: this.deviceId,
      poolId: this.poolId,
      orderId: this.orderId,
      kind: this.kind,
      at,
      cumulative: [this.cumulative.toString(), this.cumulative.toString()],
      delta: reportedDelta !== null ? [reportedDelta.toString(), reportedDelta.toString()] : null,
      amount: tick.amount !== undefined && tick.amount !== null ? tick.amount : null,
      route: tick.route ?? this.route,
      sample: tick.sampleSpan ? { span: [Number(tick.sampleSpan[0]), Number(tick.sampleSpan[1])] }
        : (tick.sample ? tick.sample : null),
      mix: tick.mix ?? null,
      gap,
      simulated: true,
    };
    this.reports.push(report);
    return report;
  }
}

/** Execute a device script against a live ledger; returns emitted events. */
export function executeDeviceScript(scenario, ledger, script) {
  const emitted = [];
  let seq = scenario.events.length;
  for (const spec of script) {
    const box = new SimulatedFlowBox(spec);
    for (const tick of spec.ticks ?? []) {
      const report = box.tick(tick, seq);
      const ev = normalizeEvent({ type: 'flowbox', report }, seq);
      ledger.applyEvent(ev);
      emitted.push({ seq: ev.seq, deviceId: box.deviceId, report });
      seq += 1;
    }
  }
  return emitted;
}

/** Synthesize a device script for the shipped case.json dialect. */
export function canonicalScriptFromCase(raw) {
  const poolId = String(raw.poolId ?? 'main');
  const script = [];
  for (const inlet of raw.inlets ?? []) {
    script.push({
      deviceId: `fb-in-${inlet.id}`,
      kind: 'inlet',
      poolId,
      route: `${inlet.id}-line`,
      ticks: [{ at: 0, delta: inlet.amount, mix: { status: 'unknown', span: raw.mixed?.span ?? null } }],
    });
  }
  for (const [orderId, desc] of Object.entries(raw.outlets ?? {})) {
    const outEvent = (raw.events ?? []).find(e => Array.isArray(e) && e[0] === 'out' && e[1] === orderId);
    const ticks = [{
      at: desc.span?.[0] ?? 1,
      route: desc.route ?? null,
      sampleSpan: desc.span ?? null,
      // Batch-level meter range is carried when the case already has an `out`
      // event for this order; segment telemetry itself stays additive.
      amount: outEvent ? outEvent[2] : null,
    }];
    script.push({
      deviceId: desc.deviceId ?? `fb-out-${orderId}`,
      kind: 'outlet',
      poolId: desc.poolId ?? poolId,
      orderId,
      route: desc.route ?? null,
      ticks,
    });
  }
  return script;
}

/**
 * Full local simulation: normalize the scenario, replay its station timeline,
 * drive the simulated flow boxes (declared script or synthesized canonical
 * script), and build the analysis report.
 */
export function runSimulation(raw, options = {}) {
  const scenario = normalizeScenario(raw, { sourceFile: options.sourceFile ?? null });
  const ledger = new ReceptionLedger(scenario);
  ledger.applyEvents(scenario.events);

  const script = scenario.raw.deviceScript
    ?? (Array.isArray(raw.inlets) ? canonicalScriptFromCase(scenario.raw) : null);
  const emissions = script ? executeDeviceScript(scenario, ledger, script) : [];

  const report = buildReport(scenario, ledger, { snapshots: true });
  return {
    scenario,
    ledger,
    script: script ?? null,
    emissions,
    deviceReports: emissions.map(e => e.report),
    report,
  };
}
