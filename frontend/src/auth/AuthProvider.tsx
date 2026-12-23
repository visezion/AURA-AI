import { useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { api, ApiError, setCsrfToken, setUnauthorizedHandler } from "../api/client";
import type { Identity, SessionInfo } from "../api/types";

type AuthState =
  | { status: "loading" }
  | { status: "unauthenticated" }
  | { status: "error"; error: ApiError }
  | { status: "authenticated"; identity: Identity };

type AuthContextValue = { state: AuthState; signOut: () => Promise<void>; reload: () => void };
const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const queryClient = useQueryClient();

  useEffect(() => {
    const controller = new AbortController();
    api<SessionInfo>("GET", "/browser-session/me", { signal: controller.signal })
      .then((session) => {
        setCsrfToken(session.csrf_token);
        setState({ status: "authenticated", identity: session.identity });
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException) return;
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
          setState({ status: "unauthenticated" });
        } else {
          setState({ status: "error", error: error instanceof ApiError ? error : new ApiError(0, "network_error") });
        }
      });
    return () => controller.abort();
  }, [attempt]);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setCsrfToken("");
      queryClient.clear();
      setState({ status: "unauthenticated" });
    });
    return () => setUnauthorizedHandler(null);
  }, [queryClient]);

  const signOut = useCallback(async () => {
    try {
      await api("POST", "/browser-session/logout");
    } finally {
      setCsrfToken("");
      queryClient.clear();
      sessionStorage.clear();
      setState({ status: "unauthenticated" });
    }
  }, [queryClient]);

  const reload = useCallback(() => {
    setState({ status: "loading" });
    setAttempt((n) => n + 1);
  }, []);

  const value = useMemo(() => ({ state, signOut, reload }), [state, signOut, reload]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}

export function useIdentity(): Identity {
  const { state } = useAuth();
  if (state.status !== "authenticated") throw new Error("useIdentity requires an authenticated session");
  return state.identity;
}
