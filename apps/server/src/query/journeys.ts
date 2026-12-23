import type { Handler } from 'hono';
import type { Sql } from 'postgres';
import { errorResponse } from '../api/errors';
import { buildFilters, parseCommonParams, QueryParamError } from '../api/params';
import { reportedPage } from './page';

function topPages(sql: Sql, position: 'entry' | 'exit') {
  return sql`(
    SELECT COALESCE(jsonb_agg(jsonb_build_object('page', page, 'journeys', n)
      ORDER BY n DESC, page COLLATE "C"), '[]'::jsonb)
    FROM (SELECT ${sql(position)} AS page, count(*)::int AS n FROM sessions
      GROUP BY 1 ORDER BY n DESC, ${sql(position)} COLLATE "C" LIMIT 100) AS ranked)`;
}

export function createJourneysHandler(sql: Sql): Handler {
  return async (c) => {
    try {
      const common = parseCommonParams(c);
      const visitor = c.req.query('visitor_token')?.trim() || undefined;
      const rawCampaign = c.req.query('utm_campaign');
      const campaign = rawCampaign?.trim() ? rawCampaign : undefined;
      const byVisitor = Boolean(common.userId || visitor);
      // Every visitor's trail would grow with traffic, so it is built only for one visitor.
      const detail = byVisitor
        ? sql`, jsonb_agg(jsonb_build_object('page', page, 'timestamp',
            to_char(timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
            ORDER BY timestamp, event_id) AS trail,
            min(timestamp) AS started,
            (array_agg(event_id ORDER BY timestamp, event_id))[1] AS first_id`
        : sql``;
      const trails = byVisitor
        ? sql`, COALESCE((SELECT jsonb_agg(jsonb_build_object('product_id', product_id, 'pages', trail)
            ORDER BY product_id, started, first_id) FROM sessions), '[]'::jsonb) AS journeys`
        : sql``;
      let scope = sql`WHERE timestamp >= ${common.after} AND timestamp < ${common.before}`;
      if (common.productId) scope = sql`${scope} AND product_id = ${common.productId}`;
      if (common.platform) scope = sql`${scope} AND platform = ${common.platform}`;
      const rows = await sql`
        WITH pages AS (
          SELECT product_id, event_id, timestamp, user_id, visitor_token,
            COALESCE(user_id, visitor_token) AS identity,
            ${reportedPage(sql)} AS page, attribution->>'utm_campaign' AS campaign
          FROM beacon_events ${scope}
        ), valid AS (SELECT * FROM pages WHERE page IS NOT NULL),
        previous AS (
          SELECT *, lag(timestamp) OVER (
            PARTITION BY product_id, identity ORDER BY timestamp, event_id
          ) AS previous_time FROM valid WHERE identity IS NOT NULL
        ), numbered AS (
          SELECT *, sum(CASE WHEN previous_time IS NULL OR timestamp - previous_time > interval '30 minutes'
            THEN 1 ELSE 0 END) OVER (
              PARTITION BY product_id, identity ORDER BY timestamp, event_id
            ) AS session FROM previous
        ), sessions AS (
          SELECT product_id, identity, session,
            array_agg(page ORDER BY timestamp, event_id) AS pages,
            (array_agg(page ORDER BY timestamp, event_id))[1] AS entry,
            (array_agg(page ORDER BY timestamp DESC, event_id DESC))[1] AS exit
            ${detail}
          FROM numbered
          GROUP BY product_id, identity, session
          HAVING (${common.userId ?? null}::text IS NULL OR bool_or(user_id = ${common.userId ?? null}))
            AND (${visitor ?? null}::text IS NULL OR bool_or(visitor_token = ${visitor ?? null}))
            AND (${campaign ?? null}::text IS NULL OR bool_or(campaign = ${campaign ?? null}))
        )
        SELECT (SELECT count(*)::int FROM valid WHERE identity IS NULL
          AND (${campaign ?? null}::text IS NULL OR campaign = ${campaign ?? null})
          AND ${!byVisitor}) AS excluded,
          (SELECT count(*)::int FROM sessions) AS total,
          (SELECT COALESCE(jsonb_agg(jsonb_build_object('pages', pages, 'journeys', n)
            ORDER BY n DESC, pages COLLATE "C"), '[]'::jsonb)
            FROM (SELECT pages, count(*)::int AS n FROM sessions
              GROUP BY pages ORDER BY n DESC, pages COLLATE "C" LIMIT 100) AS ranked) AS paths,
          ${topPages(sql, 'entry')} AS entries,
          ${topPages(sql, 'exit')} AS exits
          ${trails}`;
      const result = rows[0];
      if (!result) throw new Error('journeys query returned no result');
      return c.json({
        paths: result.paths,
        entries: result.entries,
        exits: result.exits,
        total_journeys: result.total,
        excluded_page_events: result.excluded,
        filters: {
          ...buildFilters(common),
          ...(common.userId ? { user_id: common.userId } : {}),
          ...(visitor ? { visitor_token: visitor } : {}),
          ...(campaign ? { utm_campaign: campaign } : {}),
        },
        ...(byVisitor ? { journeys: result.journeys } : {}),
      });
    } catch (err) {
      if (err instanceof QueryParamError)
        return errorResponse(c, 'INVALID_PARAMETER', err.message, err.parameter);
      console.warn(`[beacon] journeys query failed: ${String(err)}`);
      return errorResponse(c, 'INTERNAL_ERROR', 'failed to query journeys');
    }
  };
}
