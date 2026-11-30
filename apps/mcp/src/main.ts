// Process entry for `npm run dev:mcp` (stdio by default) and hosted use (LINORA_MCP_TRANSPORT=http).
// stdout is the MCP stdio channel, so every diagnostic goes to stderr.
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { McpConfigError, loadMcpConfig } from './config.ts';
import { startHttpHost } from './http.ts';
import { createMcpServer } from './server.ts';
import { AgentSession } from './session.ts';

const log = (msg: string) => process.stderr.write(`linora-mcp: ${msg}\n`);

let cfg;
try {
  cfg = loadMcpConfig();
} catch (err) {
  log(err instanceof McpConfigError ? err.message : String(err));
  process.exit(1);
}

if (cfg.transport === 'stdio') {
  const { realtimeUrl, joinTimeoutMs } = cfg;
  const session = new AgentSession({ apiUrl: cfg.apiUrl, token: cfg.token, ...(realtimeUrl ? { realtimeUrl } : {}), ...(joinTimeoutMs ? { joinTimeoutMs } : {}) });
  const server = createMcpServer(session, { structured: cfg.structured });
  const transport = new StdioServerTransport();
  const stop = async () => {
    session.close();
    await server.close().catch(() => undefined);
    process.exit(0);
  };
  transport.onclose = () => void stop();
  process.stdin.on('end', () => void stop());
  process.on('SIGTERM', () => void stop());
  process.on('SIGINT', () => void stop());
  await server.connect(transport);
  log(`stdio ready (API ${cfg.apiUrl})`);
} else {
  const { apiUrl, host: bind, port, structured, maxBodyBytes, maxSessions, maxSessionsPerToken, trustProxy, realtimeUrl, joinTimeoutMs } = cfg;
  const host = await startHttpHost({ apiUrl, host: bind, port, structured, maxBodyBytes, maxSessions, maxSessionsPerToken, trustProxy, realtimeUrl, joinTimeoutMs, log });
  log(`streamable HTTP on http://${cfg.host}:${host.port}/mcp (API ${cfg.apiUrl}${realtimeUrl ? `, realtime via ${realtimeUrl}` : ''})`);
  const stop = async () => {
    await host.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop());
  process.on('SIGINT', () => void stop());
}
