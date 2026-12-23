import type { Sql } from 'postgres';
import { CAMPAIGN_EVENT_TYPES, campaignAttribution } from '../api/campaign';
import { closeDb, createDb } from './db';

export const ATTRIBUTION_BATCH_SIZE = 500;
type Candidate = {
  event_id: string;
  product_id: string;
  event_type: string;
  properties: Record<string, unknown>;
};

async function backfill(sql: Sql, apply: boolean): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  let cursor = '00000000-0000-0000-0000-000000000000';
  let first = true;
  for (;;) {
    const rows = await sql<Candidate[]>`
      SELECT event_id, product_id, event_type, properties FROM beacon_events
      WHERE (${first} OR event_id > ${cursor}::uuid)
        AND attribution = '{}'::jsonb AND event_type IN ${sql(CAMPAIGN_EVENT_TYPES)}
      ORDER BY event_id LIMIT ${ATTRIBUTION_BATCH_SIZE}`;
    const last = rows.at(-1);
    if (!last) return counts;
    const eligible = rows.flatMap((row) => {
      const attribution = campaignAttribution(row.event_type, row.properties);
      return Object.keys(attribution).length
        ? [{ event_id: row.event_id, product_id: row.product_id, attribution }]
        : [];
    });
    // Each UPDATE commits independently so erasure and ingestion can proceed between batches.
    const changed =
      apply && eligible.length
        ? await sql<{ product_id: string }[]>`
          UPDATE beacon_events AS event SET attribution = candidate.attribution
          FROM jsonb_to_recordset(${sql.json(eligible)}) AS candidate(event_id uuid, attribution jsonb)
          WHERE event.event_id = candidate.event_id AND event.attribution = '{}'::jsonb
          RETURNING event.product_id`
        : apply
          ? []
          : eligible;
    for (const row of changed) counts.set(row.product_id, (counts.get(row.product_id) ?? 0) + 1);
    cursor = last.event_id;
    first = false;
  }
}

if (import.meta.main) {
  let sql: Sql | undefined;
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  try {
    if (args.length > 1 || args.some((arg) => arg !== '--apply'))
      throw new Error('Usage: backfill:attribution [--apply]');
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error('DATABASE_URL is required');
    sql = createDb({ connectionString, caCertPath: process.env.DATABASE_CA_CERT });
    const counts = await backfill(sql, apply);
    console.log(apply ? 'Applied' : 'Preview');
    for (const [product, count] of [...counts].sort(([a], [b]) => a.localeCompare(b)))
      console.log(`${product}: ${count}`);
    console.log(`Total: ${[...counts.values()].reduce((sum, count) => sum + count, 0)}`);
  } catch (error) {
    console.error(
      apply
        ? `Backfill failed; earlier batches may be committed. Rerun to complete: ${String(error)}`
        : `Backfill preview failed; nothing was changed: ${String(error)}`,
    );
    process.exitCode = 1;
  } finally {
    if (sql) await closeDb(sql);
  }
}
