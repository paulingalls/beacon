import { expect, test } from 'bun:test';
import { Hono } from 'hono';
import { createBeacon } from '../../apps/server/src/createBeacon';
import { closeDb, createDb } from '../../apps/server/src/storage/db';
import { runMigrations } from '../../apps/server/src/storage/migrate';
import { registerDbCoverageGuard, TEST_DB } from '../../apps/server/test/dbGuard';

registerDbCoverageGuard();
test.skipIf(!TEST_DB)('campaign redirect, creation and conversion over HTTP', async () => {
  const sql = createDb({ connectionString: TEST_DB as string });
  await runMigrations(sql);
  const product = 'short-campaign';
  await sql`DELETE FROM beacon_events WHERE product_id = ${product}`;
  const beacon = createBeacon({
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
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;
  const post = (path: string, body: unknown) =>
    fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer trusted' },
      body: JSON.stringify(body),
    });
  const open = (code: string, query = '') =>
    fetch(`${base}/${code}${query}`, { redirect: 'manual' });
  try {
    const cases: [string, Record<string, unknown>, string, string, string?][] = [
      ['/landing', { utm_campaign: 'spring' }, '', '/landing?utm_campaign=spring'],
      [
        '/landing',
        {},
        '?utm_campaign=newsletter&utm_source=email',
        '/landing?utm_source=email&utm_campaign=newsletter',
      ],
      [
        '/landing',
        { utm_campaign: 'spring' },
        '?utm_content=newsletter',
        '/landing?utm_campaign=spring&utm_content=newsletter',
      ],
      [
        '/landing',
        { utm_campaign: 'spring', custom: 'kept' },
        '?utm_campaign=newsletter',
        '/landing?utm_campaign=spring&utm_content=newsletter',
      ],
      [
        '/landing?utm_campaign=spring&utm_content=hero',
        {},
        '?utm_campaign=newsletter',
        '/landing?utm_campaign=spring&utm_content=hero',
        'newsletter',
      ],
      [
        '/landing?x=%2f&x=a+b#frag',
        { utm_campaign: 'spring' },
        '',
        '/landing?x=%2f&x=a+b&utm_campaign=spring#frag',
      ],
      ['/landing?', {}, '?gclid=a%26b', '/landing?gclid=a%26b'],
      ['/landing?x=1&', {}, '?utm_term=two%20words', '/landing?x=1&utm_term=two%20words'],
      ['/landing?x=%2f&x=a+b#frag', {}, '', '/landing?x=%2f&x=a+b#frag'],
      [
        '/landing?utm_source=&utm_source=own',
        {},
        '?utm_source=other',
        '/landing?utm_source=&utm_source=own',
      ],
      [
        '/landing?utm_campaign=a&utm_campaign=b',
        {},
        '?utm_content=c',
        '/landing?utm_campaign=a&utm_campaign=b&utm_content=c',
      ],
      [
        '/landing?utm_campaign=',
        { utm_campaign: 'spring' },
        '',
        '/landing?utm_campaign=&utm_campaign=spring',
      ],
      [
        '/landing',
        { utm_campaign: ' ', utm_source: 42 },
        '?utm_campaign=valid',
        '/landing?utm_campaign=valid',
      ],
      [
        '/landing',
        {},
        '?gclid=g&fbclid=f&msclkid=m&dclid=d&ttclid=t&li_fat_id=l&_bcn_gclid=bad&unknown=x&utm_campaign=' +
          'x'.repeat(201),
        '/landing?gclid=g&fbclid=f&msclkid=m&dclid=d&ttclid=t&li_fat_id=l',
      ],
      [
        '/landing',
        { utm_term: 'x'.repeat(200) },
        '?utm_source=%20&utm_medium=&_bcn_test=x',
        `/landing?utm_term=${'x'.repeat(200)}`,
      ],
      [
        '/landing',
        { utm_campaign: 'spring', utm_content: 'hero' },
        '?utm_campaign=newsletter',
        '/landing?utm_campaign=spring&utm_content=hero',
        'newsletter',
      ],
      [
        '/landing',
        { utm_campaign: 'spring' },
        '?utm_campaign=newsletter&utm_content=footer',
        '/landing?utm_campaign=spring&utm_content=footer',
        'newsletter',
      ],
      [
        '/landing',
        { utm_campaign: 'spring' },
        '?utm_campaign=spring',
        '/landing?utm_campaign=spring',
      ],
      [
        '/landing',
        {},
        '?utm_source=s&utm_medium=m&utm_campaign=c&utm_content=p&utm_term=t',
        '/landing?utm_source=s&utm_medium=m&utm_campaign=c&utm_content=p&utm_term=t',
      ],
    ];
    for (const [path, campaign, query, expected, requested] of cases) {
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
    }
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
    const isolated = await beacon.createShortLink({
      destination: `${base}/landing`,
      productId: product,
    });
    for (const value of ['one', 'two', ''])
      expect(
        (await open(isolated.code, value ? `?utm_campaign=${value}` : '')).headers.get('location'),
      ).toBe(`${base}/landing${value ? `?utm_campaign=${value}` : ''}`);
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
  } finally {
    server.stop(true);
    await beacon.shutdown();
    await sql`DELETE FROM beacon_events WHERE product_id = ${product}`;
    await sql`DELETE FROM beacon_short_links WHERE product_id = ${product}`;
    await closeDb(sql);
  }
});
