import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import { migrate as migratePg } from "drizzle-orm/node-postgres/migrator";
import type { SQL } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { Pool } from "pg";
import * as schema from "./schema";
import { seedDemo } from "./seed";
import { enterSystem, runAsSystem, tenantSetting } from "./tenant";

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

const MIGRATIONS = path.join(process.cwd(), "drizzle");
/**
 * Row-level security is enforced only on PostgreSQL (DATABASE_URL) and only when AURA_RLS=on.
 * Development with embedded PGlite uses application-level isolation (organization_id filters).
 */
export function rlsEnabled(): boolean {
  return Boolean(process.env.DATABASE_URL) && (process.env.AURA_RLS ?? "off").toLowerCase() === "on";
}

type Checkout = { query: (text: string, values?: unknown[]) => Promise<unknown>; release: (err?: Error | boolean) => void };
type CheckoutPool = { connect: (cb?: (err: Error | undefined, client?: never, done?: never) => void) => unknown };

/**
 * Wraps pool.connect (pg's Pool.query and drizzle transactions both go through it) so every checkout first
 * becomes the unprivileged role aura_app with aura.tenant set from the AsyncLocalStorage context of the caller.
 * With no context the tenant is '' and the policies match nothing (fail closed).
 */
export function applyTenantContext(pool: CheckoutPool): void {
  const original = pool.connect.bind(pool) as (cb?: unknown) => Promise<Checkout>;
  const prepare = async (client: Checkout, tenant: string) => {
    try {
      await client.query("select set_config('role', 'aura_app', false), set_config('aura.tenant', $1, false)", [tenant]);
    } catch (err) {
      client.release(err as Error);
      throw err;
    }
  };
  pool.connect = ((cb?: (err: Error | undefined, client?: Checkout, done?: (e?: Error) => void) => void) => {
    const tenant = tenantSetting(); // captured synchronously in the caller's context
    if (typeof cb === "function") {
      (original as unknown as (c: unknown) => void)((err: Error | undefined, client: Checkout, done: (e?: Error) => void) => {
        if (err) return cb(err);
        prepare(client, tenant).then(
          () => cb(undefined, client, done),
          (e) => cb(e as Error),
        );
      });
      return undefined;
    }
    return original().then(async (client) => {
      await prepare(client, tenant);
      return client;
    });
  }) as CheckoutPool["connect"];
}

const autoMigrate = process.env.DB_AUTO_MIGRATE !== "false";

/**
 * Production: set DATABASE_URL to any PostgreSQL server (pooled connections).
 * Development: with no DATABASE_URL, an embedded PostgreSQL (PGlite) stores data in .data/pglite.
 */
async function init(): Promise<Db> {
  // Tests must never open the real database: a second process writing the same PGlite directory corrupts it.
  if (process.env.VITEST && !process.env.AURA_ALLOW_REAL_DB_IN_TESTS) {
    throw new Error("Tests must not open the real database. Mock getDb/getSystemDb from \"@/db\" or use createTestDb().");
  }
  let db: Db;
  if (process.env.DATABASE_URL) {
    const pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: Number(process.env.DB_POOL_MAX ?? 10),
    });
    const pg = drizzlePg(pool, { schema });
    // Migrations run before the tenant wrapper is installed: they need the owner role, not aura_app.
    if (autoMigrate) await migratePg(pg, { migrationsFolder: MIGRATIONS });
    if (rlsEnabled()) applyTenantContext(pool as unknown as CheckoutPool);
    db = pg as unknown as Db;
  } else {
    const dir = process.env.PGLITE_DIR ?? path.join(process.cwd(), ".data", "pglite");
    fs.mkdirSync(dir, { recursive: true });
    const lite = drizzlePglite(new PGlite(dir), { schema });
    await migratePglite(lite, { migrationsFolder: MIGRATIONS });
    db = lite as unknown as Db;
  }
  if (process.env.SEED_DEMO !== "false") await runAsSystem(() => seedDemo(db));
  const { ensureSetupToken } = await import("@/server/auth-core");
  // Only the process that serves /setup issues the one-time token: a standalone worker issuing its own would
  // overwrite the stored hash and invalidate the token the web server printed (seen on the first server deploy).
  const token = process.env.AURA_PROCESS_ROLE === "worker" ? null : await ensureSetupToken(db);
  if (token) {
    console.log("\n================ AURA first-time setup ================");
    console.log("No owner account exists yet. Open /setup and enter this one-time token:");
    console.log(`  ${token}`);
    console.log("=======================================================\n");
  }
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

/**
 * For public, unauthenticated entry points (landing pages, tracked links, unsubscribe, API-key routes, health):
 * switches the current request to system tenant context before returning the database. Must be called directly in
 * the route/action body (not inside a nested async helper) so the context reaches the caller's later queries.
 * Application code still scopes every query by organization; this only affects PostgreSQL row-level security.
 */
export function getSystemDb(): Promise<Db> {
  enterSystem();
  return getDb();
}

/** Runs raw SQL and returns its rows (works with both node-postgres and PGlite). */
export async function query<T>(db: Db, statement: SQL): Promise<T[]> {
  const res = (await db.execute(statement)) as unknown as { rows: T[] };
  return res.rows ?? [];
}

export { schema };
