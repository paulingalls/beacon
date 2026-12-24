// Bun test preload (registered in bunfig.toml). Runs ONCE before any test
// module evaluates — so the integration suites' module-load
// `const TEST_DB = process.env.TEST_DATABASE_URL` + `describe.skipIf(!TEST_DB)`
// observe whatever we set here.
//
// Goal: integration tests "just work" without a manual `export TEST_DATABASE_URL`.
//
// Behavior:
//   - TEST_DATABASE_URL already set  -> respect it (CI / explicit override), but
//                                       PROBE it first (verifyExternalDb): an
//                                       expected-but-unreachable DB fails loud here
//                                       rather than as confusing per-suite errors.
//   - BEACON_TEST_DB === 'off'       -> skip bootstrap (the pre-commit hook sets
//                                       this to stay fast and DB-free).
//   - temporary checkout             -> throw; set TEST_DATABASE_URL or
//                                       BEACON_TEST_DB=off to proceed.
//   - otherwise                      -> `docker compose up -d --wait` (idempotent;
//                                       near-instant when the container is already
//                                       healthy) and point TEST_DATABASE_URL at the
//                                       compose Postgres.
//
// The preload does NOT migrate: each integration suite already drops + runs
// migrations in its own beforeAll (see apps/server/test/helpers.ts). We only
// guarantee the server is up and reachable.

import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

import postgres from 'postgres';

const REPO_ROOT = join(import.meta.dir, '..', '..');

// Strip userinfo (user:password@) from a Postgres URL before it lands in shared
// CI logs. TEST_DATABASE_URL can carry a real managed-Postgres password, so we
// never log the raw string. Falls back to a constant on an unparseable URL
// rather than risk echoing credentials.
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.username || u.password) {
      u.username = '';
      u.password = '';
    }
    return u.toString();
  } catch {
    return '<unparseable-url>';
  }
}

// Connectivity preflight for an externally provided TEST_DATABASE_URL (CI service
// container or explicit override). Unlike createDb (apps/server/src/storage/db.ts),
// which is fail-SOFT by contract (warns, returns a query-rejecting stub, never throws —
// REQUIREMENTS §1.3), a preflight must be fail-LOUD: an expected DB that cannot be
// reached should abort `bun test` early with a clear message, not let every integration
// suite trip its own beforeAll. Uses a one-shot connection with a bounded connect_timeout
// so a wedged host fails fast rather than hanging the run.
export async function verifyExternalDb(url: string): Promise<void> {
  // postgres.js throws SYNCHRONOUSLY at construction on a malformed/out-of-range URL,
  // but surfaces an unreachable host only on the awaited query — so construction and
  // the probe both live inside the try, and end() is guarded against an unbound sql.
  let sql: ReturnType<typeof postgres> | undefined;
  try {
    sql = postgres(url, { connect_timeout: 10, max: 1, onnotice: () => {} });
    await sql`select 1`;
  } catch (err) {
    throw new Error(
      `[test-db] TEST_DATABASE_URL is set but its Postgres is unreachable (${redactUrl(url)}): ${String(err)}`,
    );
  } finally {
    await sql?.end({ timeout: 5 }).catch(() => {});
  }
}

export type TestDbAction =
  | { kind: 'probe'; url: string } // preset external URL — verify, then skip bootstrap
  | { kind: 'skip' } // BEACON_TEST_DB=off — stay DB-free
  | { kind: 'bootstrap' }; // default — docker compose up

export function decideTestDbAction(
  env: Readonly<Record<string, string | undefined>>,
): TestDbAction {
  if (env.TEST_DATABASE_URL) return { kind: 'probe', url: env.TEST_DATABASE_URL };
  if (env.BEACON_TEST_DB === 'off') return { kind: 'skip' };
  const checkout = realpathSync(REPO_ROOT);
  for (const root of [tmpdir(), '/tmp'].map((path) => realpathSync(path))) {
    if (checkout === root || checkout.startsWith(root + sep)) {
      throw new Error(
        '[test-db] Refusing to bootstrap Postgres from a temporary checkout. Set TEST_DATABASE_URL or BEACON_TEST_DB=off to proceed.',
      );
    }
  }
  return { kind: 'bootstrap' };
}

async function ensureTestDb(): Promise<void> {
  const action = decideTestDbAction(process.env);
  if (action.kind === 'probe') {
    // Explicit override / CI service container wins — but verify it is reachable
    // and fail loud if not, rather than returning silently into skipped/broken suites.
    await verifyExternalDb(action.url);
    return;
  }
  if (action.kind === 'skip') return; // pre-commit fast path

  const git = (arg: string) =>
    Bun.spawnSync(['git', 'rev-parse', ...arg.split(' ')], { cwd: REPO_ROOT })
      .stdout.toString()
      .trim();
  const linked = git('--absolute-git-dir') !== git('--path-format=absolute --git-common-dir');
  let port: number;
  try {
    const run = async (args: string[]) => {
      const proc = Bun.spawn(['docker', 'compose', ...args], {
        cwd: REPO_ROOT,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      if (code !== 0) throw new Error(stderr || 'docker compose failed');
      return stdout.trim();
    };
    await run(['up', '-d', '--wait', '--wait-timeout', '60']);
    const endpoint = await run(['port', 'postgres', '5432']);
    const value = endpoint.split(':').at(-1) ?? '';
    port = Number(value);
    if (!/^\d+$/.test(value) || port < 1 || port > 65535) {
      throw new Error('Invalid Postgres published endpoint: ' + endpoint);
    }
  } catch (err) {
    if (linked) throw err;
    console.warn('[test-db] could not start docker Postgres: ' + String(err));
    return;
  }
  const url = `postgres://beacon:beacon@localhost:${port}/beacon`;
  process.env.TEST_DATABASE_URL = url;
  console.log(`[test-db] Postgres ready — TEST_DATABASE_URL=${redactUrl(url)}`);
}

await ensureTestDb();
