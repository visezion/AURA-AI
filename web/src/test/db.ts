import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";

process.env.AURA_SECRET_KEY ??= "test-secret-key-0123456789-abcdefghijklmnop";

import * as schema from "@/db/schema";
import type { Db } from "@/db";
import type { Role } from "@/db/schema";

export async function createTestDb(): Promise<{ db: Db; close: () => Promise<void> }> {
  const client = new PGlite();
  const lite = drizzle(client, { schema });
  await migrate(lite, { migrationsFolder: path.join(process.cwd(), "drizzle") });
  return { db: lite as unknown as Db, close: () => client.close() };
}

let seq = 0;
const uid = () => `${Date.now().toString(36)}${(seq++).toString(36)}`;

export async function makeOrg(db: Db, overrides: Partial<typeof schema.organizations.$inferInsert> = {}) {
  const n = uid();
  const [org] = await db
    .insert(schema.organizations)
    .values({ name: `Org ${n}`, slug: `org-${n}`, ...overrides })
    .returning();
  return org;
}

export async function makeUser(db: Db, orgId: number, role: Role = "owner") {
  const n = uid();
  const [user] = await db
    .insert(schema.users)
    .values({ email: `user-${n}@example.com`, name: `User ${n}`, passwordHash: "x" })
    .returning();
  await db.insert(schema.memberships).values({ userId: user.id, organizationId: orgId, role });
  return user;
}

export async function makeProduct(db: Db, orgId: number, overrides: Partial<typeof schema.products.$inferInsert> = {}) {
  const n = uid();
  const [p] = await db
    .insert(schema.products)
    .values({ organizationId: orgId, slug: `prod-${n}`, name: `Product ${n}`, ...overrides })
    .returning();
  return p;
}
