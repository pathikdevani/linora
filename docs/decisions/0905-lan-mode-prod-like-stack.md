# 0905. LAN mode for the prod-like stack: same-origin realtime URLs, host-scoped non-Secure cookies, forwarded headers per location

Status: Accepted (2026-11-29). Extends [0903](0903-container-images-and-prod-compose.md). Touches [0302](0302-browser-csrf-and-pat-restrictions.md) (cookies, Origin/Host) and [0604](0604-mcp-realtime-origin-and-bounded-join.md) (token url).

## Context
The user wants to open the local prod-like stack (docker-compose.prod.yml) from another laptop on the same Wi-Fi. Several things stood in the way:
- **Port.** The edge was published on `127.0.0.1:8080` only.
- **Realtime URL.** `POST /v1/realtime/token` returned one fixed `LINORA_REALTIME_URL` (`ws://127.0.0.1:8080`). On the other laptop, 127.0.0.1 is that laptop, so the canvas could never go live.
- **Origins.** `LINORA_ALLOWED_ORIGINS` and the web CSP `connect-src` named only 127.0.0.1 and localhost.
- **Cookies.** With `NODE_ENV=production`, the API sets `__Host-linora_session` and `__Host-linora_csrf` with `Secure`. `http://127.0.0.1` and `http://localhost` are secure contexts, so browsers keep those cookies there. `http://192.168.x.x` and `http://<name>.local` are not secure contexts, so browsers drop every `Secure` cookie, and `__Host-` requires `Secure`. Sign-in would answer 200 and the next request 401.
- **Edge headers (an existing bug).** nginx inherits `proxy_set_header` into a location only when the location sets none. Every proxied location in `deploy/nginx/edge.conf` sets `Connection`, so the server-level `Host`, `X-Forwarded-For` and `X-Forwarded-Proto` were never sent.
  - The API saw `Host: api`. Its same-origin fallback (Origin equal to Host, ADR 0302) never matched; only the allow-list worked.
  - The client's own `X-Forwarded-For` reached the API and realtime unchanged. The edge is a trusted proxy, so the API took the client-written address for per-IP limits (auth burst, login lockout per address, realtime connection cap). Anyone who could reach the port could choose their address. On 127.0.0.1 that was only local software; in LAN mode it would be anyone on the Wi-Fi.
  - Docker Desktop shows every client to the edge as one address: the bridge gateway 172.31.250.1 with the 127.0.0.1 bind (inside the trusted edge subnet), 192.168.65.1 with the 0.0.0.0 bind.
- **Other secure-context-only browser APIs.** There are none in the app. Checked in apps/web, packages/engine, editor, sync-client and doc, and in the built bundle:
  - no `crypto.subtle`, `crypto.randomUUID`, `SharedArrayBuffer`/cross-origin isolation, `navigator.clipboard`, service workers or WebGPU;
  - the engine is WebGL2, the clipboard is in-app (keyboard copy/paste events), fonts load through FontFace from `/assets`;
  - `Cross-Origin-Opener-Policy` is ignored on a non-secure origin (a console note only);
  - HSTS: the web image's is empty in this stack, and the API's production header is ignored over plain HTTP.

## Decision
- **One opt-in setting: `LINORA_PROD_LAN_HOSTS`** (in `.env.prod`, or the shell). It is a comma list of the IPv4 addresses and host names that other devices use, e.g. `192.0.2.10,my-mac.local`.
  - `deploy/prod-up.mjs` validates it with `deploy/lan.mjs`: IPv4 or DNS name only, lower-cased, no loopback.
  - It derives four compose variables: `LINORA_PROD_BIND`, `LINORA_PROD_LAN_ORIGINS`, `LINORA_PROD_LAN_COOKIE_ORIGINS` and `LINORA_PROD_LAN_CONNECT_SRC`. Unset, they keep the 127.0.0.1-only defaults; a bare `docker compose up` therefore also falls back to 127.0.0.1 only.
  - prod-up prints the LAN URLs. It warns when a listed IP is no longer an address of the machine (DHCP), and when a listed name does not resolve to this machine within 3 s (Bonjour advertising off).
  - `npm run prod:env` writes an empty `LINORA_PROD_LAN_HOSTS=` with the warning text.
- **Bind 0.0.0.0 in LAN mode.** Binding the LAN IP would stop the edge from starting after a DHCP change, which would break 127.0.0.1 too. A `.local` name cannot be bound. The cost is that the port is open on every network the machine joins while LAN mode is on (see Consequences).
- **Realtime URL from the caller's allowed origin (API, `LINORA_REALTIME_SAME_ORIGIN=1`).**
  - At start-up, each `LINORA_ALLOWED_ORIGINS` entry is mapped to its socket origin (http to ws, https to wss).
  - A token request whose `Origin` is in that map gets that URL. Any other caller gets `LINORA_REALTIME_URL`: no Origin (PAT scripts, the MCP, which rewrites it per ADR 0604), or an unlisted Origin that passed the same-origin check.
  - The Origin header only selects a value from configuration. It is never copied into the response, and a DNS-rebinding origin that matches its own Host is not reflected.
  - The prod-like compose turns it on always: the edge serves `/v1/realtime` on every origin, so `http://localhost:8080` now gets `ws://localhost:8080` instead of `ws://127.0.0.1:8080`.
- **Allowed origins are normalised like a browser's Origin header** (lower-case, default port dropped, deduplicated). Path, query, fragment and credentials are refused. A `.local` name with capitals (scutil prints the name as it was configured, e.g. `My-Mac`) therefore still matches.
- **Non-Secure cookies only on listed plain-HTTP LAN hosts (API, `LINORA_COOKIE_INSECURE_ORIGINS`).**
  - Entries must be `http://`, not loopback, and also in `LINORA_ALLOWED_ORIGINS`; anything else is a start-up error.
  - With `cookieSecure` on, a request whose `Host` is one of these gets the unprefixed `linora_session`/`linora_csrf` without `Secure`. Their other attributes stay the same: HttpOnly session, SameSite=Lax, Path=/.
  - Every other host keeps `__Host-` + `Secure`, and reads only that name. The default 127.0.0.1/localhost setup is unchanged: it never accepts the unprefixed cookie in production, even with LAN mode on.
  - Keying on Host is safe. Cookie jars are per host, the variant is one of two fixed ones, and a forged Host only changes the forger's own response. The web client already reads either CSRF cookie name.
  - The API logs a warning at start when the list is not empty.
- **The edge forwards headers per location, and replaces X-Forwarded-For.** Each proxied location sets `Host $http_host`, `X-Forwarded-For $remote_addr` and `X-Forwarded-Proto`.
  - The edge is the outermost proxy, so it replaces X-Forwarded-For instead of appending to it. A client can no longer choose its address.
  - The same-origin Host check now works through the edge, as ADR 0302 assumed.
- **Smoke checks what a browser on the base origin needs.** `deploy/smoke.mjs <base>` works for any origin, including a LAN host.
  - It fails when a non-secure base gets a Secure session cookie.
  - It fails when the token's socket is not on the base origin. `--any-realtime-origin` allows a deliberately separate realtime origin.

## Alternatives considered
- **HTTPS on the LAN with a locally generated CA** (mkcert-style). This keeps Secure cookies and encrypts the Wi-Fi hop. But every other device must install and trust the CA: a system keychain and, for Firefox, its own store. The certificate must also name each IP or `.local` name, so it needs re-issuing when the IP changes, and it adds a TLS listener and certificate files to the edge. Clicking through a self-signed warning is not a substitute: remembered exceptions differ per browser, and the API's production HSTS header would then pin the host and make the warning impossible to bypass. Nothing in the app needs a secure context, so plain HTTP is the simplest thing that works. This remains the follow-up if the user wants the LAN hop encrypted.
- **Turn off `LINORA_COOKIE_SECURE` for the whole stack in LAN mode.** Simpler, but it also downgrades 127.0.0.1/localhost to unprefixed cookies, which can then be shadowed. It was rejected because the default setup must not weaken.
- **Read both cookie names everywhere in LAN mode.** A plain cookie could then shadow a missing `__Host-` one on the default hosts. Selecting by Host avoids that.
- **Return a relative realtime URL that the client resolves against its own origin.** This changes the `/v1` contract for every consumer: the MCP's `withRealtimeOrigin` and scripts would need a base, and the OpenAPI text says "wss URL". The origin map keeps absolute URLs.
- **Derive the realtime URL from Host or X-Forwarded-Host.** That reflects a client-controlled value, so it was not done.
- **Bind the LAN IP plus 127.0.0.1.** It breaks at start-up when DHCP changes the address, and it cannot cover `.local`.

## Consequences
- **Security trade-off (LAN mode only).** Traffic between the other laptop and this machine is plain HTTP. Anyone on the same Wi-Fi can read passwords, session cookies and document traffic, and could replay a sniffed cookie. The edge listens on every interface, so the same exposure applies on any network the machine joins while LAN mode is on. Turn it off (empty `LINORA_PROD_LAN_HOSTS`, then `npm run prod:up`) on networks you don't trust. Signup is open on this stack, so anyone who can reach the port can create an account; they see only their own projects.
- **Per-IP limits are shared.** Docker Desktop shows every client as one address (192.168.65.1 in LAN mode, verified with a client-sent `X-Forwarded-For: 6.6.6.6` that the API ignored), so this machine and the LAN laptop share one per-IP bucket (auth burst 10, then 1 per 6 s). That is fine for a few people. Real addresses need host networking or an L4 proxy with PROXY protocol, as in production.
- **The IP can change.** A `.local` name survives DHCP changes, but only while the Mac advertises it over Bonjour. The managed Mac this was built on does not: its own name gets no mDNS answer even locally, while other Macs on the same Wi-Fi resolve. A DHCP reservation in the router keeps the IP stable instead. For a new IP, edit `LINORA_PROD_LAN_HOSTS` and run `npm run prod:up`. Only api, web and edge are recreated, and prod-up warns about a stale IP or a name that does not resolve.
- **The default (127.0.0.1) stack behaves as before,** except that `http://localhost:8080` now gets a `ws://localhost:8080` socket, and the edge now forwards Host and its own X-Forwarded-For.
- **Production is unchanged unless configured.** `LINORA_REALTIME_SAME_ORIGIN` and `LINORA_COOKIE_INSECURE_ORIGINS` are off by default. A production edge must also replace or sanitise X-Forwarded-For at its outermost hop (deploy.md).
- **Tests:**
  - `deploy/lan.test.mjs`: host parsing, derived variables, stale IPs;
  - `apps/api/test/auth.test.ts`: origin normalisation and refusals, cookie variant per Host (the LAN host gets non-Secure cookies, localhost keeps `__Host-` + Secure and refuses the unprefixed cookie), the realtime URL per allowed origin (never reflected otherwise, PAT gets `LINORA_REALTIME_URL`).
