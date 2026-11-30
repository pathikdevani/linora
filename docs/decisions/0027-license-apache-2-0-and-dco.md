# 0027. Licence Apache-2.0; contributions signed off under the DCO

Status: Accepted (2026-11-30, user decision). Records the maintainer's decisions on a paid offering, the licence and contributions (D1-D3 of the open-source plan). The files below land before the public repo github.com/pathikdevani/linora ([0026](0026-product-name-linora.md)) opens.

## Context
- Linora ([0026](0026-product-name-linora.md)) is to be open-sourced. The repo has no LICENSE today.
- The licence depended on whether a paid or hosted Linora was planned. The maintainer's answer (2026-11-30): "it will be open source there will be no paid at the moment."
- Clarified the same day: no paid hosted version now, but one may come later ("no paid hosted version now, but later in future we can"). Shown that AGPL-3.0 + CLA is the combination that protects a future hosted business, the maintainer re-confirmed Apache-2.0 + DCO (2026-11-30).
- Similar tools: Excalidraw (MIT), Grida and Onlook (Apache-2.0), Penpot (MPL-2.0), tldraw (source-available).
- No dependency is GPL-family; all are permissive or MPL-2.0, and the bundled Inter font is OFL-1.1.

## Decision
1. **No paid or hosted offering for now;** a paid hosted offering may come later, under the same licence.
2. **Licence: Apache-2.0** for the whole repo: apps, packages, shared, tools and docs. Third-party files keep their own licence (Inter stays OFL-1.1).
3. **Contributions: DCO 1.1, no CLA.** Every commit carries `Signed-off-by: Name <email>` (`git commit -s`), matching the author. Contributions come in under Apache-2.0 (its section 5), the same licence they go out under.
4. **Copyright line:** `Copyright 2026 The Linora Authors`. Contributors keep their copyright; git history and the sign-offs record who they are. No AUTHORS file.
5. **Files, added before launch:**
   - `LICENSE`: the unmodified Apache-2.0 text.
   - `NOTICE`: `Linora` and the copyright line. Every redistributor must carry it, so it stays short. It gains third-party text only when Apache-2.0 code with its own NOTICE is redistributed (vendored, bundled or in a published image). Other third-party notices go in `THIRD_PARTY_NOTICES.md`.
   - `"license": "Apache-2.0"` in the root and every workspace `package.json`.
6. **SPDX header policy: no per-file headers required.** The root LICENSE covers every file. If headers are ever wanted (say, for files people copy out of the repo), use only the one-line `SPDX-License-Identifier: Apache-2.0`, added to all source files in one mechanical commit and checked by `npm run check`. Never the full Apache boilerplate, never per-file copyright years.
7. **DCO enforcement, from launch:**
   - A `dco` job in `ci.yml` checks every commit in a PR for a `Signed-off-by` matching the author's email. It uses no third-party action and no secrets (ADR 0904's rules), and it is a required check in the `main` ruleset. The DCO GitHub App is the fallback.
   - A missing sign-off is fixed with `git rebase --signoff <base>` and a force-push to the PR branch.
   - The maintainer's direct pushes bypass the check but are signed off too.
   - **Only a human signs off.** An AI agent never adds `Signed-off-by` for anyone. The person who submits the change signs off and answers for it. CONTRIBUTING.md and AGENTS.md say so.
   - The private history has no sign-offs and needs none. The fresh public repo ([0026](0026-product-name-linora.md)) starts from a signed-off snapshot.

## Alternatives
- **AGPL-3.0 + CLA:** protects a hosted business and allows selling commercial licences. With no paid offering it only costs: some companies ban AGPL, and a CLA adds friction.
- **AGPL for `apps/*`, Apache-2.0 for libraries:** same reason, plus two licences to explain.
- **MIT:** as permissive, but no explicit patent grant.
- **MPL-2.0:** file-level copyleft that does not reach hosting, so it adds obligations without protecting a hosted business.
- **CLA with Apache-2.0:** buys relicensing rights the project does not need; Apache-2.0 already allows the move below.

## Consequences
- Anyone, the maintainer included, may use, modify, sell or host Linora, provided they keep LICENSE and NOTICE and mark changed files (Apache-2.0 section 4). A cloud may host it without giving back; that is accepted.
- Everyone gets the patent grant. It ends for anyone who sues claiming Linora infringes their patent (section 3).
- "At the moment" leaves options open. Future versions could move to AGPL-3.0, since Apache-2.0 code can be incorporated into (A)GPLv3 works. Code already released stays Apache-2.0, and anyone may keep developing the last Apache release. Dual licensing after such a move would need a CLA for contributions made from then on.
- Apache-2.0 grants no trademark rights (section 6), so "Linora" stays the maintainer's name even in forks. A short trademark policy can follow.
- The licence check ([0907](0907-dependency-licence-gate.md)) fails on GPL-family or unknown licences, so no dependency can force a different licence on the repo.
- LICENSE, NOTICE, the `license` fields, the `dco` job and the contributor docs land before launch.

## Notes
- **2026-11-30, a scoped exception to "only a human signs off" (decision 7), authorized by the maintainer.** Until launch, agents working for the maintainer may add the maintainer's own `Signed-off-by` (`git commit -s`, with the maintainer's repo-local identity) to the first commit of the public repo and to the commits that sync later work from the private source repo into it. The maintainer authorized this explicitly and answers for those commits. It covers nothing else: no agent signs off for anyone else, and from launch every commit is signed off by a human as decision 7 says.
