#!/usr/bin/env node
// water-drill — Node.js device access & reception project for the two-color
// buffer-pool ratio drill.
//
// Usage:
//   node drill.mjs inspect [资料目录]
//   node drill.mjs analyze <case.json> [--json] [--records <dir>] [--no-snapshots]
//   node drill.mjs trace   <case.json> <orderId> [--json]
//   node drill.mjs simulate [scenario.json] [--json] [--records <dir>]
//   node drill.mjs serve [--port 8787] [--case inputs/case.json]

import { readFile } from 'node:fs/promises';
import { resolve, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspectInputs } from './inspect-inputs.mjs';
import { loadScenarioFile } from './src/model.mjs';
import { ReceptionLedger } from './src/ledger.mjs';
import { buildReport, traceCommitment } from './src/analyze.mjs';
import { runSimulation } from './src/devices.mjs';
import { renderReportText, renderTraceText } from './src/render.mjs';
import { startGateway } from './src/gateway.mjs';

const defaultCase = fileURLToPath(new URL('./inputs/case.json', import.meta.url));

function parseFlags(argv) {
  const flags = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (key === 'json' || key === 'no-snapshots') { flags[key] = true; }
      else if (next !== undefined && !next.startsWith('--')) { flags[key] = next; i++; }
      else flags[key] = true;
    } else flags._.push(a);
  }
  return flags;
}

async function loadRaw(path) {
  return JSON.parse(await readFile(resolve(path), 'utf-8'));
}

async function buildFromFile(path, { snapshots = true } = {}) {
  const scenario = await loadScenarioFile(resolve(path));
  const ledger = new ReceptionLedger(scenario);
  ledger.applyAll();
  const report = buildReport(scenario, ledger, { snapshots });
  return { scenario, ledger, report };
}

function printHelp() {
  console.log(`water-drill 水运缓冲池配比接入与核对
用法:
  node drill.mjs inspect [资料目录]            检查资料文件与外层 JSON
  node drill.mjs analyze <case.json> [--json] [--records 目录] [--no-snapshots]
  node drill.mjs trace <case.json> <订单号> [--json]
  node drill.mjs simulate [scenario.json] [--json] [--records 目录]
      默认运行 inputs/case.json 的本地模拟设备回放；
      scenarios/disconnect.json 演示断连少一半的预留份额；
      scenarios/new-pool.json 演示接入新池/新订单/模拟报告。
  node drill.mjs serve [--port 8787] [--case inputs/case.json]
`);
}

export async function runCli(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv;
  const flags = parseFlags(rest);

  if (!command || command === 'help' || command === '-h' || command === '--help') {
    printHelp();
    return 0;
  }

  if (command === 'inspect') {
    const dir = flags._[0] ? resolve(flags._[0]) : undefined;
    const files = await inspectInputs(dir);
    console.log(JSON.stringify({ files }, null, 2));
    return 0;
  }

  if (command === 'analyze') {
    const path = flags._[0] ?? defaultCase;
    const { ledger, report } = await buildFromFile(path, { snapshots: !flags['no-snapshots'] });
    if (flags.records) {
      const base = basename(path).replace(/\.json$/i, '') + '-ledger';
      const written = await ledger.writeRecords(resolve(flags.records), base);
      report.recordsWritten = written;
    }
    if (flags.json) console.log(JSON.stringify(report, null, 2));
    else console.log(renderReportText(report));
    return 0;
  }

  if (command === 'trace') {
    const path = flags._[0] ?? defaultCase;
    const orderId = flags._[1];
    if (!orderId) throw new Error('trace 需要订单号，例如：node drill.mjs trace inputs/case.json A');
    const { report } = await buildFromFile(path);
    const trace = traceCommitment(report, orderId);
    if (flags.json) console.log(JSON.stringify(trace, null, 2));
    else console.log(renderTraceText(trace));
    return 0;
  }

  if (command === 'simulate') {
    const path = flags._[0] ?? defaultCase;
    const resolved = resolve(path);
    const raw = await loadRaw(resolved);
    const sim = runSimulation(raw, { sourceFile: resolved });
    if (flags.records) {
      const base = basename(path).replace(/\.json$/i, '') + '-ledger';
      sim.report.recordsWritten = await sim.ledger.writeRecords(resolve(flags.records), base);
    }
    if (flags.json) console.log(JSON.stringify(sim.report, null, 2));
    else console.log(renderReportText(sim.report));
    return 0;
  }

  if (command === 'serve') {
    const port = Number(flags.port ?? 8787);
    const casePath = resolve(flags.case ?? defaultCase);
    const raw = await loadRaw(casePath);
    const gw = await startGateway(raw, { port, host: '127.0.0.1', sourceFile: casePath });
    console.log(`water-drill gateway listening on http://127.0.0.1:${gw.port} (case ${casePath})`);
    console.log('routes: GET /health, /api/analysis, /api/records; POST /api/events, /api/reports, /api/pools, /api/orders, /api/plan');
    const shutdown = () => gw.server.close(() => process.exit(0));
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return 0; // keeps event loop alive via server
  }

  throw new Error(`未知命令 ${command}；运行 node drill.mjs help 查看用法`);
}

const invokedDirectly = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  runCli().catch(error => {
    console.error('drill: ' + error.message);
    process.exitCode = 1;
  });
}
