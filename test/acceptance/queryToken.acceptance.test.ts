import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { buildServer, type ServerEnv } from '../../apps/server/src/server';
import { closeDb, createDb } from '../../apps/server/src/storage/db';
import { runMigrations } from '../../apps/server/src/storage/migrate';
import { registerDbCoverageGuard, TEST_DB } from '../../apps/server/test/dbGuard';

registerDbCoverageGuard();
const query = 'agent-query-secret';
const window = 'after=2020-01-01&before=2030-01-01';
const reads = ['schema', 'events', 'aggregate', 'funnel', 'attribution', 'journeys'];

for (const counterpart of ['ADMIN_TOKEN', 'TRUSTED_INGEST_TOKEN']) {
  test(`startup rejects QUERY_TOKEN equal to ${counterpart} without leaking it`, async () => {
    let error: unknown;
    try {
      const { beacon } = buildServer({
        DATABASE_URL: TEST_DB ?? 'postgres://localhost/beacon',
        QUERY_TOKEN: query,
        [counterpart]: query,
      } as ServerEnv);
      await beacon.shutdown();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain('QUERY_TOKEN');
    expect(String(error)).toContain(counterpart);
    expect(String(error)).not.toContain(query);
  });
}

describe.skipIf(!TEST_DB)('deployment query credential over a captured socket', () => {
  test('reads every product, refuses mutations, and fails closed when disabled', async () => {
    const sql = createDb({ connectionString: TEST_DB as string });
    await runMigrations(sql);
    const products = ['query-token-a', 'query-token-b'];
    try {
      await sql`DELETE FROM beacon_events WHERE product_id IN ${sql(products)}`;
      for (const product of products) {
        await sql`INSERT INTO beacon_events (product_id, event_type, user_id, visitor_token, timestamp, attribution)
          VALUES (${product}, 'view', 'query-user', 'query-visitor', '2026-01-01', '{"utm_source":"query-source"}'),
                 (${product}, 'signup', 'query-user', 'query-visitor', '2026-01-02', '{}'),
                 (${product}, 'anonymous', NULL, 'query-anonymous', '2026-01-03', '{}')`;
        await sql`INSERT INTO beacon_events (product_id,event_type,user_id,timestamp,properties) VALUES (${product},'page_view','query-user','2026-01-01','{"path":"/query"}')`;
        await sql`INSERT INTO beacon_meta (product_id, event_type, count) VALUES (${product}, 'view', 1)
          ON CONFLICT (product_id, event_type) DO UPDATE SET count = 1`;
      }
      for (const token of [query, undefined, '']) {
        const { app, beacon } = buildServer({
          DATABASE_URL: TEST_DB,
          PRODUCT_ID: 'query-capture',
          ADMIN_TOKEN: 'query-admin',
          TRUSTED_INGEST_TOKEN: 'query-trusted',
          QUERY_TOKEN: token,
        } as ServerEnv);
        const host = new Hono();
        host.use('*', beacon.middleware());
        host.route('/', app);
        const server = Bun.serve({ port: 0, fetch: host.fetch });
        const request = (path: string, bearer: string, init: RequestInit = {}) =>
          fetch(`http://localhost:${server.port}${path}`, {
            ...init,
            headers: {
              authorization: `Bearer ${bearer}`,
              'content-type': 'application/json',
            },
          });
        const read = (name: string, bearer: string, product = products[0]) =>
          request(
            `/analytics/${name}?${window}&product_id=${product}&metric=count&steps=view,signup`,
            bearer,
          );
        try {
          expect((await read('schema', 'query-admin')).status).toBe(200);
          for (const name of reads) {
            if (token) {
              for (const product of products) {
                const response = await read(name, query, product);
                expect(response.status).toBe(200);
                const body = await response.json();
                if (name === 'schema') expect(body.products).toContain(product);
                if (name === 'events') expect(body.events).toHaveLength(4);
                if (name === 'aggregate') expect(body.value).toBe(4);
                if (name === 'journeys')
                  expect(body.paths).toEqual([{ pages: ['/query'], journeys: 1 }]);
                if (name === 'funnel') expect(body.overall_conversion).toBe(1);
                if (name === 'attribution')
                  expect(JSON.stringify(body.groups)).toContain('query-source');
              }
            } else {
              for (const bearer of [query, 'query-trusted'])
                expect((await read(name, bearer)).status).toBe(403);
            }
          }
          expect((await read('schema', token ? 'wrong' : '')).status).toBe(403);
          if (token) {
            const before =
              await sql`SELECT * FROM beacon_events WHERE product_id IN ${sql(products)} ORDER BY event_id`;
            const links = await sql`SELECT * FROM beacon_short_links ORDER BY code`;
            for (const [path, method, body] of [
              ['/analytics/users/query-user/events', 'DELETE', undefined],
              [
                '/analytics/identify',
                'POST',
                { visitor_token: 'query-anonymous', user_id: 'changed' },
              ],
              ['/short', 'POST', { destination: 'https://example.com', product_id: products[0] }],
              ['/analytics/dashboard', 'GET', undefined],
            ] as const) {
              const response = await request(path, query, {
                method,
                body: body && JSON.stringify(body),
              });
              expect(response.status).toBe(403);
              expect(await response.text()).not.toContain('<html');
            }
            await beacon.flush();
            expect(
              await sql`SELECT * FROM beacon_events WHERE product_id IN ${sql(products)} ORDER BY event_id`,
            ).toEqual(before);
            expect(await sql`SELECT * FROM beacon_short_links ORDER BY code`).toEqual(links);
          }
        } finally {
          server.stop(true);
          await beacon.shutdown();
        }
      }
      const { app, beacon } = buildServer({
        DATABASE_URL: TEST_DB,
        PRODUCT_ID: 'query-capture',
        QUERY_TOKEN: query,
      } as ServerEnv);
      const host = new Hono();
      host.use('*', beacon.middleware());
      host.route('/', app);
      const server = Bun.serve({ port: 0, fetch: host.fetch });
      try {
        expect(
          (
            await fetch(`http://localhost:${server.port}/analytics/schema`, {
              headers: { authorization: `Bearer ${query}` },
            })
          ).status,
        ).toBe(200);
      } finally {
        server.stop(true);
        await beacon.shutdown();
      }
    } finally {
      await sql`DELETE FROM beacon_events WHERE product_id IN ${sql([...products, 'query-capture'])}`;
      await sql`DELETE FROM beacon_meta WHERE product_id IN ${sql([...products, 'query-capture'])}`;
      await closeDb(sql);
    }
  });
});
