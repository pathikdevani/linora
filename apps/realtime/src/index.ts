// @linorahq/realtime: realtime tier (uWebSockets.js gateway threads + room-owner threads, ADR 0020).
// Design: docs/architecture/realtime.md. Allowed imports: ADR 0002 (enforced by tools/check-deps.mjs).
export { startRealtime, type RealtimeServer, type RealtimeOptions } from './supervisor.ts';
export { loadRealtimeConfig, type RealtimeConfig, DEFAULT_REALTIME_PORT, DEFAULT_METRICS_PORT } from './config.ts';
export { Close } from './gateway/gateway.ts';
