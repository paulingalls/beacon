import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { createBeacon } from '../../apps/server/src/createBeacon';
import { closeDb, createDb } from '../../apps/server/src/storage/db';
import { runMigrations } from '../../apps/server/src/storage/migrate';
import { registerDbCoverageGuard, TEST_DB } from '../../apps/server/test/dbGuard';

registerDbCoverageGuard();
describe.skipIf(!TEST_DB)('journeys over captured HTTP', () => {
  test('ranks complete page sessions, filters them and reports excluded pages', async () => {
    const sql = createDb({ connectionString: TEST_DB as string });
    await runMigrations(sql);
    const beacon = createBeacon({
      productId: 'journeys',
      trustedIngestToken: 'journeys-trusted',
      postgres: { connectionString: TEST_DB as string },
      isAdmin: () => true,
      flushInterval: 60000,
    });
    const app = new Hono();
    app.use('*', beacon.middleware());
    app.route(beacon.basePath, beacon.router());
    const host = Bun.serve({ port: 0, fetch: app.fetch });
    const url = `http://localhost:${host.port}${beacon.basePath}`;
    const read = async (extra = '') => {
      const response = await fetch(
        `${url}/journeys?product_id=journeys&after=2031-01-01&before=2031-01-02${extra}`,
      );
      expect(response.status).toBe(200);
      return response.json();
    };
    try {
      for (const visitor of ['a', 'b', 'c', null]) {
        const response = await fetch(`${url}/events`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            visitor_token: visitor,
            events: [
              {
                event_type: 'page_view',
                timestamp: '2031-01-01T00:00:00Z',
                properties: { path: visitor === 'c' ? '/other' : '/', utm_campaign: 'spring' },
              },
              {
                event_type: 'screen_view',
                timestamp: '2031-01-01T00:30:00Z',
                properties: { screen: '/login' },
              },
              {
                event_type: 'custom',
                timestamp: '2031-01-01T00:50:00Z',
                properties: { path: '/noise' },
              },
              {
                event_type: 'page_view',
                timestamp: '2031-01-01T01:01:00Z',
                properties: { path: '/later' },
              },
              {
                event_type: 'page_view',
                timestamp: '2031-01-01T01:02:00Z',
                properties: { path: '' },
              },
            ],
          }),
        });
        expect(response.status).toBe(202);
      }
      await beacon.flush();
      await sql`UPDATE beacon_events SET visitor_token = NULL WHERE product_id = 'journeys' AND visitor_token NOT IN ('a','b','c')`;
      const gap = await fetch(
        `${url}/events?product_id=journeys&event_type=custom&after=2031-01-01T00:50:00Z&before=2031-01-01T00:51:00Z`,
      );
      expect(gap.status).toBe(200);
      expect((await gap.json()).events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ visitor_token: 'a', properties: { path: '/noise' } }),
        ]),
      );
      const body = await read();
      expect(body.total_journeys).toBe(6);
      expect(body.excluded_page_events).toBe(3);
      expect(body.paths).toEqual([
        { pages: ['/later'], journeys: 3 },
        { pages: ['/', '/login'], journeys: 2 },
        { pages: ['/other', '/login'], journeys: 1 },
      ]);
      expect(body.entries).toEqual([
        { page: '/later', journeys: 3 },
        { page: '/', journeys: 2 },
        { page: '/other', journeys: 1 },
      ]);
      expect(body.exits).toEqual([
        { page: '/later', journeys: 3 },
        { page: '/login', journeys: 3 },
      ]);
      expect(body.journeys).toBeUndefined();
      const campaign = await read('&utm_campaign=spring');
      expect(campaign.total_journeys).toBe(3);
      expect(campaign.paths).toEqual(body.paths.slice(1));
      expect(campaign.excluded_page_events).toBe(1);
      const detail = await read('&visitor_token=a');
      expect(detail.excluded_page_events).toBe(0);
      expect(detail.journeys).toEqual([
        {
          product_id: 'journeys',
          pages: [
            { page: '/', timestamp: '2031-01-01T00:00:00.000Z' },
            { page: '/login', timestamp: '2031-01-01T00:30:00.000Z' },
          ],
        },
        {
          product_id: 'journeys',
          pages: [{ page: '/later', timestamp: '2031-01-01T01:01:00.000Z' }],
        },
      ]);
      const identified = await fetch(`${url}/identify`, {
        method: 'POST',
        headers: { authorization: 'Bearer journeys-trusted', 'content-type': 'application/json' },
        body: JSON.stringify({ visitor_token: 'a', user_id: 'account' }),
      });
      expect(identified.status).toBe(204);
      const account = await read('&user_id=account');
      expect(account.journeys).toEqual(detail.journeys);
      expect((await read('&user_id=account&visitor_token=b')).journeys).toEqual([]);
      await sql`INSERT INTO beacon_events (product_id,event_type,timestamp,user_id,visitor_token,properties)
        VALUES ('journeys','page_view','2031-01-01T00:15:00Z','account','another-token','{"path":"/middle"}'),
               ('journeys-other','page_view','2031-01-01T00:15:00Z','account','a','{"path":"/other-product"}')`;
      expect(
        (await read('&user_id=account')).journeys[0].pages.map((p: { page: string }) => p.page),
      ).toEqual(['/', '/middle', '/login']);
      await sql`DELETE FROM beacon_events WHERE user_id = 'account' AND visitor_token = 'another-token'`;
      await sql`INSERT INTO beacon_events (product_id,event_type,timestamp,properties,visitor_token)
        SELECT 'journeys','page_view','2031-01-01T12:00:00Z',jsonb_build_object('path', '/bound-' || lpad(i::text,3,'0')), 'bound-' || i FROM generate_series(1,101) i`;
      const bounded = await read();
      expect(bounded.total_journeys).toBe(107);
      expect(bounded.paths).toHaveLength(100);
      expect(bounded.entries).toHaveLength(100);
      expect(bounded.exits).toHaveLength(100);
      expect(bounded.paths.at(-1)).toEqual({ pages: ['/bound-098'], journeys: 1 });
      expect(
        (
          await fetch(`${url}/events`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              visitor_token: 'padded-campaign',
              events: [
                {
                  event_type: 'page_view',
                  timestamp: '2031-01-01T14:00:00Z',
                  properties: { path: '/padded', utm_campaign: ' spring ' },
                },
              ],
            }),
          })
        ).status,
      ).toBe(202);
      await beacon.flush();
      const attribution = await fetch(
        `${url}/attribution?product_id=journeys&after=2031-01-01&before=2031-01-02&group_by=utm_campaign`,
      );
      expect(attribution.status).toBe(200);
      const key = (await attribution.json()).groups.find(
        (g: { key: string }) => g.key === ' spring ',
      ).key;
      const padded = await read(`&utm_campaign=${encodeURIComponent(key)}`);
      expect(padded.paths).toEqual([{ pages: ['/padded'], journeys: 1 }]);
      expect(padded.filters.utm_campaign).toBe(key);
      await sql`INSERT INTO beacon_events (product_id,event_type,timestamp,visitor_token,properties)
        VALUES ('journeys','page_view','2031-02-01T00:00:00Z','partition','{"path":"/a-start"}'),
               ('journeys','page_view','2031-02-01T00:40:00Z','partition','{"path":"/a-later"}'),
               ('journeys-other','page_view','2031-02-01T00:20:00Z','partition','{"path":"/b-middle"}'),
               ('journeys','page_view','2031-02-01T00:00:00Z','interleaved','{"path":"/a-one"}'),
               ('journeys','page_view','2031-02-01T00:10:00Z','interleaved','{"path":"/a-two"}'),
               ('journeys-other','page_view','2031-02-01T00:05:00Z','interleaved','{"path":"/b-one"}')`;
      const unfiltered = await fetch(`${url}/journeys?after=2031-02-01&before=2031-02-02`);
      expect(unfiltered.status).toBe(200);
      const products = await unfiltered.json();
      expect(products.total_journeys).toBe(5);
      expect(products.paths).toEqual([
        { pages: ['/a-later'], journeys: 1 },
        { pages: ['/a-one', '/a-two'], journeys: 1 },
        { pages: ['/a-start'], journeys: 1 },
        { pages: ['/b-middle'], journeys: 1 },
        { pages: ['/b-one'], journeys: 1 },
      ]);
    } finally {
      host.stop(true);
      await beacon.shutdown();
      await sql`DELETE FROM beacon_events WHERE product_id IN ('journeys', 'journeys-other')`;
      await closeDb(sql);
    }
  });
});
