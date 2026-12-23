import { createContext, useContext } from "react";

/** Actions the app shell owns that pages may trigger (the shell holds the palette state). */
export type ShellActions = { openPalette: (query?: string) => void };

export const ShellActionsContext = createContext<ShellActions>({ openPalette: () => undefined });
export const useShellActions = () => useContext(ShellActionsContext);
