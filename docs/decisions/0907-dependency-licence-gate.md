# 0907. Dependency licence gate over the lockfile

Status: Accepted (2026-11-30). Extends [0904](0904-ci-github-actions.md). Serves [0027](0027-license-apache-2-0-and-dco.md) (Apache-2.0) and the open-source plan's dependency-licence and CI items.

## Context
Linora ships under Apache-2.0. A dependency under GPL, LGPL or AGPL, a proprietary one, or one with no declared licence would make that impossible or unclear, and nothing stopped such a package from arriving through a lockfile update or a Dependabot PR. The audit of 2026-11-30 found 182 lockfile entries across every platform, all MIT, MPL-2.0, Apache-2.0, ISC, BSD-2/3-Clause or Unlicense.

## Decision
- `tools/check-licenses.mjs` reads `package-lock.json` only (no install, no new dependency) and checks the declared `license` of every third-party package, for every platform. The root, workspaces and links are ours and are skipped.
- **Allowed:** MIT, ISC, BSD-2-Clause, BSD-3-Clause, 0BSD, Apache-2.0, MPL-2.0 and Unlicense. SPDX expressions are evaluated: `A OR B` passes when either side passes, `A AND B` when both do, and `WITH` exceptions are judged by their base licence.
- **Fails:** copyleft (GPL, LGPL, AGPL, SSPL and similar), `UNLICENSED`, `SEE LICENSE IN …`, a missing licence, and anything not on the list. The output names each offender with its lockfile path.
- A new licence is a reviewed change to `ALLOWED`. A single package that needs an exception goes in `EXCEPTIONS` as `name@version` with the reason, so a version bump is checked again.
- It runs in `npm run check` (so in the CI check job) and as its own step, `npm run check:licenses`, in the lockfile-only audit job.

## Consequences
- A dependency change that brings in a copyleft or unknown licence fails CI before review.
- MPL-2.0 (`@resvg/resvg-js`, `lightningcss`) stays allowed: it is file-level copyleft, and both are used unmodified. Their notices go in THIRD_PARTY_NOTICES.md.
- The gate trusts each package's declared licence. It doesn't read licence files, so a package that declares the wrong licence is not caught. Fonts and other assets are outside the lockfile and are reviewed by hand (Inter is OFL-1.1).

## Alternatives considered
- **`license-checker` or a similar npm tool.** It reads `node_modules`, so it sees only this platform's optional binaries, and it would be a new dependency.
- **GitHub's dependency-review action with `allow-licenses`.** It runs on pull requests only and needs GitHub's dependency graph, so it doesn't help locally or on direct pushes to main. It can be added on top in phase 3.
