// Exact rational arithmetic for synthetic mass / share numbers.
// All allocation bounds and proven ranges are computed with BigInt rationals
// so that commitments such as "2/3" never lose precision to floating point.

const gcd = (a, b) => {
  a = a < 0n ? -a : a;
  b = b < 0n ? -b : b;
  while (b) [a, b] = [b, a % b];
  return a || 1n;
};

export class Rat {
  /** @param {bigint|number|string} n numerator (or a value parsed via Rat.from) */
  constructor(n = 0n, d = 1n) {
    let num = typeof n === 'bigint' ? n : BigInt(Math.trunc(Number(n)));
    let den = typeof d === 'bigint' ? d : BigInt(Math.trunc(Number(d)));
    if (den === 0n) throw new Error('Rat: denominator is zero');
    if (den < 0n) { num = -num; den = -den; }
    const g = gcd(num, den);
    this.n = num / g;
    this.d = den / g;
    Object.freeze(this);
  }

  static from(value) {
    if (value instanceof Rat) return value;
    if (typeof value === 'bigint') return new Rat(value, 1n);
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new Error('Rat: non-finite number');
      if (Number.isInteger(value)) return new Rat(BigInt(value), 1n);
      // Parse via the shortest decimal serialization so JSON numbers stay exact
      // to the text they were written from (e.g. 0.6 -> 6/10 -> 3/5).
      const text = String(value);
      return Rat.fromDecimalText(text);
    }
    if (typeof value === 'string') {
      const s = value.trim();
      if (/^[+-]?\d+\/\d+$/.test(s)) {
        const [a, b] = s.split('/');
        return new Rat(BigInt(a), BigInt(b));
      }
      return Rat.fromDecimalText(s);
    }
    if (value && typeof value === 'object' && 'n' in value && 'd' in value) {
      return new Rat(BigInt(value.n), BigInt(value.d));
    }
    throw new Error('Rat: cannot parse ' + String(value));
  }

  static fromDecimalText(text) {
    const m = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text.trim());
    if (!m) throw new Error('Rat: bad numeric text ' + text);
    const sign = m[1] === '-' ? -1n : 1n;
    const intPart = m[2] ?? '0';
    const fracPart = m[3] ?? '';
    const exp = m[4] ? Number(m[4]) : 0;
    let num = BigInt(intPart + fracPart) * sign;
    let den = 10n ** BigInt(fracPart.length);
    if (exp >= 0) num *= 10n ** BigInt(exp);
    else den *= 10n ** BigInt(-exp);
    return new Rat(num, den);
  }

  get isZero() { return this.n === 0n; }
  get sign() { return this.n < 0n ? -1 : this.n > 0n ? 1 : 0; }

  add(o) { const b = Rat.from(o); return new Rat(this.n * b.d + b.n * this.d, this.d * b.d); }
  sub(o) { const b = Rat.from(o); return new Rat(this.n * b.d - b.n * this.d, this.d * b.d); }
  mul(o) { const b = Rat.from(o); return new Rat(this.n * b.n, this.d * b.d); }
  div(o) { const b = Rat.from(o); if (b.n === 0n) throw new Error('Rat: divide by zero'); return new Rat(this.n * b.d, this.d * b.n); }
  neg() { return new Rat(-this.n, this.d); }
  abs() { return new Rat(this.n < 0n ? -this.n : this.n, this.d); }

  cmp(o) {
    const b = Rat.from(o);
    const lhs = this.n * b.d;
    const rhs = b.n * this.d;
    return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
  }
  eq(o) { return this.cmp(o) === 0; }
  lt(o) { return this.cmp(o) < 0; }
  le(o) { return this.cmp(o) <= 0; }
  gt(o) { return this.cmp(o) > 0; }
  ge(o) { return this.cmp(o) >= 0; }
  min(o) { return this.lt(o) ? this : Rat.from(o); }
  max(o) { return this.gt(o) ? this : Rat.from(o); }

  toNumber() { return Number(this.n) / Number(this.d); }
  /** Canonical exact text: integers render as "6", fractions as "2/3". */
  toString() { return this.d === 1n ? String(this.n) : `${this.n}/${this.d}`; }
  toJSON() { return this.toString(); }
  /** Stable sortable / report form. */
  toParts() { return { n: this.n.toString(), d: this.d.toString() }; }
}

export const rat = (v) => Rat.from(v);
export const ZERO = new Rat(0n, 1n);
export const ONE = new Rat(1n, 1n);

export function ratSum(values) {
  return values.reduce((acc, v) => acc.add(Rat.from(v)), ZERO);
}
