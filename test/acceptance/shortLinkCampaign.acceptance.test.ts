import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import type { Sql } from 'postgres';
import { createBeacon } from '../../apps/server/src/createBeacon';
import { closeDb, createDb } from '../../apps/server/src/storage/db';
import { runMigrations } from '../../apps/server/src/storage/migrate';
import { registerDbCoverageGuard, TEST_DB } from '../../apps/server/test/dbGuard';

registerDbCoverageGuard();
const product = 'short-campaign';

describe.skipIf(!TEST_DB)('short link campaigns over HTTP', () => {
  let sql: Sql;
  let beacon: ReturnType<typeof createBeacon>;
  let server: ReturnType<typeof Bun.serve>;
  let base: string;
  const clean = async () => {
    await sql`DELETE FROM beacon_events WHERE product_id = ${product}`;
    await sql`DELETE FROM beacon_short_links WHERE product_id = ${product}`;
  };
  beforeAll(async () => {
    sql = createDb({ connectionString: TEST_DB as string });
    await runMigrations(sql);
    await clean();
    beacon = createBeacon({
      productId: product,
      postgres: { connectionString: TEST_DB as string },
      isAdmin: () => true,
      queryToken: 'query',
      trustedIngestToken: 'trusted',
      flushInterval: 60000,
    });
    const app = new Hono();
    app.use('*', beacon.middleware());
    app.route(beacon.basePath, beacon.router());
    app.get('/landing', (c) => c.text('landing'));
    app.route('/', beacon.shortener());
    server = Bun.serve({ port: 0, fetch: app.fetch });
    base = `http://localhost:${server.port}`;
  });
  afterAll(async () => {
    server.stop(true);
    await beacon.shutdown();
    await clean();
    await closeDb(sql);
  });
  const post = (path: string, body: unknown) =>
    fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer trusted' },
      body: JSON.stringify(body),
    });
  const open = (code: string, query = '') =>
    fetch(`${base}/${code}${query}`, { redirect: 'manual' });

  const cases: [string, string, Record<string, unknown>, string, string, string?][] = [
    [
      'a saved campaign reaches an untagged destination',
      '/landing',
      { utm_campaign: 'spring' },
      '',
      '/landing?utm_campaign=spring',
    ],
    [
      'tags on the short URL reach an untagged link',
      '/landing',
      {},
      '?utm_campaign=newsletter&utm_source=email',
      '/landing?utm_source=email&utm_campaign=newsletter',
    ],
    [
      'added content joins the saved campaign',
      '/landing',
      { utm_campaign: 'spring' },
      '?utm_content=newsletter',
      '/landing?utm_campaign=spring&utm_content=newsletter',
    ],
    [
      'a second campaign becomes the content',
      '/landing',
      { utm_campaign: 'spring', custom: 'kept' },
      '?utm_campaign=newsletter',
      '/landing?utm_campaign=spring&utm_content=newsletter',
    ],
    [
      'a second campaign is only recorded when the destination has content',
      '/landing?utm_campaign=spring&utm_content=hero',
      {},
      '?utm_campaign=newsletter',
      '/landing?utm_campaign=spring&utm_content=hero',
      'newsletter',
    ],
    [
      'existing query bytes and fragment are untouched',
      '/landing?x=%2f&x=a+b#frag',
      { utm_campaign: 'spring' },
      '',
      '/landing?x=%2f&x=a+b&utm_campaign=spring#frag',
    ],
    [
      'a bare query marker takes no separator',
      '/landing?',
      {},
      '?gclid=a%26b',
      '/landing?gclid=a%26b',
    ],
    [
      'a trailing ampersand takes no separator',
      '/landing?x=1&',
      {},
      '?utm_term=two%20words',
      '/landing?x=1&utm_term=two%20words',
    ],
    [
      'nothing to add leaves the destination identical',
      '/landing?x=%2f&x=a+b#frag',
      {},
      '',
      '/landing?x=%2f&x=a+b#frag',
    ],
    [
      'a blank repeat does not hide the destination tag',
      '/landing?utm_source=&utm_source=own',
      {},
      '?utm_source=other',
      '/landing?utm_source=&utm_source=own',
    ],
    [
      'the first repeated destination tag decides',
      '/landing?utm_campaign=a&utm_campaign=b',
      {},
      '?utm_content=c',
      '/landing?utm_campaign=a&utm_campaign=b&utm_content=c',
    ],
    [
      'a blank destination tag counts as missing',
      '/landing?utm_campaign=',
      { utm_campaign: 'spring' },
      '',
      '/landing?utm_campaign=&utm_campaign=spring',
    ],
    [
      'ineligible saved values are ignored',
      '/landing',
      { utm_campaign: ' ', utm_source: 42 },
      '?utm_campaign=valid',
      '/landing?utm_campaign=valid',
    ],
    [
      'ad click ids pass; custom, unknown and oversized values do not',
      '/landing',
      {},
      '?gclid=g&fbclid=f&msclkid=m&dclid=d&ttclid=t&li_fat_id=l&_bcn_gclid=bad&unknown=x&utm_campaign=' +
        'x'.repeat(201),
      '/landing?gclid=g&fbclid=f&msclkid=m&dclid=d&ttclid=t&li_fat_id=l',
    ],
    [
      'a 200 character value passes; blanks do not',
      '/landing',
      { utm_term: 'x'.repeat(200) },
      '?utm_source=%20&utm_medium=&_bcn_test=x',
      `/landing?utm_term=${'x'.repeat(200)}`,
    ],
    [
      'a second campaign is only recorded when content is saved',
      '/landing',
      { utm_campaign: 'spring', utm_content: 'hero' },
      '?utm_campaign=newsletter',
      '/landing?utm_campaign=spring&utm_content=hero',
      'newsletter',
    ],
    [
      'added content wins over a second campaign',
      '/landing',
      { utm_campaign: 'spring' },
      '?utm_campaign=newsletter&utm_content=footer',
      '/landing?utm_campaign=spring&utm_content=footer',
      'newsletter',
    ],
    [
      'the same campaign twice changes nothing',
      '/landing',
      { utm_campaign: 'spring' },
      '?utm_campaign=spring',
      '/landing?utm_campaign=spring',
    ],
    [
      'all five tags pass',
      '/landing',
      {},
      '?utm_source=s&utm_medium=m&utm_campaign=c&utm_content=p&utm_term=t',
      '/landing?utm_source=s&utm_medium=m&utm_campaign=c&utm_content=p&utm_term=t',
    ],
  ];
  for (const [label, path, campaign, query, expected, requested] of cases)
    test(label, async () => {
      const created = await post('/short', {
        destination: base + path,
        product_id: product,
        campaign,
      });
      expect(created.status).toBe(201);
      const { code } = await created.json();
      expect((await open(code, query)).headers.get('location')).toBe(base + expected);
      await beacon.flush();
      const [click] =
        await sql`SELECT attribution, properties FROM beacon_events WHERE event_type = 'short_link_click' AND properties->>'code' = ${code}`;
      // First eligible value per key, matching what the landing page's capture reads.
      const expectedTags: Record<string, string> = {};
      for (const [k, v] of new URL(base + expected).searchParams)
        if (
          !(k in expectedTags) &&
          ((k.startsWith('utm_') && v.trim()) ||
            ['gclid', 'fbclid', 'msclkid', 'dclid', 'ttclid', 'li_fat_id'].includes(k))
        )
          expectedTags[k] = v;
      expect(click?.attribution).toEqual({
        ...(campaign.custom ? { custom: campaign.custom } : {}),
        ...expectedTags,
      });
      expect(click?.properties.requested_campaign).toBe(requested);
    });

  test('creation refuses a campaign that contradicts the destination', async () => {
    for (const campaign of [
      { utm_campaign: 'other' },
      { utm_campaign: 'own' },
      { utm_source: 'email' },
      { utm_campaign: ' ' },
    ]) {
      const destination = `${base}/landing?utm_campaign=own`;
      const response = await post('/short', { destination, campaign, product_id: product });
      if (campaign.utm_campaign === 'other') {
        expect(response.status).toBe(400);
        expect(JSON.stringify(await response.json())).toContain('campaign');
        await expect(
          beacon.createShortLink({ destination, productId: product, campaign }),
        ).rejects.toThrow('campaign');
        const [refused] =
          await sql`SELECT count(*)::int AS n FROM beacon_short_links WHERE product_id = ${product} AND campaign->>'utm_campaign' = 'other'`;
        expect(refused?.n).toBe(0);
      } else {
        expect(response.status).toBe(201);
        expect(
          (await beacon.createShortLink({ destination, productId: product, campaign })).code,
        ).toBeTruthy();
      }
    }
  });

  test('one request leaves nothing on the cached link', async () => {
    const isolated = await beacon.createShortLink({
      destination: `${base}/landing`,
      productId: product,
    });
    for (const value of ['one', 'two', ''])
      expect(
        (await open(isolated.code, value ? `?utm_campaign=${value}` : '')).headers.get('location'),
      ).toBe(`${base}/landing${value ? `?utm_campaign=${value}` : ''}`);
  });

  test('an older contradicting link follows its destination', async () => {
    const legacy = 'legacy-campaign';
    await sql`DELETE FROM beacon_short_links WHERE code = ${legacy}`;
    await sql`INSERT INTO beacon_short_links (code,destination,product_id,campaign) VALUES (${legacy},${`${base}/landing?utm_campaign=own&utm_source=destination`},${product},${sql.json({ utm_campaign: 'saved', utm_source: 'saved', utm_medium: 'email' })})`;
    expect(
      (await open(legacy, '?utm_campaign=request&utm_source=request&utm_term=term')).headers.get(
        'location',
      ),
    ).toBe(
      base +
        '/landing?utm_campaign=own&utm_source=destination&utm_medium=email&utm_term=term&utm_content=request',
    );
    await beacon.flush();
    const [legacyClick] =
      await sql`SELECT attribution, properties FROM beacon_events WHERE event_type = 'short_link_click' AND properties->>'code' = ${legacy}`;
    expect(legacyClick?.attribution).toEqual({
      utm_campaign: 'own',
      utm_source: 'destination',
      utm_medium: 'email',
      utm_term: 'term',
      utm_content: 'request',
    });
    expect(legacyClick?.properties.requested_campaign).toBeUndefined();
  });

  test('a sign-up on the forwarded visit is credited to the link campaign', async () => {
    const link = await beacon.createShortLink({
      destination: `${base}/landing`,
      productId: product,
      campaign: { utm_campaign: 'conversion' },
    });
    const location = (await open(link.code)).headers.get('location') as string;
    expect(location).toBe(`${base}/landing?utm_campaign=conversion`);
    expect((await fetch(location)).status).toBe(200);
    const properties = Object.fromEntries(new URL(location).searchParams);
    expect(
      (
        await post(`${beacon.basePath}/events`, {
          events: [{ event_type: 'page_view', visitor_token: 'landing-person', properties }],
        })
      ).status,
    ).toBe(202);
    expect(
      (
        await post(`${beacon.basePath}/identify`, {
          visitor_token: 'landing-person',
          user_id: 'signup-person',
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await post(`${beacon.basePath}/events`, {
          events: [{ event_type: 'signup', user_id: 'signup-person' }],
        })
      ).status,
    ).toBe(202);
    await beacon.flush();
    const report = await fetch(
      base +
        beacon.basePath +
        '/attribution?after=2020-01-01&before=2030-01-01&group_by=utm_campaign&product_id=' +
        product,
      { headers: { Authorization: 'Bearer query' } },
    );
    expect(report.status).toBe(200);
    expect(
      (await report.json()).groups.find((g: { key: string }) => g.key === 'conversion').conversions,
    ).toBe(1);
  });
});
