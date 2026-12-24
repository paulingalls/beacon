import type { PendingQuery, Row, Sql } from 'postgres';
import type { CommonQueryParams } from '../api/params';
import type { AttributionInterval } from './attribution';
import { attributionCredit } from './attributionCredit';
import { reportedPage } from './page';

export async function attributionPeriods(
  sql: Sql,
  common: CommonQueryParams,
  utmKey: string,
  groupKeyExpr: PendingQuery<Row[]>,
  interval: AttributionInterval,
  conversionEvent: string,
  campaign?: string,
) {
  const relations = attributionCredit(sql, common, utmKey, groupKeyExpr, conversionEvent, campaign);
  const rows = await sql`
    WITH ${relations}, pages AS (
      SELECT date_trunc(${interval}, timestamp AT TIME ZONE 'UTC') AS period,
        person AS identity, key
      FROM activity WHERE ${reportedPage(sql)} IS NOT NULL
    ), identified AS (
      SELECT *, bool_or(key IS NOT NULL) OVER (PARTITION BY period, identity) AS tagged
      FROM pages WHERE identity IS NOT NULL
    ), groups AS (
      SELECT period, key, count(*)::int AS page_views, count(DISTINCT identity)::int AS visitors
      FROM identified WHERE ${campaign !== undefined} OR key IS NOT NULL OR NOT tagged GROUP BY period, key
    ), credit_groups AS (
      SELECT date_trunc(${interval}, converted_at AT TIME ZONE 'UTC') AS period,
        key, sum(conversions)::int AS conversions, sum(later_conversions)::int AS later_conversions
      FROM credits GROUP BY period, key
    ), merged AS (
      SELECT COALESCE(g.period, c.period) AS period, COALESCE(g.key, c.key) AS key,
        COALESCE(g.page_views, 0) AS page_views, COALESCE(g.visitors, 0) AS visitors,
        COALESCE(c.conversions, 0) AS conversions, COALESCE(c.later_conversions, 0) AS later_conversions
      FROM groups g FULL JOIN credit_groups c ON g.period = c.period AND g.key IS NOT DISTINCT FROM c.key
    ), ranked AS (
      SELECT *, row_number() OVER (
        PARTITION BY period, (key IS NULL) ORDER BY visitors DESC, key COLLATE "C"
      ) AS rank FROM merged
    ), listed AS (
      SELECT period, jsonb_agg(jsonb_build_object('key', key, 'page_views', page_views,
        'visitors', visitors, 'conversions', conversions, 'later_conversions', later_conversions) ORDER BY (key IS NULL), visitors DESC, key COLLATE "C") AS groups
      FROM ranked WHERE key IS NULL OR rank <= 100 OR conversions > 0 OR later_conversions > 0 GROUP BY period
    ), totals AS (
      SELECT period, count(DISTINCT identity)::int AS visitors FROM identified GROUP BY period
    ), unassigned AS (
      SELECT date_trunc(${interval}, converted_at AT TIME ZONE 'UTC') AS period,
        count(*)::int AS unattributed_conversions FROM unattributed WHERE ${campaign === undefined} GROUP BY period
    ), periods AS (
      SELECT period FROM totals UNION SELECT period FROM listed UNION SELECT period FROM unassigned
    )
    SELECT (SELECT count(*)::int FROM pages WHERE identity IS NULL) AS excluded_page_events,
      COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'start', to_char(period, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'visitors', COALESCE(visitors, 0), 'groups', COALESCE(groups, '[]'::jsonb),
        'unattributed_conversions', COALESCE(unattributed_conversions, 0)) - ${campaign === undefined ? [] : ['unattributed_conversions']}::text[] ORDER BY period)
        FROM periods LEFT JOIN totals USING (period) LEFT JOIN listed USING (period)
        LEFT JOIN unassigned USING (period)), '[]'::jsonb) AS periods`;
  const result = rows[0];
  if (!result) throw new Error('attribution periods query returned no result');
  return { periods: result.periods, excluded_page_events: result.excluded_page_events };
}
