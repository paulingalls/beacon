import type { Context, Handler } from 'hono';
import type { Sql } from 'postgres';
import { errorResponse } from '../api/errors';
import {
  buildFilters,
  type CommonQueryParams,
  parseCommonParams,
  QueryParamError,
} from '../api/params';
import { attributionCredit } from './attributionCredit';
import { attributionPeriods } from './attributionPeriods';

export const ATTRIBUTION_INTERVALS = ['day', 'week', 'month'] as const;
export type AttributionInterval = (typeof ATTRIBUTION_INTERVALS)[number];

const DEFAULT_GROUP_BY = 'utm_source';
const DEFAULT_CONVERSION_EVENT = 'signup';

/** The UTM dimensions a request may group by directly (REQUIREMENTS.md §5.4). */
export const UTM_KEYS = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_content',
  'utm_term',
] as const;
/** All allowed group_by values: the UTM keys plus the derived `channel`. */
const GROUP_BY_VALUES = [...UTM_KEYS, 'channel'] as const;
type GroupBy = (typeof GROUP_BY_VALUES)[number];

/** The utm_source key that `channel` is derived from (REQUIREMENTS.md §5.4). */
const CHANNEL_SOURCE_KEY = 'utm_source';

export interface AttributionHandlerOptions {
  /**
   * Channel category → member sources (REQUIREMENTS.md §5.4 / §10), e.g.
   * `{ paid: ['google', 'bing'], social: ['twitter'] }`. The handler INVERTS
   * this into a source→category CASE for `group_by=channel`; any source not
   * listed (and every source when this is absent) falls into `other`.
   */
  channelMapping?: Record<string, string[]>;
}

/**
 * Parse the `group_by` param: default `utm_source`, blank treated as absent
 * (story-001 convention). Throws QueryParamError (→ 400) on an out-of-set value.
 */
export function parseGroupBy(raw: string | undefined): GroupBy {
  if (raw === undefined || raw.trim() === '') return DEFAULT_GROUP_BY;
  const value = raw.trim();
  if (!(GROUP_BY_VALUES as readonly string[]).includes(value)) {
    throw new QueryParamError(
      'group_by',
      `'group_by' must be one of: ${GROUP_BY_VALUES.join(', ')}`,
    );
  }
  return value as GroupBy;
}

/** Parse the `conversion_event` param: default `signup`, blank treated as absent. */
export function parseConversionEvent(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === '') return DEFAULT_CONVERSION_EVENT;
  return raw.trim();
}

/**
 * Build the GET /attribution handler (REQUIREMENTS.md §5.4). Param errors (bad
 * common param or out-of-set group_by) become a §5.5 400 before any DB call; a
 * query failure becomes a §5.5 500 — neither crashes the host.
 */
export function createAttributionHandler(sql: Sql, opts: AttributionHandlerOptions = {}): Handler {
  const channelMapping = opts.channelMapping ?? {};

  return async (c: Context) => {
    let common: CommonQueryParams;
    let groupBy: GroupBy;
    let conversionEvent: string;
    let interval: AttributionInterval | undefined;
    try {
      common = parseCommonParams(c);
      const rawInterval = c.req.query('interval')?.trim();
      if (rawInterval) {
        if (!(ATTRIBUTION_INTERVALS as readonly string[]).includes(rawInterval))
          throw new QueryParamError(
            'interval',
            `'interval' must be one of: ${ATTRIBUTION_INTERVALS.join(', ')}`,
          );
        interval = rawInterval as AttributionInterval;
      }
      groupBy = parseGroupBy(c.req.query('group_by'));
      conversionEvent = parseConversionEvent(c.req.query('conversion_event'));
    } catch (err) {
      if (err instanceof QueryParamError) {
        return errorResponse(c, 'INVALID_PARAMETER', err.message, err.parameter);
      }
      throw err;
    }

    const rawCampaign = c.req.query('utm_campaign');
    const campaign = rawCampaign?.trim() ? rawCampaign : undefined;
    const filters = {
      ...buildFilters(common),
      ...(campaign === undefined ? {} : { utm_campaign: campaign }),
    };
    const utmKey = groupBy === 'channel' ? CHANNEL_SOURCE_KEY : groupBy;
    const groupKeyExpr =
      groupBy === 'channel' ? channelCaseExpr(sql, channelMapping) : sql`attribution->>${utmKey}`;

    try {
      if (interval) {
        const result = await attributionPeriods(
          sql,
          common,
          utmKey,
          groupKeyExpr,
          interval,
          conversionEvent,
          campaign,
        );
        return c.json({
          group_by: groupBy,
          interval,
          conversion_event: conversionEvent,
          ...result,
          filters,
        });
      }
      const relations = attributionCredit(
        sql,
        common,
        utmKey,
        groupKeyExpr,
        conversionEvent,
        campaign,
      );
      const result = await sql`WITH ${relations},
        clicks AS (
          SELECT key, count(*)::int AS clicks, count(DISTINCT person)::int AS visitors
          FROM activity WHERE ${campaign !== undefined} OR key IS NOT NULL GROUP BY key
        ), eligible AS (
          SELECT a.key, a.person, min(a.occurred_at) AS touched_at
          FROM activity a WHERE (${campaign !== undefined} OR a.key IS NOT NULL) AND a.person IS NOT NULL
          GROUP BY a.key, a.person
        ), rates AS (
          SELECT e.key, count(*)::int AS converted_visitors
          FROM eligible e JOIN first_conversions c USING (person)
          WHERE e.touched_at <= c.credit_until AND c.converted_at < ${common.before}
          GROUP BY e.key
        ), credit_counts AS (
          SELECT key, sum(conversions)::int AS conversions,
            sum(later_conversions)::int AS later_conversions
          FROM credits GROUP BY key
        ), keys AS (SELECT key FROM clicks UNION SELECT key FROM credit_counts)
        SELECT (SELECT count(*)::int FROM unattributed) AS unattributed_conversions,
          COALESCE((SELECT jsonb_agg(jsonb_build_object(
            'key', k.key, 'clicks', COALESCE(c.clicks, 0), 'visitors', COALESCE(c.visitors, 0),
            'conversions', COALESCE(cc.conversions, 0),
            'later_conversions', COALESCE(cc.later_conversions, 0),
            'conversion_rate', CASE WHEN COALESCE(c.visitors, 0) = 0 THEN 0
              ELSE COALESCE(r.converted_visitors, 0)::float / c.visitors END
          ) ORDER BY COALESCE(c.clicks, 0) DESC, k.key)
          FROM keys k LEFT JOIN clicks c ON k.key IS NOT DISTINCT FROM c.key
          LEFT JOIN credit_counts cc ON k.key IS NOT DISTINCT FROM cc.key LEFT JOIN rates r ON k.key IS NOT DISTINCT FROM r.key), '[]'::jsonb) AS groups`;
      const row = result[0];
      if (!row) throw new Error('attribution query returned no result');

      return c.json({
        group_by: groupBy,
        conversion_event: conversionEvent,
        groups: row.groups,
        ...(campaign === undefined
          ? { unattributed_conversions: row.unattributed_conversions }
          : {}),
        filters,
      });
    } catch (err) {
      console.warn(`[beacon] attribution query failed: ${String(err)}`);
      return errorResponse(c, 'INTERNAL_ERROR', 'failed to query attribution');
    }
  };
}

/**
 * Invert the category→[sources] mapping into a source→category CASE over
 * utm_source. First matching category wins; unmapped sources fall to `other`
 * — the explicit fallback bucket required by PHASE_5_QUERY_API.md §5.6
 * ("Unknown sources fall into an `other` channel bucket"). The §5.4 named
 * taxonomy (paid/organic/social/referral/direct/email) is the configurable
 * set; `other` is the catch-all for sources outside it, not a taxonomy member.
 * Postgres rejects a CASE with no WHEN, so an empty/unconfigured mapping
 * collapses to the constant `'other'` — every attributed source buckets there.
 */
function channelCaseExpr(sql: Sql, mapping: Record<string, string[]>) {
  const entries = Object.entries(mapping).filter(([, sources]) => sources && sources.length > 0);
  if (entries.length === 0) return sql`'other'`;
  let expr = sql`CASE`;
  for (const [category, sources] of entries) {
    expr = sql`${expr} WHEN attribution->>${CHANNEL_SOURCE_KEY} IN ${sql(sources)} THEN ${category}`;
  }
  return sql`${expr} ELSE 'other' END`;
}
