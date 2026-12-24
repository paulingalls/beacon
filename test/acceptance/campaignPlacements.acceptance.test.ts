import { expect, test } from 'bun:test';
import { Hono } from 'hono';
import { createBeacon } from '../../apps/server/src/createBeacon';
import { closeDb, createDb } from '../../apps/server/src/storage/db';
import { runMigrations } from '../../apps/server/src/storage/migrate';
import { registerDbCoverageGuard, TEST_DB } from '../../apps/server/test/dbGuard';

registerDbCoverageGuard();
test.skipIf(!TEST_DB)('campaign credit splits placements over HTTP', async () => {
  const sql = createDb({ connectionString: TEST_DB as string });
  await runMigrations(sql);
  const product = 'placements-008';
  const other = 'placements-008-other';
  const beacon = createBeacon({
    productId: product,
    postgres: { connectionString: TEST_DB as string },
    queryToken: 'query',
    flushInterval: 60000,
  });
  const app = new Hono();
  app.use('*', beacon.middleware());
  app.route(beacon.basePath, beacon.router());
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const read = async (extra = '', group = 'utm_content') => {
    const response = await fetch(
      `http://localhost:${server.port}${beacon.basePath}/attribution?product_id=${product}&after=2026-12-01&before=2027-01-01&group_by=${group}${extra}`,
      { headers: { Authorization: 'Bearer query' } },
    );
    expect(response.status).toBe(200);
    return response.json();
  };
  const insert = async (
    user: string,
    campaign: string | null,
    content: string | null,
    at: string,
    type = 'page_view',
    platform = 'web',
  ) => {
    await sql`INSERT INTO beacon_events(product_id,event_type,timestamp,received_at,user_id,platform,properties,attribution)
      VALUES(${product},${type},${at},${at},${user},${platform},'{"path":"/"}',
      ${sql.json({
        ...(campaign === null ? {} : { utm_campaign: campaign }),
        ...(content === null ? {} : { utm_content: content }),
      })})`;
  };
  try {
    await sql`DELETE FROM beacon_events WHERE product_id = ANY(${[product, other]})`;
    for (const type of ['page_view', 'signup']) {
      await sql`INSERT INTO beacon_events(product_id,event_type,timestamp,user_id,properties,attribution)
        VALUES(${other},${type},'2026-12-20T10:00:00Z','x','{"path":"/"}','{"utm_campaign":"spring","utm_content":"newsletter"}')`;
    }
    for (const [user, content] of [
      ['a', 'newsletter'],
      ['b', 'podcast'],
      ['c', null],
    ] as const) {
      await insert(user, 'spring', content, '2026-12-20T10:00:00Z');
      await insert(user, null, null, '2026-12-22T10:00:00Z', 'signup');
    }
    await insert('later', 'other', 'newsletter', '2026-11-01T10:00:00Z', 'page_view', 'ios');
    await insert('later', 'spring', 'newsletter', '2026-12-20T11:00:00Z', 'page_view', 'ios');
    await insert('later', 'spring', 'podcast', '2026-12-21T11:00:00Z');
    await insert('later', 'spring', null, '2026-12-21T12:00:00Z');
    await insert('later', null, null, '2026-12-22T10:00:00Z', 'signup');
    await insert('unassigned', null, null, '2026-12-28T10:00:00Z', 'signup');
    const filtered = await read('&utm_campaign=spring');
    expect(filtered.filters.utm_campaign).toBe('spring');
    expect(filtered).not.toHaveProperty('unattributed_conversions');
    expect(filtered.groups).toEqual([
      {
        key: 'newsletter',
        clicks: 2,
        visitors: 2,
        conversions: 1,
        later_conversions: 1,
        conversion_rate: 1,
      },
      {
        key: 'podcast',
        clicks: 2,
        visitors: 2,
        conversions: 1,
        later_conversions: 0,
        conversion_rate: 1,
      },
      {
        key: null,
        clicks: 2,
        visitors: 2,
        conversions: 1,
        later_conversions: 0,
        conversion_rate: 1,
      },
    ]);
    for (const scope of ['', '&platform=web', '&user_id=later']) {
      for (const interval of ['', '&interval=week']) {
        const split = await read(`&utm_campaign=spring${scope}${interval}`);
        expect(split.filters.utm_campaign).toBe('spring');
        const campaigns = await read(`${scope}${interval}`, 'utm_campaign');
        const rows = interval ? split.periods : [split];
        const originals = interval ? campaigns.periods : [campaigns];
        for (const row of rows) {
          expect(row).not.toHaveProperty('unattributed_conversions');
          const original = interval
            ? originals.find((p: { start: string }) => p.start === row.start)
            : originals[0];
          const spring = original.groups.find((g: { key: string }) => g.key === 'spring');
          for (const column of ['conversions', 'later_conversions']) {
            expect(
              row.groups.reduce((sum: number, g: Record<string, number>) => sum + g[column], 0),
            ).toBe(spring?.[column] ?? 0);
          }
        }
      }
    }
    const weeks = await read('&utm_campaign=spring&interval=week');
    expect(weeks.periods.map((p: { start: string }) => p.start)).toEqual([
      '2026-12-14T00:00:00.000Z',
      '2026-12-21T00:00:00.000Z',
    ]);
    expect(weeks.periods[1].groups).toEqual([
      { key: 'podcast', page_views: 1, visitors: 1, conversions: 1, later_conversions: 0 },
      { key: 'newsletter', page_views: 0, visitors: 0, conversions: 1, later_conversions: 1 },
      { key: null, page_views: 1, visitors: 1, conversions: 1, later_conversions: 0 },
    ]);
    expect((await read('&utm_campaign=spring&platform=web&user_id=later')).groups).toEqual([
      {
        key: 'podcast',
        clicks: 1,
        visitors: 1,
        conversions: 0,
        later_conversions: 1,
        conversion_rate: 1,
      },
      {
        key: null,
        clicks: 1,
        visitors: 1,
        conversions: 0,
        later_conversions: 0,
        conversion_rate: 1,
      },
    ]);
    expect((await read('&utm_campaign=spring', 'channel')).groups[0].key).toBeNull();
    for (const interval of ['', '&interval=week']) {
      const unknown = await read(`&utm_campaign=unknown${interval}`);
      expect(interval ? unknown.periods : unknown.groups).toEqual([]);
      for (const blank of ['', '%20%20']) {
        expect(await read(`&utm_campaign=${blank}${interval}`)).toEqual(await read(interval));
      }
    }
  } finally {
    server.stop(true);
    await beacon.shutdown();
    await sql`DELETE FROM beacon_events WHERE product_id = ANY(${[product, other]})`;
    await closeDb(sql);
  }
});
