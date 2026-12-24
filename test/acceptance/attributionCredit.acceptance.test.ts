import { expect, test } from 'bun:test';
import { Hono } from 'hono';
import { createBeacon } from '../../apps/server/src/createBeacon';
import { closeDb, createDb } from '../../apps/server/src/storage/db';
import { runMigrations } from '../../apps/server/src/storage/migrate';
import { registerDbCoverageGuard, TEST_DB } from '../../apps/server/test/dbGuard';

registerDbCoverageGuard();
test.skipIf(!TEST_DB)('token-only converters receive first campaign credit over HTTP', async () => {
  const sql = createDb({ connectionString: TEST_DB as string });
  await runMigrations(sql);
  const product = 'credit-token-only';
  const beacon = createBeacon({
    productId: product,
    postgres: { connectionString: TEST_DB as string },
    queryToken: 'query',
    trustedIngestToken: 'trusted',
    channelMapping: { paid: ['google', 'bing'], social: ['twitter'] },
    flushInterval: 60000,
  });
  const app = new Hono();
  app.use('*', beacon.middleware());
  app.route(beacon.basePath, beacon.router());
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  try {
    await sql`DELETE FROM beacon_events WHERE product_id = ${product}`;
    await sql`INSERT INTO beacon_events(product_id,event_type,timestamp,visitor_token,attribution)
      VALUES (${product},'page_view','2026-12-01','credit-token','{"utm_campaign":"A"}'),
      (${product},'signup','2026-12-02','credit-token','{}')`;
    const read = async (extra = '') => {
      const response = await fetch(
        `http://localhost:${server.port}${beacon.basePath}/attribution?product_id=${product}&after=2026-12-01&before=2027-01-01&group_by=utm_campaign${extra}`,
        { headers: { Authorization: 'Bearer query' } },
      );
      expect(response.status).toBe(200);
      return response.json();
    };
    const body = await read();
    expect(body.groups).toEqual([
      {
        key: 'A',
        clicks: 1,
        visitors: 1,
        conversions: 1,
        later_conversions: 0,
        conversion_rate: 1,
      },
    ]);
    expect(body.unattributed_conversions).toBe(0);
    const weeks = await read('&interval=week&conversion_event=signup');
    expect(weeks.conversion_event).toBe('signup');
    expect(weeks.periods).toEqual([
      {
        start: '2026-11-30T00:00:00.000Z',
        visitors: 0,
        unattributed_conversions: 0,
        groups: [{ key: 'A', visitors: 0, page_views: 0, conversions: 1, later_conversions: 0 }],
      },
    ]);

    const insert = async (
      person: string | null,
      token: string | null,
      campaign: string | null,
      day: string,
      type = 'page_view',
      platform = 'web',
      scope = product,
    ) => {
      await sql`INSERT INTO beacon_events(product_id,event_type,timestamp,user_id,visitor_token,platform,attribution,properties)
      VALUES (${scope},${type},${day},${person},${token},${platform},${sql.json(campaign ? { utm_campaign: campaign } : {})},'{}')`;
    };
    await insert(null, 'linked', 'historical', '2026-11-01');
    await insert('account', 'linked', 'later', '2026-12-02');
    await insert(null, 'linked', 'later', '2026-12-03');
    await insert('account', 'linked', null, '2026-12-04', 'signup');
    await insert(null, 'linked', 'post', '2026-12-05');
    let report = await read('&user_id=account');
    expect(report.groups).toEqual([
      {
        key: 'later',
        clicks: 2,
        visitors: 1,
        conversions: 0,
        later_conversions: 1,
        conversion_rate: 1,
      },
      {
        key: 'post',
        clicks: 1,
        visitors: 1,
        conversions: 0,
        later_conversions: 0,
        conversion_rate: 0,
      },
      {
        key: 'historical',
        clicks: 0,
        visitors: 0,
        conversions: 1,
        later_conversions: 0,
        conversion_rate: 0,
      },
    ]);
    await insert('account', 'linked', null, '2026-12-06', 'signup');
    expect((await read('&user_id=account')).groups).toEqual(report.groups);
    await insert(null, 'shared', 'shared-first', '2026-11-01');
    await insert('earliest', 'shared', null, '2026-11-02', 'identify');
    await insert('second', 'shared', null, '2026-11-03', 'identify');
    await insert('earliest', 'shared', null, '2026-12-04', 'signup');
    await insert('second', 'shared', null, '2026-12-04', 'signup');
    expect((await read('&user_id=earliest')).groups[0].conversions).toBe(1);
    expect((await read('&user_id=second')).unattributed_conversions).toBe(1);
    await insert('old', null, 'repeat', '2026-11-01', 'signup');
    await insert('old', null, 'repeat', '2026-12-02', 'signup');
    expect((await read('&user_id=old')).groups[0].conversions).toBe(0);
    for (const actor of ['rate-one', 'rate-two', 'rate-three']) {
      await insert(actor, null, 'rate', '2026-12-02');
    }
    await insert('rate-one', null, 'rate', '2026-12-03');
    await insert('rate-one', null, null, '2026-12-04', 'signup');
    await insert('rate-three', null, null, '2026-12-01', 'signup');
    const rate = (await read()).groups.find((g: { key: string }) => g.key === 'rate');
    expect(rate).toEqual({
      key: 'rate',
      clicks: 4,
      visitors: 3,
      conversions: 1,
      later_conversions: 0,
      conversion_rate: 1 / 3,
    });
    await insert('platform', null, 'web-first', '2026-12-01');
    await insert('platform', null, 'web-first', '2026-12-02', 'page_view', 'ios');
    await insert('platform', null, 'ios-later', '2026-12-03', 'page_view', 'ios');
    await insert('platform', null, null, '2026-12-04', 'signup', 'api');
    report = await read('&user_id=platform&platform=ios');
    expect(
      report.groups.map((g: { key: string; conversions: number; later_conversions: number }) => [
        g.key,
        g.conversions,
        g.later_conversions,
      ]),
    ).toEqual([
      ['ios-later', 0, 1],
      ['web-first', 0, 0],
    ]);
    expect(report.unattributed_conversions).toBe(0);
    report = await read();
    expect(
      report.groups.reduce(
        (sum: number, g: { conversions: number }) => sum + g.conversions,
        report.unattributed_conversions,
      ),
    ).toBe(7);
    await insert(null, 'cross', 'cross-campaign', '2026-12-01');
    await insert(
      'cross-account',
      'cross',
      null,
      '2026-12-02',
      'identify',
      'web',
      `${product}-links`,
    );
    await insert('cross-account', null, null, '2026-12-03', 'signup', 'web', `${product}-api`);
    expect((await read('&user_id=cross-account')).groups[0].conversions).toBe(0);
    const globalRead = async (extra: string) => {
      const response = await fetch(
        `http://localhost:${server.port}${beacon.basePath}/attribution?after=2026-12-01&before=2027-01-01&${extra}`,
        { headers: { Authorization: 'Bearer query' } },
      );
      expect(response.status).toBe(200);
      return response.json();
    };
    expect(
      (await globalRead('group_by=utm_campaign&user_id=cross-account')).groups[0].conversions,
    ).toBe(1);
    await insert('sunday', null, 'old-week', '2026-11-01');
    await insert('sunday', null, null, '2026-12-06T23:59:59Z', 'portrait');
    await insert('monday', null, 'new-week', '2026-12-07T00:00:00Z', 'portrait');
    await insert('bare', null, null, '2026-12-07T01:00:00Z', 'portrait');
    const custom = await read('&interval=week&conversion_event=portrait');
    expect(
      custom.periods
        .find((p: { start: string }) => p.start === '2026-11-30T00:00:00.000Z')
        .groups.find((g: { key: string }) => g.key === 'old-week'),
    ).toEqual({
      key: 'old-week',
      visitors: 0,
      page_views: 0,
      conversions: 1,
      later_conversions: 0,
    });
    expect(
      custom.periods.find((p: { start: string }) => p.start === '2026-12-07T00:00:00.000Z'),
    ).toEqual({
      start: '2026-12-07T00:00:00.000Z',
      visitors: 0,
      unattributed_conversions: 1,
      groups: [
        { key: 'new-week', visitors: 0, page_views: 0, conversions: 1, later_conversions: 0 },
      ],
    });
    await sql`INSERT INTO beacon_events(event_id,product_id,event_type,timestamp,user_id,attribution)
    VALUES ('00000000-0000-0000-0000-000000000001',${product},'page_view','2026-12-01','tie','{"utm_source":"google"}'),
    ('00000000-0000-0000-0000-000000000002',${product},'page_view','2026-12-01','tie','{"utm_source":"bing"}'),
    ('00000000-0000-0000-0000-000000000003',${product},'signup','2026-12-01','tie','{"utm_source":"twitter"}')`;
    expect(
      (await globalRead('group_by=channel&user_id=tie')).groups.map(
        (g: { key: string; conversions: number; later_conversions: number }) => [
          g.key,
          g.conversions,
          g.later_conversions,
        ],
      ),
    ).toEqual([
      ['paid', 1, 0],
      ['social', 0, 1],
    ]);
    const ingest = await fetch(`http://localhost:${server.port}${beacon.basePath}/events`, {
      method: 'POST',
      headers: { Authorization: 'Bearer trusted', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        visitor_token: 'without-identify',
        events: [
          {
            event_type: 'page_view',
            timestamp: '2026-12-01',
            properties: { utm_campaign: 'no-identify' },
          },
          { event_type: 'signup', timestamp: '2026-12-02', user_id: 'no-identify-account' },
          {
            event_type: 'page_view',
            timestamp: '2026-12-03',
            properties: { utm_campaign: 'no-identify' },
          },
        ],
      }),
    });
    expect(ingest.status).toBe(202);
    await beacon.flush();
    expect((await read('&user_id=no-identify-account')).groups).toEqual([
      {
        key: 'no-identify',
        clicks: 2,
        visitors: 1,
        conversions: 1,
        later_conversions: 0,
        conversion_rate: 1,
      },
    ]);
  } finally {
    server.stop(true);
    await beacon.shutdown();
    await sql`DELETE FROM beacon_events WHERE product_id IN (${product}, ${`${product}-links`}, ${`${product}-api`})`;
    await closeDb(sql);
  }
});
