import type { Sql } from 'postgres';

export function reportedPage(sql: Sql) {
  return sql`NULLIF(CASE event_type
    WHEN 'screen_view' THEN properties->>'screen'
    WHEN 'page_view' THEN properties->>'path'
  END, '')`;
}
