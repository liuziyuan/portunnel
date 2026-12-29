import { invoke } from "@tauri-apps/api/core";
import i18next, { type TFunction } from "i18next";
import type { TrayHealth } from "../types";
import { buildTrayTooltip, currentTrayHealth } from "./trayHealth";

/**
 * Tray menu description: the frontend owns all visible words (language,
 * counts, version), the backend owns the fixed structure and the in-place
 * enabled/checkmark state of the three backend-synced items ("disconnect all",
 * "autostart", "lightweight").
 *
 * One sync entry builds the whole description from the current language,
 * tunnel health and update state, compares it with what was last sent, and
 * either rebuilds the menu (plus tooltip) or only updates the tooltip. The
 * calls are serialized so concurrent triggers (mount reload, language switch,
 * health broadcasts) can never deliver an older description last.
 */

export interface TrayMenuLabels {
  show: string;
  /** Present only while there are failed tunnels. */
  failed?: string;
  connectAll: string;
  disconnectAll: string;
  autostart: string;
  lightweight: string;
  /** Present only while a new version was found and not postponed. */
  update?: string;
  quit: string;
}

export interface TrayMenuDescription {
  /** Everything except the tooltip; compared for change detection. */
  labels: TrayMenuLabels;
  tooltip: string;
}

export function buildTrayMenuDescription(
  t: TFunction,
  health: TrayHealth | null,
  updateVersion: string | null,
): TrayMenuDescription {
  const h = health ?? { failed: 0, reconnecting: 0, connected: 0, connecting: 0 };
  // Quit disconnects running tunnels only; failed ones are already down.
  const running = h.connected + h.reconnecting + h.connecting;
  const labels: TrayMenuLabels = {
    show: t("tray.show"),
    ...(h.failed > 0 ? { failed: t("tray.failed", { count: h.failed }) } : {}),
    connectAll: t("tray.connectAll"),
    disconnectAll: t("tray.disconnectAll"),
    autostart: t("tray.autostart"),
    lightweight: t("tray.lightweight"),
    ...(updateVersion
      ? { update: t("update.newVersion", { version: updateVersion }) }
      : {}),
    quit:
      running > 0
        ? t("tray.quitWithTunnels", { count: running })
        : t("tray.quit"),
  };
  return { labels, tooltip: buildTrayTooltip(t, health) };
}

/** Version of an available (not postponed, not downloading/installing) update. */
let updateVersion: string | null = null;

/** Last description actually delivered to the backend. */
let lastLabels: string | null = null;
let lastTooltip: string | null = null;

/** Serializes sync calls; each call waits for the previous one to settle. */
let chain: Promise<void> = Promise.resolve();

/** Called by App whenever the update state changes. */
export function setTrayUpdateVersion(version: string | null): void {
  updateVersion = version;
}

async function sendCurrentDescription(): Promise<void> {
  const { labels, tooltip } = buildTrayMenuDescription(
    i18next.t,
    currentTrayHealth(),
    updateVersion,
  );
  const key = JSON.stringify(labels);
  if (key !== lastLabels) {
    await invoke("rebuild_tray", { labels: { ...labels, tooltip } });
    lastLabels = key;
    lastTooltip = tooltip;
    return;
  }
  if (tooltip !== lastTooltip) {
    await invoke("set_tray_tooltip", { text: tooltip });
    lastTooltip = tooltip;
  }
}

/**
 * Bring the tray menu + tooltip in line with the current state. Sends nothing
 * when nothing changed; errors propagate to the caller for a banner.
 */
export function syncTrayMenu(): Promise<void> {
  const next = chain.then(sendCurrentDescription, sendCurrentDescription);
  // Keep the chain alive after a rejection so later syncs still run.
  chain = next.catch(() => {});
  return next;
}
