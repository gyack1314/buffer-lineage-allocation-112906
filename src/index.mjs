// Public library API for the water-drill device access / allocation project.
// Zero external dependencies; Node.js 22 ESM.

export * from './rational.mjs';
export * from './interval.mjs';
export * from './solver.mjs';
export {
  ScenarioError,
  normalizeScenario,
  normalizeEvent,
  normalizeFlowReport,
  loadScenarioFile,
} from './model.mjs';
export { ReceptionLedger, canonicalJSON, digestOf } from './ledger.mjs';
export {
  MODES,
  orderPoolIds,
  reserveByPool,
  reserveByOrder,
  buildModel,
  checkJointCommitments,
  analyzeLens,
  greedyPlan,
} from './allocate.mjs';
export { analyzeScenario, analyzeFile, buildReport, scenarioView, traceCommitment } from './analyze.mjs';
export { traceCommitment as traceForReport } from './trace.mjs';
export { renderReportText, renderTraceText, renderTraceFor } from './render.mjs';
export {
  SimulatedFlowBox,
  executeDeviceScript,
  canonicalScriptFromCase,
  runSimulation,
} from './devices.mjs';
export { createGateway, startGateway } from './gateway.mjs';
export { inspectInputs } from '../inspect-inputs.mjs';
