import { useRef } from "react";

/**
 * Idempotency key that stays stable across retries of the same submission.
 * Pass the request body to get(): if the content changed since the last attempt a fresh
 * key is issued (the server rejects a reused key with different content as
 * idempotency_conflict). Call reset() after a successful create.
 */
export function useSubmitKey() {
  const ref = useRef<{ key: string; fingerprint: string | undefined } | null>(null);
  return {
    get(content?: unknown): string {
      const fp = content === undefined ? undefined : JSON.stringify(content);
      if (!ref.current || (fp !== undefined && ref.current.fingerprint !== undefined && ref.current.fingerprint !== fp)) {
        ref.current = { key: crypto.randomUUID(), fingerprint: fp };
      } else if (fp !== undefined && ref.current.fingerprint === undefined) {
        ref.current.fingerprint = fp;
      }
      return ref.current.key;
    },
    reset() {
      ref.current = null;
    },
  };
}
