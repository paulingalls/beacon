import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { createBeacon } from '../../apps/server/src/createBeacon';
import { ATTRIBUTION_BATCH_SIZE } from '../../apps/server/src/storage/backfillAttribution';
import { registerDbCoverageGuard, TEST_DB } from '../../apps/server/test/dbGuard';
import { withTestDb } from '../../apps/server/test/helpers';

registerDbCoverageGuard();
const start = (apply = false) =>
  Bun.spawn(
    ['bun', '--no-env-file', 'run', 'backfill:attribution', ...(apply ? ['--apply'] : [])],
    {
      env: { ...process.env, DATABASE_URL: TEST_DB, DATABASE_CA_CERT: undefined },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
const result = async (proc: ReturnType<typeof start>) => ({
  code: await proc.exited,
  out: await new Response(proc.stdout).text(),
  err: await new Response(proc.stderr).text(),
});

describe.skipIf(!TEST_DB)('campaign backfill operator command', () => {
  const db = withTestDb(TEST_DB as string);
  test('preview, ingest parity, identify conversion and idempotence', async () => {
    const sql = db();
    const cases = [
      {
        utm_source: ' padded ',
        utm_medium: 'email',
        utm_campaign: 'old',
        utm_content: 'content',
        utm_term: 'term',
        utm_unknown: 'ignored',
      },
      ...[null, 3, {}, '', '   ', 'x'.repeat(201), 'x'.repeat(200)].map((utm_source) => ({
        utm_source,
      })),
      { utm_campaign: 'mixed', utm_medium: 3 },
    ];
    const events = ['page_view', 'screen_view', 'custom'].flatMap((event_type) =>
      cases.map((properties, marker) => ({
        event_type,
        properties: { ...properties, marker: `${event_type}-${marker}` },
      })),
    );
    for (const event of events)
      await sql`INSERT INTO beacon_events (product_id,event_type,properties) VALUES ('old',${event.event_type},${sql.json(event.properties)})`;
    await sql`INSERT INTO beacon_events (product_id,event_type,properties,attribution) VALUES ('kept','page_view','{"utm_campaign":"old"}','{"other":"keep"}')`;
    await sql`INSERT INTO beacon_events (product_id,event_type,properties,visitor_token,timestamp) VALUES ('twins','page_view','{"utm_campaign":"conversion"}','link-me','2026-01-01')`;
    const beacon = createBeacon({
      productId: 'twins',
      postgres: { connectionString: TEST_DB as string },
      queryToken: 'query',
      trustedIngestToken: 'trusted',
      flushInterval: 60000,
    });
    const app = new Hono();
    app.use('*', beacon.middleware());
    app.route(beacon.basePath, beacon.router());
    const server = Bun.serve({ port: 0, fetch: app.fetch });
    const url = `http://localhost:${server.port}${beacon.basePath}`;
    const post = (path: string, body: unknown) =>
      fetch(`${url}/${path}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer trusted', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    const report = async () =>
      (
        await fetch(
          `${url}/attribution?product_id=twins&after=2020-01-01&before=2030-01-01&group_by=utm_campaign`,
          { headers: { Authorization: 'Bearer query' } },
        )
      ).json();
    try {
      expect((await post('events', { events })).status).toBe(202);
      expect(
        (await post('identify', { visitor_token: 'link-me', user_id: 'converted' })).status,
      ).toBe(204);
      expect(
        (
          await post('events', {
            events: [{ event_type: 'signup', user_id: 'converted', timestamp: '2026-01-02' }],
          })
        ).status,
      ).toBe(202);
      await beacon.flush();
      expect((await report()).groups.some((r: { key: string }) => r.key === 'conversion')).toBe(
        false,
      );
      const snapshot = await sql`SELECT * FROM beacon_events ORDER BY event_id`;
      const preview = await result(start());
      expect(preview.code).toBe(0);
      expect(preview.out).toBe('Preview\nold: 6\ntwins: 1\nTotal: 7\n');
      expect(await sql`SELECT * FROM beacon_events ORDER BY event_id`).toEqual(snapshot);
      const applied = await result(start(true));
      expect(applied.code).toBe(0);
      expect(applied.out).toBe('Applied\nold: 6\ntwins: 1\nTotal: 7\n');
      const stored = await sql`SELECT * FROM beacon_events ORDER BY event_id`;
      for (const row of snapshot) {
        const updated = stored.find((r) => r.event_id === row.event_id);
        expect({ ...updated, attribution: row.attribution }).toEqual(row);
        if (row.product_id === 'old')
          expect(updated?.attribution).toEqual(
            stored.find(
              (r) => r.product_id === 'twins' && r.properties.marker === row.properties.marker,
            )?.attribution,
          );
        if (row.product_id === 'kept') expect(updated).toEqual(row);
      }
      expect(
        (await report()).groups.find((r: { key: string }) => r.key === 'conversion').conversions,
      ).toBe(1);
      expect((await result(start(true))).out).toBe('Applied\nTotal: 0\n');
      expect((await result(start())).out).toBe('Preview\nTotal: 0\n');
    } finally {
      server.stop(true);
      await beacon.shutdown();
    }
  });
  for (const failure of [false, true])
    test(`committed batches survive ${failure ? 'database failure' : 'a paused later batch'}`, async () => {
      const sql = db();
      const size = ATTRIBUTION_BATCH_SIZE;
      const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
      await sql`INSERT INTO beacon_events (event_id,product_id,event_type,properties)
      SELECT ('00000000-0000-0000-0000-' || lpad(n::text,12,'0'))::uuid, 'batch', 'page_view',
      CASE WHEN n % 3 = 0 THEN '{"utm_source":3}'::jsonb ELSE '{"utm_campaign":"batch"}'::jsonb END
      FROM generate_series(1, ${size * 2 + 1}) n`;
      await sql.unsafe(`CREATE FUNCTION pause_backfill() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.event_id = '${id(size + 2)}'::uuid THEN
        ${failure ? "RAISE EXCEPTION 'injected batch failure';" : 'PERFORM pg_advisory_xact_lock(729001);'}
      END IF; RETURN NEW; END $$`);
      await sql`CREATE TRIGGER pause_backfill BEFORE UPDATE ON beacon_events FOR EACH ROW EXECUTE FUNCTION pause_backfill()`;
      const lock = await sql.reserve();
      let proc: ReturnType<typeof start> | undefined;
      try {
        if (!failure) await lock`SELECT pg_advisory_lock(729001)`;
        proc = start(true);
        if (!failure) {
          const deadline = Date.now() + 5000;
          while (
            !(
              await sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = 729001 AND NOT granted`
            ).length
          ) {
            if (Date.now() > deadline) throw new Error('later batch never reached pause');
            await Bun.sleep(10);
          }
          expect(
            Number(
              (await sql`SELECT count(*) FROM beacon_events WHERE attribution <> '{}'`)[0]?.count,
            ),
          ).toBe(size - Math.floor(size / 3));
          const beacon = createBeacon({
            productId: 'live',
            postgres: { connectionString: TEST_DB as string },
            trustedIngestToken: 'trusted',
          });
          const app = new Hono();
          app.use('*', beacon.middleware());
          app.route(beacon.basePath, beacon.router());
          const server = Bun.serve({ port: 0, fetch: app.fetch });
          try {
            expect(
              (
                await fetch(`http://localhost:${server.port}${beacon.basePath}/events`, {
                  method: 'POST',
                  headers: { Authorization: 'Bearer trusted', 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    events: [{ event_type: 'page_view', properties: { utm_campaign: 'live' } }],
                  }),
                  signal: AbortSignal.timeout(2000),
                })
              ).status,
            ).toBe(202);
            await Promise.race([
              beacon.flush(),
              Bun.sleep(2000).then(() => {
                throw new Error('live flush blocked');
              }),
            ]);
            expect(
              (
                await sql`SELECT 1 FROM beacon_events WHERE product_id = 'live' AND event_type = 'page_view'`
              ).length,
            ).toBe(1);
          } finally {
            server.stop(true);
            await beacon.shutdown();
          }
          await lock`SELECT pg_advisory_unlock(729001)`;
        }
        const completed = await result(proc);
        expect(completed.code).toBe(failure ? 1 : 0);
        const total = size * 2 + 1 - Math.floor((size * 2 + 1) / 3);
        const committed = size - Math.floor(size / 3);
        expect(
          Number(
            (
              await sql`SELECT count(*) FROM beacon_events WHERE product_id = 'batch' AND attribution <> '{}'`
            )[0]?.count,
          ),
        ).toBe(failure ? committed : total);
        await sql`DROP TRIGGER pause_backfill ON beacon_events`;
        if (failure) {
          expect(completed.err).toContain('injected batch failure');
          const resumed = await result(start(true));
          expect(resumed.code).toBe(0);
          expect(resumed.out).toBe(
            `Applied\nbatch: ${total - committed}\nTotal: ${total - committed}\n`,
          );
        } else expect(completed.out).toBe(`Applied\nbatch: ${total}\nTotal: ${total}\n`);
        expect((await result(start(true))).out).toBe('Applied\nTotal: 0\n');
      } finally {
        await lock`SELECT pg_advisory_unlock_all()`;
        lock.release();
        if (proc) {
          proc.kill();
          await proc.exited;
        }
        await sql`DROP TRIGGER IF EXISTS pause_backfill ON beacon_events`;
        await sql`DROP FUNCTION pause_backfill()`;
      }
    }, 15000);
});
