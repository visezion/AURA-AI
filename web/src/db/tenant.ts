import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Tenant context for database-level isolation (PostgreSQL row-level security, see docs/TENANCY.md).
 * - a number: queries see only that organization's rows
 * - "system": cross-organization code (workers, public routes, login) sees everything
 * - nothing set: fail closed, queries see no tenant rows
 */
export type Tenant = number | "system";

const als = new AsyncLocalStorage<{ tenant: Tenant }>();

/**
 * Fallback for request code: `enterWith` made inside an async helper (requireSession) does not reach the
 * caller after the await, so the request layer registers a per-request holder (React `cache`) as well.
 */
type Holder = { tenant: Tenant | undefined };
let requestHolder: (() => Holder) | null = null;

export function registerRequestHolder(get: () => Holder): void {
  requestHolder = get;
}

function holderTenant(): Tenant | null {
  try {
    return requestHolder?.().tenant ?? null;
  } catch {
    return null;
  }
}

export function runAsTenant<T>(organizationId: number, fn: () => T): T {
  return als.run({ tenant: organizationId }, fn);
}

export function runAsSystem<T>(fn: () => T): T {
  return als.run({ tenant: "system" }, fn);
}

/** Alias used at public database access points. */
export const withSystem = runAsSystem;

/** Sets the tenant for the rest of the current async execution (request code). */
export function enterTenant(organizationId: number): void {
  als.enterWith({ tenant: organizationId });
  try {
    const h = requestHolder?.();
    if (h) h.tenant = organizationId;
  } catch {
    /* outside a request */
  }
}

/** Sets system context for the rest of the current async execution: public routes, one line at the top. */
export function enterSystem(): void {
  als.enterWith({ tenant: "system" });
  try {
    const h = requestHolder?.();
    if (h) h.tenant = "system";
  } catch {
    /* outside a request */
  }
}

export function currentTenant(): Tenant | null {
  return als.getStore()?.tenant ?? holderTenant();
}

/** The value for the `aura.tenant` setting: '' (no context) matches no rows. */
export function tenantSetting(): string {
  const t = currentTenant();
  return t === null ? "" : String(t);
}
