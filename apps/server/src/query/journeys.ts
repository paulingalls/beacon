import type { Handler } from 'hono';
import type { Sql } from 'postgres';
import { errorResponse } from '../api/errors';
import { buildFilters, parseCommonParams, QueryParamError } from '../api/params';
import { reportedPage } from './page';

type Page = { page: string; timestamp: string };
type Journey = { product_id: string; pages: Page[] };

export function createJourneysHandler(sql: Sql): Handler {
  return async (c) => {
    try {
      const common = parseCommonParams(c);
      const visitor = c.req.query('visitor_token')?.trim() || undefined;
      const campaign = c.req.query('utm_campaign')?.trim() || undefined;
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
            jsonb_agg(jsonb_build_object('page', page, 'timestamp', to_char(timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) ORDER BY timestamp, event_id) AS pages,
            min(timestamp) AS started, (array_agg(event_id ORDER BY timestamp, event_id))[1] AS first_id
          FROM numbered
          GROUP BY product_id, identity, session
          HAVING (${common.userId ?? null}::text IS NULL OR bool_or(user_id = ${common.userId ?? null}))
            AND (${visitor ?? null}::text IS NULL OR bool_or(visitor_token = ${visitor ?? null}))
            AND (${campaign ?? null}::text IS NULL OR bool_or(campaign = ${campaign ?? null}))
        )
        SELECT (SELECT count(*)::int FROM valid WHERE identity IS NULL
          AND (${campaign ?? null}::text IS NULL OR campaign = ${campaign ?? null})
          AND ${!common.userId && !visitor}) AS excluded,
          COALESCE((SELECT jsonb_agg(jsonb_build_object('product_id', product_id, 'pages', pages)
            ORDER BY product_id, started, first_id) FROM sessions), '[]'::jsonb) AS journeys`;
      const result = rows[0];
      if (!result) throw new Error('journeys query returned no result');
      const journeys = result.journeys as Journey[];
      const paths = new Map<string, { pages: string[]; journeys: number }>();
      const entries = new Map<string, number>();
      const exits = new Map<string, number>();
      for (const journey of journeys) {
        const pages = journey.pages.map((p) => p.page);
        const key = JSON.stringify(pages);
        const path = paths.get(key) ?? { pages, journeys: 0 };
        path.journeys++;
        paths.set(key, path);
        const entry = pages[0] as string;
        const exit = pages[pages.length - 1] as string;
        entries.set(entry, (entries.get(entry) ?? 0) + 1);
        exits.set(exit, (exits.get(exit) ?? 0) + 1);
      }
      const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
      const counts = (values: Map<string, number>) =>
        [...values]
          .map(([page, journeys]) => ({ page, journeys }))
          .sort((a, b) => b.journeys - a.journeys || compare(a.page, b.page))
          .slice(0, 100);
      return c.json({
        paths: [...paths.values()]
          .sort(
            (a, b) =>
              b.journeys - a.journeys || compare(JSON.stringify(a.pages), JSON.stringify(b.pages)),
          )
          .slice(0, 100),
        entries: counts(entries),
        exits: counts(exits),
        total_journeys: journeys.length,
        excluded_page_events: result.excluded,
        filters: {
          ...buildFilters(common),
          ...(common.userId ? { user_id: common.userId } : {}),
          ...(visitor ? { visitor_token: visitor } : {}),
          ...(campaign ? { utm_campaign: campaign } : {}),
        },
        ...(common.userId || visitor ? { journeys } : {}),
      });
    } catch (err) {
      if (err instanceof QueryParamError)
        return errorResponse(c, 'INVALID_PARAMETER', err.message, err.parameter);
      console.warn(`[beacon] journeys query failed: ${String(err)}`);
      return errorResponse(c, 'INTERNAL_ERROR', 'failed to query journeys');
    }
  };
}
