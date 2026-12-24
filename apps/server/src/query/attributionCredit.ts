import type { PendingQuery, Row, Sql } from 'postgres';
import type { CommonQueryParams } from '../api/params';

export function attributionCredit(
  sql: Sql,
  common: CommonQueryParams,
  utmKey: string,
  key: PendingQuery<Row[]>,
  conversionEvent: string,
  campaign?: string,
) {
  let scope = sql`TRUE`;
  if (common.productId) scope = sql`${scope} AND product_id = ${common.productId}`;
  if (common.userId) scope = sql`${scope} AND person = ${`u:${common.userId}`}`;
  const platform = common.platform ? sql`platform = ${common.platform}` : sql`TRUE`;
  // Views carry the device's clock, server events the server's. Nothing happens after it is
  // received, so receipt caps a fast clock; the allowance covers batches delivered out of order.
  return sql`
    links AS (
      SELECT DISTINCT ON (visitor_token) visitor_token, user_id
      FROM beacon_events WHERE visitor_token IS NOT NULL AND user_id IS NOT NULL
      ORDER BY visitor_token, timestamp, event_id
    ), resolved AS (
      SELECT e.*, CASE WHEN e.user_id IS NOT NULL THEN 'u:' || e.user_id
        WHEN l.user_id IS NOT NULL THEN 'u:' || l.user_id
        WHEN e.visitor_token IS NOT NULL THEN 't:' || e.visitor_token END AS person
      FROM beacon_events e LEFT JOIN links l USING (visitor_token)
    ), events AS (
      SELECT *, LEAST(timestamp, received_at) AS occurred_at,
        CASE WHEN attribution->>${utmKey} IS NOT NULL THEN ${key} END AS key,
        ${campaign === undefined ? sql`CASE WHEN attribution->>${utmKey} IS NOT NULL THEN ${key} END` : sql`attribution->>'utm_campaign'`} AS credit_key
      FROM resolved WHERE ${scope}
    ), first_conversions AS (
      SELECT DISTINCT ON (person) person, timestamp AS converted_at,
        occurred_at + interval '2 minutes' AS credit_until
      FROM events WHERE event_type = ${conversionEvent} AND person IS NOT NULL
      ORDER BY person, timestamp, event_id
    ), converters AS (
      SELECT * FROM first_conversions
      WHERE converted_at >= ${common.after} AND converted_at < ${common.before}
    ), touches AS (
      SELECT e.person, e.key, e.credit_key, e.platform, e.occurred_at, e.timestamp, e.event_id, c.converted_at,
        row_number() OVER (PARTITION BY e.person 
          ORDER BY e.occurred_at, e.timestamp, e.event_id) AS ordinal
      FROM events e JOIN converters c ON e.person = c.person
      WHERE e.credit_key IS NOT NULL AND e.occurred_at <= c.credit_until
    ), first_touches AS (
      SELECT * FROM touches WHERE ordinal = 1
    ), credits AS (
      SELECT person, key, converted_at, 1 AS conversions, 0 AS later_conversions
      FROM first_touches WHERE ${platform} AND ${campaign === undefined ? sql`TRUE` : sql`credit_key = ${campaign}`}
      UNION ALL
      (SELECT DISTINCT ON (t.person, t.credit_key) t.person, t.key, t.converted_at, 0, 1
      FROM touches t JOIN first_touches f USING (person)
      WHERE t.credit_key <> f.credit_key AND ${campaign === undefined ? sql`TRUE` : sql`t.credit_key = ${campaign}`} AND ${common.platform ? sql`t.platform = ${common.platform}` : sql`TRUE`}
      ORDER BY t.person, t.credit_key, t.occurred_at, t.timestamp, t.event_id)
    ), unattributed AS (
      SELECT c.* FROM converters c WHERE NOT EXISTS (
        SELECT 1 FROM first_touches f WHERE f.person = c.person
      )
    ), activity AS (
      SELECT * FROM events WHERE timestamp >= ${common.after} AND timestamp < ${common.before}
      AND ${platform} AND ${campaign === undefined ? sql`TRUE` : sql`credit_key = ${campaign}`}
    )`;
}
