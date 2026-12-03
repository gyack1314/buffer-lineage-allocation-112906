// Outlet-station reception ledger (出水站接收台账).
//
// Rule enforced here: the station accepts an order first and only later returns
// the actual-received (实收) record. Receipts are append-only and immutable:
// a late mixing report may narrow the *composition range* of an already sent
// lot but can never change its quantity or move its volume to another order.
//
// Every state change is written to a tamper-evident chain of independent
// records (sha256 over canonical JSON + previous digest), which can be exported
// as retainable dispute evidence.

import { createHash } from 'node:crypto';
import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Rat } from './rational.mjs';
import { Interval, combineMeasurements, spanContains } from './interval.mjs';

export function canonicalJSON(value) {
  // Deterministic serialization for chain digests. Rat values render as their
  // exact text; class ranges expose toJSON. Key order follows construction,
  // which is stable for every record produced by this ledger.
  return JSON.stringify(value, (key, v) => (v instanceof Rat ? v.toString() : v));
}

export function digestOf(payload, prevDigest) {
  return createHash('sha256').update(canonicalJSON({ payload, prevDigest })).digest('hex');
}

let recordSeq = 0;

export class ReceptionLedger {
  constructor(scenario) {
    this.scenario = scenario;
    this.records = [];
    this.chainTip = 'GENESIS';
    this.orderState = new Map();
    this.poolState = new Map(scenario.pools.map(p => [p.id, { ...p, sources: p.sources.map(s => ({ ...s })) }]));
    this.mixReports = [];
    this.deviceReports = [];
    this.gaps = [];
    this.unattributed = [];
    this.disputes = [];
    this.disputeKeys = new Set();
    this.applied = [];
    for (const order of scenario.orders) this.#ensureOrder(order);
    if (scenario.mixSeed) {
      this.mixReports.push({ seq: -1, mixed: false, status: scenario.mixSeed.status, span: scenario.mixSeed.span, seed: true });
    }
  }

  #ensureOrder(order) {
    if (!this.orderState.has(order.id)) {
      this.orderState.set(order.id, {
        id: order.id,
        poolId: order.poolId,
        size: order.size,
        minRed: order.minRed,
        acceptPolicy: order.acceptPolicy,
        acceptProvenMinimum: order.acceptProvenMinimum,
        accepted: false,
        acceptedSeq: null,
        outReports: [],
        receipts: [],
        recheckSeqs: [],
      });
    }
    return this.orderState.get(order.id);
  }

  /** Append an independent, chain-linked record and return it. */
  record(kind, payload, extra = {}) {
    recordSeq += 1;
    const id = extra.id ?? `REC-${String(recordSeq).padStart(4, '0')}`;
    const rec = {
      id,
      kind,
      seq: extra.seq ?? null,
      orderId: extra.orderId ?? payload?.orderId ?? null,
      at: extra.at ?? null,
      payload,
      prevDigest: this.chainTip,
      digest: null,
    };
    rec.digest = digestOf({ id, kind, seq: rec.seq, orderId: rec.orderId, payload }, this.chainTip);
    this.chainTip = rec.digest;
    this.records.push(rec);
    return rec;
  }

  verifyChain() {
    let prev = 'GENESIS';
    for (const rec of this.records) {
      const expected = digestOf(
        { id: rec.id, kind: rec.kind, seq: rec.seq, orderId: rec.orderId, payload: rec.payload }, prev);
      if (rec.prevDigest !== prev || rec.digest !== expected) return false;
      prev = rec.digest;
    }
    return true;
  }

  applyAll() {
    return this.applyEvents(this.scenario.events);
  }

  /** Replay an ordered slice of events and reconcile receipts/disputes. */
  applyEvents(events) {
    for (const ev of events) this.applyEvent(ev);
    return this.reconcile();
  }

  applyEvent(ev) {
    this.applied.push(ev);
    switch (ev.type) {
      case 'accept': return this.#onAccept(ev);
      case 'out': return this.#onOut(ev);
      case 'received': return this.#onReceived(ev);
      case 'mixReport': return this.#onMixReport(ev);
      case 'recheck': return this.#onRecheck(ev);
      case 'flowbox': return this.#onFlowReport(ev);
      case 'disconnect': case 'gap': return this.#onDisconnect(ev);
      case 'addPool': return this.#onAddPool(ev);
      case 'addOrder': return this.#onAddOrder(ev);
      default:
        this.record('unhandled-event', { type: ev.type }, { seq: ev.seq });
    }
    return null;
  }

  #onAccept(ev) {
    const st = this.#ensureOrder({ id: ev.orderId, poolId: this.scenario.pools[0]?.id ?? 'main', size: null, minRed: null });
    if (st.receipts.length) {
      // Reception must follow acceptance.
      const d = this.#raiseDispute('accept-after-receipt', ev.orderId,
        `订单 ${ev.orderId} 的受理事件晚于实收记录`, { seq: ev.seq });
      return d;
    }
    st.accepted = true;
    st.acceptedSeq = ev.seq;
    return this.record('acceptance', { orderId: ev.orderId, seq: ev.seq }, { seq: ev.seq, orderId: ev.orderId });
  }

  #onOut(ev) {
    const st = this.#ensureOrder({ id: ev.orderId, poolId: this.scenario.pools[0]?.id ?? 'main', size: null, minRed: null });
    const report = { seq: ev.seq, range: ev.range, deviceId: ev.deviceId, route: ev.route, span: ev.span };
    st.outReports.push(report);
    const rec = this.record('meter-out-range', {
      orderId: ev.orderId,
      range: ev.range.toJSON(),
      deviceId: ev.deviceId, route: ev.route, span: ev.span,
    }, { seq: ev.seq, orderId: ev.orderId });
    report.recordId = rec.id;
    return rec;
  }

  #onReceived(ev) {
    const st = this.#ensureOrder({ id: ev.orderId, poolId: this.scenario.pools[0]?.id ?? 'main', size: null, minRed: null });
    const rec = this.record('actual-receipt', {
      orderId: ev.orderId,
      amount: ev.amount.toString(),
      stationId: ev.stationId,
      clientRecordId: ev.recordId,
    }, { seq: ev.seq, orderId: ev.orderId });
    st.receipts.push({ seq: ev.seq, amount: ev.amount, recordId: rec.id, stationId: ev.stationId });
    if (!st.accepted) {
      this.#raiseDispute('receipt-without-accept', ev.orderId,
        `订单 ${ev.orderId} 先回实收（${ev.amount}）后受理，违反先受理后实收`, { seq: ev.seq, receiptRecord: rec.id });
    }
    return rec;
  }

  #onMixReport(ev) {
    const entry = { seq: ev.seq, mixed: ev.mixed, span: ev.span, confirmedSameBatch: ev.confirmedSameBatch, poolId: ev.poolId ?? this.scenario.pools[0]?.id ?? 'main' };
    this.mixReports.push(entry);
    return this.record('mix-report', { mixed: ev.mixed, span: ev.span, confirmedSameBatch: ev.confirmedSameBatch },
      { seq: ev.seq });
  }

  #onRecheck(ev) {
    const st = this.#ensureOrder({ id: ev.orderId, poolId: this.scenario.pools[0]?.id ?? 'main', size: null, minRed: null });
    st.recheckSeqs.push(ev.seq);
    return this.record('recheck', { orderId: ev.orderId, seq: ev.seq }, { seq: ev.seq, orderId: ev.orderId });
  }

  #onFlowReport(ev) {
    const r = ev.report;
    this.deviceReports.push({ seq: ev.seq, ...r });
    const rec = this.record('device-report', r, { seq: ev.seq, orderId: r.orderId });
    if (r.orderId) {
      const st = this.#ensureOrder({ id: r.orderId, poolId: r.poolId, size: null, minRed: null });
      // Only a batch-level `amount` range is a whole-batch meter reading.
      // Segment `delta` ticks are telemetry increments stored in deviceReports.
      if (r.amount) st.outReports.push({ seq: ev.seq, range: r.amount, deviceId: r.deviceId, route: r.route, span: r.sample?.span ?? null, recordId: rec.id });
    }
    if (r.mix?.mixed && r.mix.span) {
      this.mixReports.push({ seq: ev.seq, mixed: true, span: r.mix.span, poolId: r.poolId, deviceId: r.deviceId });
    }
    if (r.gap) this.#registerGap({ ...r.gap, seq: ev.seq, deviceId: r.deviceId, poolId: r.poolId, orderId: r.orderId ?? null, evidenceRecord: rec.id });
    return rec;
  }

  #onDisconnect(ev) {
    this.gaps.push({ seq: ev.seq, deviceId: ev.deviceId, segment: ev.segment, factor: ev.factor.toString(), note: ev.note });
    this.record('device-disconnect', { deviceId: ev.deviceId, segment: ev.segment, factor: ev.factor.toString(), note: ev.note }, { seq: ev.seq });
    this.#registerGap({
      seq: ev.seq, deviceId: ev.deviceId, segment: ev.segment, factor: ev.factor,
      reportedDelta: ev.reportedDelta, expectedDelta: ev.expectedDelta,
    });
  }

  /**
   * A disconnect that halves a segment's readings leaves real received volume
   * whose source lineage cannot be established. Reserve that share instead of
   * forcing it onto red/clear or onto a later order.
   */
  #registerGap(g) {
    const factor = g.factor instanceof Rat ? g.factor : Rat.from(g.factor ?? 0.5);
    let quantity = null;
    if (g.expectedDelta != null && g.reportedDelta != null) {
      quantity = g.expectedDelta.sub(g.reportedDelta).max(Rat.from(0));
    } else if (g.reportedDelta != null && factor.lt(1)) {
      // reported = factor * actual  =>  missing = reported * (1/factor - 1)
      const missingFactor = Rat.from(1).div(factor).sub(Rat.from(1));
      quantity = g.reportedDelta.mul(missingFactor);
    }
    const lot = {
      id: `UNATTR-${String(this.unattributed.length + 1).padStart(3, '0')}`,
      poolId: g.poolId ?? this.scenario.pools[0]?.id ?? 'main',
      orderId: g.orderId ?? null,
      deviceId: g.deviceId ?? null,
      segment: g.segment ?? null,
      factor: factor.toString(),
      quantity: quantity ? quantity.toString() : null,
      reason: 'disconnect-halved-readings',
      seq: g.seq ?? null,
      evidenceRecord: g.evidenceRecord ?? null,
    };
    this.unattributed.push(lot);
    this.record('unattributed-reserve', lot, { seq: g.seq ?? null });
    return lot;
  }

  #onAddPool(ev) {
    const p = ev.pool;
    if (this.poolState.has(p.id)) throw new Error(`pool ${p.id} already onboarded`);
    this.scenario.pools.push(p);
    this.poolState.set(p.id, { ...p, sources: p.sources.map(s => ({ ...s })) });
    return this.record('add-pool', { poolId: p.id, sources: p.sources.map(s => ({ id: s.id, amount: s.amount.toJSON(), purity: s.purity.toString() })) }, { seq: ev.seq });
  }

  #onAddOrder(ev) {
    const o = ev.order;
    if (this.orderState.has(o.id)) throw new Error(`order ${o.id} already exists`);
    this.scenario.orders.push(o);
    this.#ensureOrder(o);
    return this.record('add-order', { orderId: o.id, size: o.size.toString(), minRed: o.minRed?.toString() ?? null, poolId: o.poolId }, { seq: ev.seq, orderId: o.id });
  }

  #raiseDispute(kind, orderId, title, facts) {
    const key = `${kind}:${orderId}`;
    if (this.disputeKeys.has(key)) {
      return this.disputes.find(d => `${d.kind}:${d.orderId}` === key) ?? null;
    }
    this.disputeKeys.add(key);
    const rec = this.record('dispute', { kind, orderId, title, facts }, { orderId });
    const dispute = {
      id: `DISP-${String(this.disputes.length + 1).padStart(3, '0')}`,
      kind, orderId, title, facts,
      recordId: rec.id,
      evidence: this.#evidenceFor(orderId),
    };
    this.disputes.push(dispute);
    return dispute;
  }

  #evidenceFor(orderId) {
    return this.records
      .filter(r => r.orderId === orderId && ['acceptance', 'meter-out-range', 'actual-receipt', 'mix-report', 'recheck', 'dispute'].includes(r.kind))
      .map(r => ({ recordId: r.id, kind: r.kind, seq: r.seq, digest: r.digest?.slice(0, 12) }));
  }

  /** Cross-check receipts against metered ranges and contractual sizes. */
  reconcile() {
    for (const st of this.orderState.values()) {
      const order = this.scenario.orders.find(o => o.id === st.id);
      const received = st.receipts.length ? st.receipts[st.receipts.length - 1].amount : null;
      st.received = received;

      const measured = combineMeasurements(st.outReports.map(r => r.range));
      st.outRange = measured?.range ?? null;
      st.meterConflict = measured?.conflict ?? false;

      if (st.receipts.length && !st.accepted) {
        // already raised at event time
      }
      if (received != null && order?.size) {
        if (received.lt(order.size)) {
          this.#raiseDispute('short-receipt', st.id,
            `订单 ${st.id} 实收 ${received} 少于约定 ${order.size}，差额 ${order.size.sub(received)}`,
            { ordered: order.size.toString(), received: received.toString(), shortfall: order.size.sub(received).toString() });
        } else if (received.gt(order.size)) {
          this.#raiseDispute('over-receipt', st.id,
            `订单 ${st.id} 实收 ${received} 多于约定 ${order.size}`,
            { ordered: order.size.toString(), received: received.toString(), excess: received.sub(order.size).toString() });
        }
        if (st.outRange && !st.outRange.contains(received)) {
          this.#raiseDispute('meter-receipt-mismatch', st.id,
            `订单 ${st.id} 实收 ${received} 落在出水计量范围 ${st.outRange} 之外`,
            { received: received.toString(), outRange: st.outRange.toJSON() });
        }
      }
      if (st.meterConflict) {
        this.#raiseDispute('meter-range-conflict', st.id,
          `订单 ${st.id} 的多段出水计量范围互不相交`,
          { ranges: st.outReports.map(r => r.range.toJSON()) });
      }
    }
    return this.disputes;
  }

  /** Sample window for an order: outlet descriptor span, latest out span, or
   *  the span carried by its flow-box reports. */
  sampleSpanFor(orderId) {
    const desc = this.scenario.outlets[orderId];
    if (desc?.span) return desc.span;
    const st = this.orderState.get(orderId);
    for (let i = st?.outReports.length - 1 ?? -1; i >= 0; i--) {
      if (st.outReports[i].span) return st.outReports[i].span;
    }
    for (let i = this.deviceReports.length - 1; i >= 0; i--) {
      const r = this.deviceReports[i];
      if (r.orderId === orderId && r.sample?.span) return r.sample.span;
    }
    return null;
  }

  /** Confirmed-mix reports whose window covers this order's sample window
   *  in the same pool. Unknown/seed status never counts as confirmation. */
  mixCoverageFor(orderId) {
    const st = this.orderState.get(orderId);
    const span = this.sampleSpanFor(orderId);
    return this.mixReports
      .filter(m => m.mixed === true && m.span)
      .filter(m => (m.poolId ?? this.scenario.pools[0]?.id ?? 'main') === (st?.poolId ?? this.scenario.pools[0]?.id))
      .map(m => ({
        seq: m.seq, span: m.span, confirmedSameBatch: Boolean(m.confirmedSameBatch),
        covers: span ? spanContains(m.span, span) : null,
        sampleSpan: span,
      }));
  }

  /** Current immutable settled quantity for an order (station 实收档). */
  settledQuantity(orderId) {
    const st = this.orderState.get(orderId);
    return st?.received ?? null;
  }

  async writeRecords(directory, baseName = 'ledger-records') {
    await mkdir(directory, { recursive: true });
    const bundle = {
      scenario: this.scenario.name,
      generatedBy: 'water-drill-ledger',
      chainValid: this.verifyChain(),
      tip: this.chainTip,
      records: this.records,
      disputes: this.disputes,
      unattributed: this.unattributed,
    };
    const jsonPath = join(directory, `${baseName}.json`);
    const jsonlPath = join(directory, `${baseName}.jsonl`);
    await writeFile(jsonPath, JSON.stringify(bundle, null, 2) + '\n', 'utf-8');
    await writeFile(jsonlPath, this.records.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf-8');
    return { jsonPath, jsonlPath, count: this.records.length };
  }

  toJSON() {
    return {
      chainValid: this.verifyChain(),
      records: this.records,
      orderState: [...this.orderState.values()].map(st => ({
        id: st.id, poolId: st.poolId, size: st.size?.toString() ?? null,
        minRed: st.minRed?.toString() ?? null,
        accepted: st.accepted, acceptedSeq: st.acceptedSeq,
        outReports: st.outReports.map(r => ({ seq: r.seq, range: r.range.toJSON(), route: r.route, span: r.span, recordId: r.recordId })),
        receipts: st.receipts.map(r => ({ seq: r.seq, amount: r.amount.toString(), recordId: r.recordId })),
        received: st.received?.toString() ?? null,
        outRange: st.outRange?.toJSON() ?? null,
        recheckSeqs: st.recheckSeqs,
      })),
      mixReports: this.mixReports,
      deviceReports: this.deviceReports,
      gaps: this.gaps,
      unattributed: this.unattributed,
      disputes: this.disputes,
    };
  }
}

// Re-exported for callers that only need interval combining.
export { Interval };
