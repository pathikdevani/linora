# 0310. Per-purpose token keys and least-privilege database roles per tier (SR-07)

Status: Accepted (2026-11-28). Refines [0011](0011-authentication-and-authorization.md) (token keys) and [0021](0021-service-topology.md) (table ownership, now enforced by Postgres). Role names, the HKDF salt and the variable names updated by [0028](0028-internal-names-without-shims-and-migration-baseline-reset.md) (2026-11-30).

## Context
Security finding SR-07 (Medium). One HMAC keyring (`LINORA_TOKEN_KEYS`) signed every token type, and every tier connected with the same database role. The doc worker parses attacker-shaped documents and runs resvg, so it is the most exposed tier. With code execution there, it could mint a realtime token for any user, file and role, or write any table directly.

## Decision
- **One key per token purpose.** The purposes are:
  - `rt`: user realtime tokens; the API signs, realtime verifies.
  - `cg`: client grants; realtime signs and verifies.
  - `svc:api`: the API calling doc workers.
  - `svc:docworker`: doc workers following pages over realtime.

  A purpose key is `HKDF-SHA256(master secret, salt "linora-token-v1", info purpose)` and keeps the master's `kid`.
  - The verifier picks the key from the token's own (unverified) `typ`/`svc`, then checks the MAC. A token of another purpose still fails as `wrong_type`, and a purpose the process holds no key for fails as `unknown_kid`.
  - `signToken` throws when the process holds no key for the purpose.
- **Configuration.**
  - Dev and single-secret setups: `LINORA_TOKEN_KEYS` (master); every purpose is derived in-process.
  - Production: each tier gets only its derived keyrings and no master.
    - `LINORA_TOKEN_KEYS_RT`: api, realtime
    - `LINORA_TOKEN_KEYS_CG`: realtime
    - `LINORA_TOKEN_KEYS_SVC_API`: api, docworker
    - `LINORA_TOKEN_KEYS_SVC_DOCWORKER`: docworker, realtime
    - compactor and MCP: none.
  - `node packages/server-common/src/token-keys.ts derive` prints the four lines from a master. Explicit purpose keys win over derived ones.
  - A tier declares its purposes (`loadServerConfig(env, { tokenPurposes })`) and refuses to start without them.
  - Every keyring keeps the "kid:base64,..." format: the first key signs and all verify. A master rotation rotates every purpose in lockstep. Prepending to one purpose's variable rotates only that purpose.
  - `tokenKeysFromEnv(env)` folds all variables into one string that `parseTokenKeys` reads, so realtime can still hand its keys to threads as a single string.
- **Database roles.** Migration `0002_tier_roles.sql` creates NOLOGIN group roles `linora_api`, `linora_realtime`, `linora_docworker` and `linora_compactor`, with table and column GRANTs that encode ADR 0021's write ownership:
  - realtime: appends `page_ops`; updates `pages.head_seq/tail_*/last_op_at` and `files.next_client_id`; reads pages, files, snapshots, projects and members.
  - doc worker: reads pages, files, snapshots and the journal only.
  - compactor: snapshots and chunks; leases; `pages.snapshot_seq/node_count/tail_*`; retention deletes of `page_ops`; deleting expired sessions (it reads only `token_hash, expires_at` of sessions).
  - api: everything else, but no journal access and none of the columns realtime or the compactor own; it cannot delete audit rows.

  Ops creates one LOGIN user per tier as a member (`deploy/postgres/roles.sql`, O1) and gives each process its own `DATABASE_URL`. The migrator owns the tables and needs CREATEROLE, or the roles are created beforehand. Every later migration that adds a table must grant it in the same file.

## Alternatives
- **Asymmetric signatures (Ed25519) for service tokens:** verifiers could not mint, but this costs about 50 µs per verify on the socket upgrade path and needs key distribution anyway. Per-purpose HMAC already removes the escalation that matters (doc worker to user token).
- **Row-level security:** tenancy is enforced per request in the API. RLS would add per-query session setup to every pool for little gain over column grants.
- **Separate secrets with no derivation:** the same thing operationally, but dev would need four secrets. HKDF keeps one dev secret, and production can still use fully independent keys per purpose (explicit variables).

## Consequences
- A compromised doc worker can mint only `svc:api` tokens (accepted only by doc workers) and `svc:docworker` tokens (hidden read-only realtime subscriptions). It can read pages and the journal, but not accounts, sessions, PATs or audit, and it can write nothing.
- Tokens signed with the raw master key before this change no longer verify. Realtime tokens live 5 min and service tokens 60 s; clients re-mint on 4001.
- Tested end to end: realtime, the API, a doc worker and the compactor each run under their tier login through signup, members, files, pages, HTTP ops, queries, compaction, retention and cleanup. Each role is refused 6-9 foreign writes and reads (`apps/docworker/test/roles.test.ts`). Purpose separation and rotation are covered in `packages/server-common/test/token.test.ts`.
