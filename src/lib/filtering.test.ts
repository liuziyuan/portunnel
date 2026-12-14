import { describe, expect, it } from "vitest";
import type { TunnelConfig, TunnelInfo, TunnelState } from "../types";
import {
  UNGROUPED_KEY,
  bucketOf,
  bucketCounts,
  buildGroups,
  countLabelUsage,
  groupVisible,
  healthSegments,
  matchesTunnel,
  sortWithinGroup,
  type TunnelFilter,
} from "./filtering";

function config(overrides: Partial<TunnelConfig> & { name: string }): TunnelConfig {
  return {
    id: overrides.name,
    raw_command: "ssh -L 1:h:2 j",
    jump_user: "u",
    jump_host: "jump",
    jump_port: 22,
    forwards: [],
    bind_all: false,
    identity_file: null,
    auto_reconnect: true,
    group: null,
    environment: null,
    labels: [],
    ...overrides,
  };
}

function tunnel(
  name: string,
  state: TunnelState = { type: "Disconnected" },
  overrides: Partial<TunnelConfig> = {},
): TunnelInfo {
  return { config: config({ name, ...overrides }), state };
}

const filter = (overrides: Partial<TunnelFilter> = {}): TunnelFilter => ({
  query: "",
  state: "all",
  labels: [],
  matchMode: "and",
  ...overrides,
});

describe("bucketOf", () => {
  it("maps fine states onto the chip buckets", () => {
    expect(bucketOf({ type: "Connected" })).toBe("connected");
    expect(bucketOf({ type: "Connecting" })).toBe("connecting");
    expect(bucketOf({ type: "Reconnecting" })).toBe("connecting");
    expect(bucketOf({ type: "PasswordRequired" })).toBe("connecting");
    expect(bucketOf({ type: "Failed", message: { code: "tunnelNotFound" } })).toBe(
      "failed",
    );
    expect(bucketOf({ type: "Disconnected" })).toBe("disconnected");
  });

  it("counts buckets over all tunnels", () => {
    const counts = bucketCounts([
      tunnel("a", { type: "Connected" }),
      tunnel("b", { type: "Failed", message: { code: "tunnelNotFound" } }),
      tunnel("c", { type: "Reconnecting" }),
    ]);
    expect(counts).toEqual({
      all: 3,
      connected: 1,
      connecting: 1,
      failed: 1,
      disconnected: 0,
    });
  });
});

describe("matchesTunnel", () => {
  const t = tunnel("alpha", { type: "Connected" }, {
    group: "GI",
    environment: "PROD",
    labels: ["Dev", "支付"],
    forwards: [
      { local_port: 5432, remote_host: "db.internal", remote_port: 5432, kind: "local" },
    ],
    jump_host: "jump.example.com",
  });

  it("matches search fields including labels", () => {
    expect(matchesTunnel(t, filter({ query: "alpha" }))).toBe(true);
    expect(matchesTunnel(t, filter({ query: "gi" }))).toBe(true);
    expect(matchesTunnel(t, filter({ query: "prod" }))).toBe(true);
    expect(matchesTunnel(t, filter({ query: "db.internal" }))).toBe(true);
    expect(matchesTunnel(t, filter({ query: "5432" }))).toBe(true);
    expect(matchesTunnel(t, filter({ query: "dev" }))).toBe(true);
    expect(matchesTunnel(t, filter({ query: "支付" }))).toBe(true);
    expect(matchesTunnel(t, filter({ query: "missing" }))).toBe(false);
  });

  it("requires every selected label in AND mode", () => {
    expect(matchesTunnel(t, filter({ labels: ["dev", "支付"] }))).toBe(true);
    expect(matchesTunnel(t, filter({ labels: ["dev", "ops"] }))).toBe(false);
  });

  it("accepts any selected label in ANY mode", () => {
    expect(
      matchesTunnel(t, filter({ labels: ["dev", "ops"], matchMode: "any" })),
    ).toBe(true);
    expect(
      matchesTunnel(t, filter({ labels: ["ops", "infra"], matchMode: "any" })),
    ).toBe(false);
  });

  it("matches labels case-insensitively", () => {
    expect(matchesTunnel(t, filter({ labels: ["DEV"] }))).toBe(true);
  });

  it("ANDs search, state and labels together", () => {
    expect(
      matchesTunnel(
        t,
        filter({ query: "alpha", state: "connected", labels: ["dev"] }),
      ),
    ).toBe(true);
    expect(
      matchesTunnel(
        t,
        filter({ query: "alpha", state: "failed", labels: ["dev"] }),
      ),
    ).toBe(false);
    expect(
      matchesTunnel(
        t,
        filter({ query: "beta", state: "connected", labels: ["dev"] }),
      ),
    ).toBe(false);
  });

  it("returns false for a filter that matches nothing", () => {
    expect(matchesTunnel(t, filter({ query: "nope", labels: ["nope"] }))).toBe(false);
  });
});

describe("sortWithinGroup", () => {
  it("orders failed → connecting → connected → disconnected, then by name", () => {
    const items = [
      tunnel("d", { type: "Disconnected" }),
      tunnel("c2", { type: "Connected" }),
      tunnel("c1", { type: "Connected" }),
      tunnel("r", { type: "Reconnecting" }),
      tunnel("f", { type: "Failed", message: { code: "tunnelNotFound" } }),
    ];
    expect(sortWithinGroup(items).map((t) => t.config.name)).toEqual([
      "f",
      "r",
      "c1",
      "c2",
      "d",
    ]);
  });

  it("name order ignores state so cards never jump when a tunnel connects", () => {
    const items = [
      tunnel("d", { type: "Disconnected" }),
      tunnel("c", { type: "Connected" }),
      tunnel("f", { type: "Failed", message: { code: "tunnelNotFound" } }),
    ];
    expect(sortWithinGroup(items, "name").map((t) => t.config.name)).toEqual([
      "c",
      "d",
      "f",
    ]);
  });

  it("does not mutate the input array", () => {
    const items = [
      tunnel("b", { type: "Connected" }),
      tunnel("a", { type: "Disconnected" }),
    ];
    const copy = [...items];
    sortWithinGroup(items);
    expect(items).toEqual(copy);
  });
});

describe("buildGroups", () => {
  it("uses saved order, then alphabetical, with ungrouped last", () => {
    const items = [
      tunnel("u1", { type: "Disconnected" }, { group: null }),
      tunnel("z1", { type: "Disconnected" }, { group: "Zeta" }),
      tunnel("g1", { type: "Disconnected" }, { group: "Gamma" }),
      tunnel("a1", { type: "Disconnected" }, { group: "Alpha" }),
    ];
    const groups = buildGroups(items, ["Gamma"]);
    expect(groups.map((g) => g.key)).toEqual([
      "Gamma",
      "Alpha",
      "Zeta",
      UNGROUPED_KEY,
    ]);
    expect(groups[3].isUngrouped).toBe(true);
  });

  it("sorts items within each group by state then name", () => {
    const groups = buildGroups(
      [
        tunnel("zz", { type: "Connected" }, { group: "G" }),
        tunnel("aa", { type: "Failed", message: { code: "tunnelNotFound" } }, { group: "G" }),
      ],
      [],
    );
    expect(groups).toHaveLength(1);
    expect(groups[0].items.map((t) => t.config.name)).toEqual(["aa", "zz"]);
  });
});

describe("groupVisible", () => {
  it("hides empty groups", () => {
    expect(groupVisible(0, false, new Set(), "G").visible).toBe(false);
  });

  it("forces expansion while filtering, then restores the collapse set", () => {
    const collapsed = new Set(["G"]);
    expect(groupVisible(2, false, collapsed, "G").collapsed).toBe(true);
    expect(groupVisible(2, true, collapsed, "G").collapsed).toBe(false);
    // Clearing the filter restores the persisted collapse state.
    expect(groupVisible(2, false, collapsed, "G").collapsed).toBe(true);
  });
});

describe("countLabelUsage", () => {
  it("merges case variants and keeps the first spelling", () => {
    const usage = countLabelUsage([
      tunnel("a", undefined, { labels: ["Dev", "prod"] }),
      tunnel("b", undefined, { labels: ["dev", "prod", "DEV"] }),
    ]);
    expect(usage.get("dev")).toEqual({ label: "Dev", count: 3 });
    expect(usage.get("prod")).toEqual({ label: "prod", count: 2 });
  });
});

describe("healthSegments", () => {
  it("aggregates in fixed order and omits zero-count buckets", () => {
    const segments = healthSegments([
      tunnel("a", { type: "Connected" }),
      tunnel("b", { type: "Connected" }),
      tunnel("c", { type: "Failed", message: { code: "tunnelNotFound" } }),
      tunnel("d", { type: "Disconnected" }),
    ]);
    expect(segments).toEqual([
      { bucket: "connected", count: 2 },
      { bucket: "failed", count: 1 },
      { bucket: "disconnected", count: 1 },
    ]);
  });

  it("recomputes from the current item states", () => {
    const items = [tunnel("a", { type: "Connected" })];
    expect(healthSegments(items)).toEqual([{ bucket: "connected", count: 1 }]);
    items[0] = tunnel("a", { type: "Failed", message: { code: "tunnelNotFound" } });
    expect(healthSegments(items)).toEqual([{ bucket: "failed", count: 1 }]);
  });
});
