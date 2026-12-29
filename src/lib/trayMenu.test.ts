import { describe, expect, it } from "vitest";
import type { TFunction } from "i18next";
import {
  buildTrayMenuDescription,
  type TrayMenuDescription,
} from "./trayMenu";
import type { TrayHealth } from "../types";

const zh: Record<string, string> = {
  "app.windowTitle": "SSH 隧道管理器",
  "tray.show": "显示主窗口",
  "tray.failed": "{{count}} 条隧道失败",
  "tray.connectAll": "全部连接",
  "tray.disconnectAll": "全部断开",
  "tray.autostart": "登录时启动",
  "tray.lightweight": "轻量模式",
  "tray.quit": "退出",
  "tray.quitWithTunnels": "退出（将断开 {{count}} 条隧道）",
  "tray.healthFailed": "{{count}} 条失败",
  "tray.healthReconnecting": "{{count}} 条重连中",
  "tray.healthAllConnected": "{{count}} 条已连接，运行正常",
  "tray.healthSeparator": "、",
  "tray.tooltipSeparator": " · ",
  "update.newVersion": "发现新版本 v{{version}}",
};

const en: Record<string, string> = {
  "app.windowTitle": "SSH Tunnel Manager",
  "tray.show": "Show main window",
  "tray.failed": "{{count}} failed tunnels",
  "tray.connectAll": "Connect all",
  "tray.disconnectAll": "Disconnect all",
  "tray.autostart": "Launch at login",
  "tray.lightweight": "Lightweight mode",
  "tray.quit": "Quit",
  "tray.quitWithTunnels": "Quit (disconnects {{count}} tunnels)",
  "tray.healthFailed": "{{count}} failed",
  "tray.healthReconnecting": "{{count}} reconnecting",
  "tray.healthAllConnected": "{{count}} connected, all healthy",
  "tray.healthSeparator": ", ",
  "tray.tooltipSeparator": " · ",
  "update.newVersion": "New version v{{version}} available",
};

function makeT(dict: Record<string, string>): TFunction {
  return ((key: string, opts?: { count?: number; version?: string }) =>
    (dict[key] ?? key)
      .replace("{{count}}", String(opts?.count))
      .replace("{{version}}", String(opts?.version))) as TFunction;
}

const t = makeT(zh);
const zero: TrayHealth = { failed: 0, reconnecting: 0, connected: 0, connecting: 0 };

const expectedKeys = (d: TrayMenuDescription) => Object.keys(d.labels);

describe("buildTrayMenuDescription", () => {
  it("omits conditional items with nothing to report", () => {
    const d = buildTrayMenuDescription(t, zero, null);
    expect(d.labels.failed).toBeUndefined();
    expect(d.labels.update).toBeUndefined();
    expect(d.labels.quit).toBe("退出");
    expect(expectedKeys(d)).toEqual([
      "show",
      "connectAll",
      "disconnectAll",
      "autostart",
      "lightweight",
      "quit",
    ]);
    expect(d.tooltip).toBe("SSH 隧道管理器");
  });

  it("adds the failed item while red lights exist", () => {
    const d = buildTrayMenuDescription(t, { ...zero, failed: 2 }, null);
    expect(d.labels.failed).toBe("2 条隧道失败");
    expect(d.tooltip).toContain("2 条失败");
  });

  it("counts connected + reconnecting + connecting towards quit, excluding failed", () => {
    const d = buildTrayMenuDescription(
      t,
      { failed: 3, reconnecting: 2, connected: 4, connecting: 1 },
      null,
    );
    expect(d.labels.quit).toBe("退出（将断开 7 条隧道）");
    // Failed turns count as down, not as "will disconnect".
    expect(
      buildTrayMenuDescription(t, { ...zero, failed: 3 }, null).labels.quit,
    ).toBe("退出");
  });

  it("adds the update item only while an available version is supplied", () => {
    const d = buildTrayMenuDescription(t, zero, "2.3.0");
    expect(d.labels.update).toBe("发现新版本 v2.3.0");
    expect(buildTrayMenuDescription(t, zero, null).labels.update).toBeUndefined();
  });

  it("handles a missing health snapshot like all-zero counts", () => {
    const d = buildTrayMenuDescription(t, null, null);
    expect(d.labels.failed).toBeUndefined();
    expect(d.labels.quit).toBe("退出");
  });

  it("follows the language", () => {
    const d = buildTrayMenuDescription(
      makeT(en),
      { failed: 1, reconnecting: 1, connected: 2, connecting: 1 },
      "2.3.0",
    );
    expect(d.labels).toEqual({
      show: "Show main window",
      failed: "1 failed tunnels",
      connectAll: "Connect all",
      disconnectAll: "Disconnect all",
      autostart: "Launch at login",
      lightweight: "Lightweight mode",
      update: "New version v2.3.0 available",
      quit: "Quit (disconnects 4 tunnels)",
    });
  });

  it("produces a stable serialization when the inputs are unchanged", () => {
    const health = { failed: 1, reconnecting: 0, connected: 1, connecting: 0 };
    const a = buildTrayMenuDescription(t, health, "2.3.0");
    const b = buildTrayMenuDescription(t, { ...health }, "2.3.0");
    expect(JSON.stringify(a.labels)).toBe(JSON.stringify(b.labels));
    expect(a.tooltip).toBe(b.tooltip);
  });
});
