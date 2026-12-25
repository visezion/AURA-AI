import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Tenant context for database-level isolation (PostgreSQL row-level security, see docs/TENANCY.md).
 * - a number: queries see only that organization's rows
 * - "system": cross-organization code (workers, public routes, login) sees everything
 * - nothing set: fail closed, queries see no tenant rows
 */
export type Tenant = number | "system";

// One store per process. Next.js bundles server code separately (instrumentation vs. app routes), so this module
// can be loaded more than once; a module-level store would let the pool (created in one copy) miss the tenant set
// by request code (another copy). Found on the first PostgreSQL deploy: setup could not read app_settings.
const g = globalThis as unknown as { __auraTenantAls?: AsyncLocalStorage<{ tenant: Tenant | undefined }>; __auraTenantHolder?: { get: (() => Holder) | null } };
const als = (g.__auraTenantAls ??= new AsyncLocalStorage<{ tenant: Tenant | undefined }>());

/**
 * Fallback for request code: `enterWith` made inside an async helper (requireSession) does not reach the
 * caller after the await, so the request layer registers a per-request holder (React `cache`) as well.
 */
type Holder = { tenant: Tenant | undefined };
const holderSlot = (g.__auraTenantHolder ??= { get: null });

export function registerRequestHolder(get: () => Holder): void {
  holderSlot.get = get;
}

function holderTenant(): Tenant | null {
  try {
    return holderSlot.get?.().tenant ?? null;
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

/**
 * Opens an empty tenant slot in the caller's async context and returns it. Call it synchronously at the start of
 * an async helper, before its first await: the caller's code after `await helper()` then shares this store, so
 * setting `slot.tenant` after the helper's own awaits reaches the caller. `enterWith` after an await does not, and
 * the React `cache` holder is not reliable in server actions (an owner could not save policies: RLS denied the
 * insert because the action ran with no tenant).
 */
export function openTenantSlot(): { tenant: Tenant | undefined } {
  const slot: { tenant: Tenant | undefined } = { tenant: undefined };
  als.enterWith(slot);
  return slot;
}

/** Sets the tenant for the rest of the current async execution (request code). */
export function enterTenant(organizationId: number): void {
  als.enterWith({ tenant: organizationId });
  try {
    const h = holderSlot.get?.();
    if (h) h.tenant = organizationId;
  } catch {
    /* outside a request */
  }
}

/** Sets system context for the rest of the current async execution: public routes, one line at the top. */
export function enterSystem(): void {
  als.enterWith({ tenant: "system" });
  try {
    const h = holderSlot.get?.();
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
