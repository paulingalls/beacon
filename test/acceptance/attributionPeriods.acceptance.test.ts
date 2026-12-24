import { expect, test } from 'bun:test';
import { Hono } from 'hono';
import { createBeacon } from '../../apps/server/src/createBeacon';
import { closeDb, createDb } from '../../apps/server/src/storage/db';
import { runMigrations } from '../../apps/server/src/storage/migrate';
import { registerDbCoverageGuard, TEST_DB } from '../../apps/server/test/dbGuard';

registerDbCoverageGuard();
const period = (
  day: string,
  visitors: number,
  ...groups: {
    key: string | null;
    visitors: number;
    page_views: number;
    conversions?: number;
    later_conversions?: number;
  }[]
) => ({
  start: `${day}T00:00:00.000Z`,
  visitors,
  unattributed_conversions: 0,
  groups: groups.map((g) => ({ conversions: 0, later_conversions: 0, ...g })),
});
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
      expect(await read('&interval=week')).toEqual({
        status: 200,
        body: {
          group_by: 'utm_campaign',
          interval: 'week',
          conversion_event: 'signup',
          periods: [
            period('2026-12-14', 1, { key: null, visitors: 1, page_views: 1 }),
            period(
              '2026-12-21',
              2,
              { key: 'spring', visitors: 1, page_views: 1, conversions: 1 },
              { key: 'summer', visitors: 1, page_views: 1 },
              { key: null, visitors: 1, page_views: 2, conversions: 0, later_conversions: 0 },
            ),
          ],
          excluded_page_events: 1,
          filters: { product_id: product, after: '2026-01-01T00:00:00.000Z' },
        },
      });
      const invalid = await read('&interval=hour');
      expect(invalid.status).toBe(400);
      expect(invalid.body.error.parameter).toBe('interval');
      expect((await read('&conversion_event=signup')).body).toEqual({
        group_by: 'utm_campaign',
        conversion_event: 'signup',
        unattributed_conversions: 0,
        groups: [
          {
            key: 'spring',
            clicks: 5,
            visitors: 2,
            conversions: 1,
            later_conversions: 0,
            conversion_rate: 0.5,
          },
          {
            key: 'summer',
            clicks: 1,
            visitors: 1,
            conversions: 0,
            later_conversions: 0,
            conversion_rate: 0,
          },
        ],
        filters: { product_id: product, after: '2026-01-01T00:00:00.000Z' },
      });
      const journey = await fetch(
        `http://localhost:${server.port}${beacon.basePath}/journeys?product_id=${product}&user_id=a&after=2026-12-21&before=2026-12-22`,
        { headers: { Authorization: 'Bearer query' } },
      );
      expect((await journey.json()).paths).toEqual([{ pages: ['/', '/', '/'], journeys: 1 }]);
      const filtered = (await read('&interval=week&user_id=a&platform=web')).body;
      expect(filtered.periods).toEqual([
        period(
          '2026-12-21',
          1,
          { key: 'spring', visitors: 1, page_views: 1 },
          { key: 'summer', visitors: 1, page_views: 1 },
        ),
      ]);
      await sql`UPDATE beacon_events SET attribution = attribution || '{"utm_source":"google"}'::jsonb
      WHERE product_id = ${product} AND user_id = 'a' AND attribution ? 'utm_campaign'`;
      await sql`UPDATE beacon_events SET attribution = '{"utm_source":"unknown"}'::jsonb
      WHERE product_id = ${product} AND user_id = 'prior'`;
      const channels = (
        await read('&interval=week', 'after=2026-01-01&before=2027-01-01&group_by=channel')
      ).body;
      expect(channels.periods[0].groups).toEqual([
        { key: 'other', visitors: 1, page_views: 1, conversions: 0, later_conversions: 0 },
      ]);
      expect(channels.periods[1].groups).toEqual([
        { key: 'paid', visitors: 1, page_views: 2, conversions: 0, later_conversions: 0 },
        { key: null, visitors: 1, page_views: 2, conversions: 0, later_conversions: 0 },
      ]);
      await insert('boundary', null, '2026-11-30T23:59:59Z');
      await insert('boundary', null, '2026-12-01T00:00:00Z');
      const starts = async (interval: string) =>
        (await read(`&interval=${interval}`)).body.periods.map((p: { start: string }) => p.start);
      expect((await starts('day')).slice(0, 2)).toEqual([
        '2026-11-30T00:00:00.000Z',
        '2026-12-01T00:00:00.000Z',
      ]);
      expect(await starts('month')).toEqual([
        '2026-11-01T00:00:00.000Z',
        '2026-12-01T00:00:00.000Z',
      ]);
      await sql`INSERT INTO beacon_events(product_id,event_type,timestamp,visitor_token,properties,attribution)
        VALUES (${product},'screen_view','2026-10-01','anonymous','{"screen":"home"}','{}')`;
      expect((await read('&interval=month')).body.periods[0]).toEqual(
        period('2026-10-01', 1, { key: null, visitors: 1, page_views: 1 }),
      );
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
        period('2026-10-01', 1, { key: null, visitors: 1, page_views: 1 }),
      ]);
      for (let i = 0; i < 101; i++) await insert(`rank-${i}`, `rank-${String(i).padStart(3, '0')}`);
      await insert('popular', 'rank-100');
      // Past the page top 100, and credited only as a later campaign.
      await insert('rank-7', 'zz-later', '2026-12-21T00:01:00Z');
      await insert('rank-7', null, '2026-12-21T00:02:00Z', 'signup');
      const ranked = (await read('&interval=week')).body.periods.at(-1);
      expect(ranked.visitors).toBe(104);
      expect(ranked.groups).toHaveLength(103);
      expect(
        ranked.groups.find((g: { key: string }) => g.key === 'zz-later').later_conversions,
      ).toBe(1);
      expect(ranked.groups.find((g: { key: string }) => g.key === 'spring').conversions).toBe(1);
      expect(ranked.groups.at(-1)).toEqual({
        key: null,
        visitors: 1,
        page_views: 2,
        conversions: 0,
        later_conversions: 0,
      });
      expect(ranked.groups.slice(0, 100).map((g: { key: string }) => g.key)).toEqual([
        'rank-100',
        ...Array.from({ length: 99 }, (_, i) => `rank-${String(i).padStart(3, '0')}`),
      ]);
    } finally {
      server.stop(true);
      await beacon.shutdown();
      await sql`DELETE FROM beacon_events WHERE product_id IN (${product}, ${`${product}-other`})`;
      await closeDb(sql);
    }
  },
);
