# Changelog

## 0.8.0 — 2026-12-24

- Compare placements within one campaign with optional `utm_campaign` on attribution GET and MCP, for totals and UTC periods. Campaign credit is decided before splitting placements; missing placements retain a null group.

## 0.7.0 — 2026-12-24

- Existing short links now forward eligible campaign tags and ad click IDs to their destinations. Destination tags win, then saved tags, then request tags; a differing request campaign can become utm_content. Clicks record the resolved tags.
- Creation rejects saved UTM tags that contradict the destination.
- SDK exports the additive `KNOWN_PARAMS` constant.
- Add the [campaign guide](docs/CAMPAIGNS.md). Server, SDK and client declare 0.7.0; no migrations.

## 0.6.1 — 2026-12-24

Linked worktree setup persists a unique Compose project, dynamic Postgres publishing and separate browser ports in .env. Tests discover the published database endpoint each run and fail on worktree bootstrap errors. Teardown uses that same project.

Published package behavior is unchanged. No migrations. Server, SDK and client manifests declare `0.6.1`.

## 0.6.0 — 2026-12-24

**`conversions` and `conversion_rate` in `GET /attribution` change meaning for existing callers.**

- `conversions` credits only the first campaign a person ever came through before their first conversion. Before, every campaign they touched counted one. People with no account now count too.
- `later_conversions` counts converters who came through a campaign after their first one and before converting. `unattributed_conversions` counts converters with no known campaign.
- `conversion_rate` is the share of a campaign's visitors in the range who went on to convert. Before, it was conversions divided by clicks.
- An account and its visitor token are one person, even when `/identify` never arrives.
- Credit tolerates device clocks: a view never counts as later than its receipt, and up to two minutes after the conversion still counts as before it.
- `interval` accepts `conversion_event` and returns both counts for each period. The dashboard shows First and Later conversions.

See [the contract](docs/requirements/query-api.md#get-analyticsattribution). No migrations. The server, SDK and client manifests all declare version `0.6.0`; SDK and client behavior is unchanged.

## 0.5.1 — 2026-12-24

- Test preload refuses automatic Postgres startup from temporary checkouts, including symlinks. Set `TEST_DATABASE_URL` to probe an existing database or `BEACON_TEST_DB=off` to run DB-free.

Published package behavior is unchanged. No migrations. Server, SDK and client manifests declare `0.5.1`.

## 0.5.0 — 2026-12-24

- Visitors by campaign over time: `GET /attribution?interval=day|week|month` splits page visitors into UTC periods, with a `null` group for visitors who came without a campaign. It works with every `group_by`, and `/schema` lists the accepted values in `attribution_intervals`. Without `interval` the report is unchanged. See [the contract](docs/requirements/query-api.md#attribution-by-period).
- The MCP `attribution` tool accepts `interval`.

No migrations. The SDK, client, and server manifests all declare version `0.5.0`; SDK and client behavior is unchanged.

## 0.4.1 — 2026-12-23

- Client hidden-page flushes use keepalive for bodies of at most 20,000 characters, preserving cross-origin visits when the page closes immediately afterward. Larger bodies use ordinary fetch.
- Web lifecycle delivery uses `pagehide` with `beforeunload` as a fallback; accepted queued batches are removed before the next signal. Delivery remains best effort.

No migrations. The server, SDK and client manifests all declare version `0.4.1`.

## 0.4.0 — 2026-12-23

- Campaigns: `utm_source`, `utm_medium`, `utm_campaign`, `utm_content` and `utm_term` in a `page_view` or `screen_view` event's properties now count as that visit's campaign. No SDK change is needed. `GET /attribution` also returns distinct `visitors`.
- Top pages: `GET /aggregate?group_by=page` groups by reported screen or path and returns `unique_visitors` with each page. The dashboard's Top Pages panel uses it. `/schema` lists every accepted grouping in `aggregate_group_by`.
- Journeys: `GET /journeys` returns the most common page paths, entry pages and exit pages, optionally for one campaign. A `user_id` or `visitor_token` filter adds that visitor's timestamped pages.
- Short links: `GET /short` lists links with click counts. The query token sees destinations trimmed to origin, path and the five `utm_*` values, but it also sees each short URL, and opening a live link reveals its full destination. Do not put credentials in short-link destinations.
- MCP gains the `journeys` and `short_links` tools.
- Operators: `apps/server/src/storage/backfillAttribution.ts` credits campaign visits recorded before this release. It previews by default and changes data only with `--apply`. See [the procedure](docs/OPERATIONS.md#credit-campaign-visits-recorded-before-release).

No migrations. The SDK, client, and server manifests all declare version `0.4.0`; SDK and client behavior is unchanged.

## 0.3.2 — 2026-12-22

- Run CI once per PR change and before deployment; parallelize container scenarios and cache Chromium by Playwright version. The required `test` check gates all four Bun shards.

The SDK, client, and server manifests all declare version `0.3.2`. SDK and client behavior is unchanged.

## 0.3.1 — 2026-12-22

- Pin Bun 1.5.0 and refresh its types. SDK and client behavior is unchanged.
- Operators, before release: pause the deploy timer; install Bun 1.5.0; prove the real `DATABASE_CA_CERT` connection with that Bun without restarting the service; then release. Follow [the upgrade procedure](docs/OPERATIONS.md#bun-150-upgrade) for commands and failed-proof recovery.

The SDK, client, and server manifests all declare version `0.3.1`.

## 0.3.0 — 2026-12-22

- Serve MCP over stateless Streamable HTTP at `{basePath}/mcp`, so Claude Code can query Beacon. Four tools (`schema`, `aggregate`, `funnel`, `attribution`) return the matching GET endpoint's JSON. Attribution covers short-link clicks only for now.
- Add an optional `QUERY_TOKEN`: a read-only bearer for the query endpoints and MCP. It reads every product in the deployment and is refused for erasure, identify, short-link creation and the dashboard. Startup fails if it equals `ADMIN_TOKEN` or `TRUSTED_INGEST_TOKEN`.
- Operators: to enable agent access, set `QUERY_TOKEN` in the server environment and restart. Unset, MCP accepts only the admin token. See `docs/AGENT_ACCESS.md`.

The SDK, client, and server manifests all declare version `0.3.0`. SDK and client behavior is unchanged.

## 0.2.17 — 2026-11-15

- Integrity Keys check creates sshd's runtime directory before reading `sshd -T`. Ubuntu 24.04's socket-activated sshd creates `/run/sshd` only on first connection, so the post-reboot run reported a false "Missing privilege separation directory" failure.
- Operators: after release, deliver origin/main's root bundle and reinstall `/usr/local/sbin/beacon-integrity` (OPERATIONS.md, Reinstalling root assets).

The SDK, client, and server manifests all declare version `0.2.17`. SDK and client behavior is unchanged.

## 0.2.16 — 2026-10-25

- Compare the served checkout with independently fetched GitHub release objects using a root-owned mirror and temporary index. Report ignored untracked files, hidden tracked edits and forged app repository state; exclude only node_modules at any depth.
- Disable automatic dotenv loading in the service and deploy install/migration processes. Continue using the explicit systemd EnvironmentFile and deploy migration environment.

The SDK, client, and server manifests all declare version `0.2.16`. SDK and client behavior is unchanged.

## 0.2.15 — 2026-10-25

- Verify managed Postgres certificates and hostnames using the optional `DATABASE_CA_CERT` PEM path in both server and migration clients. Invalid explicit CA configuration fails before connecting; unset preserves local/CI behavior.
- Provision privileged files only from a root-owned 0700 operator-delivered bundle. Resolve the integrity check's release authority directly from GitHub with pinned host keys; fail on sudo/admin group membership.
- Operator cut-over before release: install the cluster CA and env line, prove private-host certificate verification, then release. After release, deliver origin/main's root bundle, rerun provisioning and walk the installed integrity check. See DEPLOYMENT.md and OPERATIONS.md for CA rotation and the external health-monitor contract.

The SDK, client, and server manifests all declare version `0.2.15`. SDK and client behavior is unchanged.

## 0.2.14 — 2026-10-24

- Separate full-sudo operator `paul` from the SSH-disabled app user, whose only sudo permission restarts Beacon. Preserve rotated operator keys on provisioning reruns.
- Install a weekly/boot host integrity timer with eleven named checks and a root-owned baseline; send drift and aborted-run alerts directly through Resend. Alert credentials require operator setup.

The SDK, client, and server manifests all declare version `0.2.14`. SDK and client behavior is unchanged.

## 0.2.13 — 2026-10-24

- Publish CI-gated releases for a minute droplet timer to pull; remove inbound GitHub SSH deployment. Reject off-main releases and automatic downgrades, serialize deploys, and suppress repeated failed targets.
- Report the running process boot commit in DB-free `/health`; CI waits for that exact commit.
- Provision Tailscale, SSH/UFW hardening after enrollment, and third-party security updates with required reboots at 10:00 UTC. Document cut-over, retry and manual rollback.
- **Breaking for self-built containers:** build with `--build-arg BEACON_COMMIT="$(git rev-parse HEAD)"` from the exact clean source revision. Images without a valid full commit now fail at boot. This is image metadata; rebuild for each revision.

The SDK, client, and server manifests all declare version `0.2.13`. SDK and client behavior is unchanged.

## 0.2.12 — 2026-10-24

- Pin Bun 1.4.4 (eMudhra CA distrust, brotli CVE-2026-111497) in `.bun-version` for CI, provisioning and container builds; deployment refuses a runtime that does not match the pin.
- Upgrade Hono to 4.13.13 and Playwright to 1.64.1.
- **Breaking for self-built containers:** the host server now binds `127.0.0.1` by default (an empty `HOST` counts as unset). Set `HOST=0.0.0.0` in any image you build yourself; Beacon's own Dockerfile already does. Behind a same-host reverse proxy, no change is needed.
- A deploy that stops before restarting the service (Bun pin missing or mismatched, dependency install or migration failure) now restores the previous checkout and its dependencies and exits 3, so the next deploy's rollback target is always a commit that was installed and health-checked.
- Run CI and local tests on Postgres 17; authenticate CI service pulls to Docker Hub.

The SDK, client, and server manifests all declare version `0.2.12`. SDK and client behavior is unchanged.

## 0.2.11 — 2026-10-24

- Short-link click events retain only `code` in properties to avoid copying destination bearer credentials into analytics. Click events already stored are not rewritten.

The SDK, client, and server manifests all declare version `0.2.11`. SDK and client behavior is unchanged.

## 0.2.10 — 2026-10-24

- Configure authenticated short-link creation limits with `SHORT_LINK_CREATE_RATE_LIMIT` and `SHORT_LINK_CREATE_RATE_WINDOW_MS`; defaults remain 100 creations per hour.
- Reject invalid rate settings at startup, naming the variable before opening Postgres.

The SDK, client, and server manifests all declare version `0.2.10`. SDK and client behavior is unchanged.

## 0.2.9 — 2026-10-12

- Restore normal browser client flushes without an injected fetch by binding the default fetch to its global receiver.

The SDK, client, and server manifests all declare version `0.2.9`. SDK and server behavior is unchanged.

## 0.2.8 — 2026-10-12

- Enable exact-origin browser ingest CORS with `CORS_ORIGINS`, including credentialed native JSON sendBeacon delivery. Other server routes retain their existing behavior.

The SDK, client, and server manifests all declare version `0.2.8`. SDK and client behavior is unchanged.

## 0.2.7 — 2026-10-06

- Allow optional properties on client screen views, with the supplied screen name always taking precedence.
- Forward optional route properties through `useBeaconScreenViews` only when a new route emits; same-route renders remain deduplicated and properties do not carry forward.

The SDK, client, and server manifests all declare version `0.2.7`. SDK and server behavior is unchanged.

## 0.2.6 — 2026-10-06

- Preserve the optional capture timestamp in SDK `track()` so relayed events cannot cross an erasure cutoff; omitted timestamps still use push time.
- Reject invalid track timestamps synchronously without buffering an event.

The SDK, client, and server manifests all declare version `0.2.6`. Server and client behavior is unchanged.

## 0.2.5 — 2026-10-06

- Refuse delayed user events stamped at or before an erasure cutoff at the event insertion boundary.
- Keep anonymous replay at or before the cutoff anonymous during visitor association.
- Serialize erasure, insertion, and visitor association across server instances; count only admitted rows in metadata and flushed statistics.

The SDK, client, and server manifests all declare version `0.2.5`. SDK and client behavior is unchanged.

## 0.2.4 — 2026-10-04

- Consolidate dashboard tests at the served browser boundary: cover recovery, safe text, latest controls, attribution, funnels, bounded top pages and local calendar dates; remove six duplicate unit suites.

The SDK, client, and server manifests all declare version `0.2.4`. No application behavior changes.

## 0.2.3 — 2026-10-04

- Test maintenance: remove synthetic suite-registration and observer-classifier controls and the trivial browser smoke test. Retain live deployment, privacy, and dashboard behavior checks.

The SDK, client, and server manifests all declare version `0.2.3`. No application behavior changes.

## 0.2.2 — 2026-10-04

- Update project constraints to the xp-plugin v1 template, preserving Beacon’s product rules and adopting the 4,500-byte file cap.

The SDK, client, and server manifests all declare version `0.2.2`. No application behavior changes.

## 0.2.1 — 2026-10-02

- Remove attached anonymous Postgres data volumes when disposable worktrees are torn down. Refuse teardown from the primary checkout and preserve named volumes and unrelated Docker projects.

The SDK, client, and server manifests all declare version `0.2.1`. No application behavior or production database changes are required.

## 0.2.0 — 2026-10-02

- Add opt-in event retention through `retentionDays` and `RETENTION_DAYS`. Unset or zero keeps retention disabled; pruning uses bounded batches and shutdown awaits in-flight work.
- Add an idempotent operator script for the Grafana `beacon_reader` role. It reads Beacon tables and can create temporary tables, while permanent schema changes and writes remain forbidden.
- Support self-contained container deployment behind Caddy, with a DB-free healthcheck, migration instructions, graceful shutdown, and verified private-network isolation. The strict outbound profile uses Postgres's numeric private address; refresh it after recreating Postgres.
- Reuse one Postgres container per container acceptance suite, with separate scenario databases and verified cleanup after success and failure.

The SDK, client, and server manifests all declare version `0.2.0`. No new database migration is required. Existing retention and privacy defaults remain unchanged.

## 0.1.0 — 2026-10-02

- Add server-owned IP modes: legacy SHA-256, rotating daily-salt HMAC, and IP omission. The HTTP SDK can explicitly forward raw IPs for the server to transform once.
- Add path normalization to request logging and ingest, plus mapping in web navigation tracking. Null drops an event; an ingest normalization error rejects the whole batch.
- Add referrer storage modes for raw values, origins, or origins with paths.
- Add the dependency-free `useBeaconScreenViews` hook for React Native and Expo web route patterns.
- Add authorized user-event erasure, including queued and in-flight events, transactional deletion, and hashed-user audit records. Events emitted after the erasure call remain the caller's responsibility.
- Split oversized ingest tests and enforce the tracked TypeScript file-size cap.

Existing IP hashing, raw referrers, and unmapped paths remain the defaults. The SDK's existing double-hash path is preserved for compatibility; raw-IP forwarding is opt-in. Daily salts are local to each server instance and reset on restart.

The additive `003_erasures.sql` migration creates the erasure audit table. The SDK, client, and server manifests all declare version `0.1.0`.
