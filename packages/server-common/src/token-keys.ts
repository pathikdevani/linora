// CLI: derive the per-purpose token keyrings (SR-07, ADR 0310) from master keys, so each tier can be given only
// the keys it needs. Usage: LINORA_TOKEN_KEYS=... node packages/server-common/src/token-keys.ts derive
// Prints one env line per purpose. Tier needs: api RT + SVC_API; realtime RT + CG + SVC_DOCWORKER;
// docworker SVC_API + SVC_DOCWORKER; compactor and mcp none.

import { deriveTokenKeys, TOKEN_PURPOSE_ENV, TOKEN_PURPOSES } from './token.ts';

if (import.meta.main) {
  const cmd = process.argv[2];
  const master = process.env.LINORA_TOKEN_KEYS?.trim();
  if (cmd !== 'derive' || !master) {
    process.stderr.write('usage: LINORA_TOKEN_KEYS=kid:base64,... node packages/server-common/src/token-keys.ts derive\n');
    process.exit(2);
  }
  const d = deriveTokenKeys(master);
  for (const p of TOKEN_PURPOSES) process.stdout.write(`${TOKEN_PURPOSE_ENV[p]}=${d[p]}\n`);
}
