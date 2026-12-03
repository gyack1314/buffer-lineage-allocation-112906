// Closed intervals over exact rationals, plus normalization of the several
// range dialects found in device reports and case files ([lo, hi], {lo,hi},
// or a bare point).

import { Rat, ZERO, ONE } from './rational.mjs';

export class Interval {
  constructor(lo, hi) {
    this.lo = lo instanceof Rat ? lo : Rat.from(lo);
    this.hi = hi instanceof Rat ? hi : Rat.from(hi);
    if (this.lo.gt(this.hi)) {
      throw new Error(`Interval: empty range [${this.lo}, ${this.hi}]`);
    }
    Object.freeze(this);
  }

  get width() { return this.hi.sub(this.lo); }
  get mid() { return this.lo.add(this.hi).div(2); }
  contains(v) { const r = v instanceof Rat ? v : Rat.from(v); return this.lo.le(r) && r.le(this.hi); }
  containsInterval(o) { return this.lo.le(o.lo) && o.hi.le(this.hi); }
  intersect(o) {
    const lo = this.lo.max(o.lo);
    const hi = this.hi.min(o.hi);
    if (lo.gt(hi)) return null;
    return new Interval(lo, hi);
  }
  union(o) { return new Interval(this.lo.min(o.lo), this.hi.max(o.hi)); }
  add(o) { return new Interval(this.lo.add(o.lo), this.hi.add(o.hi)); }
  sub(o) { return new Interval(this.lo.sub(o.hi), this.hi.sub(o.lo)); }
  mulRat(r) {
    const k = r instanceof Rat ? r : Rat.from(r);
    if (k.sign >= 0) return new Interval(this.lo.mul(k), this.hi.mul(k));
    return new Interval(this.hi.mul(k), this.lo.mul(k));
  }
  clampTo(lo, hi) {
    const L = Rat.from(lo), H = Rat.from(hi);
    const a = this.lo.max(L), b = this.hi.min(H);
    if (a.gt(b)) return null;
    return new Interval(a, b);
  }
  toJSON() { return [this.lo.toString(), this.hi.toString()]; }
  toString() { return `[${this.lo}, ${this.hi}]`; }
}

export const interval = (lo, hi) => new Interval(lo, hi);
export const point = (v) => new Interval(v, v);

/**
 * Normalize a range value.
 *  - number / numeric string / Rat      -> point interval
 *  - [lo, hi] array                      -> interval
 *  - {lo, hi} / {min, max} / {from, to} -> interval
 *  - Interval                            -> itself
 */
export function asInterval(value, label = 'range') {
  if (value instanceof Interval) return value;
  if (value == null) return null;
  if (typeof value === 'number' || typeof value === 'string' || value instanceof Rat) {
    return point(Rat.from(value));
  }
  if (Array.isArray(value)) {
    if (value.length !== 2) throw new Error(`${label}: expected [lo, hi], got ${JSON.stringify(value)}`);
    return new Interval(Rat.from(value[0]), Rat.from(value[1]));
  }
  if (typeof value === 'object') {
    const lo = value.lo ?? value.min ?? value.from ?? value[0];
    const hi = value.hi ?? value.max ?? value.to ?? value[1];
    if (lo == null || hi == null) {
      throw new Error(`${label}: cannot read bounds from ${JSON.stringify(value)}`);
    }
    return new Interval(Rat.from(lo), Rat.from(hi));
  }
  throw new Error(`${label}: unsupported range ${String(value)}`);
}

/** Combine several measurements of the same quantity: intersection when the
 *  ranges agree; callers can detect `conflict` when intersection is empty. */
export function combineMeasurements(ranges) {
  const ivs = ranges.map(r => asInterval(r));
  if (!ivs.length) return null;
  let acc = ivs[0];
  for (const iv of ivs.slice(1)) {
    const next = acc.intersect(iv);
    if (!next) return { range: null, conflict: true, ranges: ivs };
    acc = next;
  }
  return { range: acc, conflict: false, ranges: ivs };
}

/** Numeric (non-Rat) span coordinates used for sample/mix windows. They are
 *  indices on the device sample axis, not mass quantities. */
export function asSpan(value, label = 'span') {
  if (!Array.isArray(value) || value.length !== 2 || value.some(v => typeof v !== 'number' || !Number.isFinite(v))) {
    throw new Error(`${label}: expected [number, number], got ${JSON.stringify(value)}`);
  }
  const [a, b] = value;
  if (a > b) throw new Error(`${label}: start > end in ${JSON.stringify(value)}`);
  return [a, b];
}

/** Does a sample window lie inside a confirmed-mix window? */
export function spanContains(outer, inner) {
  return outer[0] <= inner[0] && inner[1] <= outer[1];
}
export function spanOverlaps(a, b) {
  return a[0] <= b[1] && b[0] <= a[1];
}

export { ZERO, ONE };
