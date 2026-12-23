import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { createBeacon } from '../../apps/server/src/createBeacon';
import { closeDb, createDb } from '../../apps/server/src/storage/db';
import { runMigrations } from '../../apps/server/src/storage/migrate';
import { registerDbCoverageGuard, TEST_DB } from '../../apps/server/test/dbGuard';

registerDbCoverageGuard('pages acceptance');
describe.skipIf(!TEST_DB)('reported pages over HTTP', () => {
  test('reported pages rank views with their own distinct visitors under capture', async () => {
    const sql = createDb({ connectionString: TEST_DB as string });
    await runMigrations(sql);
    const captured = createBeacon({
      productId: 'pages',
      postgres: { connectionString: TEST_DB as string },
      isAdmin: () => true,
      getUserId: (c) => c.req.header('x-user') || null,
      flushInterval: 60000,
    });
    const app = new Hono();
    app.use('*', captured.middleware());
    app.route(captured.basePath, captured.router());
    const host = Bun.serve({ port: 0, fetch: app.fetch });
    const url = `http://localhost:${host.port}${captured.basePath}`;
    const event = (event_type: string, properties: object) => ({
      event_type,
      properties,
      timestamp: '2031-01-01T12:00:00Z',
    });
    try {
      for (const [user, token] of [
        ['u1', 'a'],
        ['u1', 'b'],
        ['', 'anon'],
        ['', 'anon'],
        ['', undefined],
      ]) {
        const res = await fetch(`${url}/events`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-user': user },
          body: JSON.stringify({
            visitor_token: token,
            events: [
              event('screen_view', { screen: 'Home', path: '/wrong' }),
              event('page_view', { path: '/pricing', screen: 'wrong' }),
              event('custom', { path: '/noise' }),
              event('request', { path: '/request-noise' }),
              event('screen_view', {}),
              event('page_view', { path: '' }),
            ],
          }),
        });
        expect(res.status).toBe(202);
      }
      await captured.flush();
      const read = async (extra = '') => {
        const res = await fetch(
          `${url}/aggregate?product_id=pages&after=2031-01-01&before=2031-01-02&group_by=page${extra}`,
        );
        expect(res.status).toBe(200);
        return (await res.json()).groups;
      };
      const expected = ['/pricing', 'Home'].map((key) => ({ key, value: 5, unique_visitors: 3 }));
      expect(await read()).toEqual(expected);
      expect(await read('&metric=unique_visitors')).toEqual(
        expected.map((r) => ({ ...r, value: 3 })),
      );
      expect(await read('&event_type=custom')).toEqual([]);
      const current = await fetch(`${url}/aggregate?product_id=pages&group_by=page`);
      expect(current.status).toBe(200);
      expect((await current.json()).groups).toEqual([]);
      await sql`INSERT INTO beacon_events (product_id, event_type, timestamp, properties, visitor_token)
        SELECT 'pages', 'page_view', '2031-01-01T12:00:00Z', jsonb_build_object('path', '/competitor-' || i), 'v-' || j
        FROM generate_series(1, 101) i CROSS JOIN generate_series(1, 3) j`;
      await sql`INSERT INTO beacon_events (product_id, event_type, timestamp, properties, visitor_token)
        SELECT 'pages', 'page_view', '2031-01-01T12:00:00Z', '{"path":"/popular"}'::jsonb, 'only-one' FROM generate_series(1, 20)`;
      const groups = await read();
      expect(groups).toHaveLength(100);
      expect(groups[0]).toEqual({ key: '/popular', value: 20, unique_visitors: 1 });
    } finally {
      host.stop(true);
      await captured.shutdown();
      await sql`DELETE FROM beacon_events WHERE product_id = 'pages'`;
      await closeDb(sql);
    }
  });
});
