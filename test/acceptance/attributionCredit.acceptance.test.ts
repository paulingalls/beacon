import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import type { Sql } from 'postgres';
import { createBeacon } from '../../apps/server/src/createBeacon';
import { closeDb, createDb } from '../../apps/server/src/storage/db';
import { runMigrations } from '../../apps/server/src/storage/migrate';
import { registerDbCoverageGuard, TEST_DB } from '../../apps/server/test/dbGuard';

registerDbCoverageGuard();

const PREFIX = 'credit-';
type Row = {
  user?: string;
  token?: string;
  tag?: string;
  source?: string;
  at: string;
  received?: string;
  type?: string;
  platform?: string;
  product?: string;
  id?: string;
};
type Group = {
  key: string;
  clicks: number;
  visitors: number;
  conversions: number;
  later_conversions: number;
  conversion_rate: number;
};

describe.skipIf(!TEST_DB)('attribution credit over HTTP', () => {
  let sql: Sql;
  let beacon: ReturnType<typeof createBeacon>;
  let server: ReturnType<typeof Bun.serve>;
  const url = (path: string) => `http://localhost:${server.port}${beacon.basePath}${path}`;
  const clean = () => sql`DELETE FROM beacon_events WHERE product_id LIKE ${`${PREFIX}%`}`;

  beforeAll(async () => {
    sql = createDb({ connectionString: TEST_DB as string });
    await runMigrations(sql);
    beacon = createBeacon({
      productId: `${PREFIX}default`,
      postgres: { connectionString: TEST_DB as string },
      queryToken: 'query',
      trustedIngestToken: 'trusted',
      channelMapping: { paid: ['google', 'bing'], social: ['twitter'] },
      flushInterval: 60000,
    });
    const app = new Hono();
    app.use('*', beacon.middleware());
    app.route(beacon.basePath, beacon.router());
    server = Bun.serve({ port: 0, fetch: app.fetch });
    await clean();
  });
  afterAll(async () => {
    server.stop(true);
    await beacon.shutdown();
    await clean();
    await closeDb(sql);
  });

  const insert = async (product: string, ...rows: Row[]) => {
    for (const r of rows) {
      const attribution = {
        ...(r.tag ? { utm_campaign: r.tag } : {}),
        ...(r.source ? { utm_source: r.source } : {}),
      };
      await sql`INSERT INTO beacon_events
        (event_id,product_id,event_type,timestamp,received_at,user_id,visitor_token,platform,attribution)
        VALUES (${r.id ?? crypto.randomUUID()},${PREFIX + (r.product ?? product)},${r.type ?? 'page_view'},
          ${r.at},${r.received ?? r.at},${r.user ?? null},${r.token ?? null},${r.platform ?? 'web'},
          ${sql.json(attribution)})`;
    }
  };
  const read = async (product: string | null, extra = '') => {
    const scope = product ? `&product_id=${PREFIX}${product}` : '';
    const group = extra.includes('group_by') ? '' : '&group_by=utm_campaign';
    const response = await fetch(
      url(`/attribution?after=2026-12-01&before=2027-01-01${scope}${group}${extra}`),
      { headers: { Authorization: 'Bearer query' } },
    );
    expect(response.status).toBe(200);
    return response.json();
  };
  /** [first, later] by campaign. */
  const credit = (body: { groups: Group[] }) =>
    Object.fromEntries(body.groups.map((g) => [g.key, [g.conversions, g.later_conversions]]));

  test('a converter with no account counts for their campaign', async () => {
    await insert(
      'token',
      { token: 'solo', tag: 'A', at: '2026-12-01' },
      { token: 'solo', type: 'signup', at: '2026-12-02' },
    );
    const body = await read('token');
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
  });

  test('an account and its token are one person when identify never lands', async () => {
    const response = await fetch(url('/events'), {
      method: 'POST',
      headers: { Authorization: 'Bearer trusted', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        product_id: `${PREFIX}ingest`,
        visitor_token: 'without-identify',
        events: [
          {
            event_type: 'page_view',
            timestamp: '2026-12-01',
            properties: { path: '/', utm_campaign: 'A' },
          },
          { event_type: 'signup', timestamp: '2026-12-02', user_id: 'no-identify' },
          // Signed in on the same token: counted by account, the views around it by token.
          {
            event_type: 'page_view',
            timestamp: '2026-12-02T01:00:00Z',
            user_id: 'no-identify',
            properties: { path: '/', utm_campaign: 'A' },
          },
          {
            event_type: 'page_view',
            timestamp: '2026-12-03',
            properties: { path: '/', utm_campaign: 'A' },
          },
        ],
      }),
    });
    expect(response.status).toBe(202);
    await beacon.flush();
    expect((await read('ingest')).groups).toEqual([
      {
        key: 'A',
        clicks: 3,
        visitors: 1,
        conversions: 1,
        later_conversions: 0,
        conversion_rate: 1,
      },
    ]);
    const week = (await read('ingest', '&interval=week')).periods[0];
    expect([week.visitors, week.groups[0].visitors]).toEqual([1, 1]);
  });

  test('a shared token credits only its earliest-linked account', async () => {
    await insert(
      'shared',
      { token: 'shared', tag: 'A', at: '2026-11-01' },
      { token: 'shared', user: 'z-earliest', type: 'link', at: '2026-11-02' },
      { token: 'shared', user: 'a-second', type: 'link', at: '2026-11-03' },
      { user: 'z-earliest', type: 'signup', at: '2026-12-04' },
      // Signs up on the shared token, yet stays its own account.
      { token: 'shared', user: 'a-second', type: 'signup', at: '2026-12-05' },
      { token: 'tied', tag: 'B', at: '2026-11-01' },
      // Stored before the lower id, so only the event_id tiebreak picks z-low-id.
      {
        token: 'tied',
        user: 'a-high-id',
        type: 'link',
        at: '2026-11-02',
        id: '00000000-0000-4000-8000-000000000002',
      },
      {
        token: 'tied',
        user: 'z-low-id',
        type: 'link',
        at: '2026-11-02',
        id: '00000000-0000-4000-8000-000000000001',
      },
      { user: 'z-low-id', type: 'signup', at: '2026-12-04' },
      { user: 'a-high-id', type: 'signup', at: '2026-12-04' },
    );
    expect(credit(await read('shared', '&user_id=z-earliest'))).toEqual({ A: [1, 0] });
    expect(credit(await read('shared', '&user_id=z-low-id'))).toEqual({ B: [1, 0] });
    const all = await read('shared');
    expect(credit(all)).toEqual({ A: [1, 0], B: [1, 0] });
    expect(all.unattributed_conversions).toBe(2);
  });

  test('the first campaign ever gets the credit; others before converting are later', async () => {
    await insert(
      'order',
      { user: 'u', tag: 'historical', at: '2026-11-01' },
      { user: 'u', tag: 'later', at: '2026-12-02' },
      { user: 'u', tag: 'later', at: '2026-12-03' },
      { user: 'u', type: 'signup', at: '2026-12-04' },
      { user: 'u', tag: 'post', at: '2026-12-05' },
      { user: 'u', type: 'signup', at: '2026-12-06' },
    );
    expect((await read('order')).groups).toEqual([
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
  });

  test('a fast device clock or late delivery does not lose the campaign', async () => {
    await insert(
      'clock',
      // Ten minutes fast: stamped after the signup, received just after it.
      { token: 'fast', tag: 'A', at: '2026-12-02T10:10:00Z', received: '2026-12-02T10:01:30Z' },
      { token: 'fast', type: 'signup', at: '2026-12-02T10:00:20Z' },
      // Both views capped at one receipt time keep the device's own order.
      {
        token: 'pair',
        tag: 'C',
        at: '2026-12-02T10:11:00Z',
        received: '2026-12-02T10:00:10Z',
        id: '00000000-0000-4000-a000-000000000001',
      },
      {
        token: 'pair',
        tag: 'B',
        at: '2026-12-02T10:10:00Z',
        received: '2026-12-02T10:00:10Z',
        id: '00000000-0000-4000-a000-000000000002',
      },
      { token: 'pair', type: 'signup', at: '2026-12-02T10:00:20Z' },
      // Two minutes is allowed, a moment more is after the conversion.
      { token: 'edge', tag: 'D', at: '2026-12-02T10:02:00Z' },
      { token: 'edge', tag: 'E', at: '2026-12-02T10:02:00.001Z' },
      { token: 'edge', type: 'signup', at: '2026-12-02T10:00:00Z' },
      // A conversion stamped by the fast device is capped too, so it cannot claim a later visit.
      {
        token: 'client',
        type: 'signup',
        at: '2026-12-02T10:10:00Z',
        received: '2026-12-02T10:00:20Z',
      },
      { token: 'client', tag: 'F', at: '2026-12-02T10:05:00Z' },
    );
    const body = await read('clock');
    expect(credit(body)).toEqual({
      A: [1, 0],
      B: [1, 0],
      C: [0, 1],
      D: [1, 0],
      E: [0, 0],
      F: [0, 0],
    });
    expect(body.unattributed_conversions).toBe(1);
    const rates = body.groups.map((g: Group) => [g.key, g.conversion_rate]);
    expect(Object.fromEntries(rates)).toEqual({ A: 1, B: 1, C: 1, D: 1, E: 0, F: 0 });
  });

  test('only first-ever conversions inside the range count, and every one counts once', async () => {
    await insert(
      'range',
      { user: 'repeat', tag: 'A', type: 'signup', at: '2026-11-01' },
      { user: 'repeat', tag: 'A', type: 'signup', at: '2026-12-02' },
      { user: 'after', tag: 'A', at: '2026-12-02' },
      { user: 'after', type: 'signup', at: '2027-01-02' },
      { user: 'tagged', tag: 'A', at: '2026-12-02' },
      { user: 'tagged', type: 'signup', at: '2026-12-03' },
      { user: 'bare', type: 'signup', at: '2026-12-03' },
    );
    const body = await read('range');
    expect(credit(body)).toEqual({ A: [1, 0] });
    expect(body.unattributed_conversions).toBe(1);
    expect((await read('empty')).groups).toEqual([]);
  });

  test('conversion_rate is the share of visitors who went on to convert in range', async () => {
    await insert(
      'rate',
      { user: 'one', tag: 'A', at: '2026-12-02' },
      { user: 'one', tag: 'A', at: '2026-12-03' },
      { user: 'one', type: 'signup', at: '2026-12-04' },
      { user: 'converted-before', type: 'signup', at: '2026-12-01' },
      { user: 'converted-before', tag: 'A', at: '2026-12-02' },
      { user: 'converts-after-range', tag: 'A', at: '2026-12-02' },
      { user: 'converts-after-range', type: 'signup', at: '2027-01-02' },
    );
    expect((await read('rate')).groups).toEqual([
      {
        key: 'A',
        clicks: 4,
        visitors: 3,
        conversions: 1,
        later_conversions: 0,
        conversion_rate: 1 / 3,
      },
    ]);
  });

  test('product_id scopes touches and conversions; token links stay global', async () => {
    await insert(
      'site',
      { token: 'cross', tag: 'A', at: '2026-12-01' },
      { token: 'cross', user: 'cross-user', type: 'link', at: '2026-12-02', product: 'links' },
      { user: 'cross-user', type: 'signup', at: '2026-12-03', product: 'api' },
    );
    expect(credit(await read(null, '&user_id=cross-user'))).toEqual({ A: [1, 0] });
    expect(credit(await read('site', '&user_id=cross-user'))).toEqual({ A: [0, 0] });
    expect((await read('api')).unattributed_conversions).toBe(1);
  });

  test('a platform filter hides credit earned elsewhere and never moves it', async () => {
    await insert(
      'platform',
      { user: 'u', tag: 'web-first', at: '2026-12-01' },
      { user: 'u', tag: 'web-first', at: '2026-12-02', platform: 'ios' },
      { user: 'u', tag: 'ios-later', at: '2026-12-03', platform: 'ios' },
      { user: 'u', tag: 'web-later', at: '2026-12-03' },
      // Touched on ios too, but only after converting.
      { user: 'u', tag: 'web-later', at: '2026-12-05', platform: 'ios' },
      { user: 'u', type: 'signup', at: '2026-12-04', platform: 'api' },
    );
    const body = await read('platform', '&platform=ios');
    expect(credit(body)).toEqual({ 'ios-later': [0, 1], 'web-first': [0, 0], 'web-later': [0, 0] });
    expect(body.unattributed_conversions).toBe(0);
  });

  test('periods hold credit in the week of the conversion, even with no pages', async () => {
    await insert(
      'weeks',
      { user: 'sunday', tag: 'old', at: '2026-11-01' },
      { user: 'sunday', type: 'portrait', at: '2026-12-06T23:59:59Z' },
      { user: 'monday', tag: 'new', type: 'portrait', at: '2026-12-07T00:00:00Z' },
      { user: 'bare', type: 'portrait', at: '2026-12-21' },
    );
    const body = await read('weeks', '&interval=week&conversion_event=portrait');
    expect(body.conversion_event).toBe('portrait');
    const group = (key: string) => ({
      key,
      visitors: 0,
      page_views: 0,
      conversions: 1,
      later_conversions: 0,
    });
    const week = (day: string, unattributed: number, groups: unknown[]) => ({
      start: `${day}T00:00:00.000Z`,
      visitors: 0,
      unattributed_conversions: unattributed,
      groups,
    });
    expect(body.periods).toEqual([
      week('2026-11-30', 0, [group('old')]),
      week('2026-12-07', 0, [group('new')]),
      week('2026-12-21', 1, []),
    ]);
  });

  test('channel credit joins sources of one category and breaks ties by event id', async () => {
    const at = '2026-12-01';
    const id = (n: number) => `00000000-0000-4000-9000-00000000000${n}`;
    await insert(
      'channel',
      // Stored in reverse id order, so only the event_id tiebreak puts google first.
      { user: 'u', source: 'twitter', type: 'signup', at, id: id(3) },
      { user: 'u', source: 'bing', at, id: id(2) },
      { user: 'u', source: 'google', at, id: id(1) },
    );
    expect(credit(await read('channel', '&group_by=channel'))).toEqual({
      paid: [1, 0],
      social: [0, 1],
    });
  });
});
