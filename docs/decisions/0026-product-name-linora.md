# 0026. Product name: Linora

Status: Accepted (2026-11-30, user decision; the public repo and the website were added the same day, see the amendments). This ADR covers the name and the public repo. Licence and contributions: [0027](0027-license-apache-2-0-and-dco.md). The rename finished on 2026-11-30 with [0028](0028-internal-names-without-shims-and-migration-baseline-reset.md).

## Context
The previous working name came from the proof of concept. It contained a third-party trademark and read like a clone, so it could not be the name of an open-source product. The project needed its own name before going public.

## Decision
- The product is called **Linora**, said lin-OR-ah ("line" + "aura").
- Prose uses "Linora". Identifiers, handles and package names use lowercase `linora`.
- Availability on 2026-11-30:
  - npm: the unscoped package `linora` is free, but the scope `@linora` is owned by another user. The workspace packages use `@linorahq/*`.
  - GitHub: no notable project uses the name. The `linora` handle is not available to us.
  - Domains: `linora.dev` was free. No domain is used: the website is on GitHub Pages (second amendment).

## Alternatives
- **Keep the working name:** trademark risk, and it described a copy rather than a product.
- **Any name containing "Figma":** same risk.

## Consequences
- The rename runs in steps, one commit each. First the product strings: UI, docs, the root package, the MCP server name and user agent, the OpenAPI title and the compose projects. Then the workspace scope.
- Compose project names come from configuration: `LINORA_PROD_PROJECT` (written to `.env.prod` by `npm run prod:env`, default `linora-prod`) for the prod-like stack, `linora` for dev. An existing install keeps its volumes by keeping its project name.
- The short internal names from the proof of concept (environment variables, cookies, the PAT prefix, DB roles and the rest) were renamed to `linora` in a later step, without compatibility code for the old names (user decision, 2026-11-30; [0028](0028-internal-names-without-shims-and-migration-baseline-reset.md)).

## Amendment (2026-11-30, user decision): public repo
- The public repo is **github.com/pathikdevani/linora**, on the maintainer's personal account. It starts as a fresh repo made from a scanned snapshot; the private development history stays private as the archive.
- It can move to a `linorahq` org later. GitHub redirects the old web and git URLs after a transfer, as long as no new repo takes the old name.
- The npm scope stays `@linorahq`.

## Amendment (2026-11-30, user decision): website, no custom domain
- No domain is registered. The project's web home is **https://pathikdevani.github.io/linora/**, served by GitHub Pages from the public repo and linked from the README, the root `package.json` (`homepage`) and the OpenAPI document (`externalDocs`). Security reports stay on GitHub private vulnerability reporting, so no contact domain is needed either.
- The site is `docs/`, built by `.github/workflows/pages.yml` with GitHub's Jekyll (`docs/index.md` is the landing page). GitHub Free serves Pages only for public repos, so it is switched on at launch, right after the repo goes public; until then the workflow is skipped.
- An in-browser demo of the canvas (static, with no server) will be served from the same site at `/linora/demo/`.
- GitHub redirects a transferred repo's web and git URLs, but not its Pages site. If the repo ever moves to a `linorahq` org, the site moves to `linorahq.github.io/linora/` and the links above must be updated.
