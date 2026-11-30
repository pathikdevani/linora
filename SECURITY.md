# Security policy

## Reporting a vulnerability
Report vulnerabilities **privately** through GitHub: open the repository's **Security** tab and choose **Report a vulnerability** ([direct link](https://github.com/pathikdevani/linora/security/advisories/new)). This is the only channel. Please don't open a public issue, discussion or pull request for a vulnerability, and don't send reports by email.

Include what you can: the affected tier and version or commit, steps to reproduce or a proof of concept, the impact you expect, and any fix you suggest.

## What to expect
| Step | Target |
|---|---|
| Acknowledgement | within 3 business days |
| First assessment (accepted or not, severity) | within 10 business days |
| Fix released, or a published advisory with mitigations | within 90 days of the report |

We keep you updated in the advisory thread, agree a disclosure date with you, and credit you in the advisory unless you ask us not to. Linora is maintained by volunteers; these are targets, not guarantees.

## Supported versions
Linora is in 0.x. Only the **latest 0.x release** (and `main`) gets security fixes. Upgrade to the latest release before reporting if you can.

## Scope
In scope: everything in this repository.
- Every server tier: `apps/api`, `apps/realtime`, `apps/docworker` (doc workers and the compactor), `apps/mcp`.
- The web app, editor, engine and document core (`apps/web`, `packages/*`, `shared`).
- The database schema and roles (`db/`, `deploy/postgres/`), the container images and `docker-compose.prod.yml` as shipped, and the deploy docs.

Out of scope:
- Instances you don't own. Test only against your own local stack (`npm run prod:up`).
- Problems that need a misconfiguration the docs warn against, for example plain-HTTP LAN mode on an untrusted network, or open sign-up on a public server. Tell us if the docs are unclear, though.
- Denial of service by raw traffic volume, social engineering, and physical attacks.
- Vulnerabilities in dependencies with no impact on Linora. Report those upstream. `uWebSockets.js` is installed from a pinned GitHub release tarball with a lockfile integrity hash (`tools/check-deps.mjs`), so supply-chain reports about it are in scope.

## Safe harbour
We will not pursue or support legal action against you for research that:
- stays within this policy and tests only your own instances;
- avoids privacy violations, data destruction and service degradation;
- stops and reports as soon as you find a vulnerability, and does not keep or share data beyond what proves the issue;
- gives us reasonable time to fix the issue before you disclose it.

## How Linora is secured
The controls and threat model are in [docs/architecture/security.md](docs/architecture/security.md); safe production settings are in [docs/ops/deploy.md](docs/ops/deploy.md).
