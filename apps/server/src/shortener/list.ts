import type { Context, Handler } from 'hono';
import type { Sql } from 'postgres';
import { errorResponse } from '../api/errors';
import { QueryParamError } from '../api/params';
import { UTM_KEYS } from '../query/attribution';
import { encodeCursor, parseCursor, parseLimit } from '../query/events';
import { listShortLinks, shortLinkUrl } from './store';

function trimDestination(destination: string): string {
  const original = new URL(destination);
  const trimmed = new URL(original.origin + original.pathname);
  for (const [key, value] of original.searchParams) {
    if (UTM_KEYS.some((allowed) => allowed === key)) trimmed.searchParams.append(key, value);
  }
  return trimmed.toString();
}

export function createShortListHandler(
  sql: Sql,
  domain: string,
  full: (c: Context) => boolean = () => false,
): Handler {
  return async (c) => {
    try {
      const limit = parseLimit(c.req.query('limit'));
      const cursor = parseCursor(c.req.query('cursor'), null);
      const product = c.req.query('product_id')?.trim() || undefined;
      const rows = await listShortLinks(sql, product, limit, cursor);
      const hasMore = rows.length > limit;
      const links = rows.slice(0, limit).map((row) => ({
        ...row,
        url: shortLinkUrl(domain, row.code),
        destination: full(c) ? row.destination : trimDestination(row.destination),
      }));
      const last = links[links.length - 1];
      return c.json({
        links,
        cursor: hasMore && last ? encodeCursor(last.created_at.toISOString(), last.code) : null,
        has_more: hasMore,
      });
    } catch (err) {
      if (err instanceof QueryParamError)
        return errorResponse(c, 'INVALID_PARAMETER', err.message, err.parameter);
      console.warn(`[beacon] short list query failed: ${String(err)}`);
      return errorResponse(c, 'INTERNAL_ERROR', 'failed to query short links');
    }
  };
}
