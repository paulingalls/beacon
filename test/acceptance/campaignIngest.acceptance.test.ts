import { expect, test } from 'bun:test';
import { Hono } from 'hono';
import { createBeacon } from '../../apps/server/src/createBeacon';
import { closeDb, createDb } from '../../apps/server/src/storage/db';
import { runMigrations } from '../../apps/server/src/storage/migrate';
import { registerDbCoverageGuard, TEST_DB } from '../../apps/server/test/dbGuard';

registerDbCoverageGuard();
const window = 'after=2020-01-01&before=2030-01-01';

for (const capture of [true, false]) {
  test.skipIf(!TEST_DB)(`campaign ingest and identification, capture=${capture}`, async () => {
    const sql = createDb({ connectionString: TEST_DB as string });
    await runMigrations(sql);
    const product = `campaign-${capture}`;
    await sql`DELETE FROM beacon_events WHERE product_id = ${product}`;
    const beacon = createBeacon({
      productId: product,
      postgres: { connectionString: TEST_DB as string },
      queryToken: 'query',
      trustedIngestToken: 'trusted',
      flushInterval: 60000,
    });
    const app = new Hono();
    if (capture) app.use('*', beacon.middleware());
    app.route(beacon.basePath, beacon.router());
    const server = Bun.serve({ port: 0, fetch: app.fetch });
    const url = `http://localhost:${server.port}${beacon.basePath}`;
    const post = (path: string, body: unknown, trusted = true) =>
      fetch(`${url}/${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(trusted ? { Authorization: 'Bearer trusted' } : {}),
        },
        body: JSON.stringify(body),
      });
    const read = async (path: string) => {
      const response = await fetch(`${url}/${path}&product_id=${product}`, {
        headers: { Authorization: 'Bearer query' },
      });
      expect(response.status).toBe(200);
      return response.json();
    };
    try {
      for (const trusted of [false, true]) {
        const cases = [
          {
            utm_source: ' padded ',
            utm_medium: 'email',
            utm_campaign: 'matrix',
            utm_content: 'content',
            utm_term: 'term',
            gclid: 'ignored',
            extra: 42,
          },
          {},
          ...[null, 3, {}, '', '   ', 'x'.repeat(201), 'x'.repeat(200)].map((value) => ({
            utm_source: value,
            utm_campaign: 'matrix',
          })),
        ];
        const events = ['page_view', 'screen_view', 'custom'].flatMap((event_type) =>
          cases.map((properties, i) => ({
            event_type,
            properties: { ...properties, marker: `${trusted}-${event_type}-${i}` },
            timestamp: '2026-01-01T00:00:00Z',
          })),
        );
        expect((await post('events', { events }, trusted)).status).toBe(202);
        await beacon.flush();
        const stored = (await read(`events?${window}&limit=100`)).events;
        for (const event of events) {
          const actual = stored.find(
            (row: { properties: { marker?: string } }) =>
              row.properties.marker === event.properties.marker,
          );
          expect(actual.properties).toEqual(event.properties);
          const expected =
            event.event_type === 'custom'
              ? {}
              : Object.fromEntries(
                  Object.entries(event.properties).filter(
                    ([key, value]) =>
                      key.startsWith('utm_') &&
                      typeof value === 'string' &&
                      value.trim() &&
                      value.length <= 200,
                  ),
                );
          expect(actual.attribution).toEqual(expected);
        }
      }
      const view = (user_id?: string, visitor_token?: string, campaign = 'actors') => ({
        event_type: 'page_view',
        user_id,
        visitor_token,
        properties: { utm_campaign: campaign },
        timestamp: '2026-01-01T00:00:00Z',
      });
      expect(
        (
          await post('events', {
            events: [view('one', 'a'), view('one', 'b'), view(undefined, 'two')],
          })
        ).status,
      ).toBe(202);
      if (!capture)
        expect(
          (await post('events', { events: [view(), view(undefined, undefined, 'unidentified')] }))
            .status,
        ).toBe(202);
      expect(
        (
          await post(
            'events',
            { visitor_token: 'link-me', events: [view(undefined, undefined, 'conversion')] },
            false,
          )
        ).status,
      ).toBe(202);
      expect(
        (await post('identify', { visitor_token: 'link-me', user_id: 'converted' })).status,
      ).toBe(204);
      expect(
        (
          await post('events', {
            events: [
              { event_type: 'signup', user_id: 'converted', timestamp: '2026-01-02T00:00:00Z' },
            ],
          })
        ).status,
      ).toBe(202);
      await beacon.flush();
      const { groups } = await read(`attribution?${window}&group_by=utm_campaign`);
      expect(groups.find((row: { key: string }) => row.key === 'actors')).toEqual({
        key: 'actors',
        clicks: capture ? 3 : 4,
        visitors: 2,
        conversions: 0,
        later_conversions: 0,
        conversion_rate: 0,
      });
      if (!capture)
        expect(groups.find((row: { key: string }) => row.key === 'unidentified').visitors).toBe(0);
      expect(groups.find((row: { key: string }) => row.key === 'conversion')).toEqual({
        key: 'conversion',
        clicks: 1,
        visitors: 1,
        conversions: 1,
        later_conversions: 0,
        conversion_rate: 1,
      });
      const trail = (await read(`events?${window}&user_id=converted`)).events;
      expect(
        trail.find((row: { event_type: string }) => row.event_type === 'page_view').attribution,
      ).toEqual({ utm_campaign: 'conversion' });
    } finally {
      server.stop(true);
      await beacon.shutdown();
      await sql`DELETE FROM beacon_events WHERE product_id = ${product}`;
      await closeDb(sql);
    }
  });
}
