// @linorahq/docworker: doc workers (queries, render, live follow) and the compactor (docs/architecture/doc-workers.md).
// Allowed imports: docs/decisions/0002-layering-and-dependency-rules.md (enforced by tools/check-deps.mjs).
export { loadWorkerConfig, loadCompactorConfig, type WorkerConfig, type CompactorConfig } from './config.ts';
export { startWorker, DocWorker, type WorkerDeps } from './worker/server.ts';
export { Compactor } from './compactor/compactor.ts';
export { compactPage, type CompactResult } from './compactor/compact.ts';
export { materialize } from './materialize.ts';
