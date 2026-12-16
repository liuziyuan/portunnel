import type { ForwardSpec, TunnelInfo } from "../types";

export interface PortConflict {
  port: number;
  /** Other configured tunnels that also listen on this local port. */
  others: { id: string; name: string }[];
  /** How many of the candidate's own rules use this port. */
  selfCount: number;
  /**
   * First port above `port` that no known tunnel listens on (0 when the
   * range is exhausted, which is practically unreachable). Only avoids
   * ports used by tunnels in this app, not system-wide listeners.
   */
  suggestion: number;
}

/**
 * A rule occupies a local port only when it is a local/dynamic forward with a
 * concrete port (0 = OS-assigned, never conflicts). Remote rules listen on the
 * server and unknown kinds (from a newer version) are not run here at all.
 *
 * bind_all is deliberately ignored: 0.0.0.0:port and 127.0.0.1:port cannot
 * coexist on one machine, so the port number alone decides the conflict.
 */
function listensLocally(f: ForwardSpec): boolean {
  return (f.kind === "local" || f.kind === "dynamic") && f.local_port > 0;
}

/**
 * Find local-port conflicts for a tunnel about to be saved.
 *
 * `candidate.id` excludes the tunnel itself when editing. Conflicts are
 * reported per port, sorted ascending, and never block saving — the caller
 * surfaces them as a non-blocking warning.
 */
export function findPortConflicts(
  candidate: { id?: string; forwards: ForwardSpec[] },
  tunnels: readonly TunnelInfo[],
): PortConflict[] {
  const ownCounts = new Map<number, number>();
  for (const f of candidate.forwards) {
    if (!listensLocally(f)) continue;
    ownCounts.set(f.local_port, (ownCounts.get(f.local_port) ?? 0) + 1);
  }

  const conflicts: PortConflict[] = [];

  // Ports to avoid when suggesting an alternative: everything the other
  // tunnels listen on locally, plus the candidate's own rules (so the
  // suggestion cannot collide with a sibling rule of the same tunnel).
  const occupied = new Set<number>();
  for (const t of tunnels) {
    if (t.config.id === candidate.id) continue;
    for (const f of t.config.forwards) {
      if (listensLocally(f)) occupied.add(f.local_port);
    }
  }
  for (const f of candidate.forwards) {
    if (listensLocally(f)) occupied.add(f.local_port);
  }

  const nextFreePort = (from: number): number => {
    for (let p = from + 1; p <= 65535; p += 1) {
      if (!occupied.has(p)) return p;
    }
    return 0;
  };

  for (const [port, selfCount] of ownCounts) {
    const others = tunnels
      .filter((t) => t.config.id !== candidate.id)
      .filter((t) => t.config.forwards.some((f) => listensLocally(f) && f.local_port === port))
      .map((t) => ({ id: t.config.id, name: t.config.name }));
    if (selfCount > 1 || others.length > 0) {
      conflicts.push({ port, others, selfCount, suggestion: nextFreePort(port) });
    }
  }

  return conflicts.sort((a, b) => a.port - b.port);
}
