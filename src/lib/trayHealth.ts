import type { TFunction } from "i18next";
import type { TunnelInfo, TrayHealth } from "../types";

/**
 * Tray tooltip text. The backend decides which icon the tray shows and owns
 * the rule behind it; this module only turns the counts it broadcasts into
 * words, so "red before orange, what counts as down" lives in one place.
 */

/** Newest counts from the backend. Startup value comes from `tallyTunnels`. */
let current: TrayHealth | null = null;

export const setTrayHealth = (health: TrayHealth): void => {
  current = health;
};

export const currentTrayHealth = (): TrayHealth | null => current;

/**
 * Frontend mirror of the backend `tally`, for the startup value only (the
 * webview may mount after the first broadcasts). Same states, same priority.
 * Connecting and PasswordRequired count only towards `connecting` (never
 * towards the tooltip or the badge).
 */
export function tallyTunnels(tunnels: TunnelInfo[]): TrayHealth {
  const health: TrayHealth = { failed: 0, reconnecting: 0, connected: 0, connecting: 0 };
  for (const { state } of tunnels) {
    if (state.type === "Failed") health.failed += 1;
    else if (state.type === "Reconnecting") health.reconnecting += 1;
    else if (state.type === "Connected") health.connected += 1;
    else if (state.type === "Connecting" || state.type === "PasswordRequired") {
      health.connecting += 1;
    }
  }
  return health;
}

/**
 * The full tray tooltip: app name, then what is worth knowing. Failures come
 * before reconnecting tunnels; "all connected" is a confirmation and only
 * shows when there is nothing wrong to report.
 */
export function buildTrayTooltip(t: TFunction, health: TrayHealth | null): string {
  const base = t("app.windowTitle");
  if (!health) return base;

  const parts: string[] = [];
  if (health.failed > 0) parts.push(t("tray.healthFailed", { count: health.failed }));
  if (health.reconnecting > 0) parts.push(t("tray.healthReconnecting", { count: health.reconnecting }));
  if (parts.length === 0 && health.connected > 0) {
    parts.push(t("tray.healthAllConnected", { count: health.connected }));
  }
  return parts.length > 0
    ? `${base}${t("tray.tooltipSeparator")}${parts.join(t("tray.healthSeparator"))}`
    : base;
}
