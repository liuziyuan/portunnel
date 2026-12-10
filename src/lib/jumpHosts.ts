// Pure helpers for the jump host library: normalization, validation, usage
// counting and alias lookup. Mirrors the Rust rules in model.rs; the backend
// stays the final authority and returns translatable Msg codes.

import type { JumpHost, JumpHostInput, TunnelConfig } from "../types";

export const MAX_JUMP_HOST_ALIAS_CHARS = 32;
export const MAX_JUMP_HOST_NOTE_CHARS = 200;

export type JumpHostField =
  | "alias"
  | "user"
  | "host"
  | "port"
  | "identityFile"
  | "note";

export interface JumpHostFieldError {
  field: JumpHostField;
  /** Translation key under jumpHosts.validate.* */
  code: string;
  params?: Record<string, unknown>;
}

/** Trim text fields; a blank optional value becomes null. Port is untouched. */
export function normalizeJumpHostInput(input: JumpHostInput): JumpHostInput {
  const optional = (value: string | null | undefined): string | null => {
    const trimmed = (value ?? "").trim();
    return trimmed === "" ? null : trimmed;
  };
  return {
    alias: input.alias.trim(),
    user: input.user.trim(),
    host: input.host.trim(),
    port: input.port,
    identity_file: optional(input.identity_file),
    note: optional(input.note),
  };
}

function containsForbiddenQuoteBackslash(value: string): boolean {
  return /['"\\]/.test(value);
}

/**
 * Validate the jump host form. Returns every field error so the editor can
 * show all hints at once. Rule order matches the Rust backend:
 * alias → user → host → port → identity → note.
 */
export function validateJumpHost(
  input: JumpHostInput,
  hosts: readonly JumpHost[],
  selfId?: string,
): JumpHostFieldError[] {
  const errors: JumpHostFieldError[] = [];
  const alias = input.alias.trim();
  if (!alias) {
    errors.push({ field: "alias", code: "jumpHosts.validate.aliasRequired" });
  } else if ([...alias].length > MAX_JUMP_HOST_ALIAS_CHARS) {
    errors.push({
      field: "alias",
      code: "jumpHosts.validate.aliasTooLong",
      params: { max: MAX_JUMP_HOST_ALIAS_CHARS },
    });
  } else if (
    hosts.some(
      (h) =>
        h.id !== selfId &&
        h.alias.toLowerCase() === alias.toLowerCase(),
    )
  ) {
    errors.push({
      field: "alias",
      code: "jumpHosts.validate.aliasDuplicate",
      params: { alias },
    });
  }

  const user = input.user.trim();
  if (!user) {
    errors.push({ field: "user", code: "jumpHosts.validate.userRequired" });
  } else if (/\s/.test(user)) {
    errors.push({ field: "user", code: "jumpHosts.validate.userNoSpaces" });
  } else if (containsForbiddenQuoteBackslash(user)) {
    errors.push({
      field: "user",
      code: "jumpHosts.validate.userForbiddenChars",
    });
  }

  const host = input.host.trim();
  if (!host) {
    errors.push({ field: "host", code: "jumpHosts.validate.hostRequired" });
  } else {
    if (/\s/.test(host)) {
      errors.push({ field: "host", code: "jumpHosts.validate.hostNoSpaces" });
    }
    if (host.includes("@")) {
      errors.push({ field: "host", code: "jumpHosts.validate.hostNoAtSign" });
    }
    if (host.includes("[") || host.includes("]")) {
      errors.push({ field: "host", code: "jumpHosts.validate.hostNoBrackets" });
    }
    if (containsForbiddenQuoteBackslash(host)) {
      errors.push({
        field: "host",
        code: "jumpHosts.validate.hostForbiddenChars",
      });
    }
  }

  if (
    !Number.isInteger(input.port) ||
    input.port < 1 ||
    input.port > 65535
  ) {
    errors.push({ field: "port", code: "jumpHosts.validate.portRange" });
  }

  const identity = (input.identity_file ?? "").trim();
  if (identity && containsForbiddenQuoteBackslash(identity)) {
    errors.push({
      field: "identityFile",
      code: "jumpHosts.validate.identityForbiddenChars",
    });
  }

  const note = (input.note ?? "").trim();
  if ([...note].length > MAX_JUMP_HOST_NOTE_CHARS) {
    errors.push({
      field: "note",
      code: "jumpHosts.validate.noteTooLong",
      params: { max: MAX_JUMP_HOST_NOTE_CHARS },
    });
  }

  return errors;
}

/** Structural shape shared by TunnelInfo and raw configs. */
export type TunnelLike = { config: TunnelConfig };

/** Number of non-manual tunnels linking to `id`, computed live. */
export function countJumpHostUsage(
  tunnels: readonly TunnelLike[],
  id: string,
): number {
  return tunnels.filter(
    (t) => !t.config.jump_host_manual && t.config.jump_host_id === id,
  ).length;
}

export function jumpHostById(
  hosts: readonly JumpHost[],
): Map<string, JumpHost> {
  return new Map(hosts.map((h) => [h.id, h]));
}

/**
 * Display alias for a tunnel's jump link. Manual tunnels, missing links and
 * dangling ids return null (the UI shows no marker in those cases).
 */
export function aliasFor(
  config: TunnelConfig,
  byId: ReadonlyMap<string, JumpHost>,
): string | null {
  if (config.jump_host_manual || !config.jump_host_id) return null;
  return byId.get(config.jump_host_id)?.alias ?? null;
}
