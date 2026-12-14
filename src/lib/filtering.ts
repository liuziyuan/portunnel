/**
 * Shared data pipeline for both views (R3.1):
 *   tunnels → matchesTunnel → sortWithinGroup → buildGroups
 * List and card views render the same ProjectGroup[], so search, state,
 * label filters, sorting, collapsing and bulk ranges always agree.
 */

import { resolveHops, type TunnelInfo, type TunnelState } from "../types";

export type StateBucket =
  | "all"
  | "connected"
  | "connecting"
  | "failed"
  | "disconnected";

export type LabelMatchMode = "and" | "any";

export interface TunnelFilter {
  query: string;
  state: StateBucket;
  /** Logical label keys, expected lowercase; matching is case-insensitive. */
  labels: readonly string[];
  matchMode: LabelMatchMode;
}

/** Sentinel group key for tunnels without a group (users cannot type \u0000). */
export const UNGROUPED_KEY = "\u0000ungrouped";

export interface ProjectGroup {
  key: string;
  isUngrouped: boolean;
  items: TunnelInfo[];
}

export interface LabelUsage {
  /** First-seen spelling, used for display and hue. */
  label: string;
  count: number;
}

export interface HealthSegment {
  bucket: Exclude<StateBucket, "all">;
  count: number;
}

export function bucketOf(state: TunnelState): Exclude<StateBucket, "all"> {
  switch (state.type) {
    case "Connected":
      return "connected";
    case "Connecting":
    case "Reconnecting":
    case "PasswordRequired":
      return "connecting";
    case "Failed":
      return "failed";
    default:
      return "disconnected";
  }
}

export function bucketCounts(
  tunnels: readonly TunnelInfo[],
): Record<StateBucket, number> {
  const counts: Record<StateBucket, number> = {
    all: tunnels.length,
    connected: 0,
    connecting: 0,
    failed: 0,
    disconnected: 0,
  };
  for (const t of tunnels) counts[bucketOf(t.state)]++;
  return counts;
}

/**
 * Case-insensitive substring search across name, group, environment, target,
 * jump chain, ports and labels (R7.3). `q` must already be trimmed+lowercased.
 */
export function matchesQuery(info: TunnelInfo, q: string): boolean {
  if (!q) return true;
  const fields: Array<string | null | undefined> = [
    info.config.name,
    info.config.group,
    info.config.environment,
    info.config.jump_host,
    ...resolveHops(info.config).flatMap((h) => [h.host, h.user]),
    ...info.config.forwards.map((f) => String(f.local_port)),
    ...info.config.forwards
      .filter((f) => f.kind === "local" || f.kind === "remote")
      .flatMap((f) => [f.remote_host, String(f.remote_port)]),
    ...(info.config.labels ?? []),
  ];
  return fields.some((s) => s != null && s.toLowerCase().includes(q));
}

export function matchesTunnel(info: TunnelInfo, filter: TunnelFilter): boolean {
  const q = filter.query.trim().toLowerCase();
  if (q && !matchesQuery(info, q)) return false;
  if (filter.state !== "all" && bucketOf(info.state) !== filter.state) {
    return false;
  }

  const selected = new Set(
    filter.labels.map((l) => l.trim().toLowerCase()).filter(Boolean),
  );
  if (selected.size === 0) return true;

  const owned = new Set(
    (info.config.labels ?? []).map((l) => l.toLowerCase()),
  );
  const picked = Array.from(selected);
  return filter.matchMode === "and"
    ? picked.every((l) => owned.has(l))
    : picked.some((l) => owned.has(l));
}

function stateRank(state: TunnelState): number {
  switch (state.type) {
    case "Failed":
      return 0;
    case "Connecting":
    case "Reconnecting":
    case "PasswordRequired":
      return 1;
    case "Connected":
      return 2;
    default:
      return 3;
  }
}

/** Ordering inside a group: list prioritizes state, cards stay name-stable. */
export type WithinGroupOrder = "state" | "name";

/** Failed → connecting → connected → disconnected; ties by name (zh) (R7.1). */
export function sortWithinGroup(
  items: readonly TunnelInfo[],
  order: WithinGroupOrder = "state",
): TunnelInfo[] {
  return [...items].sort((a, b) => {
    if (order === "state") {
      const rank = stateRank(a.state) - stateRank(b.state);
      if (rank !== 0) return rank;
    }
    return a.config.name.localeCompare(b.config.name, "zh");
  });
}

/**
 * Group ordering (R7.2): saved order first, unlisted groups alphabetically,
 * ungrouped last. Items inside each group are sorted by sortWithinGroup.
 */
export function buildGroups(
  tunnels: readonly TunnelInfo[],
  groupOrder: readonly string[],
  order: WithinGroupOrder = "state",
): ProjectGroup[] {
  const map = new Map<string, TunnelInfo[]>();
  for (const t of tunnels) {
    const group = t.config.group?.trim();
    const key = group ? group : UNGROUPED_KEY;
    const list = map.get(key);
    if (list) list.push(t);
    else map.set(key, [t]);
  }

  const rank = new Map(groupOrder.map((g, i) => [g, i]));
  return Array.from(map.entries())
    .map(([key, items]) => ({
      key,
      isUngrouped: key === UNGROUPED_KEY,
      items: sortWithinGroup(items, order),
    }))
    .sort((a, b) => {
      if (a.isUngrouped) return 1;
      if (b.isUngrouped) return -1;
      const ra = rank.get(a.key);
      const rb = rank.get(b.key);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      return a.key.localeCompare(b.key, "zh");
    });
}

/**
 * A group is visible when it has matching items. While any filter is active
 * every matching group is force-expanded; otherwise the persisted collapse
 * set applies (R4.4).
 */
export function groupVisible(
  itemCount: number,
  filtering: boolean,
  collapsed: ReadonlySet<string>,
  key: string,
): { visible: boolean; collapsed: boolean } {
  return {
    visible: itemCount > 0,
    collapsed: !filtering && collapsed.has(key),
  };
}

/**
 * Global label usage across all tunnels, keyed lowercase so case variants
 * collapse into one logical label; the first-seen spelling is kept for display.
 */
export function countLabelUsage(
  tunnels: readonly TunnelInfo[],
): Map<string, LabelUsage> {
  const usage = new Map<string, LabelUsage>();
  for (const t of tunnels) {
    for (const label of t.config.labels ?? []) {
      const key = label.toLowerCase();
      const prev = usage.get(key);
      if (prev) prev.count += 1;
      else usage.set(key, { label, count: 1 });
    }
  }
  return usage;
}

/**
 * Health bar segments in fixed order Connected → Connecting → Failed →
 * Disconnected. Zero-count buckets are omitted (R4.2).
 */
export function healthSegments(
  items: readonly TunnelInfo[],
): HealthSegment[] {
  const counts: Record<Exclude<StateBucket, "all">, number> = {
    connected: 0,
    connecting: 0,
    failed: 0,
    disconnected: 0,
  };
  for (const t of items) counts[bucketOf(t.state)]++;
  const order: Array<Exclude<StateBucket, "all">> = [
    "connected",
    "connecting",
    "failed",
    "disconnected",
  ];
  return order
    .filter((bucket) => counts[bucket] > 0)
    .map((bucket) => ({ bucket, count: counts[bucket] }));
}
