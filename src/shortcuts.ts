// Keyboard shortcut mapping. Pure functions, no React: App installs a single
// window keydown listener and routes the returned action to state.

import { detectPlatform } from "./platform";

export const IS_MAC = detectPlatform() === "macos";

export type ShortcutAction =
  | "lightweight"
  | "quit"
  | "quitHint"
  | "minimize"
  | "newTunnel"
  | "search"
  | "settings"
  | "closeDialog";

/** Actions with a user-facing key combo (quitHint is not one). */
export type ShortcutDisplayAction = Exclude<ShortcutAction, "quitHint">;

export interface ShortcutCombo {
  /** Physical key label as shown to the user (e.g. "Q", "N", ",", "/"). */
  key: string;
  mod?: boolean;
  shift?: boolean;
}

/** True when the event target is a text-entry surface; bare character keys
 * must not be hijacked there. */
export function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.tagName !== "string") return false;
  if (el.isContentEditable) return true;
  return el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT";
}

/**
 * Map a keydown to an app action, or null when the event is not ours.
 * Uses `e.code` (physical key) so IME and non-QWERTY layouts cannot remap the
 * shortcuts. Exact-modifier rules:
 * - Mod is ⌘ on macOS and Ctrl elsewhere; the other modifier must not be held.
 * - Non-Shift combos require `!shiftKey`.
 * - Auto-repeat and any Alt combination are ignored.
 * macOS deliberately does not map ⌘W / ⌘M (the native menu owns them); ⌘Q is
 * intercepted only to explain that quitting requires ⇧⌘Q.
 */
export function matchShortcut(
  e: KeyboardEvent,
  target: EventTarget | null,
): ShortcutAction | null {
  if (e.repeat || e.altKey) return null;

  const mod = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  const shift = e.shiftKey;
  const noModifiers = !e.ctrlKey && !e.metaKey && !shift;

  if (e.code === "Escape") {
    return noModifiers ? "closeDialog" : null;
  }

  if (IS_MAC) {
    // ⌘Q alone: explain the real quit shortcut instead of passing it through.
    if (mod && !shift && e.code === "KeyQ") return "quitHint";
  } else {
    if (e.code === "KeyQ" && mod) {
      return shift ? "quit" : "quitHint";
    }
    if (mod && !shift && e.code === "KeyW") return "lightweight";
    if (mod && !shift && e.code === "KeyM") return "minimize";
  }

  if (mod && !shift) {
    switch (e.code) {
      case "KeyN": return "newTunnel";
      case "KeyF": return "search";
      case "Comma": return "settings";
    }
  }

  // Bare "/" focuses search, but must stay a literal slash while typing.
  if (noModifiers && e.code === "Slash") {
    return isEditableTarget(target) ? null : "search";
  }

  return null;
}

/** Human-readable combo: "⌘⇧Q" on macOS, "Ctrl+Shift+Q" elsewhere. */
export function formatShortcut(combo: ShortcutCombo): string {
  if (IS_MAC) {
    return `${combo.mod ? "⌘" : ""}${combo.shift ? "⇧" : ""}${combo.key}`;
  }
  const parts = [combo.mod ? "Ctrl" : null, combo.shift ? "Shift" : null, combo.key]
    .filter((p): p is string => p !== null);
  return parts.join("+");
}

/** Platform-correct key combos for a user-facing action. `search` has two
 * alternatives; the rest return a single combo. */
export function shortcutsFor(action: ShortcutDisplayAction): ShortcutCombo[] {
  switch (action) {
    case "lightweight": return [{ mod: true, key: "W" }];
    case "quit": return [{ mod: true, shift: true, key: "Q" }];
    case "minimize": return [{ mod: true, key: "M" }];
    case "newTunnel": return [{ mod: true, key: "N" }];
    case "search": return [{ mod: true, key: "F" }, { key: "/" }];
    case "settings": return [{ mod: true, key: "," }];
    case "closeDialog": return [{ key: "Esc" }];
  }
}
