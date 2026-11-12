/** The narrow-screen Work sheet: what a key press does while it is open. */
export type RailKeyAction = "close" | "ignore";

export function railKeyAction(key: string, railOpen: boolean): RailKeyAction {
  return railOpen && key === "Escape" ? "close" : "ignore";
}

/** Below this width the rail is a sheet; at or above it the rail and the conversation share the screen. */
export const SHEET_QUERY = "(width < 60rem)";
