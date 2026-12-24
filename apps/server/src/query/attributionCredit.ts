import type { Sql } from 'postgres';

export function attributionPerson(sql: Sql) {
  return sql`COALESCE(user_id, visitor_token)`;
}
