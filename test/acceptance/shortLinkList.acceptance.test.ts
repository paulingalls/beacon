import { expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Hono } from 'hono';
import { createBeacon } from '../../apps/server/src/createBeacon';
import { closeDb, createDb } from '../../apps/server/src/storage/db';
import { runMigrations } from '../../apps/server/src/storage/migrate';
import { registerDbCoverageGuard, TEST_DB } from '../../apps/server/test/dbGuard';

registerDbCoverageGuard();
test.skipIf(!TEST_DB)(
  'short list paging, privacy, persisted clicks and read quotas over sockets',
  async () => {
    const sql = createDb({ connectionString: TEST_DB as string });
    await runMigrations(sql);
    const beacon = createBeacon({
      productId: 'list-capture',
      postgres: { connectionString: TEST_DB as string },
      isAdmin: (c) => c.req.header('authorization') === 'Bearer admin',
      queryToken: 'query',
      shortDomain: 'https://pi.ink/',
      shortLinkCreateRateLimit: 1,
      queryRateLimit: 40,
      flushInterval: 60000,
    });
    const app = new Hono();
    app.use('*', beacon.middleware());
    app.route(beacon.basePath, beacon.router());
    app.route('/', beacon.shortener());
    const server = Bun.serve({ port: 0, fetch: app.fetch });
    const base = `http://localhost:${server.port}`;
    const get = (path: string, token = 'admin') =>
      fetch(`${base}${path}`, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'manual',
      });
    const destination =
      'https://user:secret@example.com/path?token=secret&utm_source=a&utm_medium=b&utm_campaign=c&utm_campaign=d&utm_term=e&utm_content=f&utm_secret=no#secret';
    const trimmed =
      'https://example.com/path?utm_source=a&utm_medium=b&utm_campaign=c&utm_campaign=d&utm_term=e&utm_content=f';
    try {
      await sql`DELETE FROM beacon_short_links WHERE product_id IN ('list-a','list-b')`;
      for (const [code, time, product] of [
        ['ListAa', '2020-01-01T00:00:00.000900Z', 'list-a'],
        ['ListAb', '2020-01-01T00:00:00.000100Z', 'list-a'],
        ['ListAc', '2019-01-01T00:00:00Z', 'list-a'],
        ['ListBa', '2021-01-01T00:00:00Z', 'list-b'],
      ] as const) {
        await sql`INSERT INTO beacon_short_links (code,destination,product_id,campaign,created_at,expires_at) VALUES (${code},${destination},${product},'{"launch":"old"}',${time},'2022-01-01')`;
      }
      await sql`UPDATE beacon_short_links SET created_at = '2020-01-01'::timestamptz + interval '900 microseconds' WHERE code = 'ListAa'`;
      await sql`UPDATE beacon_short_links SET created_at = '2020-01-01'::timestamptz + interval '100 microseconds' WHERE code = 'ListAb'`;
      expect((await get('/short', '')).status).toBe(403);
      const firstResponse = await get('/short?product_id=list-a&limit=1');
      expect(firstResponse.status).toBe(200);
      const first = await firstResponse.json();
      expect(first.links).toEqual([
        {
          code: 'ListAb',
          url: 'https://pi.ink/ListAb',
          destination,
          product_id: 'list-a',
          campaign: { launch: 'old' },
          created_at: '2020-01-01T00:00:00.000Z',
          expires_at: '2022-01-01T00:00:00.000Z',
          click_count: 0,
        },
      ]);
      const path = `/short?product_id=list-a&limit=1&cursor=${encodeURIComponent(first.cursor)}`;
      const second = await (await get(path, 'query')).json();
      expect(second.links[0].destination).toBe(trimmed);
      expect(second.links[0].code).toBe('ListAa');
      const last = await (
        await get(`/short?product_id=list-a&limit=1&cursor=${encodeURIComponent(second.cursor)}`)
      ).json();
      expect(last.links.map((l: { code: string }) => l.code)).toEqual(['ListAc']);
      expect(last.cursor).toBeNull();
      expect(last.has_more).toBe(false);
      for (const token of ['query', 'admin']) {
        const client = new Client({ name: 'list', version: '1' });
        try {
          await client.connect(
            new StreamableHTTPClientTransport(new URL(`${base}${beacon.basePath}/mcp`), {
              requestInit: { headers: { Authorization: `Bearer ${token}` } },
            }),
          );
          const result = await client.callTool({
            name: 'short_links',
            arguments: { product_id: 'list-a', limit: 1, cursor: first.cursor },
          });
          expect(JSON.parse((result.content as [{ text: string }])[0].text)).toEqual(second);
        } finally {
          await client.close();
        }
      }
      for (const [param, value] of [
        ['limit', 'bad'],
        ['cursor', btoa(JSON.stringify({ t: 'bad', id: 'x' }))],
      ]) {
        const response = await get(`/short?${param}=${value}`);
        expect(response.status).toBe(400);
        expect(JSON.stringify(await response.json())).toContain(String(param));
      }
      const post = (token: string) =>
        fetch(`${base}/short`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ destination: 'https://example.com/live', product_id: 'list-a' }),
        });
      expect((await post('query')).status).toBe(403);
      const created = await post('admin');
      expect(created.status).toBe(201);
      const link = await created.json();
      expect((await get(`/${link.code}`, '')).status).toBe(302);
      expect((await get(`/${link.code}`, '')).status).toBe(302);
      let clicks = 0;
      for (let i = 0; i < 20; i++) {
        const data = await (await get('/short?product_id=list-a')).json();
        clicks = data.links.find((l: { code: string }) => l.code === link.code).click_count;
        if (clicks === 2) break;
        await Bun.sleep(10);
      }
      expect(clicks).toBe(2);
      expect((await post('admin')).status).toBe(429);
      let response: Response;
      response = await get('/short');
      for (let i = 0; i < 40 && response.status === 200; i++) response = await get('/short');
      expect(response.status).toBe(429);
      expect((await get(`${beacon.basePath}/schema`)).status).toBe(429);
    } finally {
      server.stop(true);
      await beacon.shutdown();
      await sql`DELETE FROM beacon_short_links WHERE product_id IN ('list-a','list-b')`;
      await sql`DELETE FROM beacon_events WHERE product_id IN ('list-a','list-capture')`;
      await closeDb(sql);
    }
  },
);

test.skipIf(!TEST_DB)('list charges the shared query bucket exactly once', async () => {
  const beacon = createBeacon({
    productId: 'quota-capture',
    postgres: { connectionString: TEST_DB as string },
    queryToken: 'query',
    queryRateLimit: 3,
    flushInterval: 60000,
  });
  const app = new Hono();
  app.use('*', beacon.middleware());
  app.route(beacon.basePath, beacon.router());
  app.route('/', beacon.shortener());
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  try {
    for (let i = 0; i < 3; i++)
      expect(
        (
          await fetch(`http://localhost:${server.port}/short`, {
            headers: { Authorization: 'Bearer query' },
          })
        ).status,
      ).toBe(200);
    expect(
      (
        await fetch(`http://localhost:${server.port}${beacon.basePath}/schema`, {
          headers: { Authorization: 'Bearer query' },
        })
      ).status,
    ).toBe(429);
  } finally {
    server.stop(true);
    await beacon.shutdown();
  }
});
