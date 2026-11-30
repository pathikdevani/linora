// @linorahq/mcp: MCP adapter over the public API and realtime protocol (docs/architecture/mcp.md, ADR 0012).
// Allowed imports: docs/decisions/0002-layering-and-dependency-rules.md (enforced by tools/check-deps.mjs).
export { loadMcpConfig, type McpConfig } from './config.ts';
export { AgentSession, type SessionOptions } from './session.ts';
export { createMcpServer, callTool, INSTRUCTIONS, TOOLS } from './server.ts';
export { startHttpHost, type HttpHost, type HttpHostOptions } from './http.ts';
