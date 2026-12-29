import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { is } from "drizzle-orm";
import { PgTable as PgTableClass } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

process.env.AURA_SECRET_KEY ??= "test-secret-key-0123456789-abcdefghijklmnop";

import * as schema from "@/db/schema";
import { applyTenantContext } from "@/db";
import { currentTenant, enterTenant, runAsSystem, runAsTenant, tenantSetting } from "@/db/tenant";

let pg: PGlite;
let orgA = 0;
let orgB = 0;
let tables: string[] = [];
const skipped: string[] = [];

/** Runs fn as the unprivileged role with the given aura.tenant setting, then rolls back (or commits). */
async function asTenant<T>(tenant: string, fn: () => Promise<T>, commit = false): Promise<T> {
  await pg.exec("begin");
  try {
    await pg.exec("set local role aura_app");
    await pg.query("select set_config('aura.tenant', $1, true)", [tenant]);
    return await fn();
  } finally {
    await pg.exec(commit ? "commit" : "rollback");
  }
}

const count = async (t: string) => Number(((await pg.query(`select count(*)::int as n from "${t}"`)).rows[0] as { n: number }).n);

type Col = { column_name: string; udt_name: string; is_nullable: string; column_default: string | null };
let seq = 0;
function valueFor(c: Col): string {
  const u = `'${c.column_name}-${Date.now()}-${seq++}'`;
  switch (c.udt_name) {
    case "text":
    case "varchar":
      return u;
    case "int4":
    case "int8":
    case "numeric":
    case "float8":
      return String(1000 + seq);
    case "bool":
      return "false";
    case "timestamptz":
    case "timestamp":
      return "now()";
    case "date":
      return "current_date";
    case "jsonb":
    case "json":
      return "'{}'::jsonb";
    case "uuid":
      return "gen_random_uuid()";
    default:
      if (c.udt_name.startsWith("_")) return "'{}'";
      throw new Error(`no filler for ${c.udt_name}`);
  }
}

/** Inserts one generic row for the table belonging to `org` (as system, replication role skips FKs). */
async function insertRow(table: string, org: number): Promise<void> {
  const cols = (
    await pg.query(
      `select column_name, udt_name, is_nullable, column_default from information_schema.columns where table_schema='public' and table_name=$1`,
      [table],
    )
  ).rows as Col[];
  const names: string[] = [];
  const vals: string[] = [];
  for (const c of cols) {
    if (c.column_name === "organization_id" || (table === "organizations" && c.column_name === "id")) {
      names.push(`"${c.column_name}"`);
      vals.push(String(org));
    } else if (c.is_nullable === "NO" && c.column_default === null) {
      names.push(`"${c.column_name}"`);
      vals.push(valueFor(c));
    }
  }
  if (table === "organizations") {
    // slug/name are unique-ish text; filled above. Nothing else to do.
  }
  await pg.exec(`insert into "${table}" (${names.join(", ")}) values (${vals.join(", ")})`);
}

beforeAll(async () => {
  pg = new PGlite();
  await migrate(drizzle(pg, { schema }), { migrationsFolder: path.join(process.cwd(), "drizzle") });
  orgA = 9001;
  orgB = 9002;
  const cfgs = (Object.values(schema) as unknown[])
    .filter((t): t is PgTable => is(t, PgTableClass))
    .map((t) => getTableConfig(t));
  tables = cfgs.filter((c) => c.columns.some((col) => col.name === "organization_id")).map((c) => c.name);
  tables.push("organizations");
  await pg.exec("set session_replication_role = replica");
  await pg.exec("begin");
  for (const t of tables) {
    try {
      await pg.exec("savepoint s");
      await insertRow(t, orgA);
      await insertRow(t, orgB);
      await pg.exec("release savepoint s");
    } catch (err) {
      await pg.exec("rollback to savepoint s").catch(() => {});
      skipped.push(`${t}: ${(err as Error).message}`);
    }
  }
  await pg.exec("commit");
}, 60_000);

afterAll(async () => {
  await pg.close();
});

describe("row-level security (PGlite, SET ROLE aura_app)", () => {
  it("every org-scoped table has RLS enabled and a policy", async () => {
    const rows = (
      await pg.query(
        `select c.relname, c.relrowsecurity, (select count(*) from pg_policies p where p.tablename = c.relname and p.schemaname='public')::int as policies
         from pg_class c join pg_namespace n on n.oid=c.relnamespace and n.nspname='public' where c.relkind='r'`,
      )
    ).rows as { relname: string; relrowsecurity: boolean; policies: number }[];
    const byName = new Map(rows.map((r) => [r.relname, r]));
    for (const t of tables) {
      expect(byName.get(t)?.relrowsecurity, `${t} has no RLS`).toBe(true);
      expect(byName.get(t)?.policies, `${t} has no policy`).toBeGreaterThan(0);
    }
    // Also catches a column added to a table the schema list missed.
    const live = (
      await pg.query(
        `select table_name from information_schema.columns where table_schema='public' and column_name='organization_id'`,
      )
    ).rows as { table_name: string }[];
    for (const { table_name } of live) expect(byName.get(table_name)?.relrowsecurity, `${table_name} has no RLS`).toBe(true);
  });

  it("could populate every org-scoped table with data for both organizations", () => {
    expect(skipped).toEqual([]);
  });

  it("a tenant sees only its own rows in every table", async () => {
    for (const t of tables) {
      const total = await count(t); // superuser: everything
      expect(total, t).toBeGreaterThanOrEqual(2);
      const seenA = await asTenant(String(orgA), () => count(t));
      const seenB = await asTenant(String(orgB), () => count(t));
      expect(seenA, `${t} as A`).toBeGreaterThan(0);
      expect(seenA + seenB, `${t} partition`).toBe(total);
      const col = t === "organizations" ? "id" : "organization_id";
      const foreign = await asTenant(String(orgA), async () =>
        Number(((await pg.query(`select count(*)::int as n from "${t}" where ${col} <> $1`, [orgA])).rows[0] as { n: number }).n),
      );
      expect(foreign, `${t} leaked rows to A`).toBe(0);
    }
  });

  it("an empty or unset tenant sees nothing, garbage too (fail closed)", async () => {
    for (const t of tables) {
      expect(await asTenant("", () => count(t)), `${t} empty`).toBe(0);
      expect(await asTenant("abc", () => count(t)), `${t} garbage`).toBe(0);
    }
    await pg.exec("begin");
    await pg.exec("set local role aura_app");
    await pg.exec("select set_config('aura.tenant', '', true)");
    expect(await count("products")).toBe(0);
    await pg.exec("rollback");
  });

  it("system sees everything", async () => {
    for (const t of tables) {
      const total = await count(t);
      expect(await asTenant("system", () => count(t)), t).toBe(total);
    }
  });

  it("updates and deletes of another tenant's rows affect 0 rows", async () => {
    for (const t of tables) {
      const col = t === "organizations" ? "id" : "organization_id";
      const del = await asTenant(String(orgA), async () => (await pg.query(`delete from "${t}" where ${col} = $1`, [orgB])).affectedRows);
      expect(del, `${t} delete`).toBe(0);
      const upd = await asTenant(String(orgA), async () => (await pg.query(`update "${t}" set ${col} = ${col} where ${col} = $1`, [orgB])).affectedRows);
      expect(upd, `${t} update`).toBe(0);
      expect(await count(t)).toBeGreaterThanOrEqual(2);
    }
  });

  it("a tenant cannot insert or move rows into another organization (WITH CHECK)", async () => {
    for (const t of tables.filter((x) => x !== "organizations")) {
      await expect(asTenant(String(orgA), () => insertRow(t, orgB)), `${t} insert`).rejects.toThrow(/row-level security/);
      await expect(
        asTenant(String(orgA), () => pg.query(`update "${t}" set organization_id = $1 where organization_id = $2`, [orgB, orgA])),
        `${t} move`,
      ).rejects.toThrow(/row-level security|violates/);
    }
  });

  it("a tenant can insert and update its own rows", async () => {
    await asTenant(String(orgA), async () => {
      await insertRow("products", orgA);
      const r = await pg.query(`update products set name = 'renamed' where organization_id = $1`, [orgA]);
      expect(r.affectedRows).toBeGreaterThan(0);
    });
  });

  it("rows with a NULL organization are system-only (jobs, audit_log)", async () => {
    await pg.exec(`insert into jobs (organization_id, kind) values (null, 'maintenance')`);
    expect(await asTenant(String(orgA), async () => Number(((await pg.query(`select count(*)::int n from jobs where organization_id is null`)).rows[0] as { n: number }).n))).toBe(0);
    expect(await asTenant("system", async () => Number(((await pg.query(`select count(*)::int n from jobs where organization_id is null`)).rows[0] as { n: number }).n))).toBe(1);
    await expect(asTenant(String(orgA), () => pg.exec(`insert into jobs (organization_id, kind) values (null, 'x')`))).rejects.toThrow(/row-level security/);
  });

  it("app_settings is system-only", async () => {
    await pg.exec(`insert into app_settings (key, value) values ('k', 'v')`);
    expect(await asTenant(String(orgA), () => count("app_settings"))).toBe(0);
    expect(await asTenant("system", () => count("app_settings"))).toBeGreaterThan(0);
  });

  it("aura_app can read (not write) the migrations table, so /api/health works with RLS on", async () => {
    const n = await asTenant("system", async () => Number(((await pg.query(`select count(*)::int n from drizzle.__drizzle_migrations`)).rows[0] as { n: number }).n));
    expect(n).toBeGreaterThan(0);
    await expect(asTenant("system", () => pg.exec(`delete from drizzle.__drizzle_migrations`))).rejects.toThrow(/permission denied/);
  });
});

describe("tenant context and pool checkout wrapper", () => {
  function fakePool() {
    const log: { sql: string; params: unknown[] }[] = [];
    let released = 0;
    const pool = {
      async connect(cb?: unknown) {
        const client = {
          async query(sql: string, params: unknown[] = []) {
            log.push({ sql, params });
            return { rows: [] };
          },
          release() {
            released++;
          },
        };
        if (typeof cb === "function") {
          (cb as (e: undefined, c: unknown, d: () => void) => void)(undefined, client, () => {});
          return undefined;
        }
        return client;
      },
    };
    return { pool, log, released: () => released };
  }

  it("sets role and tenant on every checkout; no context means ''", async () => {
    const { pool, log } = fakePool();
    applyTenantContext(pool as never);
    await pool.connect();
    expect(log[0].params).toEqual([""]);
    expect(log[0].sql).toContain("set_config('role', 'aura_app'");
    await runAsTenant(7, async () => {
      await pool.connect();
    });
    await runAsSystem(async () => {
      await pool.connect();
    });
    expect(log.map((l) => l.params[0])).toEqual(["", "7", "system"]);
  });

  it("keeps concurrent contexts apart", async () => {
    const { pool, log } = fakePool();
    applyTenantContext(pool as never);
    await Promise.all(
      [1, 2, 3, 4, 5].map((id) =>
        runAsTenant(id, async () => {
          await new Promise((r) => setTimeout(r, Math.random() * 10));
          await pool.connect();
          await new Promise((r) => setTimeout(r, Math.random() * 10));
          await pool.connect();
        }),
      ),
    );
    const seen = log.map((l) => l.params[0] as string).sort();
    expect(seen).toEqual(["1", "1", "2", "2", "3", "3", "4", "4", "5", "5"]);
  });

  it("supports the callback form used by Pool.query", async () => {
    const { pool, log } = fakePool();
    applyTenantContext(pool as never);
    await new Promise<void>((resolve) => {
      runAsTenant(42, () => {
        (pool.connect as unknown as (cb: (e: unknown, c: unknown) => void) => void)(() => resolve());
      });
    });
    expect(log[0].params).toEqual(["42"]);
  });

  it("releases the client and fails when the context statement fails", async () => {
    const { pool, released } = fakePool();
    const orig = pool.connect.bind(pool);
    pool.connect = (async () => {
      const c = (await orig()) as unknown as { query: () => Promise<never> };
      c.query = async () => {
        throw new Error("role does not exist");
      };
      return c;
    }) as never;
    applyTenantContext(pool as never);
    await expect(pool.connect()).rejects.toThrow(/role does not exist/);
    expect(released()).toBe(1);
  });

  it("currentTenant / enterTenant", async () => {
    expect(currentTenant()).toBeNull();
    expect(tenantSetting()).toBe("");
    await runAsTenant(3, async () => {
      expect(currentTenant()).toBe(3);
      await runAsSystem(async () => expect(currentTenant()).toBe("system"));
      expect(currentTenant()).toBe(3);
    });
    await (async () => {
      enterTenant(5);
      expect(currentTenant()).toBe(5);
    })();
  });
});

describe("tenant context reaches lazy queries", () => {
  // A Drizzle query runs only when awaited. Handing one, unawaited, to runAsSystem/runAsTenant runs it after the
  // context has ended: no tenant, so Postgres RLS silently returns nothing (public pages lost the owner's branding).
  it("no source file passes an unawaited query to runAsSystem, runAsTenant or withSystem", async () => {
    const fs = await import("node:fs/promises");
    const root = path.join(process.cwd(), "src");
    const files = (await fs.readdir(root, { recursive: true })).filter((f) => /\.(ts|tsx)$/.test(f) && !f.includes("test"));
    const bad: string[] = [];
    const lazy = /(?:runAsSystem|withSystem|runAsTenant\([^,]+,)\s*\(\s*\(\)\s*=>\s*(?:this\.)?(?:db|tx)\s*\./g;
    for (const f of files) {
      const text = (await fs.readFile(path.join(root, f), "utf8")).replace(/\s+/g, " ");
      if (lazy.test(text)) bad.push(f);
      lazy.lastIndex = 0;
    }
    expect(bad).toEqual([]);
  });
});
