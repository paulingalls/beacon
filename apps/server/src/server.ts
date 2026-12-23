// First-party Beacon host app (sprint-012 / Milestone 4). Wires createBeacon from the
// environment and serves Beacon's four surfaces — ingest (REQUIREMENTS.md §6.2), query API
// (§5), dashboard (§9), and the URL shortener (§7) — plus a DB-free /health probe for the
// reverse proxy / load balancer (§1.3 outage-degrade). Config follows REQUIREMENTS.md §10.
// This is the entry point the systemd unit (deploy/beacon.service) and Dockerfile invoke.

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { type Context, Hono } from 'hono';
import { verifyTrustedBearer } from './api/auth';
import { type Beacon, createBeacon } from './createBeacon';
import { validateIpMode } from './visitors/ipSalt';
import { validateReferrerMode } from './visitors/referrer';

/** Environment the host reads (a subset of process.env, injected for testability). */
export interface ServerEnv {
  BEACON_COMMIT?: string;
  /** Postgres connection string. Required. */
  DATABASE_URL?: string;
  DATABASE_CA_CERT?: string;
  /** Bearer token gating the dashboard + query API. Unset ⇒ admin access fails closed. */
  ADMIN_TOKEN?: string;
  QUERY_TOKEN?: string;
  /**
   * Bearer secret authorizing a trusted s2s caller to assert per-event user_id/context
   * in the ingest body (M2). Unset ⇒ trusted ingest disabled (anonymous-only, fail-closed).
   */
  TRUSTED_INGEST_TOKEN?: string;
  /** API mount prefix. Default '/analytics'. */
  BASE_PATH?: string;
  /** Fallback product_id for events whose batch omits one. Default 'beacon'. */
  PRODUCT_ID?: string;
  /** Comma-separated allowlist of accepted product_ids (opt-in). Unset ⇒ accept any. */
  PRODUCT_ALLOWLIST?: string;
  CORS_ORIGINS?: string;
  /** Absolute base for generated short URLs, e.g. 'https://pi.ink'. */
  SHORT_DOMAIN?: string;
  SHORT_LINK_CREATE_RATE_LIMIT?: string;
  SHORT_LINK_CREATE_RATE_WINDOW_MS?: string;
  RETENTION_DAYS?: string;
  IP_MODE?: string;
  REFERRER_MODE?: string;
}

/**
 * Build the constant-time admin predicate for createBeacon's isAdmin gate.
 *
 * Delegates to apps/server's audited `verifyTrustedBearer` (one constant-time bearer
 * compare for the whole stack): it SHA-256s both sides and timingSafeEqual-compares, and
 * is fail-closed on an unset token — so with no ADMIN_TOKEN every request is non-admin and
 * admin access stays disabled.
 */
function makeIsAdmin(adminToken: string | undefined): (c: Context) => boolean {
  return (c) => verifyTrustedBearer(c.req.header('authorization'), adminToken);
}

/** Parse a comma-separated env list into a trimmed, non-empty list. */
function parseAllowlist(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const list = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return list.length > 0 ? list : undefined;
}

function parsePositiveInteger(raw: string | undefined, variable: string): number | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error(
      `[server] ${variable} must be a positive decimal integer <= ${Number.MAX_SAFE_INTEGER}`,
    );
  }
  return Number(value);
}

function parseRetentionDays(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (
    !/^[+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) ||
    !Number.isFinite(Number(value))
  ) {
    throw new Error('[server] RETENTION_DAYS must be a finite nonnegative decimal number');
  }
  return Number(value);
}

/**
 * Assemble the host Hono app and its Beacon instance from the environment. Returned
 * (rather than served) so tests can drive it via app.fetch without binding a port.
 *
 * Route order is load-bearing: /health and the query router mount BEFORE the shortener's
 * root `GET /:code`, which is a single-segment catch-all that would otherwise shadow them.
 * The request-logging middleware is intentionally not mounted — this host serves none of
 * its own content pages, so it would only log noise.
 */
export function buildServer(env: ServerEnv): { app: Hono; beacon: Beacon } {
  if (env.QUERY_TOKEN && env.QUERY_TOKEN === env.ADMIN_TOKEN) {
    throw new Error('[server] QUERY_TOKEN must differ from ADMIN_TOKEN');
  }
  if (env.QUERY_TOKEN && env.QUERY_TOKEN === env.TRUSTED_INGEST_TOKEN) {
    throw new Error('[server] QUERY_TOKEN must differ from TRUSTED_INGEST_TOKEN');
  }
  const connectionString = env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('[server] DATABASE_URL is required');
  }

  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const commit = existsSync(`${root}/.git`)
    ? Bun.spawnSync(['git', '-C', root, 'rev-parse', 'HEAD']).stdout.toString().trim()
    : env.BEACON_COMMIT;
  if (!commit || !/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(
      '[server] A full boot commit is required (checkout HEAD or image BEACON_COMMIT)',
    );
  }

  const allowlist = parseAllowlist(env.PRODUCT_ALLOWLIST);
  const beacon = createBeacon({
    corsOrigins: parseAllowlist(env.CORS_ORIGINS),
    retentionDays: parseRetentionDays(env.RETENTION_DAYS),
    productId: env.PRODUCT_ID ?? 'beacon',
    postgres: { connectionString, caCertPath: env.DATABASE_CA_CERT },
    isAdmin: makeIsAdmin(env.ADMIN_TOKEN),
    queryToken: env.QUERY_TOKEN,
    trustedIngestToken: env.TRUSTED_INGEST_TOKEN,
    basePath: env.BASE_PATH ?? '/analytics',
    shortDomain: env.SHORT_DOMAIN,
    shortLinkCreateRateLimit: parsePositiveInteger(
      env.SHORT_LINK_CREATE_RATE_LIMIT,
      'SHORT_LINK_CREATE_RATE_LIMIT',
    ),
    shortLinkCreateRateWindowMs: parsePositiveInteger(
      env.SHORT_LINK_CREATE_RATE_WINDOW_MS,
      'SHORT_LINK_CREATE_RATE_WINDOW_MS',
    ),
    hashIPs: true,
    ipMode: validateIpMode(env.IP_MODE),
    referrerMode: validateReferrerMode(env.REFERRER_MODE),
    ...(allowlist ? { productAllowlist: allowlist } : {}),
  });

  const app = new Hono();
  // /health must not touch Postgres (REQUIREMENTS §1.3 outage-degrade); register first so
  // the shortener catch-all below never claims it.
  app.get('/health', (c) => c.json({ status: 'ok', commit }));
  app.route(beacon.basePath, beacon.router());
  app.route('/', beacon.shortener());

  return { app, beacon };
}

// Production entry: read process.env, serve, and drain on shutdown so the systemd SIGTERM
// during a deploy/restart flushes buffered events before the process exits.
if (import.meta.main) {
  const { app, beacon } = buildServer(process.env as ServerEnv);
  const port = Number(process.env.PORT ?? 8080);
  const server = Bun.serve({ port, hostname: process.env.HOST || '127.0.0.1', fetch: app.fetch });
  console.log(`[server] listening on ${server.hostname}:${server.port}`);

  const shutdown = async () => {
    await beacon.shutdown();
    await server.stop();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
