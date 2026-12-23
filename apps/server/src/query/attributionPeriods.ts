import type { Sql } from 'postgres';
import type { CommonQueryParams } from '../api/params';
import { type AttributionInterval, channelCaseExpr } from './attribution';
import { reportedPage } from './page';

export async function attributionPeriods(
  sql: Sql,
  common: CommonQueryParams,
  groupBy: string,
  interval: AttributionInterval,
  mapping: Record<string, string[]>,
) {
  const source = groupBy === 'channel' ? 'utm_source' : groupBy;
  const key =
    groupBy === 'channel'
      ? sql`CASE WHEN attribution->>${source} IS NOT NULL THEN ${channelCaseExpr(sql, mapping)} END`
      : sql`attribution->>${source}`;
  let scope = sql`timestamp >= ${common.after} AND timestamp < ${common.before}`;
  if (common.productId) scope = sql`${scope} AND product_id = ${common.productId}`;
  if (common.platform) scope = sql`${scope} AND platform = ${common.platform}`;
  if (common.userId) scope = sql`${scope} AND user_id = ${common.userId}`;
  const rows = await sql`
    WITH pages AS (
      SELECT date_trunc(${interval}, timestamp AT TIME ZONE 'UTC') AS period,
        COALESCE(user_id, visitor_token) AS identity, ${key} AS key
      FROM beacon_events WHERE ${scope} AND ${reportedPage(sql)} IS NOT NULL
    ), identified AS (SELECT * FROM pages WHERE identity IS NOT NULL),
    cohorts AS (
      SELECT period, identity, bool_or(key IS NOT NULL) AS tagged
      FROM identified GROUP BY period, identity
    ), groups AS (
      SELECT period, key, count(*)::int AS page_views,
        count(DISTINCT identity)::int AS visitors
      FROM identified WHERE key IS NOT NULL GROUP BY period, key
      UNION ALL
      SELECT p.period, NULL, count(*)::int, count(DISTINCT p.identity)::int
      FROM identified p JOIN cohorts c USING(period, identity)
      WHERE NOT c.tagged GROUP BY p.period
    ), ranked AS (
      SELECT *, row_number() OVER (
        PARTITION BY period, (key IS NULL) ORDER BY visitors DESC, key COLLATE "C"
      ) AS rank FROM groups
    ), periods AS (
      SELECT period, count(DISTINCT identity)::int AS visitors FROM identified GROUP BY period
    )
    SELECT (SELECT count(*)::int FROM pages WHERE identity IS NULL) AS excluded_page_events,
      COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'start', to_char(period, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'visitors', visitors, 'groups', (
          SELECT jsonb_agg(jsonb_build_object('key', r.key, 'page_views', r.page_views,
            'visitors', r.visitors) ORDER BY (r.key IS NULL), r.visitors DESC, r.key COLLATE "C")
          FROM ranked r WHERE r.period = p.period AND (r.key IS NULL OR r.rank <= 100)
        )) ORDER BY period) FROM periods p), '[]'::jsonb) AS periods`;
  const result = rows[0];
  if (!result) throw new Error('attribution periods query returned no result');
  return { periods: result.periods, excluded_page_events: result.excluded_page_events };
}
