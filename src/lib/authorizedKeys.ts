// Pure helpers for the authorized-keys panel (B9/B10) and jump-test failure
// advice (B3.4). No Tauri imports: everything here is unit-testable (the
// panel component feeds it data from list_authorized_keys / list_public_keys
// and computeKeyFingerprint).

import type { AuthorizedKeyEntry, JumpTestOutcomeKind } from "../types";

// ─── Failure advice (B3.4) ───────────────────────────────────────────────────

/**
 * i18n key of the actionable advice for a test outcome kind. The internal
 * fallback kind "failed" shares the generic network advice (same failed row
 * state + persistent banner per the master ruling).
 */
export function testAdviceKey(kind: JumpTestOutcomeKind): string {
  switch (kind) {
    case "timeout":
      return "jumpHosts.test.adviceTimeout";
    case "auth":
      return "jumpHosts.test.adviceAuth";
    case "hostKey":
      return "jumpHosts.test.adviceHostKey";
    case "unreachable":
    case "failed":
    default:
      return "jumpHosts.test.adviceUnreachable";
  }
}

// ─── Local key matching (B9.3) ───────────────────────────────────────────────

export type LocalKeyMatch =
  | { kind: "default" } // the current default private key IS this key
  | { kind: "file"; name: string } // matches a local public key file
  | { kind: "orphan" }; // no local match

/** One local .pub the panel already fingerprinted. */
export interface LocalKeyCandidate {
  /** File name as listed (e.g. "id_ed25519.pub"). */
  name: string;
  /** SHA256 fingerprint (computeKeyFingerprint output); "" when unavailable. */
  fingerprint: string;
  /** Whether the paired private key exists next to it. */
  hasPrivate: boolean;
}

/**
 * Default private key preference order — mirrors the backend `key_paths`
 * sequence (bare names, no .pub extension).
 */
export const DEFAULT_KEY_ORDER: readonly string[] = [
  "id_ed25519",
  "id_rsa",
  "id_ecdsa",
  "id_ed25519_sk",
  "id_ecdsa_sk",
];

/**
 * Match a remote entry's fingerprint against the local keys (B9.3). The
 * "current default key" is the first entry in DEFAULT_KEY_ORDER that exists
 * locally WITH its private half; when the remote fingerprint equals that
 * key's fingerprint the entry is the default. Otherwise any fingerprint
 * match names the local file; nothing matching is an orphan. An unavailable
 * remote fingerprint can never match anything → orphan (the panel renders
 * such rows as "fingerprint unavailable" and keeps them undeletable, same as
 * unparseable lines).
 */
export function matchLocalKey(
  fingerprint: string,
  candidates: readonly LocalKeyCandidate[],
  defaultOrder: readonly string[] = DEFAULT_KEY_ORDER,
): LocalKeyMatch {
  if (!fingerprint) return { kind: "orphan" };

  // The default key: first name in the preference order that exists locally
  // with its private half.
  const defaultCandidate = defaultOrder
    .map((stem) =>
      candidates.find(
        (c) => c.name === `${stem}.pub` && c.hasPrivate && c.fingerprint,
      ),
    )
    .find(Boolean);
  if (defaultCandidate && defaultCandidate.fingerprint === fingerprint) {
    return { kind: "default" };
  }

  const matched = candidates.find(
    (c) => c.fingerprint && c.fingerprint === fingerprint,
  );
  if (matched) return { kind: "file", name: matched.name };
  return { kind: "orphan" };
}

// ─── Line splitting (B9.3 display) ──────────────────────────────────────────

export interface SplitKeyLine {
  keyType: string;
  blob: string;
  comment: string;
}

/**
 * Split an authorized_keys line into type / blob / comment for display.
 * The first two whitespace-separated tokens are type and blob, everything
 * after is the comment (may be empty). Structurally identical to the
 * backend's parse tokenization; used by the panel for unparseable rows and
 * as a display-side cross-check.
 */
export function splitKeyLine(line: string): SplitKeyLine {
  const parts = line.trim().split(/\s+/);
  return {
    keyType: parts[0] ?? "",
    blob: parts[1] ?? "",
    comment: parts.length > 2 ? parts.slice(2).join(" ") : "",
  };
}

// ─── Row deletability (B9.3/B9.4) ───────────────────────────────────────────

/**
 * A row may be selected for deletion only when it parsed remotely AND a
 * fingerprint is available — the delete command matches whole lines, but a
 * row the panel cannot identify must never be deletable (H1, conservative).
 */
export function isDeletableEntry(entry: AuthorizedKeyEntry): boolean {
  return entry.parse_ok;
}

// ─── Delete confirmation variant (B9.4) ─────────────────────────────────────

export type DeleteConfirmVariant = "plain" | "default" | "all";

/**
 * Which delete confirmation copy the panel must show (B9.4): "all" when the
 * selection covers every deletable entry, "default" when it contains the
 * key of the current default private key — both carry the strong warning
 * that the host could become unreachable if no password login remains — and
 * "plain" otherwise. Pure and unit-testable (§5.7).
 */
export function deleteConfirmVariant(
  selected: readonly string[],
  entries: readonly AuthorizedKeyEntry[],
  matches: ReadonlyMap<string, LocalKeyMatch>,
): DeleteConfirmVariant {
  const deletable = entries.filter((e) => e.parse_ok);
  const coversAll =
    deletable.length > 0 && deletable.every((e) => selected.includes(e.line));
  if (coversAll) return "all";
  if (selected.some((line) => matches.get(line)?.kind === "default")) {
    return "default";
  }
  return "plain";
}
