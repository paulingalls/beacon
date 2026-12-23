import { expect, test } from 'bun:test';
import { Hono } from 'hono';
import { createBeacon } from '../../apps/server/src/createBeacon';
import { closeDb, createDb } from '../../apps/server/src/storage/db';
import { runMigrations } from '../../apps/server/src/storage/migrate';
import { registerDbCoverageGuard, TEST_DB } from '../../apps/server/test/dbGuard';

registerDbCoverageGuard();
test.skipIf(!TEST_DB)(
  'attribution periods use page cohorts and UTC boundaries over HTTP',
  async () => {
    const connection = new URL(TEST_DB as string);
    connection.searchParams.set('TimeZone', 'America/Los_Angeles');
    const sql = createDb({ connectionString: connection.href });
    await runMigrations(sql);
    const product = 'periods-008';
    const beacon = createBeacon({
      productId: product,
      postgres: { connectionString: connection.href },
      queryToken: 'query',
      flushInterval: 60000,
      channelMapping: { paid: ['google', 'bing'] },
    });
    const app = new Hono();
    app.use('*', beacon.middleware());
    app.route(beacon.basePath, beacon.router());
    const server = Bun.serve({ port: 0, fetch: app.fetch });
    const read = async (
      extra = '',
      scope = 'after=2026-01-01&before=2027-01-01&group_by=utm_campaign',
    ) => {
      const response = await fetch(
        `http://localhost:${server.port}${beacon.basePath}/attribution?product_id=${product}&${scope}${extra}`,
        { headers: { Authorization: 'Bearer query' } },
      );
      return { status: response.status, body: await response.json() };
    };
    const insert = async (
      id: string | null,
      campaign: string | null,
      time = '2026-12-21T00:00:00Z',
      type = 'page_view',
      path: string | null = '/',
    ) => {
      await sql`INSERT INTO beacon_events(product_id,event_type,timestamp,user_id,properties,attribution)
      VALUES(${product},${type},${time},${id},${sql.json({ path })},${sql.json(campaign ? { utm_campaign: campaign } : {})})`;
    };
    try {
      await sql`DELETE FROM beacon_events WHERE product_id = ${product}`;
      expect((await sql`SHOW TimeZone`)[0]?.TimeZone).toBe('America/Los_Angeles');
      await insert('a', 'spring');
      await insert('a', null);
      await insert('a', 'summer');
      await insert('b', null);
      await insert('b', null);
      await insert(null, 'spring');
      await insert('noise', 'spring', undefined, 'short_link_click');
      await insert('noise', 'spring', undefined, 'signup');
      await insert('noise', 'spring', undefined, 'page_view', '');
      await insert('prior', null, '2026-12-20T23:59:59Z');
      const result = await read('&interval=week');
      expect(result).toEqual({
        status: 200,
        body: {
          group_by: 'utm_campaign',
          interval: 'week',
          periods: [
            {
              start: '2026-12-14T00:00:00.000Z',
              visitors: 1,
              groups: [{ key: null, visitors: 1, page_views: 1 }],
            },
            {
              start: '2026-12-21T00:00:00.000Z',
              visitors: 2,
              groups: [
                { key: 'spring', visitors: 1, page_views: 1 },
                { key: 'summer', visitors: 1, page_views: 1 },
                { key: null, visitors: 1, page_views: 2 },
              ],
            },
          ],
          excluded_page_events: 1,
          filters: { product_id: product, after: '2026-01-01T00:00:00.000Z' },
        },
      });
      for (const interval of [
        'hour',
        'bad',
        'day&conversion_event=signup',
        'week&conversion_event=signup',
        'month&conversion_event=signup',
      ]) {
        const invalid = await read(`&interval=${interval}`);
        expect(invalid.status).toBe(400);
        expect(invalid.body.error).toMatchObject({
          code: 'INVALID_PARAMETER',
          parameter: interval.includes('&') ? 'conversion_event' : 'interval',
        });
      }
      expect((await read('&conversion_event=signup')).body).toEqual({
        group_by: 'utm_campaign',
        conversion_event: 'signup',
        groups: [
          { key: 'spring', clicks: 5, visitors: 2, conversions: 1, conversion_rate: 0.2 },
          { key: 'summer', clicks: 1, visitors: 1, conversions: 0, conversion_rate: 0 },
        ],
        filters: { product_id: product, after: '2026-01-01T00:00:00.000Z' },
      });
      const filtered = (await read('&interval=week&user_id=a&platform=web')).body;
      expect(filtered.periods).toEqual([
        {
          start: '2026-12-21T00:00:00.000Z',
          visitors: 1,
          groups: [
            { key: 'spring', visitors: 1, page_views: 1 },
            { key: 'summer', visitors: 1, page_views: 1 },
          ],
        },
      ]);
      await sql`UPDATE beacon_events SET attribution = attribution || '{"utm_source":"google"}'::jsonb
      WHERE product_id = ${product} AND user_id = 'a' AND attribution ? 'utm_campaign'`;
      await sql`UPDATE beacon_events SET attribution = '{"utm_source":"unknown"}'::jsonb
      WHERE product_id = ${product} AND user_id = 'prior'`;
      const channels = (
        await read('&interval=week', 'after=2026-01-01&before=2027-01-01&group_by=channel')
      ).body;
      expect(channels.periods[0].groups).toEqual([{ key: 'other', visitors: 1, page_views: 1 }]);
      expect(channels.periods[1].groups).toEqual([
        { key: 'paid', visitors: 1, page_views: 2 },
        { key: null, visitors: 1, page_views: 2 },
      ]);
      for (const interval of ['day', 'month']) {
        await insert('boundary', null, '2026-11-30T23:59:59Z');
        await insert('boundary', null, '2026-12-01T00:00:00Z');
        const split = (await read(`&interval=${interval}`)).body;
        expect(split.periods.map((p: { start: string }) => p.start)).toContain(
          '2026-12-01T00:00:00.000Z',
        );
        expect(split.periods[0].start).toBe(
          interval === 'day' ? '2026-11-30T00:00:00.000Z' : '2026-11-01T00:00:00.000Z',
        );
      }
      await sql`INSERT INTO beacon_events(product_id,event_type,timestamp,visitor_token,properties,attribution)
        VALUES (${product},'screen_view','2026-10-01','anonymous','{"screen":"home"}','{}')`;
      expect((await read('&interval=month')).body.periods[0]).toEqual({
        start: '2026-10-01T00:00:00.000Z',
        visitors: 1,
        groups: [{ key: null, visitors: 1, page_views: 1 }],
      });
      await insert('scope', 'outside', '2026-09-30T23:59:59Z');
      await insert('scope', null, '2026-10-01T00:00:00Z');
      await insert('scope', 'outside', '2026-10-01T12:00:00Z');
      await insert('scope', 'outside', '2026-10-02T00:00:00Z');
      await sql`UPDATE beacon_events SET platform = 'ios'
        WHERE product_id = ${product} AND user_id = 'scope' AND timestamp = '2026-10-01T12:00:00Z'`;
      await sql`INSERT INTO beacon_events(product_id,event_type,timestamp,user_id,properties,attribution)
        VALUES (${`${product}-other`},'page_view','2026-10-01T06:00:00Z','scope','{"path":"/"}','{"utm_campaign":"outside"}')`;
      const scoped = await read(
        '&interval=day',
        'after=2026-10-01&before=2026-10-02&platform=web&user_id=scope&group_by=utm_campaign',
      );
      expect(scoped.body.periods).toEqual([
        {
          start: '2026-10-01T00:00:00.000Z',
          visitors: 1,
          groups: [{ key: null, visitors: 1, page_views: 1 }],
        },
      ]);
      for (let i = 0; i < 101; i++) await insert(`rank-${i}`, `rank-${String(i).padStart(3, '0')}`);
      const ranked = (await read('&interval=week')).body.periods.at(-1);
      expect(ranked.visitors).toBe(103);
      expect(ranked.groups).toHaveLength(101);
      expect(ranked.groups.at(-1)).toEqual({ key: null, visitors: 1, page_views: 2 });
      expect(ranked.groups.slice(0, 100).map((g: { key: string }) => g.key)).toEqual(
        Array.from({ length: 100 }, (_, i) => `rank-${String(i).padStart(3, '0')}`),
      );
    } finally {
      server.stop(true);
      await beacon.shutdown();
      await sql`DELETE FROM beacon_events WHERE product_id IN (${product}, ${`${product}-other`})`;
      await closeDb(sql);
    }
  },
);
