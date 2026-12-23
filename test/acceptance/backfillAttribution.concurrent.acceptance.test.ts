import { describe, expect, test } from 'bun:test';
import { registerDbCoverageGuard, TEST_DB } from '../../apps/server/test/dbGuard';
import { withTestDb } from '../../apps/server/test/helpers';

registerDbCoverageGuard();
describe.skipIf(!TEST_DB)('backfill concurrent attribution guard', () => {
  const db = withTestDb(TEST_DB as string);
  test('a competing attribution writer wins after the scan', async () => {
    const sql = db();
    await sql`INSERT INTO beacon_events (product_id,event_type,properties) VALUES ('race','page_view','{"utm_campaign":"old"}')`;
    const lock = await sql.reserve();
    const [{ pid }] = await lock`SELECT pg_backend_pid() AS pid`;
    await lock`BEGIN`;
    await lock`UPDATE beacon_events SET attribution = '{"utm_campaign":"concurrent"}'`;
    const proc = Bun.spawn(['bun', '--no-env-file', 'run', 'backfill:attribution', '--apply'], {
      env: { ...process.env, DATABASE_URL: TEST_DB, DATABASE_CA_CERT: undefined },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    try {
      const deadline = Date.now() + 3000;
      while (
        !(await sql`SELECT 1 FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`)
          .length
      ) {
        if (Date.now() > deadline) throw new Error('backfill never reached competing update');
        await Bun.sleep(10);
      }
      await lock`COMMIT`;
      expect(await proc.exited).toBe(0);
      expect(await new Response(proc.stdout).text()).toBe('Applied\nTotal: 0\n');
      expect((await sql`SELECT attribution FROM beacon_events`)[0]?.attribution).toEqual({
        utm_campaign: 'concurrent',
      });
    } finally {
      await lock`ROLLBACK`;
      lock.release();
      proc.kill();
      await proc.exited;
    }
  });
});
