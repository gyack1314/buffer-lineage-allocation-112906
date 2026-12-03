import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Rat, ratSum } from './src/rational.mjs';
import { Interval, asInterval, combineMeasurements, spanContains } from './src/interval.mjs';

test('Rat parses fraction strings and decimal JSON numbers exactly', () => {
  assert.equal(Rat.from('2/3').toString(), '2/3');
  assert.equal(Rat.from('3/4').mul(Rat.from(4)).toString(), '3');
  assert.equal(Rat.from(0.6).toString(), '3/5');
  assert.equal(Rat.from(6).add(Rat.from(4)).toString(), '10');
  assert.equal(Rat.from('1/2').add(Rat.from('1/3')).toString(), '5/6');
});

test('Rat normalizes signs and reduces', () => {
  assert.equal(new Rat(-4n, -6n).toString(), '2/3');
  assert.equal(new Rat(4n, -6n).toString(), '-2/3');
  assert.throws(() => new Rat(1n, 0n), /zero/);
});

test('Rat comparisons and sums', () => {
  assert.ok(Rat.from('2/3').lt(Rat.from('3/4')));
  assert.ok(Rat.from('3/4').ge(Rat.from('3/4')));
  assert.equal(ratSum(['2/3', '1/3', 1]).toString(), '2');
});

test('Interval arithmetic and normalization dialects', () => {
  const a = asInterval([4, 6]);
  assert.ok(a instanceof Interval);
  assert.equal(a.lo.toString(), '4');
  assert.equal(a.hi.toString(), '6');
  assert.ok(a.contains(5));
  assert.ok(!a.contains(3));
  const b = asInterval({ lo: '2/3', hi: '3/4' });
  assert.equal(b.mid.toString(), '17/24');
  const sum = a.add(asInterval([1, 2]));
  assert.equal(sum.toString(), '[5, 8]');
  assert.equal(a.intersect(asInterval([5, 7]))?.toString(), '[5, 6]');
  assert.equal(a.intersect(asInterval([7, 9])), null);
});

test('combineMeasurements intersects or reports conflict', () => {
  const ok = combineMeasurements([[4, 6], [5, 7]]);
  assert.equal(ok.conflict, false);
  assert.equal(ok.range.toString(), '[5, 6]');
  const bad = combineMeasurements([[1, 2], [3, 4]]);
  assert.equal(bad.conflict, true);
  assert.equal(bad.range, null);
});

test('sample span containment', () => {
  assert.ok(spanContains([3, 6], [3, 4]));
  assert.ok(spanContains([3, 6], [5, 6]));
  assert.ok(!spanContains([3, 6], [2, 4]));
  assert.ok(!spanContains([3, 6], [5, 7]));
});
