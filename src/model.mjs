// Scenario ingestion / normalization.
//
// Two dialects are accepted:
//   1. The offline drill dialect used by inputs/case.json:
//      { inlets:[{id,amount,purity}], orders:{A:{size,minRed}}, mixed:{span,status},
//        outA:[lo,hi], events:[...], outlets:{A:{span,route}}, control:{...} }
//   2. The rich device dialect for newly onboarded pools / orders / reports:
//      { pools:[{id,sources:[{id,amount,purity,...}]}], orders:[{id,poolId,size,minRed}],
//        reports:[...flow box reports...], events:[...] }
//
// The existing inspect-inputs.mjs stays responsible for directory / outer JSON
// checks; this module owns domain validation.

import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { Rat } from './rational.mjs';
import { asInterval, asSpan } from './interval.mjs';

export class ScenarioError extends Error {}

function pick(obj, ...keys) {
  for (const k of keys) if (obj[k] !== undefined) return obj[k];
  return undefined;
}

function normalizePurity(source) {
  if (source.purity !== undefined) return Rat.from(source.purity);
  if (source.composition && source.composition.red !== undefined) return Rat.from(source.composition.red);
  const color = String(source.color ?? source.marker ?? source.id ?? '').toLowerCase();
  if (color === 'red' || color === 'dyed' || color === '着色') return Rat.from(1);
  return Rat.from(0); // clear / unmarked
}

function normalizeSource(raw, poolId) {
  const amount = asInterval(pick(raw, 'amount', 'volume', 'total'), `source ${raw.id ?? '?'}.amount`);
  return {
    id: String(raw.id ?? raw.sourceId ?? 'source'),
    poolId,
    amount, // Interval (point when exact)
    purity: normalizePurity(raw),
    route: raw.route ?? raw.path ?? null,
    deviceId: raw.deviceId ?? raw.device ?? null,
    cumulative: raw.cumulative === undefined ? null : asInterval(raw.cumulative, 'cumulative'),
    note: raw.note ?? null,
  };
}

function normalizePool(raw, index) {
  const id = String(raw.id ?? raw.poolId ?? `pool-${index + 1}`);
  const rawSources = raw.sources ?? raw.inlets ?? [];
  if (!Array.isArray(rawSources) || !rawSources.length) {
    throw new ScenarioError(`pool ${id}: needs at least one source/inlet`);
  }
  const initial = raw.initial ?? raw.stock ?? null;
  return {
    id,
    sources: rawSources.map(s => normalizeSource(s, id)),
    initial: initial ? {
      total: Rat.from(pick(initial, 'total', 'amount') ?? 0),
      red: Rat.from(pick(initial, 'red', 'marker') ?? 0),
    } : { total: Rat.from(0), red: Rat.from(0) },
    route: raw.route ?? null,
  };
}

function parseMinRed(value, orderId) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && /^\d+\/\d+$/.test(value.trim())) return Rat.from(value.trim());
  const r = Rat.from(value);
  if (r.sign < 0 || r.gt(Rat.from(1))) throw new ScenarioError(`order ${orderId}: minRed must be within [0,1], got ${value}`);
  return r;
}

function normalizeOrder(raw, index, defaultPool) {
  const id = String(raw.id ?? raw.orderId ?? `order-${index + 1}`);
  const size = Rat.from(pick(raw, 'size', 'quantity', 'amount', 'qty'));
  if (size.sign <= 0) throw new ScenarioError(`order ${id}: size must be positive`);
  const minRed = parseMinRed(pick(raw, 'minRed', 'minRedRatio', 'redMin', 'minimumRed'), id);
  return {
    id,
    poolId: String(pick(raw, 'poolId', 'pool') ?? defaultPool),
    poolIds: Array.isArray(raw.poolIds) ? raw.poolIds.map(String)
      : Array.isArray(raw.pools) ? raw.pools.map(String)
      : undefined,
    size,
    minRed,
    minRedText: pick(raw, 'minRed', 'minRedRatio') === undefined ? null : String(pick(raw, 'minRed', 'minRedRatio')),
    // Some orders explicitly accept a merely-proven minimum ratio or a smaller
    // share when the contracted ratio cannot be fully sourced.
    acceptPolicy: raw.acceptPolicy ?? (raw.acceptPartial ? 'smaller-share' : 'strict'),
    acceptProvenMinimum: Boolean(raw.acceptProvenMinimum ?? raw.onlyProvenMin ?? false),
    note: raw.note ?? null,
    raw,
  };
}

/** Normalize one timeline entry. Array entries follow the case.json event DSL. */
export function normalizeEvent(raw, seq) {
  if (Array.isArray(raw)) {
    const [type, ...args] = raw;
    return normalizeEventObject({ type, args, _array: true }, seq);
  }
  if (raw && typeof raw === 'object' && typeof raw.type === 'string') {
    return normalizeEventObject(raw, seq);
  }
  throw new ScenarioError(`event #${seq}: unsupported event ${JSON.stringify(raw)}`);
}

function normalizeEventObject(e, seq) {
  const type = e.type;
  const args = e.args ?? [];
  const arg = (i, key) => (e[key] !== undefined ? e[key] : args[i]);
  const base = { seq, type, raw: e };
  switch (type) {
    case 'accept':
      return { ...base, orderId: String(arg(0, 'orderId') ?? e.order ?? args[0]) };
    case 'out':
    case 'outflow':
      return {
        ...base,
        orderId: String(arg(0, 'orderId') ?? e.order ?? args[0]),
        range: asInterval(arg(1, 'range') ?? e.amount ?? args[1], `event#${seq}.out`),
        deviceId: e.deviceId ?? null,
        route: e.route ?? null,
        span: e.span ? asSpan(e.span, `event#${seq}.span`) : null,
      };
    case 'received':
    case 'receipt':
      return {
        ...base,
        orderId: String(arg(0, 'orderId') ?? e.order ?? args[0]),
        amount: Rat.from(arg(1, 'amount') ?? e.amount ?? e.quantity ?? args[1]),
        recordId: e.recordId ?? null,
        stationId: e.stationId ?? null,
      };
    case 'mixReport':
    case 'mix':
      return {
        ...base,
        mixed: Boolean(arg(0, 'mixed') ?? e.mixed ?? e.status === true),
        span: asSpan(arg(1, 'span') ?? e.span ?? [0, 0], `event#${seq}.mixReport.span`),
        confirmedSameBatch: Boolean(e.confirmedSameBatch ?? false),
      };
    case 'recheck':
      return { ...base, orderId: String(arg(0, 'orderId') ?? e.order ?? args[0]) };
    case 'disconnect':
    case 'gap':
      return {
        ...base,
        deviceId: e.deviceId ?? arg(0, 'deviceId') ?? null,
        segment: e.segment ? asSpan(e.segment, 'disconnect.segment') : (Array.isArray(arg(1)) ? asSpan(args[1], 'disconnect.segment') : null),
        factor: e.factor !== undefined ? Rat.from(e.factor) : (e.missingFactor !== undefined ? Rat.from(e.missingFactor) : Rat.from(0.5)),
        reportedDelta: e.reportedDelta !== undefined ? Rat.from(e.reportedDelta) : null,
        expectedDelta: e.expectedDelta !== undefined ? Rat.from(e.expectedDelta) : null,
        note: e.note ?? null,
      };
    case 'flowbox':
    case 'report':
      return { ...base, report: normalizeFlowReport(e.report ?? e) };
    case 'addPool':
    case 'pool':
      return { ...base, pool: normalizePool(e.pool ?? e, seq) };
    case 'addOrder':
    case 'order':
      return { ...base, order: normalizeOrder(e.order ?? e, seq, e.poolId ?? 'main') };
    default:
      return { ...base, unknown: true };
  }
}

/** Normalize a flow-box telemetry report (device -> intake gateway). */
export function normalizeFlowReport(r) {
  if (!r || typeof r !== 'object') throw new ScenarioError('flowbox report must be an object');
  const kind = String(r.kind ?? r.direction ?? 'outlet').toLowerCase();
  return {
    deviceId: String(r.deviceId ?? r.id ?? 'flowbox'),
    poolId: String(r.poolId ?? r.pool ?? 'main'),
    orderId: r.orderId ?? r.order ?? null,
    kind: kind === 'inlet' || kind === 'in' ? 'inlet' : 'outlet',
    at: r.at ?? r.seq ?? r.t ?? null,
    cumulative: r.cumulative === undefined ? null : asInterval(r.cumulative, 'cumulative'),
    delta: r.delta === undefined ? null : asInterval(r.delta, 'delta'),
    amount: r.amount === undefined ? null : asInterval(r.amount, 'amount'),
    route: r.route ?? r.path ?? null, // 真正通路
    mix: r.mix == null ? null : {
      status: String(r.mix.status ?? r.mix ?? 'unknown'),
      mixed: r.mix.mixed ?? (r.mix === true || r.mix.status === 'mixed' || r.mix.status === true),
      span: r.mix.span ? asSpan(r.mix.span, 'mix.span') : null,
    },
    sample: r.sample?.span ? { span: asSpan(r.sample.span, 'sample.span') } : (r.span ? { span: asSpan(r.span, 'report.span') } : null),
    gap: r.gap ? {
      segment: r.gap.segment ? asSpan(r.gap.segment, 'gap.segment') : null,
      factor: Rat.from(r.gap.factor ?? r.gap.missingFactor ?? 0.5),
      reportedDelta: r.gap.reportedDelta !== undefined ? Rat.from(r.gap.reportedDelta) : null,
      expectedDelta: r.gap.expectedDelta !== undefined ? Rat.from(r.gap.expectedDelta) : null,
    } : null,
  };
}

export function normalizeScenario(raw, options = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ScenarioError('scenario must be a JSON object');
  }
  const name = String(
    raw.name
    ?? options.name
    ?? (options.sourceFile ? basename(options.sourceFile).replace(/\.json$/i, '') : 'unnamed-scenario'),
  );
  const warnings = [];

  // ---- pools: rich `pools` array, or the case dialect `inlets` -> main ----
  let pools;
  if (Array.isArray(raw.pools) && raw.pools.length) {
    pools = raw.pools.map((p, i) => normalizePool(p, i));
  } else if (Array.isArray(raw.inlets) && raw.inlets.length) {
    pools = [normalizePool({ id: raw.poolId ?? 'main', sources: raw.inlets, initial: raw.initial }, 0)];
  } else {
    throw new ScenarioError('scenario needs `pools` or `inlets`');
  }
  const poolIds = new Set(pools.map(p => p.id));

  // ---- orders: rich array or case map --------------------------------------
  let orders;
  if (Array.isArray(raw.orders) && raw.orders.length) {
    orders = raw.orders.map((o, i) => normalizeOrder(o, i, pools[0].id));
  } else if (raw.orders && typeof raw.orders === 'object') {
    orders = Object.entries(raw.orders).map(([id, o], i) =>
      normalizeOrder({ id, ...(typeof o === 'object' ? o : { size: o }) }, i, pools[0].id));
  } else {
    orders = [];
  }
  for (const o of orders) {
    if (!poolIds.has(o.poolId)) {
      warnings.push(`order ${o.id} references unknown pool ${o.poolId}; routed to ${pools[0].id}`);
      o.poolId = pools[0].id;
    }
  }

  // ---- initial mixing state (case.mixed) -----------------------------------
  let mixSeed = null;
  if (raw.mixed && typeof raw.mixed === 'object') {
    const status = String(raw.mixed.status ?? 'unknown');
    mixSeed = {
      span: raw.mixed.span ? asSpan(raw.mixed.span, 'mixed.span') : null,
      status,
      mixed: status === 'true' || status === 'mixed' || status === 'confirmed' || raw.mixed.mixed === true,
    };
  }

  // ---- outlet device descriptors (case.outlets) ----------------------------
  const outlets = {};
  if (raw.outlets && typeof raw.outlets === 'object') {
    for (const [id, desc] of Object.entries(raw.outlets)) {
      outlets[id] = {
        orderId: id,
        poolId: desc.poolId ?? pools[0].id,
        span: desc.span ? asSpan(desc.span, `outlets.${id}.span`) : null,
        route: desc.route ?? null,
        deviceId: desc.deviceId ?? `fb-out-${id}`,
      };
    }
  }

  // ---- timeline -------------------------------------------------------------
  let events = (Array.isArray(raw.events) ? raw.events : []).map((e, i) => normalizeEvent(e, i));

  // Rich dialect: a batch of flow-box telemetry reports (local simulator or
  // device gateway capture) is replayed as flowbox events.
  if (Array.isArray(raw.reports)) {
    for (const r of raw.reports) {
      events.push(normalizeEvent({ type: 'flowbox', report: r }, events.length));
    }
  }

  // Shorthand top-level out ranges such as `outA: [4,6]` (case dialect).
  for (const [key, value] of Object.entries(raw)) {
    const m = /^out([A-Za-z0-9_]+)$/.exec(key);
    if (!m) continue;
    const orderId = m[1];
    if (!orders.some(o => o.id === orderId)) continue;
    const exists = events.some(e => e.type === 'out' && e.orderId === orderId);
    if (!exists) {
      events.push(normalizeEvent({ type: 'out', orderId, range: value, _shorthand: true }, events.length));
      warnings.push(`synthesized out event from shorthand ${key}`);
    }
  }
  events.sort((a, b) => a.seq - b.seq);
  // re-sequence after synthesis
  events = events.map((e, i) => ({ ...e, seq: i }));

  return {
    format: 'drill-scenario/1',
    name,
    sourceFile: options.sourceFile ?? null,
    pools,
    orders,
    mixSeed,
    outlets,
    events,
    controls: raw.control ?? null,
    raw,
    warnings,
  };
}

export async function loadScenarioFile(path) {
  const text = await readFile(path, 'utf-8');
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ScenarioError(`${path}: invalid JSON: ${error.message}`);
  }
  return normalizeScenario(raw, { sourceFile: path });
}
