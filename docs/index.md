# Linora

Linora is a fast, open-source design tool: a WebGL canvas, realtime multiplayer, Postgres persistence and an MCP server so AI agents can draw with you.

![The Linora editor: 100 generated website pages (16,655 layers) on the canvas, with the performance panel showing 60 fps at 0.3 ms of CPU per frame](assets/screenshot.png)

It is **alpha** and **self-hosted**: you run every tier on your own machine with Docker, built from source. There is no hosted service. Linora is free software under the [Apache-2.0](../LICENSE) licence.

<!-- DEMO: switch this on when the in-browser demo ships at demo/ (.github/workflows/pages.yml copies it into the site).
- **[Try it in your browser](https://pathikdevani.github.io/linora/demo/)**: the canvas running entirely in your browser, with no server and no account.
-->

## Get started
- **[Quickstart](../README.md#quickstart):** clone the repo and start the whole stack with Docker in a few commands.
- **[Connect an AI agent](guides/mcp.md):** create a personal access token and point Claude Code, Claude Desktop or any MCP client at your Linora.
- **[Deploy](ops/deploy.md):** TLS, invite-only sign-up, LAN mode, backups and scaling.
- **[Source code on GitHub](https://github.com/pathikdevani/linora):** issues, discussions and releases.

## How it works
- [Architecture overview](architecture/overview.md): the tiers, how an edit flows through them, and memory budgets.
- [Docs index](README.md): every module doc and decision record (ADR).
- [API](architecture/api.md): the public `/v1` HTTP API, with its [OpenAPI description](api/openapi.json).
- [MCP server](architecture/mcp.md): the design of the agent adapter and its limits.
- [Security](architecture/security.md): controls and threat model.
- [Performance](perf/en2.md): how the canvas numbers were measured, with raw results.

## Where it is heading
- [Roadmap](ROADMAP.md): what comes next, without dates.
- [Changelog](../CHANGELOG.md): changes per release, with upgrade notes.

## Contribute
- [Contributing](../CONTRIBUTING.md): setup, the gates every pull request passes, ADRs and the DCO sign-off.
- [Code of conduct](../CODE_OF_CONDUCT.md) and [governance](../GOVERNANCE.md).
- [Security policy](../SECURITY.md): report vulnerabilities privately, never in a public issue.
