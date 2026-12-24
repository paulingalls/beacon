import type { PendingQuery, Row, Sql } from 'postgres';
import type { CommonQueryParams } from '../api/params';
import type { AttributionInterval } from './attribution';
import { attributionPerson } from './attributionCredit';
import { reportedPage } from './page';

export async function attributionPeriods(
  sql: Sql,
  common: CommonQueryParams,
  utmKey: string,
  groupKeyExpr: PendingQuery<Row[]>,
  interval: AttributionInterval,
) {
  const key = sql`CASE WHEN attribution->>${utmKey} IS NOT NULL THEN ${groupKeyExpr} END`;
  let scope = sql`timestamp >= ${common.after} AND timestamp < ${common.before}`;
  if (common.productId) scope = sql`${scope} AND product_id = ${common.productId}`;
  if (common.platform) scope = sql`${scope} AND platform = ${common.platform}`;
  if (common.userId) scope = sql`${scope} AND user_id = ${common.userId}`;
  const rows = await sql`
    WITH pages AS (
      SELECT date_trunc(${interval}, timestamp AT TIME ZONE 'UTC') AS period,
        ${attributionPerson(sql)} AS identity, ${key} AS key
      FROM beacon_events WHERE ${scope} AND ${reportedPage(sql)} IS NOT NULL
    ), identified AS (
      SELECT *, bool_or(key IS NOT NULL) OVER (PARTITION BY period, identity) AS tagged
      FROM pages WHERE identity IS NOT NULL
    ), groups AS (
      SELECT period, key, count(*)::int AS page_views, count(DISTINCT identity)::int AS visitors
      FROM identified WHERE key IS NOT NULL OR NOT tagged GROUP BY period, key
    ), ranked AS (
      SELECT *, row_number() OVER (
        PARTITION BY period, (key IS NULL) ORDER BY visitors DESC, key COLLATE "C"
      ) AS rank FROM groups
    ), listed AS (
      SELECT period, jsonb_agg(jsonb_build_object('key', key, 'page_views', page_views,
        'visitors', visitors) ORDER BY (key IS NULL), visitors DESC, key COLLATE "C") AS groups
      FROM ranked WHERE key IS NULL OR rank <= 100 GROUP BY period
    ), totals AS (
      SELECT period, count(DISTINCT identity)::int AS visitors FROM identified GROUP BY period
    )
    SELECT (SELECT count(*)::int FROM pages WHERE identity IS NULL) AS excluded_page_events,
      COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'start', to_char(period, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'visitors', visitors, 'groups', groups) ORDER BY period)
        FROM totals JOIN listed USING (period)), '[]'::jsonb) AS periods`;
  const result = rows[0];
  if (!result) throw new Error('attribution periods query returned no result');
  return { periods: result.periods, excluded_page_events: result.excluded_page_events };
}
