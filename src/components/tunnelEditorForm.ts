// Pure helpers for the tunnel editor form mode: form state shape,
// validation, ssh command assembly and config back-fill.
// No React dependency here; TunnelEditor.tsx wires these to inputs.

import type { JumpHost, TunnelConfig } from "../types.ts";

// One forward row in the form. Ports are strings to keep controlled inputs
// free of intermediate NaN states; validation converts to numbers.
export interface ForwardRow {
  localPort: string;
  remoteHost: string;
  remotePort: string;
}

/** Jump host source: linked library entry or inline manual entry. */
export type JumpMode = "library" | "manual";
/** Identity source for a linked tunnel: inherit the host default or override. */
export type IdentityMode = "inherit" | "override";

export interface EditorFormState {
  jumpMode: JumpMode;
  /** Selected library entry; "" = none. Ignored in manual mode. */
  jumpHostId: string;
  jumpUser: string;
  jumpHost: string; // bare address; IPv6 without brackets
  jumpPort: string;
  identityMode: IdentityMode;
  identityFile: string; // empty = not used / inherit
  forwards: ForwardRow[];
  bindAll: boolean;
}

/** Link metadata sent to the backend alongside the parsed config. */
export interface JumpLinkMeta {
  jump_host_id?: string;
  jump_host_manual: boolean;
  identity_override: boolean;
}

// Field-located validation error so the UI can render per-field red hints.
// `code` is a translation key under editor.validate.* — this module stays
// i18n-free; the UI translates at render time (see TunnelEditor ErrorHints).
export interface FormFieldError {
  field: string;
  code: string;
  params?: Record<string, unknown>;
}

// Assembly never returns a half-broken command: invalid input yields
// ok:false with the same field errors as validation.
export type FormToCommandResult =
  | { ok: true; command: string }
  | { ok: false; errors: FormFieldError[] };

export const EMPTY_FORM_STATE: EditorFormState = {
  jumpMode: "manual",
  jumpHostId: "",
  jumpUser: "",
  jumpHost: "",
  jumpPort: "22",
  identityMode: "override",
  identityFile: "",
  forwards: [{ localPort: "", remoteHost: "", remotePort: "" }],
  bindAll: false,
};

// Strip surrounding brackets so the form stores the bare IPv6 address;
// assembly adds brackets back when the host contains ":" (round-trip safe
// because the parser strips brackets only for bracketed hosts).
export function stripHostBrackets(host: string): string {
  if (host.startsWith("[") && host.endsWith("]")) {
    return host.slice(1, -1);
  }
  return host;
}

// Digits only, integer, 1..65535. Returns null when invalid.
function parsePort(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
  return n;
}

// Characters that break shell-words tokenization (POSIX quoting and
// backslash escaping) or the parser's destination/spec splitting. Assembly
// never escapes them, so any of them would silently corrupt or break the
// saved command (review S1). Applies to all four free-text fields.
const FORBIDDEN_QUOTE_BACKSLASH_RE = /['"\\]/;

/** The library entry selected by the form, if any. */
export function selectedJumpHost(
  s: EditorFormState,
  hosts: readonly JumpHost[],
): JumpHost | undefined {
  if (s.jumpMode !== "library" || !s.jumpHostId) return undefined;
  return hosts.find((h) => h.id === s.jumpHostId);
}

/**
 * Library mode inherits by default. An "override" choice only means anything
 * when a path is actually present; an empty path must fall back to inherit so
 * the backend materializes the jump host's default identity (B4.2/B6.1).
 */
function libraryIdentityMode(s: EditorFormState): IdentityMode {
  if (s.identityMode === "override" && s.identityFile.trim() === "") {
    return "inherit";
  }
  return s.identityMode;
}

/** Switch between library and manual entry, keeping identity intent sane. */
export function switchJumpMode(
  s: EditorFormState,
  mode: JumpMode,
): EditorFormState {
  if (mode === "manual") {
    return { ...s, jumpMode: "manual", identityMode: "override" };
  }
  return { ...s, jumpMode: "library", identityMode: libraryIdentityMode(s) };
}

/** Select a library host (or clear the selection with `undefined`). */
export function selectJumpHost(
  s: EditorFormState,
  host: JumpHost | undefined,
): EditorFormState {
  const next: EditorFormState = {
    ...s,
    jumpMode: "library",
    jumpHostId: host?.id ?? "",
  };
  if (!host) return next;
  return {
    ...next,
    jumpUser: host.user,
    jumpHost: host.host,
    jumpPort: String(host.port),
    identityMode: libraryIdentityMode(s),
  };
}

/**
 * Validate the form. Library mode only requires an existing selected host —
 * its snapshot fields are not user-editable. Manual mode keeps the legacy
 * username/host/port rules.
 */
export function validateFormState(
  s: EditorFormState,
  hosts: readonly JumpHost[],
): FormFieldError[] {
  const errors: FormFieldError[] = [];

  if (s.jumpMode === "library") {
    if (!selectedJumpHost(s, hosts)) {
      errors.push({ field: "jumpHostId", code: "editor.jumpHostRequired" });
    }
  } else {
    const jumpUser = s.jumpUser.trim();
    if (!jumpUser) {
      errors.push({ field: "jumpUser", code: "editor.validate.usernameRequired" });
    } else if (/\s/.test(jumpUser)) {
      errors.push({ field: "jumpUser", code: "editor.validate.usernameNoSpaces" });
    } else if (FORBIDDEN_QUOTE_BACKSLASH_RE.test(jumpUser)) {
      errors.push({ field: "jumpUser", code: "editor.validate.usernameForbiddenChars" });
    }

    const jumpHost = s.jumpHost.trim();
    if (!jumpHost) {
      errors.push({ field: "jumpHost", code: "editor.validate.jumpHostRequired" });
    } else {
      if (/\s/.test(jumpHost)) {
        errors.push({ field: "jumpHost", code: "editor.validate.jumpHostNoSpaces" });
      }
      if (jumpHost.includes("@")) {
        errors.push({ field: "jumpHost", code: "editor.validate.jumpHostNoAtSign" });
      }
      if (FORBIDDEN_QUOTE_BACKSLASH_RE.test(jumpHost)) {
        errors.push({ field: "jumpHost", code: "editor.validate.jumpHostForbiddenChars" });
      }
      if (jumpHost.includes("[") || jumpHost.includes("]")) {
        errors.push({ field: "jumpHost", code: "editor.validate.jumpHostNoBrackets" });
      }
    }

    if (parsePort(s.jumpPort.trim()) === null) {
      errors.push({ field: "jumpPort", code: "editor.validate.portRange" });
    }
  }

  if (s.forwards.length === 0) {
    errors.push({ field: "forwards", code: "editor.validate.forwardsRequired" });
  }

  s.forwards.forEach((f, i) => {
    if (parsePort(f.localPort.trim()) === null) {
      errors.push({
        field: `forwards[${i}].localPort`,
        code: "editor.validate.portRange",
      });
    }
    const remoteHost = f.remoteHost.trim();
    if (!remoteHost) {
      errors.push({
        field: `forwards[${i}].remoteHost`,
        code: "editor.validate.remoteHostRequired",
      });
    } else if (/\s/.test(remoteHost)) {
      errors.push({
        field: `forwards[${i}].remoteHost`,
        code: "editor.validate.remoteHostNoSpaces",
      });
    } else if (remoteHost.includes(":")) {
      errors.push({
        field: `forwards[${i}].remoteHost`,
        code: "editor.validate.remoteHostNoColon",
      });
    } else if (FORBIDDEN_QUOTE_BACKSLASH_RE.test(remoteHost)) {
      errors.push({
        field: `forwards[${i}].remoteHost`,
        code: "editor.validate.remoteHostForbiddenChars",
      });
    }
    if (parsePort(f.remotePort.trim()) === null) {
      errors.push({
        field: `forwards[${i}].remotePort`,
        code: "editor.validate.portRange",
      });
    }
  });

  // Inherit mode has no editable path, so there is nothing to validate.
  if (
    (s.jumpMode === "manual" || s.identityMode === "override") &&
    FORBIDDEN_QUOTE_BACKSLASH_RE.test(s.identityFile)
  ) {
    errors.push({ field: "identityFile", code: "editor.validate.identityFileForbiddenChars" });
  }

  return errors;
}

// Assemble the canonical command:
//   ssh [-g] [-p PORT] [-i PATH] -L SPEC1 [-L SPEC2 ...] USER@HOST
// - "-p" only when the port differs from the parser default 22;
// - identity path with spaces is wrapped in double quotes (a raw double
//   quote inside the path is rejected by validation);
// - linked+inherit omits -i: the backend materializes the host default;
// - jump host containing ":" is bracketed for IPv6 round-trip safety.
export function formToCommand(
  s: EditorFormState,
  hosts: readonly JumpHost[],
): FormToCommandResult {
  const errors = validateFormState(s, hosts);
  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const host = selectedJumpHost(s, hosts);
  const jumpUser = host ? host.user : s.jumpUser.trim();
  const jumpHost = host ? host.host : s.jumpHost.trim();
  const jumpPort = host ? String(host.port) : s.jumpPort.trim();

  const parts: string[] = ["ssh"];

  if (s.bindAll) {
    parts.push("-g");
  }

  if (Number(jumpPort) !== 22) {
    parts.push("-p", jumpPort);
  }

  const identityFile = s.identityFile.trim();
  const useIdentity =
    s.jumpMode === "manual" || s.identityMode === "override";
  if (useIdentity && identityFile) {
    parts.push(
      "-i",
      /\s/.test(identityFile) ? `"${identityFile}"` : identityFile,
    );
  }

  for (const f of s.forwards) {
    parts.push(
      "-L",
      `${f.localPort.trim()}:${f.remoteHost.trim()}:${f.remotePort.trim()}`,
    );
  }

  const hostPart = jumpHost.includes(":") ? `[${jumpHost}]` : jumpHost;
  parts.push(`${jumpUser}@${hostPart}`);

  return { ok: true, command: parts.join(" ") };
}

/** Link metadata derived from the form mode. */
export function formToJumpLink(
  s: EditorFormState,
  hosts: readonly JumpHost[],
): JumpLinkMeta {
  const host = selectedJumpHost(s, hosts);
  if (s.jumpMode === "library" && host) {
    return {
      jump_host_id: host.id,
      jump_host_manual: false,
      // Defensive guard: an empty override path cannot override anything, so
      // it must behave as inherit and let the backend materialize the default.
      identity_override:
        s.identityMode === "override" && s.identityFile.trim() !== "",
    };
  }
  return { jump_host_manual: true, identity_override: false };
}

/** Exact `(user, host, port)` match, used by command-tab link retention. */
export function matchJumpHostId(
  user: string,
  host: string,
  port: number,
  hosts: readonly JumpHost[],
): string | null {
  return hosts.find((h) => h.user === user && h.host === host && h.port === port)?.id ?? null;
}

// True when the user hasn't touched any field that carries intent. A pristine
// form (fresh "new tunnel" dialog) switching to the command tab is a normal
// move, not a failure: there is simply nothing to convert yet.
export function isFormBlank(s: EditorFormState): boolean {
  return (
    s.jumpMode === "manual" &&
    s.jumpUser.trim() === "" &&
    s.jumpHost.trim() === "" &&
    !s.bindAll &&
    s.identityFile.trim() === "" &&
    s.forwards.every((f) =>
      f.localPort.trim() === "" &&
      f.remoteHost.trim() === "" &&
      f.remotePort.trim() === "",
    )
  );
}

// Back-fill from an existing config (edit mode). A link that still resolves is
// preselected from the library; everything else becomes manual entry.
export function configToFormState(
  cfg: TunnelConfig,
  hosts: readonly JumpHost[],
): EditorFormState {
  const linked =
    !cfg.jump_host_manual &&
    cfg.jump_host_id != null &&
    hosts.find((h) => h.id === cfg.jump_host_id);
  return {
    jumpMode: linked ? "library" : "manual",
    jumpHostId: linked ? cfg.jump_host_id ?? "" : "",
    jumpUser: cfg.jump_user,
    jumpHost: stripHostBrackets(cfg.jump_host),
    jumpPort: String(cfg.jump_port),
    identityMode: linked && !cfg.identity_override ? "inherit" : "override",
    identityFile: cfg.identity_file ?? "",
    forwards: cfg.forwards.map((f) => ({
      localPort: String(f.local_port),
      remoteHost: f.remote_host,
      remotePort: String(f.remote_port),
    })),
    bindAll: cfg.bind_all,
  };
}

// Clone prefill: configToFormState with the forwards the form cannot express
// (-D/-R/unknown kinds) dropped — the command tab keeps the raw original.
export function duplicateFormState(
  cfg: TunnelConfig,
  hosts: readonly JumpHost[],
): EditorFormState {
  const base = configToFormState(cfg, hosts);
  return {
    ...base,
    forwards: cfg.forwards
      .filter((f) => f.kind === "local")
      .map((f) => ({
        localPort: String(f.local_port),
        remoteHost: f.remote_host,
        remotePort: String(f.remote_port),
      })),
  };
}
