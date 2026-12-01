# Contributing to Linora

Thanks for helping. Linora is alpha, so the fastest way to a merged change is to open an issue or a discussion first for anything bigger than a bug fix.

## Where to start
- **[Good first issues](https://github.com/pathikdevani/linora/labels/good%20first%20issue):** small tasks, each with the files to look at, how to test it and when it is done. Comment on one before you start, so two people don't take the same one.
- **[Help wanted](https://github.com/pathikdevani/linora/labels/help%20wanted):** bigger pieces from the [roadmap](docs/ROADMAP.md). Share a short plan in the issue before you write code.
- **[Discussions](https://github.com/pathikdevani/linora/discussions):** questions go to [Q&A](https://github.com/pathikdevani/linora/discussions/categories/q-a), feature ideas to [Ideas](https://github.com/pathikdevani/linora/discussions/categories/ideas). Bugs are issues; security problems go to [private reporting](SECURITY.md).
- **Labels:** `area: ...` names the part of the code, `type: ...` the kind of change, and `size: S` or `size: M` roughly how long it takes a newcomer (a few hours, or about a day).

## Ground rules
- **Fork and open a pull request** against `main`. (The maintainer pushes some changes straight to `main`; those are signed off too.)
- **Sign off every commit** under the [Developer Certificate of Origin](#developer-certificate-of-origin-dco). No CLA.
- **No new dependency without discussion.** Open an issue first. The repo installs every package from one lockfile, and `tools/check-deps.mjs` enforces registry URLs and sha512 hashes.
- Be kind: the [code of conduct](CODE_OF_CONDUCT.md) applies everywhere. Security problems go to [private reporting](SECURITY.md), never to a public issue.

## Setup
You need **Node 26.4** or newer (Node runs the TypeScript sources directly) and **Docker** (Postgres and the S3-compatible store run in containers).

```sh
npm ci
cp .env.example .env           # fill in the token key; the file shows how to generate one
npm run db:up                  # Postgres 18 on 127.0.0.1:5432
npm run db:migrate
npm run dev:api                # each tier in its own terminal, with --watch
npm run dev:realtime
npm run dev:docworker
npm run dev                    # web app on http://localhost:5173 (proxies /v1 to the API)
```

`npm run s3:up` starts the dev S3 store if you work on the blob client. The whole prod-like stack (`npm run prod:env && npm run prod:up`) is described in [docs/ops/deploy.md](docs/ops/deploy.md).

## Gates
Every pull request must pass:

```sh
npm run check && npm run build && npm test
```

- `check`: typecheck, dependency rules (ADR 0002), the dependency licence gate (ADR 0907), SQL checks, and drift of `docs/api/openapi.json` and `THIRD_PARTY_NOTICES.md` against their generators.
- `test`: unit and integration tests. DB- and S3-backed tests skip when the services are down (start them with `npm run db:up` and `npm run s3:up`); CI runs them in strict mode (ADR 0309), where a skip is a failure, against Postgres 18 and an S3 store.
- **Engine, editor or document hot paths:** also run `npm run bench`. It builds a before tree (`HEAD`, or `-- --before <ref>`) and your working tree and runs them interleaved on the same machine; median fps must stay within 5%, and worst-zoom GPU time warns above +10% and fails above +20% (ADR 0015). The reference machine is an M4 Pro. Use `npm run bench -- --memory` for memory: client memory must stay within 1.00x of `docs/perf/memory-baseline.json` (ADRs 0024 and 0506). Use `node tools/bench/parity.ts` for refactors that must not change behaviour. Don't add per-node JS objects, Maps or CPU copies of document data.
- **Realtime hot path:** the load-test smoke, `node tools/loadtest/smoke.ts` ([tools/loadtest/README.md](tools/loadtest/README.md)); compare its validation ns/op with the base.
- **Auth, tokens, limits or validation:** check the change against [docs/architecture/security.md](docs/architecture/security.md). New routes declare a scope and a role and get foreign-tenant tests.

## Code rules
- TypeScript with erasable syntax only (no enums, namespaces or parameter properties), so Node runs it as is. Relative imports carry their `.ts` extension.
- Layering follows [ADR 0002](docs/decisions/0002-layering-and-dependency-rules.md), enforced by `tools/check-deps.mjs`.
- Parameterised SQL only. Secrets come from the environment and are never committed.

## Contracts
`shared/` (ids, ops, codec, API and MCP schemas) and `db/migrations/` are the contracts every tier builds against. A change to them needs a maintainer's review; say in the PR why it is needed.
- A wire-format change bumps `PROTOCOL_VERSION`; a validation or apply-rule change bumps `DOC_RULES_VERSION` and follows ADR 0019's deploy rule.
- The `/v1` API changes only additively. Regenerate `docs/api/openapi.json` with `node tools/gen-openapi.mjs`.
- Schema changes are **new** migration files. Never edit a migration that has been released.

## Architecture docs and ADRs
1. A change to a module's design updates its doc in `docs/architecture/`. Keep its "Current -> Target" shape and its acceptance numbers true.
2. A decision someone could reasonably question gets an ADR: `docs/decisions/NNNN-title.md` with Status, Context, Decision, Alternatives and Consequences. Keep it short.
3. Never rewrite an accepted ADR's decision. Supersede it: a new ADR says `Supersedes [NNNN]`, and the old one gets `Superseded by [MMMM]` with a one-line "what changed".
4. Numbers by area: 00xx cross-cutting, 01xx document core, 02xx realtime, 03xx API and server, 04xx sync client and web shell, 05xx engine and editor, 06xx MCP, 07xx doc workers, 08xx load testing, 09xx build, CI and deploy. Take the next free number in the area.
5. Add the ADR to the table in [docs/README.md](docs/README.md).

Everything in `docs/` is also published as the [website](https://pathikdevani.github.io/linora/) by `.github/workflows/pages.yml`. Use relative links: they work on GitHub, and on the site they become page links (links that leave `docs/` point at GitHub).

Technical decisions are made through ADRs; see [GOVERNANCE.md](GOVERNANCE.md).

## Pull requests
- One topic per PR, with what and why in the description (the template asks).
- Update docs, ADRs and the `Unreleased` section of [CHANGELOG.md](CHANGELOG.md) when behaviour changes.
- CI runs on every PR. Workflows from first-time contributors wait for a maintainer's approval.

## Developer Certificate of Origin (DCO)
Every commit must end with a `Signed-off-by` line whose name and email match the commit's author:

```
Signed-off-by: Your Name <you@example.com>
```

`git commit -s` adds it. By signing off you certify the DCO below, for that commit. Contributions come in under Apache-2.0, the same licence they go out under.

- **Forgot it?** `git rebase --signoff main`, then `git push --force-with-lease` to your PR branch.
- **Only a human signs off.** If an AI tool helped write the change, you still review it, sign off yourself and answer for it. Agents never add `Signed-off-by` for anyone ([AGENTS.md](AGENTS.md)).
- Use the same email in the author field and the sign-off. A GitHub noreply address (`<id>+<user>@users.noreply.github.com`) is fine if you don't want to publish yours.

```
Developer Certificate of Origin
Version 1.1

Copyright (C) 2004, 2006 The Linux Foundation and its contributors.

Everyone is permitted to copy and distribute verbatim copies of this
license document, but changing it is not allowed.


Developer's Certificate of Origin 1.1

By making a contribution to this project, I certify that:

(a) The contribution was created in whole or in part by me and I
    have the right to submit it under the open source license
    indicated in the file; or

(b) The contribution is based upon previous work that, to the best
    of my knowledge, is covered under an appropriate open source
    license and I have the right under that license to submit that
    work with modifications, whether created in whole or in part
    by me, under the same open source license (unless I am
    permitted to submit under a different license), as indicated
    in the file; or

(c) The contribution was provided directly to me by some other
    person who certified (a), (b) or (c) and I have not modified
    it.

(d) I understand and agree that this project and the contribution
    are public and that a record of the contribution (including all
    personal information I submit with it, including my sign-off) is
    maintained indefinitely and may be redistributed consistent with
    this project or the open source license(s) involved.
```
