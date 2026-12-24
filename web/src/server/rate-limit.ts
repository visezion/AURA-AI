import { sql } from "drizzle-orm";
import { query, type Db } from "@/db";

/**
 * Fixed-window rate limit stored in PostgreSQL, so it holds across several web replicas.
 * Returns true when the call is allowed.
 */
export async function rateLimit(db: Db, key: string, limit: number, windowSeconds: number): Promise<boolean> {
  const rows = await query<{ count: number }>(db, sql`
    insert into rate_limits (key, window_start, count) values (${key}, now(), 1)
    on conflict (key) do update set
      count = case when rate_limits.window_start < now() - make_interval(secs => ${windowSeconds}) then 1 else rate_limits.count + 1 end,
      window_start = case when rate_limits.window_start < now() - make_interval(secs => ${windowSeconds}) then now() else rate_limits.window_start end
    returning count
  `);
  const count = Number(rows[0]?.count ?? 1);
  return count <= limit;
}
