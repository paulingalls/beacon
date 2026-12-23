# Integrating Beacon

How to deploy the Beacon server and wire each kind of product into it. For *what* Beacon is and *why* it's built this way, see [README.md](./README.md).

Beacon follows a **single-writer model**: you deploy **one** Beacon server (the only holder of database credentials), and every product emits events to it over an authenticated `POST /events` boundary. Pick the section below that matches your product.

- [Installation](#installation)
- [Deploying the Beacon server](#deploying-the-beacon-server)
- [Server-side products (Bun.serve / Hono)](#server-side-products-bunserve--hono)
- [Browser SPAs](#browser-spas)
- [Mobile (React Native)](#mobile-react-native)
- [Query API](#query-api)
- [Admin dashboard](#admin-dashboard)
- [Agent integration](#agent-integration)
- [Configuration reference](#configuration-reference)

## Installation

> **Beacon is not published to npm.** Both packages are private (`"private": true`) and ship TypeScript source — there is no `bun add @pi-innovations/beacon-sdk`. Consume Beacon one of three ways:

- **Bun workspace (recommended for a monorepo).** Add Beacon as a workspace member and depend on it with the `workspace:*` protocol — exactly how `apps/server` does in this repo:

  ```jsonc
  // your-app/package.json
  {
    "dependencies": {
      "@pi-innovations/beacon-sdk": "workspace:*"
    }
  }
  ```

- **Git dependency (release artifact branches).** Bun git deps are committish-only — there is no subdirectory syntax, and a git dep of the monorepo root installs `beacon-monorepo`, so `import { createHttpBeacon }` never resolves. CI ([`.github/workflows/release-subtree.yml`](./.github/workflows/release-subtree.yml)) solves this by `git subtree split`-ing each package and force-pushing it as a branch whose **root *is* the package**, refreshed on every merge to `main`. Add the branch that matches your product:

  ```bash
  # Server-side / Bun.serve products (the emit SDK):
  bun add git+https://github.com/paulingalls/beacon.git#sdk-release

  # React Native / web products (the client SDK):
  bun add git+https://github.com/paulingalls/beacon.git#client-release
  ```

  Each branch installs the package at its own root, so `import { createHttpBeacon } from '@pi-innovations/beacon-sdk'` (or `{ BeaconClient } from '@pi-innovations/beacon-client'`) resolves directly — no monorepo root in the way.

- **Vendoring.** Copy `packages/beacon` (and `packages/beacon-client` for mobile) into your tree and reference it by relative path. The packages export `.ts` source, so your bundler/runtime must handle TypeScript (Bun does natively).

The published `@pi-innovations/beacon-sdk` package is the **emit SDK** only — it carries no Postgres. The database-writing server is the private `apps/server` app in this repo, which you deploy once (next section).

## Deploying the Beacon server

The Beacon server (`apps/server`) is the single writer: it holds the Postgres credentials and serves ingest (`POST {basePath}/events`), the query API, the admin dashboard, and the URL shortener. Deploy exactly one per environment; every product points at it.

**Prerequisites**

- The Bun runtime and a reachable PostgreSQL instance.
- Migrations applied (idempotent, advisory-locked):

  ```bash
  DATABASE_URL=postgres://user:pass@localhost:5432/beacon bun run migrate
  ```

**Environment**

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | yes | Postgres connection string; required at startup. |
| `DATABASE_CA_CERT` | required for managed deployment; optional locally | PEM CA bundle file path, e.g. `/etc/beacon/db-ca.crt`. When set, server and migrations verify the certificate chain and hostname, overriding URL sslmode. Empty, unreadable or invalid PEM fails synchronously naming DATABASE_CA_CERT before Postgres opens. Unset preserves existing local/CI behavior. |
| `RETENTION_DAYS` | optional | Unset or 0 = disabled. Positive finite decimal days enable pruning; invalid or unrepresentable cutoff values fail startup before resources are created. |
| `ADMIN_TOKEN` | no | Bearer token gating the dashboard + query API. **Unset ⇒ admin access fails closed (403); QUERY_TOKEN can still authorize reads.** |
| `QUERY_TOKEN` | optional | Independent read-only bearer for GET `/analytics/schema`, `/analytics/events`, `/analytics/aggregate`, `/analytics/funnel`, `/analytics/attribution`, `/analytics/journeys`. Reads every product in this deployment. Unset or empty disables it. Must differ from ADMIN_TOKEN and TRUSTED_INGEST_TOKEN; collisions throw at startup naming variables only. |
| `TRUSTED_INGEST_TOKEN` | no | Bearer secret authorizing a trusted server-to-server caller to assert per-event `user_id`/context in the ingest body. **Unset ⇒ trusted ingest disabled (anonymous-only).** |
| `PRODUCT_ID` | no | Fallback `product_id` for events whose batch omits one (default `beacon`). |
| `PRODUCT_ALLOWLIST` | no | Comma-separated allowlist of accepted `product_id`s. Unset ⇒ accept any. |
| `CORS_ORIGINS` | no | Comma-separated exact browser origins allowed on ingest POST/preflight. Unset disables CORS. |
| `BASE_PATH` | no | API mount prefix (default `/analytics`). |
| `SHORT_DOMAIN` | no | Absolute base for generated short URLs (e.g. `https://pi.ink`). |
| `SHORT_LINK_CREATE_RATE_LIMIT` | no | Max authenticated `POST /short` creations per window (default `100`), per client IP: first `X-Forwarded-For` hop, else socket address. The host supplies no per-admin identity; one server-side creator such as Cordelia shares one bucket. Trimmed positive decimal integer, no leading zero, at most `9007199254740991`; invalid values (including empty strings) fail startup naming the variable, before Postgres opens. |
| `SHORT_LINK_CREATE_RATE_WINDOW_MS` | no | Creation rate window in milliseconds (default `3600000`, one hour). Trimmed positive decimal integer, no leading zero, at most `9007199254740991`; invalid values (including empty strings) fail startup naming the variable, before Postgres opens. |
| `PORT` | no | Listen port (default `8080`). |
| `HOST` | no | Listen address: default `127.0.0.1` on the host, `0.0.0.0` in the Docker image; set explicitly to override. Host Caddy proxies to `localhost:8080`. |

The canonical, deployable wiring lives in [`apps/server/src/server.ts`](./apps/server/src/server.ts) — `/health` reports status and the commit captured at process startup; it and the query router mount before the shortener's catch-all `GET /:code`, and the admin gate is a constant-time bearer compare that fails closed when `ADMIN_TOKEN` is unset; the optional independent `QUERY_TOKEN` still permits reads. Deployment to a DigitalOcean droplet (Caddy + systemd, CI-gated release publication on merge to `main`, pulled by a droplet timer) is covered in [`docs/DEPLOYMENT.md`](./docs/DEPLOYMENT.md).

## Server-side products (Bun.serve / Hono)

A server-side product captures requests and custom events with `createHttpBeacon` and emits them to the deployed Beacon over the trusted ingest boundary — **no Postgres, no Hono required**. It runs under any runtime that exposes the standard `Request`.

```typescript
import { createHttpBeacon } from '@pi-innovations/beacon-sdk';

const beacon = createHttpBeacon({
    productId: 'clipcast',
    endpoint: 'https://beacon.example.com/analytics/events',
    // Authorizes this server to assert per-event user_id/context. Matches the
    // deployed Beacon's TRUSTED_INGEST_TOKEN. Sent as a bearer; never logged.
    trustedIngestToken: process.env.TRUSTED_INGEST_TOKEN!,
    getUserId: (request) => request.headers.get('x-user-id'),
});
```

Log a `request` event for each incoming request. Under `Bun.serve` there is no middleware chain to observe the response, so the host supplies `status`/`responseTimeMs` and the socket address:

```typescript
// inside your Bun.serve fetch handler, where `request: Request` is in scope:
beacon.capture(request, {
    clientAddress: '203.0.113.7',
    status: 200,
    responseTimeMs: 12,
});
```

Record custom product events. `track` is fire-and-forget — it buffers and returns immediately, throwing on an invalid `event_type` (empty or >100 chars) or an invalid `timestamp` (not a valid Date):

```typescript
beacon.track(request, 'clip_created', { clipId: 'abc123', duration: 45 });
```

Pass the optional fourth-argument `timestamp: Date` when a relay re-emits device events so their capture time is preserved; omitting it uses push time.

Drain on shutdown so nothing in flight is lost:

```typescript
process.on('SIGTERM', async () => {
    await beacon.shutdown();
});
```

Visitor identity is carried automatically: `capture`/`track` adopt the `_t` query parameter as the visitor handle (the deployed Beacon owns minting; a product only forwards it).

### Import boundary: agnostic root vs the `./hono` subpath

The package root (`@pi-innovations/beacon-sdk`) is **hono-free** — importing `createHttpBeacon`, the capture cores, or the relay interface pulls in **no hono** (an import-isolation test enforces this). `hono` is an *optional* peer dependency, so an agnostic `Bun.serve` consumer never installs it.

The Hono-`Context` adapters live behind the opt-in `@pi-innovations/beacon-sdk/hono` subpath — for a host built **on Hono** that wants in-process capture rather than HTTP emit:

```typescript
import { honoRequest, track, resolveEventFields } from '@pi-innovations/beacon-sdk/hono';
// also: resolveIp, defaultClientAddress, honoToBeaconRequest
```

Importing the subpath requires `hono` (the optional peer). Most products want the agnostic `createHttpBeacon` above; reach for `./hono` only when you hold a Hono `Context`.

## Browser SPAs

For a SPA on another origin, set the Beacon server's `CORS_ORIGINS=https://vodshorter.com` (or a comma-separated list). Origins match exactly, including scheme and port; unset or blank disables CORS. Only `POST {basePath}/events` and its OPTIONS preflight receive CORS headers. Identify, query, dashboard and shortener routes receive none.

Listed origins receive `Access-Control-Allow-Credentials: true` because native `sendBeacon` sends with credentials mode include. Beacon sets and reads no cookies; received cookies are ignored. Never give the browser the trusted ingest bearer; preflight permits only `content-type` and `x-app-context`.

A browser SPA reports events with the client SDK, posting to the deployed Beacon's `POST /events`. The optional web wrapper flushes on `visibilitychange → hidden` and delivers the final batch via `navigator.sendBeacon` on `beforeunload`. Like the React Native wrapper it takes an injected `web` bindings object (`{ document, window, navigator }`) and uses no cookies or storage:

```typescript
import { useBeaconWeb } from '@pi-innovations/beacon-client/web';

// On a real page you pass the globals directly:
//   const cleanup = useBeaconWeb(client, { document, window, navigator });
const cleanup = useBeaconWeb(client, web);

// Call cleanup() on teardown to remove the listeners.
```

See [Mobile (React Native)](#mobile-react-native) for constructing the `client` and tracking events — the client API is identical on the web.

### Linking the anonymous trail to a user on login

A browser holds only an anonymous `visitorToken` (no cookies, no stored identity), so it cannot assert a `user_id`. When the user logs in, your **server** relays that fact to Beacon over a trusted `POST {basePath}/identify` — the `associateVisitor` equivalent for SPAs. Beacon back-fills the anonymous trail's events with the `user_id` and copies first-touch attribution onto the earliest event. It is gated by the **same** `TRUSTED_INGEST_TOKEN` bearer that gates trusted ingest (a cross-origin browser can't carry your session, so this is server-to-server only):

Mount the supported `createIdentifyRelay` handler on your login route — it reads the SPA's anonymous `visitor_token` from the request body, resolves the authenticated `user_id` from *your* session, and relays the association under the bearer (the secret stays on your server):

```typescript
import { createIdentifyRelay } from '@pi-innovations/beacon-sdk';

// Mount once. `resolveUserId` is YOUR auth — read it from the session/JWT/cookie on
// the request (shown here as a header). The browser sends its anonymous handle in the
// body as `{ visitor_token }`.
const identifyRelay = createIdentifyRelay({
    endpoint: 'https://beacon.example.com/analytics/identify',
    trustedIngestToken: process.env.TRUSTED_INGEST_TOKEN ?? '',
    resolveUserId: (req) => req.headers.get('x-user-id'),
});

// In your login handler, after authenticating:
const res: Response = await identifyRelay(request);
```

- **204 No Content** on success. The back-fill is best-effort and idempotent (re-relaying the same token is a safe no-op), so callers don't need a response body — confirm via the Query API.
- **400** when the request body carries no `visitor_token`, or your `resolveUserId` returns no user (identify needs both).
- **500** when your `resolveUserId` *throws* — the relay isolates the error (it never reaches the device or the logs) and returns an empty body; treat it as a transient backend fault and retry.
- **502** when Beacon is unreachable or rejects the bearer — retryable, and the relay never leaks the secret.

## Mobile (React Native)

### Setup

```typescript
import { BeaconClient } from '@pi-innovations/beacon-client';

const client = new BeaconClient({
    endpoint: 'https://beacon.example.com/analytics/events',
    productId: 'clipcast',
    flushInterval: 30000,
    appContext: {
        appVersion: '1.2.0',
        platform: 'ios',
    },
});
```

### Track events

```typescript
// Screen views
client.screenView('HomeScreen');

// Custom events
client.track('clip_played', { clipId: 'abc123', duration: 45 });

// Manual flush (e.g., before logout)
await client.flush();
```

`client.screenView(name, properties?)` merges optional properties into the event with `screen` always set to `name`; omitting properties preserves the existing event shape.
`useBeaconScreenViews(client, route, react, properties?)` includes properties only when it emits a new non-null route, emits nothing on same-route re-renders, and carries no properties to a later route when its argument is undefined.

Call `client.shutdown()` to clear the queue, stop the flush timer, and clear any durable store (e.g. on logout).

### Delivery callbacks

All three callbacks are optional and fail-isolated — a throwing callback can never break delivery. They observe each batch POST; they do not change retry/drop behavior:

```typescript
const client = new BeaconClient({
    endpoint: 'https://beacon.example.com/analytics/events',
    productId: 'clipcast',
    appContext: { appVersion: '1.2.0', platform: 'ios' },
    // Accepted (2xx). `productIdUsed` is the server's resolved product_id — lets you
    // detect events attributed to a different product than intended.
    onSent: (events, info) => console.log(`sent ${events.length} (as ${info.productIdUsed})`),
    // The batch was permanently dropped: a server rejection (4xx, info.status) or
    // retry exhaustion after transient failures (info.exhausted). These events are lost.
    onDrop: (events) => console.warn(`dropped ${events.length} events`),
    // Transient failure (5xx / network), retried. On exhaustion the events are dropped
    // and onDrop fires with info.exhausted.
    onError: (events, info) => console.warn(`transient send error (status ${info.status ?? 0})`),
});
```

### Lifecycle wrapper

The wrapper takes an injected `rn` bindings object so the SDK declares no `react`/`react-native` dependency — you pass your own bundled instances (most Expo-robust). Assemble `rn` once at module scope:

```typescript
import { useBeaconLifecycle } from '@pi-innovations/beacon-client/react-native';

// Assemble `rn` from your own imports — see ReactNativeBindings for the exact shape:
//   import { useEffect } from 'react';
//   import { AppState, Platform, Dimensions } from 'react-native';
//   const rn = { useEffect, AppState, Platform, Dimensions };

function App() {
    // Flushes on background; tracks an `app_foreground` marker on a real foreground.
    // It never resets the client — unsent events survive a foreground.
    useBeaconLifecycle(client, rn);

    return <MainNavigator />;
}
```

### HTTP context header

Attach the app context header to your HTTP client so the server can capture device info. The header carries exactly the fields you set in `appContext` (unset optional fields are omitted):

```typescript
const headers = client.getContextHeaders();
// => { 'X-App-Context': '{"appVersion":"1.2.0","platform":"ios"}' }

// Attach to your fetch/axios instance
fetch('/api/clips', { headers: { ...headers, ...otherHeaders } });
```

Populate the optional `os` / `device` / `screen` fields (via the React Native wrapper's `getDeviceContext`, or manually) and they appear in the header too.

### Associating a logged-in user

A mobile app is a distributed binary, so it can't hold the trusted ingest secret — the device stays anonymous (public ingest never honors a body `user_id`). How a user gets attributed depends on whether your product has a backend:

- **Serverless / accountless apps:** there is no cross-session association, by design. The `visitorToken` is in-memory and resets on launch (the no-client-storage rule), so each app session is its own anonymous trail. A persistent device identifier would be a cookie by another name — exactly what Beacon's privacy posture rejects. Measure session-scoped behavior; use accounts when you need a durable cross-session key.

- **Apps with a backend + accounts:** attribution is **server-relayed**. The device talks to your backend, which forwards to Beacon under the `TRUSTED_INGEST_TOKEN` bearer (server-to-server — the same trust boundary the SPA `/identify` relay uses). There are two relays:

**1. Stitch the pre-login trail on login** — one `POST {basePath}/identify` (see [Linking the anonymous trail to a user on login](#linking-the-anonymous-trail-to-a-user-on-login)). It back-fills earlier anonymous events for that `visitor_token` with the real `user_id`.

**2. Attribute events going forward** — mount the supported `createIngestRelay` handler on your backend and point the mobile `BeaconClient`'s `endpoint` at it (not at Beacon directly). It reads the device's batch from the request body, resolves *your* authenticated user, stamps `user_id` on each event, and forwards under the bearer — preserving the device's `visitor_token` and timestamps:

```typescript
import { createIngestRelay } from '@pi-innovations/beacon-sdk';

// Mount once on an authenticated route. `resolveUserId` is YOUR auth (session/JWT);
// the device posts its batch body `{ product_id, visitor_token, events }` here. A
// device-asserted `user_id` is stripped — only the resolved id rides the bearer.
const eventsRelay = createIngestRelay({
    endpoint: 'https://beacon.example.com/analytics/events',
    trustedIngestToken: process.env.TRUSTED_INGEST_TOKEN ?? '',
    resolveUserId: (req) => req.headers.get('x-user-id'),
});

// In your route handler. 204 on success, 400 on a malformed batch, 500 if your
// resolveUserId throws (isolated — no host detail leaks), 502 (retryable) when Beacon
// is unreachable — map it straight back to the device.
const res: Response = await eventsRelay(request);
```

Both handlers are also importable from the `@pi-innovations/beacon-sdk/relay` subpath, and expose `relayBatch` / `relayIdentify` primitives if you need to forward an already-parsed batch without the `Request` wrapper.

Once set by either relay, `user_id` is a first-class column read uniformly by the Query API (`/events`, `/aggregate`, `/funnel`, `/attribution`). `visitor_token` links one session; `user_id` is the cross-session key.

## Query API

All endpoints are mounted under the deployed server's base path (default `/analytics`) and accept `ADMIN_TOKEN` or the optional `QUERY_TOKEN` for reads.

### Schema discovery

```
GET /analytics/schema
```

Returns available event types, fields, dimensions, and time ranges. This is the entry point for agent-driven queries — an agent calls this first to understand what data is available.

### Event stream

```
GET /analytics/events?product_id=clipcast&event_type=clip_created&after=2026-01-01&limit=100
```

Filtered, paginated event stream.

### Aggregations

```
GET /analytics/aggregate?product_id=clipcast&metric=count&group_by=event_type&after=2026-03-01
```

Counts, unique counts, grouped by any available dimension.

### Funnel analysis

```
GET /analytics/funnel?product_id=clipcast&steps=page_view,signup,clip_created&after=2026-03-01
```

Conversion rates between an ordered sequence of events.

### Attribution

```
GET /analytics/attribution?product_id=clipcast&after=2026-03-01
```

Campaign and source performance breakdown with conversion data.

## Admin dashboard

A built-in dashboard is available at `/analytics/dashboard` (configurable). It requires `ADMIN_TOKEN`; `QUERY_TOKEN` is refused. It shows visitor and user counts, top pages, attribution breakdown, a basic conversion funnel, and a product selector for cross-portfolio views. It consumes the same query API endpoints and serves as both a quick-glance tool and a reference implementation.

## Agent integration

Beacon's query API is designed for direct use by AI agents. The `/analytics/schema` endpoint provides full introspection so an agent can discover the data model and construct appropriate queries without prior knowledge. Beacon also serves MCP over stateless Streamable HTTP at `/analytics/mcp`, enabling Claude (via Claude Code, chat, or custom agent configurations) to connect directly and query analytics across the full PI Innovations portfolio.

The read-only credential, the Claude Code setup command and the tool list are in [`docs/AGENT_ACCESS.md`](./docs/AGENT_ACCESS.md).

## Configuration reference

`createHttpBeacon(options)` for server-side products (see `HttpBeaconOptions` in `packages/beacon/src/httpBeacon.ts` for the full list):

| Option | Type | Default | Description |
|---|---|---|---|
| `productId` | `string` | *required* | Product this instance emits for (`beacon_events.product_id`). |
| `endpoint` | `string` | *required* | Deployed Beacon ingest URL, e.g. `https://beacon.example.com/analytics/events`. |
| `trustedIngestToken` | `string` | *required* | Trusted-ingest bearer secret; sent as `Authorization: Bearer`, never logged. |
| `getUserId` | `(request: Request) => string \| null` | no user | Resolve the authenticated user id from the request. |
| `hashIPs` | `boolean` | `true` | SHA-256 the client IP before it leaves the product. |
| `forwardRawIPs` | `boolean` | `false` | Forward raw IPs over authenticated server-to-server transport; overrides SDK `hashIPs` so the deployed server applies its mode once. |
| `flushInterval` | `number` | sink default | Emit-buffer flush interval in milliseconds. |
| `maxBatchSize` | `number` | sink default | Max events per emitted batch. |

The deployed server is configured by environment (see [Deploying the Beacon server](#deploying-the-beacon-server)); its full option set is `BeaconConfig` in `apps/server/src/types.ts`.


### Server referrer and IP configuration

`createBeacon(config)` in the private server owns storage and rate-limit policy:

| Option | Type | Default | Description |
|---|---|---|---|
| `corsOrigins` | `string[]` | unset | Exact origins allowed for ingest POST and OPTIONS only; credentials allowed, no wildcard matching. |
| `referrerMode` | `'raw' \| 'origin' \| 'origin-and-path'` | `'raw'` | Server-owned policy for newly stored referrers on logger, ingest (including trusted relay), `Beacon.track()`, and short-link clicks. Scrubbing removes query, fragment, and credentials; invalid or non-HTTP(S) referrers are omitted. Landing-URL attribution is unchanged. |
| `ipMode` | `'sha256' \| 'daily-salt' \| 'none'` | unset | `sha256` preserves legacy hashing; `daily-salt` uses HMAC-SHA-256 with a random in-memory salt; `none` omits IP from stored context. |
| `hashIPs` | `boolean` | `true` | Legacy setting when `ipMode` is absent; `false` preserves raw storage. |

Explicit `ipMode` with `hashIPs: false` throws before resources start. With `hashIPs`
unset or true, the explicit mode wins. Without either setting, SHA-256 remains the default.
The host maps optional `IP_MODE` to `ipMode` and `REFERRER_MODE` to `referrerMode`; invalid modes throw before resources start. Unset `REFERRER_MODE` preserves referrers byte for byte. SDK capture continues to emit no attribution; this policy does not add attribution capture to the SDK.

Daily salts belong to one Beacon instance/process, rotate at UTC midnight even while
idle, and are discarded and cleared when replaced or stopped. They never leave memory.
Restarts and replicas use independent salts, so joins do not survive restart or cross
replicas. Under `none`, visitor-token seeds use the constant empty string; anonymous
rate limits retain separate client IP keys only in memory, and authenticated user IDs
still take precedence.

The SDK default still hashes before sending; trusted server ingest hashes again
under the legacy default (double hash). This preserves existing VodShorter stored
values. Opt into `forwardRawIPs: true` on a trusted server product to apply the server
mode once. Raw addresses then travel over the authenticated transport; use HTTPS in
production. SDK forwarding carries no server salt.

## Path normalization

Programmatic `createBeacon` accepts `normalizePath?: (path: string) => string | null`.
Omission preserves existing values. The request logger applies it to `properties.path`;
ingest applies it to string `properties.path` on every event, including SDK `capture()`
request events and custom events, and to string `properties.screen` on `screen_view`.
Absent/non-string values and `screen` on other event types are unchanged.

A `null` result drops the entire event. Other events in a mixed batch are accepted and
counted normally; an empty string is retained. A throw drops logger output and reports
a sanitized `console.error` without changing the host response. Ingest stages the whole
batch: a throw returns sanitized `INTERNAL_ERROR`/500 and buffers none of that batch,
even when earlier events were valid. Web navigation drops the event and reports a
sanitized `console.error`; later navigation still works.

Supply an idempotent mapping on both client and server: ingest maps the client's output
again, so already-patterned input must return itself. Route patterns remove ids while
preserving route counts; invitation routes can instead be dropped.

```ts
import { createBeacon } from './apps/server/src/createBeacon';
import { BeaconClient } from '@pi-innovations/beacon-client';
import { type NavBindings, useBeaconNav } from '@pi-innovations/beacon-client/web';

function normalizePath(path: string): string | null {
  if (path.startsWith('/invitations/')) return null;
  return /^\/p\/[^/]+\/story\/[^/]+$/.test(path)
    ? '/p/[legacyId]/story/[storyId]'
    : path;
}

const server = createBeacon({
  productId: 'my-product',
  postgres: { connectionString: 'postgres://user:password@localhost/beacon' },
  normalizePath,
});
function wireNavigation(client: BeaconClient, nav: NavBindings) {
  return useBeaconNav(client, nav, { toPath: normalizePath });
}
```

The server callback is programmatic configuration, not an environment variable or a
callback accepted by the standalone server entry point. Normalization covers the logger,
ingest, and web navigation wrapper. Direct server `Beacon.track()` calls, arbitrary
properties, context URLs, and other fields remain the caller's responsibility.

### Erase a user's events

From your server, use either the configured `isAdmin` session or the trusted-ingest bearer:

```ts
async function eraseUser(
  beaconUrl: string, basePath: string, userId: string, trustedIngestToken: string,
): Promise<number> {
  const response = await fetch(`${beaconUrl}${basePath}/users/${encodeURIComponent(userId)}/events`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${trustedIngestToken}` },
  });
  if (!response.ok) throw new Error(`Erasure failed: ${response.status}`);
  const { count } = await response.json() as { count: number };
  return count;
}
```

`count` is the number of stored events deleted across products. Beacon discards this user's queued
and failed in-flight events, waits for the current write, then deletes stored events and records
SHA-256 of the user ID, count, and erasure time in one transaction. Repeating the call returns 0
and records another erasure. Unauthorised calls return 403 without changing the buffer or database.
A persistence failure returns 500 and rolls back database changes, including the audit row;
purged memory stays discarded, and the DELETE is safe to retry. Stop emitting events for the user:
events emitted after the call are the caller's responsibility. Call the instance buffering those
events; this endpoint does not coordinate other Beacon instances or prevent future associations.

For HTTP `POST /events`, `page_view` and `screen_view` properties may carry `utm_source`, `utm_medium`, `utm_campaign`, `utm_content` and `utm_term`. The server copies nonblank strings of at most 200 characters into attribution, preserving their original values and all properties. Invalid values are omitted without rejecting the event. Other event types do not lift campaign properties. This applies to public and trusted callers.

Attribution responses include `clicks`, distinct `visitors` (user_id when present, otherwise visitor_token), and identified conversions. Events with neither identity count as clicks only. Conversion events need not carry campaign properties; the rate is conversions divided by clicks.


#### `GET /analytics/journeys`

Requires the read credential. Common product, time and platform filters apply before
sessionization, cutting journeys at window edges. Uses the same page definition as
`aggregate?group_by=page`: nonempty `page_view.properties.path` or
`screen_view.properties.screen`. Other events do not extend a journey. Consecutive
pages (including reloads) belong together within one product and
`COALESCE(user_id, visitor_token)` until a gap strictly greater than 30 minutes.
`POST /identify` backfills earlier events: the trail across login becomes one
journey after identify, and stays separate if identify has not run.

Optional `utm_campaign` keeps complete journeys with any matching page attribution;
optional `user_id` and `visitor_token` select journeys with matching pages (both
must match when supplied). Blank filters are absent.

Returns `paths: [{pages: string[], journeys: number}]`, `entries` and `exits`
(each `[{page, journeys}]`), `total_journeys`, `excluded_page_events`, and `filters`.
The three rankings return the top 100, descending by count with lexical ties;
`total_journeys` counts all selected journeys. Unidentified valid pages are excluded
and counted in the common scope, narrowed by campaign; under identity filters the
exclusion count is zero. Filters echo the resolved start, product and supplied
identity/campaign filters.

Only an identity filter adds `journeys: [{product_id, pages: [{page, timestamp}]}]`,
ordered by product, start timestamp and first event ID. Pages order by timestamp
then event ID. No identity, IP hash, user agent or context appears in journey detail.
The MCP `journeys` tool accepts the same filters and returns the same JSON.
