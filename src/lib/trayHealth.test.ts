import { describe, expect, it } from "vitest";
import type { TFunction } from "i18next";
import type { TunnelConfig, TunnelInfo, TunnelState } from "../types";
import { buildTrayTooltip, currentTrayHealth, setTrayHealth, tallyTunnels } from "./trayHealth";

const config: TunnelConfig = { id: "t" } as TunnelConfig;

const tunnel = (state: TunnelState): TunnelInfo => ({ config, state });

const text: Record<string, string> = {
  "app.windowTitle": "SSH 隧道管理器",
  "tray.healthFailed": "{{count}} 条失败",
  "tray.healthReconnecting": "{{count}} 条重连中",
  "tray.healthAllConnected": "{{count}} 条已连接，运行正常",
  "tray.healthSeparator": "、",
  "tray.tooltipSeparator": " · ",
};

/** Minimal stand-in for i18next's `t`: key lookup plus `{{count}}`. */
const t = ((key: string, opts?: { count?: number }) =>
  (text[key] ?? key).replace("{{count}}", String(opts?.count))) as TFunction;

const connected = tunnel({ type: "Connected" });
const reconnecting = tunnel({ type: "Reconnecting" });
const failed = tunnel({ type: "Failed", message: { code: "commandFailed" } });

describe("tallyTunnels", () => {
  it("counts connecting states separately from nothing when no tunnel is up", () => {
    expect(tallyTunnels([])).toEqual({
      failed: 0,
      reconnecting: 0,
      connected: 0,
      connecting: 0,
    });
    expect(
      tallyTunnels([
        tunnel({ type: "Disconnected" }),
        tunnel({ type: "Connecting" }),
        tunnel({ type: "PasswordRequired" }),
      ]),
    ).toEqual({ failed: 0, reconnecting: 0, connected: 0, connecting: 2 });
  });

  it("counts failed, reconnecting and connected tunnels side by side", () => {
    expect(tallyTunnels([failed, reconnecting, connected, connected])).toEqual({
      failed: 1,
      reconnecting: 1,
      connected: 2,
      connecting: 0,
    });
  });
});

describe("buildTrayTooltip", () => {
  it("is just the app name before the first counts arrive, or with nothing to report", () => {
    expect(buildTrayTooltip(t, null)).toBe("SSH 隧道管理器");
    expect(
      buildTrayTooltip(t, { failed: 0, reconnecting: 0, connected: 0, connecting: 0 }),
    ).toBe("SSH 隧道管理器");
  });

  it("confirms that everything is connected", () => {
    const tooltip = buildTrayTooltip(t, { failed: 0, reconnecting: 0, connected: 3, connecting: 0 });
    expect(tooltip).toBe("SSH 隧道管理器 · 3 条已连接，运行正常");
  });

  it("reports failures and puts them before reconnecting tunnels", () => {
    const both = { failed: 1, reconnecting: 2, connected: 4, connecting: 0 };
    expect(buildTrayTooltip(t, both)).toBe("SSH 隧道管理器 · 1 条失败、2 条重连中");
    expect(buildTrayTooltip(t, { ...both, failed: 0 })).toBe("SSH 隧道管理器 · 2 条重连中");
  });

  it("drops the all-connected confirmation as soon as something is wrong", () => {
    // The confirmation is keyed on connected > 0, so a reconnecting tunnel
    // must not bring it back alongside the warning.
    const tooltip = buildTrayTooltip(t, { failed: 0, reconnecting: 1, connected: 2, connecting: 0 });
    expect(tooltip).not.toContain("运行正常");
  });

  it("uses the locale's separators", () => {
    const en = ((key: string, opts?: { count?: number }) =>
      ({
        "app.windowTitle": "SSH Tunnel Manager",
        "tray.healthFailed": "{{count}} failed",
        "tray.healthReconnecting": "{{count}} reconnecting",
        "tray.healthSeparator": ", ",
        "tray.tooltipSeparator": " | ",
      }[key] ?? key).replace("{{count}}", String(opts?.count))) as TFunction;
    expect(buildTrayTooltip(en, { failed: 1, reconnecting: 2, connected: 0, connecting: 0 })).toBe(
      "SSH Tunnel Manager | 1 failed, 2 reconnecting",
    );
  });
});

describe("tray health module state", () => {
  it("keeps the newest counts for a later language switch", () => {
    setTrayHealth({ failed: 0, reconnecting: 0, connected: 1, connecting: 0 });
    expect(currentTrayHealth()).toEqual({
      failed: 0,
      reconnecting: 0,
      connected: 1,
      connecting: 0,
    });
    expect(buildTrayTooltip(t, currentTrayHealth())).toBe("SSH 隧道管理器 · 1 条已连接，运行正常");
  });
});
