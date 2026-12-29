/**
 * Rule kind. Known kinds are "local" | "dynamic" | "remote"; the backend may
 * also return a kind written by a newer app version, which this version
 * preserves but cannot run — hence the open string tail.
 */
export type ForwardKind = "local" | "dynamic" | "remote" | (string & {});

export interface ForwardSpec {
  local_port: number;
  remote_host: string;
  remote_port: number;
  /** Rule kind; the backend always serializes it (older JSON defaults to local). */
  kind: ForwardKind;
  /** Remote-only server-side bind address; absent means "localhost". */
  remote_bind?: string;
}

export interface Hop {
  user: string;
  host: string;
  port: number;
}

export interface TunnelConfig {
  id: string;
  name: string;
  raw_command: string;
  jump_user: string;
  jump_host: string;
  jump_port: number;
  /** Authoritative jump chain; absent on configs written by older versions. */
  hops?: Hop[];
  forwards: ForwardSpec[];
  bind_all: boolean;
  identity_file: string | null;
  auto_reconnect: boolean;
  group?: string | null;
  environment?: string | null;
  /** User-defined labels; absent on configs written by older versions. */
  labels?: string[];
  /** Link to a jump host in the library; absent = no link. */
  jump_host_id?: string | null;
  /** Explicit manual entry — never adopted by the automatic migration. */
  jump_host_manual?: boolean;
  /** True when identity_file is a per-tunnel override. */
  identity_override?: boolean;
}

/** Reusable jump host library entry. */
export interface JumpHost {
  id: string;
  alias: string;
  user: string;
  host: string;
  /** Bare address; IPv6 without brackets. */
  port: number;
  identity_file?: string | null;
  note?: string | null;
}

/** User-supplied jump host form values; the id is server-generated. */
export interface JumpHostInput {
  alias: string;
  user: string;
  host: string;
  port: number;
  identity_file?: string | null;
  note?: string | null;
}

export interface JumpHostSaveResult {
  host: JumpHost;
  affected_tunnels: number;
  warnings: LocalizedMessage[];
}

/** Jump-link metadata sent when creating/updating a tunnel. */
export interface TunnelJumpLink {
  jump_host_id?: string | null;
  manual: boolean;
  identity_override: boolean;
}
/**
 * Jump chain for display: the authoritative `hops`, else a single hop
 * synthesized from the legacy mirror fields (v1.4 and earlier configs).
 */
export function resolveHops(config: TunnelConfig): Hop[] {
  if (config.hops && config.hops.length > 0) return config.hops;
  if (config.jump_host) {
    return [{ user: config.jump_user, host: config.jump_host, port: config.jump_port }];
  }
  return [];
}

/**
 * Structured backend message, field-identical with the Rust `Msg` enum in
 * src-tauri/src/model.rs (C1). Adjacently tagged: `{ code, params? }`.
 * The discriminated union locks the code spelling at compile time.
 */
export type Msg =
  | { code: "noSupportedForwards" }
  | { code: "missingJumpConfig" }
  | { code: "reconnectRequested" }
  | { code: "sshSessionClosed" }
  | { code: "sshChannelError" }
  | { code: "bindFailed"; params: { addr: string; detail: string } }
  | { code: "remoteForwardTimeout"; params: { port: number; timeoutSecs: number } }
  | { code: "remotePortDenied"; params: { port: number } }
  | { code: "remoteForwardFailed"; params: { port: number; detail: string } }
  | { code: "remotePortOutOfRange"; params: { port: number } }
  | { code: "remotePortAllocated"; params: { addr: string; port: number } }
  | {
      code: "jumpConnectTimeout";
      params: { host: string; port: number; timeoutSecs: number };
    }
  | { code: "jumpConnectFailed"; params: { detail: string } }
  | {
      code: "hopChannelOpenFailed";
      params: { host: string; port: number; detail: string };
    }
  | {
      code: "hopConnectFailed";
      params: { host: string; port: number; detail: string };
    }
  | {
      code: "hopConnectTimeout";
      params: { host: string; port: number; timeoutSecs: number };
    }
  | {
      code: "targetChannelOpenFailed";
      params: { host: string; port: number; detail: string };
    }
  | { code: "targetConnectFailed"; params: { detail: string } }
  | { code: "jumpKeyAuthError"; params: { detail: string } }
  | { code: "jumpPasswordPhaseError"; params: { detail: string } }
  | { code: "targetKeyAuthError"; params: { detail: string } }
  | { code: "targetPasswordPhaseError"; params: { detail: string } }
  | {
      code: "hopAuthFailed";
      params: { user: string; host: string; hopIndex?: number; hopTotal?: number };
    }
  | { code: "targetAuthFailed"; params: { host: string } }
  | {
      code: "pubkeyUploaded";
      params: { host: string; hopIndex?: number; hopTotal?: number };
    }
  | {
      code: "pubkeyUploadFailed";
      params: { host: string; hopIndex?: number; hopTotal?: number };
    }
  | { code: "targetPubkeyUploaded"; params: { host: string } }
  | { code: "targetPubkeyUploadFailed"; params: { host: string } }
  | { code: "promptJumpPassword"; params: { user: string; host: string } }
  | { code: "promptTargetLogin"; params: { host: string } }
  | { code: "promptKeyPassphrase"; params: { path: string } }
  | { code: "keyPassphraseRejected"; params: { path: string } }
  | {
      code: "hostKeyRecorded";
      params: { host: string; port: number; algorithm: string; fingerprint: string };
    }
  | {
      code: "hostKeyMismatch";
      params: {
        host: string;
        port: number;
        algorithm: string;
        actualFingerprint: string;
        expectedFingerprints: string[];
      };
    }
  | {
      code: "hostKeyRevoked";
      params: { host: string; port: number; algorithm: string; fingerprint: string };
    }
  | {
      code: "hostKeyTrustFailed";
      params: { host: string; port: number; detail: string };
    }
  | {
      code: "hostKeyStoreCorruptPreserved";
      params: { path: string; preservedAs: string };
    }
  | { code: "parseTokenizeFailed"; params: { detail: string } }
  | { code: "parseFlagNeedsArg"; params: { flag: string } }
  | { code: "parseInvalidPort"; params: { value: string } }
  | { code: "parseNoDestination" }
  | { code: "parseNoForwards" }
  | { code: "parseInvalidLocalPort"; params: { value: string } }
  | { code: "parseInvalidRemotePort"; params: { value: string } }
  | { code: "parseInvalidLSpec"; params: { spec: string } }
  | { code: "parseInvalidDSpec"; params: { spec: string } }
  | { code: "parseInvalidRSpec"; params: { spec: string } }
  | { code: "parseInvalidRListenPort"; params: { value: string } }
  | { code: "parseREmptyTarget"; params: { spec: string } }
  | { code: "parseInvalidRTargetPort"; params: { value: string } }
  | { code: "parseJEmptyHop"; params: { spec: string } }
  | { code: "parseJEmptyHost"; params: { hop: string } }
  | { code: "tunnelNotFound" }
  | { code: "noPendingPassword" }
  | { code: "noPendingPassphrase" }
  | { code: "noPendingHostKey" }
  | { code: "importKeychainFailed"; params: { name: string; detail: string } }
  | {
      code: "importHopKeychainFailed";
      params: { name: string; hopIndex: number; hopTotal: number; detail: string };
    }
  | { code: "importTargetUserKeychainFailed"; params: { name: string; detail: string } }
  | { code: "commandFailed"; params: { detail: string } }
  | { code: "migrationFailed"; params: { legacyDir: string; detail: string } }
  | { code: "migrationPartialFailed";
      params: { legacyDir: string; newDir: string; failures: string[] };
    }
  | { code: "configCorruptRecovered"; params: { path: string } }
  | { code: "configCorruptPreserved"; params: { path: string; preservedAs: string } }
  | { code: "configEntriesSkipped"; params: { count: number } }
  | { code: "exportSerializeFailed"; params: { detail: string } }
  | { code: "exportWriteFailed"; params: { path: string; detail: string } }
  | { code: "importReadFailed"; params: { path: string; detail: string } }
  | { code: "importInvalidJson"; params: { detail: string } }
  | { code: "importUnknownFormat"; params: { format: string; expected: string } }
  | {
      code: "importUnsupportedVersion";
      params: { version: number; maxVersion: number };
    }
  | { code: "importEmptyId" }
  | { code: "importEmptyName" }
  | { code: "jumpHostAliasRequired" }
  | { code: "jumpHostAliasTooLong"; params: { max: number } }
  | { code: "jumpHostAliasDuplicate"; params: { alias: string } }
  | { code: "jumpHostUserRequired" }
  | { code: "jumpHostUserNoSpaces" }
  | { code: "jumpHostUserForbiddenChars" }
  | { code: "jumpHostHostRequired" }
  | { code: "jumpHostHostNoSpaces" }
  | { code: "jumpHostHostNoAtSign" }
  | { code: "jumpHostHostNoBrackets" }
  | { code: "jumpHostHostForbiddenChars" }
  | { code: "jumpHostPortInvalid" }
  | { code: "jumpHostIdentityForbiddenChars" }
  | { code: "jumpHostNoteTooLong"; params: { max: number } }
  | { code: "jumpHostNotFound" }
  | { code: "jumpHostInUse"; params: { count: number } }
  | { code: "jumpHostSyncFailed"; params: { detail: string } }
  | { code: "jumpHostMigrationFailed"; params: { detail: string } }
  | { code: "jumpHostIdentityMissing"; params: { path: string } }
  | { code: "jumpTestAlreadyRunning"; params: { alias: string } }
  | { code: "jumpPanelNotOpen" }
  | { code: "authorizedKeysReadFailed"; params: { detail: string } }
  | { code: "authorizedKeysWriteFailed"; params: { detail: string } }
  | { code: "jumpReplaceNoPrivateKey"; params: { name: string } }
  | { code: "jumpReplaceLoginFailed"; params: { detail: string } }
  | { code: "jumpReplaceKeyUnlockFailed"; params: { path: string } }
  | { code: "jumpReplaceKeyRejected" }
  | { code: "trayMissing" }
  | { code: "trayUpdateFailed"; params: { detail: string } }
  | { code: "mainWindowMissing" }
  | { code: "lightweightFailed"; params: { detail: string } }
  | { code: "autostartFailed"; params: { detail: string } }
  | { code: "setTitleFailed"; params: { detail: string } };

/**
 * Loose form of a backend message at event/command boundaries: values coming
 * over IPC are not statically typed, so runtime validation happens inside
 * renderMsg (unknown codes degrade to the i18next fallback, ultimately the
 * commandFailed code via toMessage).
 */
export interface LocalizedMessage {
  code: Msg["code"];
  params?: Record<string, unknown>;
}

export type TunnelState =
  | { type: "Disconnected" }
  | { type: "Connecting" }
  | { type: "Connected" }
  | { type: "Reconnecting" }
  | { type: "Failed"; message: LocalizedMessage }
  | { type: "PasswordRequired" };

export interface TunnelInfo {
  config: TunnelConfig;
  state: TunnelState;
}

/**
 * Counts behind the current tray icon, emitted by the backend on
 * `tunnel://health-changed` (Rust `tray_status::Counts`). The backend owns the
 * rule that maps them to an icon; the frontend only words the tooltip.
 */
export interface TrayHealth {
  failed: number;
  reconnecting: number;
  connected: number;
  connecting: number;
}

/** Launch-at-login state returned by the Rust `startup` commands. */
export interface AutostartState {
  /** False in development builds or when the OS registration cannot be queried. */
  available: boolean;
  /** Whether the OS registration currently exists. */
  enabled: boolean;
}

// ─── Jump-host test & authorized-keys panel ─────────────────────────────────
// Field-identical with the Rust structs in src-tauri/src/model.rs (C4).

/** What a jump-host test is for: verify = test-and-drop; panel = keys panel session. */
export type JumpTestMode = "verify" | "panel";

/** Four-state row badge, B3.1. Pure frontend state; never persisted (B3.2). */
export type JumpTestStatus = "idle" | "running" | "verified" | "failed";

export interface JumpTestState {
  status: JumpTestStatus;
  /** Outcome kind of the last result; kept so the row badge tooltip can
   * show the kind-specific advice (B3.4). Set on failure results. */
  kind?: JumpTestOutcomeKind;
  /** Full failure reason (failed status only). */
  message?: LocalizedMessage;
  /** Present on verified when the user asked for a pubkey upload. */
  pubkey_uploaded?: boolean;
}

/** Outcome kinds pushed on `jump://test-result` (backend `run_jump_test`). */
export type JumpTestOutcomeKind =
  | "verified"
  | "timeout"
  | "unreachable"
  | "auth"
  | "hostKey"
  | "cancelled"
  | "failed";

export interface JumpTestOutcome {
  kind: JumpTestOutcomeKind;
  /** Structured failure reason; absent on verified/cancelled. */
  message?: LocalizedMessage;
  /** Present on verified when a pubkey upload was requested. */
  pubkey_uploaded?: boolean;
}

/** One line of the remote authorized_keys, kept verbatim (H1). */
export interface AuthorizedKeyEntry {
  line: string;
  key_type: string;
  blob_b64: string;
  comment: string;
  parse_ok: boolean;
}

export interface AuthorizedKeysDeleteResult {
  removed: number;
  before: number;
  after: number;
}

export interface AuthorizedKeyUploadResult {
  added: boolean;
}

export interface AuthorizedKeyReplaceResult {
  replaced: boolean;
  new_key_added: boolean;
  warning?: LocalizedMessage | null;
}
