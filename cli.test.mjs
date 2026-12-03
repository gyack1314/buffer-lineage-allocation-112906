import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('./drill.mjs', import.meta.url));
const cwd = fileURLToPath(new URL('.', import.meta.url));

function run(args) {
  return spawnSync(process.execPath, [entry, ...args], { cwd, encoding: 'utf8' });
}

test('CLI analyze emits the canonical JSON verdict', () => {
  const got = run(['analyze', 'inputs/case.json', '--json']);
  assert.equal(got.status, 0, got.stderr);
  const r = JSON.parse(got.stdout);
  assert.equal(r.name, 'case');
  assert.equal(r.analysis.contract.jointCommitmentsFeasible, false);
  assert.deepEqual(r.analysis.actualMixed.commonFraction, { lo: '5/9', hi: '2/3' });
  const B = r.analysis.actualMixed.orders.find(o => o.orderId === 'B');
  assert.equal(B.verdict.status, 'impossible');
  assert.ok(r.summary.headline.includes('不能同时兑现'));
});

test('CLI analyze renders Chinese text report with dispute and trace hint', () => {
  const got = run(['analyze', 'inputs/case.json']);
  assert.equal(got.status, 0, got.stderr);
  assert.match(got.stdout, /水运演练配比分析/);
  assert.match(got.stdout, /DISP-001/);
  assert.match(got.stdout, /5\/9~2\/3/);
  assert.match(got.stdout, /node drill\.mjs trace/);
});

test('CLI trace follows order A commitment to evidence', () => {
  const got = run(['trace', 'inputs/case.json', 'A', '--json']);
  assert.equal(got.status, 0, got.stderr);
  const t = JSON.parse(got.stdout);
  assert.equal(t.orderId, 'A');
  assert.equal(t.conclusion.status, 'achievable-at-boundary');
  assert.ok(t.chain.some(c => c.step === 'independent-records'));
});

test('CLI simulate runs the disconnect scenario and reports the reserve', () => {
  const got = run(['simulate', 'scenarios/disconnect.json']);
  assert.equal(got.status, 0, got.stderr);
  assert.match(got.stdout, /UNATTR-001/);
  assert.match(got.stdout, /断连/);
  assert.match(got.stdout, /5\/14~11\/14/);
});

test('CLI inspect lists the bundled case file', () => {
  const got = run(['inspect']);
  assert.equal(got.status, 0, got.stderr);
  const parsed = JSON.parse(got.stdout);
  assert.deepEqual(parsed.files.map(f => f.name), ['case.json']);
});

test('CLI help and unknown command handling', () => {
  const help = run(['help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /analyze/);
  const bad = run(['frobnicate']);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /未知命令/);
});

test('CLI writes retainable records for a run', async t => {
  const { mkdtemp, rm, readFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'drill-cli-records-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const got = run(['analyze', 'inputs/case.json', '--records', dir, '--no-snapshots']);
  assert.equal(got.status, 0, got.stderr);
  const bundle = JSON.parse(await readFile(join(dir, 'case-ledger.json'), 'utf8'));
  assert.equal(bundle.chainValid, true);
  assert.ok(bundle.disputes.some(d => d.kind === 'short-receipt'));
});
