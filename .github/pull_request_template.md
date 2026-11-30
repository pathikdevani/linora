## What and why
<!-- What this changes and why. Link the issue it fixes (Fixes #123). -->

## How it was checked
- [ ] `npm run check && npm run build && npm test` pass locally
- [ ] Engine, editor or document hot path: `npm run bench` passes (paste the summary table below)
- [ ] Realtime hot path: `node tools/loadtest/smoke.ts`
- [ ] Auth, tokens, limits or validation: checked against `docs/architecture/security.md`; new routes have foreign-tenant tests

## Docs and contracts
- [ ] Architecture doc or ADR added or updated, or not needed
- [ ] `CHANGELOG.md` (`Unreleased`) updated for user-visible changes
- [ ] Migrations only added, never edited
- [ ] `PROTOCOL_VERSION` / `DOC_RULES_VERSION` bumped if the wire format or document rules changed; `docs/api/openapi.json` regenerated if `/v1` changed
- [ ] No new dependency, or it was agreed in an issue first

## Sign-off
- [ ] Every commit has a `Signed-off-by` line matching its author (`git commit -s`), added by me, a human ([DCO](https://github.com/pathikdevani/linora/blob/main/CONTRIBUTING.md#developer-certificate-of-origin-dco))
