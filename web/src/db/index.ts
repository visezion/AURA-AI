import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import { migrate as migratePg } from "drizzle-orm/node-postgres/migrator";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { Pool } from "pg";
import * as schema from "./schema";
import { seedDemo } from "./seed";

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

const MIGRATIONS = path.join(process.cwd(), "drizzle");
const autoMigrate = process.env.DB_AUTO_MIGRATE !== "false";

/**
 * Production: set DATABASE_URL to any PostgreSQL server (pooled connections).
 * Development: with no DATABASE_URL, an embedded PostgreSQL (PGlite) stores data in .data/pglite.
 */
async function init(): Promise<Db> {
  let db: Db;
  if (process.env.DATABASE_URL) {
    const pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: Number(process.env.DB_POOL_MAX ?? 10),
    });
    const pg = drizzlePg(pool, { schema });
    if (autoMigrate) await migratePg(pg, { migrationsFolder: MIGRATIONS });
    db = pg as unknown as Db;
  } else {
    const dir = process.env.PGLITE_DIR ?? path.join(process.cwd(), ".data", "pglite");
    fs.mkdirSync(dir, { recursive: true });
    const lite = drizzlePglite(new PGlite(dir), { schema });
    await migratePglite(lite, { migrationsFolder: MIGRATIONS });
    db = lite as unknown as Db;
  }
  if (process.env.SEED_DEMO !== "false") await seedDemo(db);
  return db;
}

const g = globalThis as unknown as { __marketingDb?: Promise<Db> };

export function getDb(): Promise<Db> {
  g.__marketingDb ??= init().catch((err) => {
    g.__marketingDb = undefined;
    throw err;
  });
  return g.__marketingDb;
}

export { schema };
