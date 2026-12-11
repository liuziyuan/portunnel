import type { ForwardSpec, TunnelInfo } from "../types";

export interface PortConflict {
  port: number;
  /** Other configured tunnels that also listen on this local port. */
  others: { id: string; name: string }[];
  /** How many of the candidate's own rules use this port. */
  selfCount: number;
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
  for (const [port, selfCount] of ownCounts) {
    const others = tunnels
      .filter((t) => t.config.id !== candidate.id)
      .filter((t) => t.config.forwards.some((f) => listensLocally(f) && f.local_port === port))
      .map((t) => ({ id: t.config.id, name: t.config.name }));
    if (selfCount > 1 || others.length > 0) {
      conflicts.push({ port, others, selfCount });
    }
  }

  return conflicts.sort((a, b) => a.port - b.port);
}
