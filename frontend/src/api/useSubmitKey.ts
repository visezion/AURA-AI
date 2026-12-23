import { useRef } from "react";

/**
 * Idempotency key that stays stable across retries of the same submission.
 * Call reset() after a successful create (or when a form is reopened empty).
 */
export function useSubmitKey() {
  const ref = useRef<string | null>(null);
  return {
    get(): string {
      if (!ref.current) ref.current = crypto.randomUUID();
      return ref.current;
    },
    reset() {
      ref.current = null;
    },
  };
}
