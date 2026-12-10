import type { ForwardSpec } from "../types";

/** Minimal translation function shape shared by render and non-render paths. */
export type Translate = (key: string, params?: Record<string, unknown>) => string;

export interface ForwardSummary {
  /** Descriptions rendered in the cell/card. */
  shown: string[];
  /** How many descriptions were folded into "+N". */
  hidden: number;
  /** Every description, for the +N tooltip. */
  all: string[];
}

/** Cap a list of forward rules at `max` rendered lines (R3.7). */
export function summarizeForwards(
  forwards: readonly ForwardSpec[],
  max: number,
  describe: (f: ForwardSpec) => string,
): ForwardSummary {
  const all = forwards.map(describe);
  return {
    shown: all.slice(0, Math.max(0, max)),
    hidden: Math.max(0, all.length - max),
    all,
  };
}

/** Port-column text, preserving the existing remote/dynamic wording (R3.7). */
export function describePort(f: ForwardSpec, t: Translate): string {
  switch (f.kind) {
    case "remote":
      return (
        t("forward.remote", {
          bind: f.remote_bind ? `${f.remote_bind}:` : "",
          port: f.local_port,
        }) + (f.local_port === 0 ? t("forward.dynamicAlloc") : "")
      );
    case "local":
    case "dynamic":
      return `:${f.local_port}`;
    default:
      return "—";
  }
}

/** Target-column text; Dynamic shows SOCKS, Unknown stays unsupported. */
export function describeTarget(f: ForwardSpec, t: Translate): string {
  switch (f.kind) {
    case "dynamic":
      return t("forward.socks");
    case "local":
    case "remote":
      return `${f.remote_host}:${f.remote_port}`;
    default:
      return t("forward.unknown");
  }
}
