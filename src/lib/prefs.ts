/**
 * Persistent GUI preferences: theme and view (R9.1/R9.2/R9.5).
 *
 * Reads/writes are wrapped in try/catch: a locked-down storage (private mode,
 * quota errors) must never break startup — callers fall back to the in-memory
 * default for the session.
 */

export const THEME_KEY = "portunnel.theme";
export const VIEW_KEY = "portunnel.view";
export const SIDEBAR_KEY = "portunnel.sidebar";

export type ThemeChoice = "system" | "light" | "dark";
export type ViewChoice = "cards" | "list";
export type SidebarChoice = "expanded" | "collapsed";

export function readTheme(): ThemeChoice {
  try {
    const v = window.localStorage.getItem(THEME_KEY);
    if (v === "light" || v === "dark" || v === "system") return v;
  } catch {
    // storage unavailable
  }
  return "system";
}

export function writeTheme(choice: ThemeChoice): void {
  try {
    window.localStorage.setItem(THEME_KEY, choice);
  } catch {
    // ignore: session-only preference
  }
}

/**
 * Apply a theme choice to <html>. "system" removes the attribute so the
 * prefers-color-scheme CSS block takes over. Idempotent.
 */
export function applyTheme(choice: ThemeChoice): void {
  const root = document.documentElement;
  if (choice === "system") {
    delete root.dataset.theme;
  } else {
    root.dataset.theme = choice;
  }
}

export function readView(): ViewChoice {
  try {
    return window.localStorage.getItem(VIEW_KEY) === "list" ? "list" : "cards";
  } catch {
    return "cards";
  }
}

export function writeView(choice: ViewChoice): void {
  try {
    window.localStorage.setItem(VIEW_KEY, choice);
  } catch {
    // ignore: session-only preference
  }
}

/** Sidebar collapse state; defaults to expanded when storage is unavailable. */
export function readSidebar(): SidebarChoice {
  try {
    return window.localStorage.getItem(SIDEBAR_KEY) === "collapsed"
      ? "collapsed"
      : "expanded";
  } catch {
    return "expanded";
  }
}

export function writeSidebar(choice: SidebarChoice): void {
  try {
    window.localStorage.setItem(SIDEBAR_KEY, choice);
  } catch {
    // ignore: session-only preference
  }
}
