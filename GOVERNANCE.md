# Governance

Linora is **maintainer-led** for now. This page says who decides what, and how that can change as the project grows.

## Roles
- **Maintainer:** [@pathikdevani](https://github.com/pathikdevani), the project's founder. Reviews and merges pull requests, triages issues, cuts releases, handles security reports, and makes product calls.
- **Contributors:** anyone who opens an issue, a discussion or a pull request. Every contribution is signed off under the DCO ([CONTRIBUTING.md](CONTRIBUTING.md)).

## How decisions are made
- **Technical decisions** go through architecture decision records (ADRs) in [`docs/decisions/`](docs/decisions/). Propose one in a pull request; discussion happens there. The maintainer accepts or declines it and records why. Accepted ADRs are never rewritten, only superseded by a new one.
- **Product decisions** (scope, roadmap, licence, the name) stay with the maintainer, who explains them in issues or ADRs. The [roadmap](docs/ROADMAP.md) shows current priorities.
- **Disagreements** are settled in the open on the issue or pull request. If no consensus emerges, the maintainer decides.

## Becoming a maintainer
A contributor who has made sustained, high-quality contributions over several months (code, reviews, docs or triage) and works well with others can be invited to become a maintainer, starting with review and triage rights on an area (`CODEOWNERS`). Ask the maintainer if you're interested. When there are several maintainers, this page will describe how they decide together.

## What to expect
Linora is maintained in spare time. Issues and pull requests are usually looked at within a week, but there is no guaranteed response time except for [security reports](SECURITY.md). Questions go to GitHub Discussions; issues are for bugs and concrete proposals.

## Code of conduct
Everyone in the project's spaces follows the [code of conduct](CODE_OF_CONDUCT.md). The maintainer enforces it.

## Licence and name
The code is [Apache-2.0](LICENSE) and contributions come in under the same licence; there is no CLA ([ADR 0027](docs/decisions/0027-license-apache-2-0-and-dco.md)). The licence grants no rights to the Linora name.
