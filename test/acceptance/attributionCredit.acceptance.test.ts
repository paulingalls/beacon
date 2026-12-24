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
    const response = await fetch(
      `http://localhost:${server.port}${beacon.basePath}/attribution?product_id=${product}&after=2026-12-01&before=2027-01-01&group_by=utm_campaign`,
      { headers: { Authorization: 'Bearer query' } },
    );
    expect(response.status).toBe(200);
    const body = await response.json();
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
  } finally {
    server.stop(true);
    await beacon.shutdown();
    await sql`DELETE FROM beacon_events WHERE product_id = ${product}`;
    await closeDb(sql);
  }
});
