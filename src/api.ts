import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getVersion } from "@tauri-apps/api/app";
import { save, open } from "@tauri-apps/plugin-dialog";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import i18n from "./i18n";
import type {
  AuthorizedKeyEntry,
  AuthorizedKeyReplaceResult,
  AuthorizedKeyUploadResult,
  AuthorizedKeysDeleteResult,
  AutostartState,
  JumpHost,
  JumpHostInput,
  JumpHostSaveResult,
  JumpTestMode,
  JumpTestOutcome,
  LocalizedMessage,
  TrayHealth,
  TunnelConfig,
  TunnelInfo,
  TunnelJumpLink,
  TunnelState,
} from "./types";

// ─── Queries ─────────────────────────────────────────────────────────────────

export const listTunnels = (): Promise<TunnelInfo[]> => invoke("list_tunnels");

export const parseCommand = (raw: string): Promise<TunnelConfig> =>
  invoke("parse_command", { raw });

/** Structured startup warnings (migration + config corruption), if any. */
export const getStartupWarning = (): Promise<LocalizedMessage[]> =>
  invoke("get_startup_warning");

/** Authoritative data directory for the current platform (read-only). */
export const getDataDir = (): Promise<string> => invoke("get_data_dir");

/** Log directory path (read-only). */
export const getLogDir = (): Promise<string> => invoke("get_log_dir");

/** Launch-at-login state for the settings page. */
export const getAutostartState = (): Promise<AutostartState> =>
  invoke("get_autostart_state");

/** Enable or disable launch at login; resolves with the new state. */
export const setAutostartEnabled = (enabled: boolean): Promise<AutostartState> =>
  invoke("set_autostart_enabled", { enabled });

/** Open the log directory in the system file manager (directory is created if missing). */
export const openLogDir = (): Promise<void> => invoke("open_log_dir");

/** App version from tauri.conf.json, as shown in settings. */
export const getAppVersion = (): Promise<string> => getVersion();

// ─── CRUD ─────────────────────────────────────────────────────────────────────

export const addTunnel = (
  rawCommand: string,
  name?: string,
  group?: string | null,
  environment?: string | null,
  labels?: string[],
  jump?: TunnelJumpLink,
): Promise<TunnelConfig> =>
  invoke("add_tunnel", { rawCommand, name, group, environment, labels, jump });

export const updateTunnel = (config: TunnelConfig): Promise<void> =>
  invoke("update_tunnel", { config });

export const deleteTunnel = (id: string): Promise<void> =>
  invoke("delete_tunnel", { id });

// ─── Jump host library ───────────────────────────────────────────────────────

export const listJumpHosts = (): Promise<JumpHost[]> =>
  invoke("list_jump_hosts");

export const addJumpHost = (
  input: JumpHostInput,
): Promise<JumpHostSaveResult> => invoke("add_jump_host", { input });

export const updateJumpHost = (
  id: string,
  input: JumpHostInput,
): Promise<JumpHostSaveResult> => invoke("update_jump_host", { id, input });

export const deleteJumpHost = (id: string): Promise<void> =>
  invoke("delete_jump_host", { id });

// ─── Jump host test & keys panel ─────────────────────────────────────────────

/** Start a one-shot connection test; resolves with the registration seq.
 * The actual outcome arrives on `jump://test-result` (D10). */
export const startJumpTest = (id: string, mode: JumpTestMode): Promise<number> =>
  invoke("start_jump_test", { id, mode });

/** Cancel the running test for a jump host (B1.6); idempotent. */
export const cancelJumpTest = (id: string): Promise<boolean> =>
  invoke("cancel_jump_test", { id });

/** Clear the keychain password saved for this jump host (B8). */
export const clearJumpPassword = (id: string): Promise<void> =>
  invoke("clear_jump_password", { id });

/** Whether a saved password exists (drives the row-menu disabled state, B8.2). */
export const jumpHasSavedPassword = (id: string): Promise<boolean> =>
  invoke("jump_has_saved_password", { id });

/** Live read of the remote authorized_keys (B9.2/B9.3); never persisted. */
export const listAuthorizedKeys = (
  id: string,
): Promise<AuthorizedKeyEntry[]> => invoke("list_authorized_keys", { id });

/** Delete the given whole lines remotely (B9.4); counts for the audit hint. */
export const deleteAuthorizedKeys = (
  id: string,
  lines: string[],
): Promise<AuthorizedKeysDeleteResult> =>
  invoke("delete_authorized_keys", { id, lines });

/** Append one local .pub remotely (B9.5); added=false = already present. */
export const uploadAuthorizedKey = (
  id: string,
  path: string,
): Promise<AuthorizedKeyUploadResult> =>
  invoke("upload_authorized_key", { id, path });

/** Append + login-verify + delete-old (B10); see AuthorizedKeyReplaceResult. */
export const replaceAuthorizedKey = (
  id: string,
  oldLine: string,
  pubPath: string,
): Promise<AuthorizedKeyReplaceResult> =>
  invoke("replace_authorized_key", { id, oldLine, pubPath });

/** Close the keys panel session; also cancels a running test (JD2). */
export const closeJumpPanel = (id: string): Promise<void> =>
  invoke("close_jump_panel", { id });

export interface JumpTestResultPayload {
  host_id: string;
  seq: number;
  outcome: JumpTestOutcome;
}

export const onJumpTestResult = (
  cb: (payload: JumpTestResultPayload) => void,
): Promise<UnlistenFn> =>
  listen<JumpTestResultPayload>("jump://test-result", (e) => cb(e.payload));

// ─── Connection ───────────────────────────────────────────────────────────────

export const connectTunnel = (id: string): Promise<void> =>
  invoke("connect_tunnel", { id });

export const disconnectTunnel = (id: string): Promise<void> =>
  invoke("disconnect_tunnel", { id });

export const reconnectTunnel = (id: string): Promise<void> =>
  invoke("reconnect_tunnel", { id });

// ─── Window / app lifecycle ───────────────────────────────────────────────────

/** Hide the window and drop the app-bar icon; tunnels keep running. */
export const enterLightweightMode = (): Promise<void> =>
  invoke("set_lightweight_mode", { enabled: true });

/** Restore the app-bar icon and reveal the window. */
export const leaveLightweightMode = (): Promise<void> =>
  invoke("set_lightweight_mode", { enabled: false });

/** Hide the window into the tray, keeping the app-bar icon. */
export const minimizeToTray = (): Promise<void> => invoke("minimize_to_tray");

/** Exit the app; this is the only frontend-driven quit path. */
export const quitApp = (): Promise<void> => invoke("quit_app");

// ─── Password ─────────────────────────────────────────────────────────────────

export const submitPassword = (
  id: string,
  password: string,
  save: boolean,
  pubkeyPath: string | null,
  username?: string,
): Promise<void> =>
  invoke("submit_password", { id, password, save, pubkeyPath, username });

export interface PublicKeyInfo {
  path: string;
  name: string;
  content: string;
  has_private: boolean;
}

export const listPublicKeys = (): Promise<PublicKeyInfo[]> =>
  invoke("list_public_keys");

export interface PrivateKeyInfo {
  path: string;
  name: string;
}

export interface PrivateKeyList {
  ssh_dir: string;
  keys: PrivateKeyInfo[];
}

/** Candidate private keys under ~/.ssh (names only, never contents). */
export const listPrivateKeys = (): Promise<PrivateKeyList> =>
  invoke("list_private_keys");

/** Native open dialog for a private key file; defaults to the given folder. */
export const pickPrivateKeyPath = (
  defaultDir?: string | null,
): Promise<string | null> =>
  open({
    multiple: false,
    directory: false,
    defaultPath: defaultDir || undefined,
  });

/** Whether a configured identity path exists (`~/` expansion on the Rust side). */
export const identityPathExists = (path: string): Promise<boolean> =>
  invoke("identity_path_exists", { path });

export const deleteSavedPassword = (id: string): Promise<void> =>
  invoke("delete_saved_password", { id });

// ─── Import / Export ─────────────────────────────────────────────────────────

export interface ImportSummary {
  imported: number;
  skipped: number;
  skipped_names: string[];
  warnings: LocalizedMessage[];
  jump_hosts_imported: number;
  jump_hosts_skipped: number;
}

export interface ExportSummary {
  tunnels: number;
  jump_hosts: number;
}

export const exportTunnels = (path: string): Promise<ExportSummary> =>
  invoke("export_tunnels", { path });

export const importTunnels = (path: string): Promise<ImportSummary> =>
  invoke("import_tunnels", { path });

/** Native save dialog for the export file; returns null when cancelled. */
export const pickExportPath = (): Promise<string | null> =>
  save({
    defaultPath: "tunnels.portunnel.json",
    filters: [
      {
        name: i18n.t("dialog.tunnelFilter"),
        extensions: ["portunnel.json", "sshmgmt.json", "json"],
      },
    ],
  });

/** Native open dialog for an import file; single selection, null when cancelled. */
export const pickImportPath = (): Promise<string | null> =>
  open({
    multiple: false,
    directory: false,
    filters: [
      {
        name: i18n.t("dialog.tunnelFilter"),
        extensions: ["portunnel.json", "sshmgmt.json", "json"],
      },
    ],
  }) as Promise<string | null>;

// ─── Group ordering ──────────────────────────────────────────────────────────

export const getGroupOrder = (): Promise<string[]> => invoke("get_group_order");

export const setGroupOrder = (order: string[]): Promise<void> =>
  invoke("set_group_order", { order });

export const getCollapsedGroups = (): Promise<string[]> =>
  invoke("get_collapsed_groups");

export const setCollapsedGroups = (groups: string[]): Promise<void> =>
  invoke("set_collapsed_groups", { groups });

// ─── Events ───────────────────────────────────────────────────────────────────

export const onStateChanged = (
  cb: (payload: { id: string; state: TunnelState }) => void
): Promise<UnlistenFn> =>
  listen<{ id: string; state: TunnelState }>("tunnel://state-changed", (e) =>
    cb(e.payload)
  );

export interface PasswordRequiredPayload {
  id: string;
  /** Structured prompt message; rendered by the frontend in its language. */
  prompt: LocalizedMessage;
  layer: "jump" | "target";
  host: string;
  needUsername: boolean;
  /** 1-based hop number; present only for multi-hop "jump" prompts. */
  hopIndex?: number;
  /** Total hops in the chain; present only for multi-hop "jump" prompts. */
  hopTotal?: number;
  /** Prompt origin (D5): "tunnel" (also when absent) or "jumpTest".
   * Cancel routes by it: jumpTest → cancelJumpTest, else disconnectTunnel. */
  source?: "tunnel" | "jumpTest";
  /** Jump-host library id; present only when source === "jumpTest". */
  hostId?: string;
}

export const onPasswordRequired = (
  cb: (payload: PasswordRequiredPayload) => void
): Promise<UnlistenFn> =>
  listen<PasswordRequiredPayload>("tunnel://password-required", (e) =>
    cb(e.payload)
  );

export interface PassphraseRequiredPayload {
  id: string;
  /** Structured prompt message; rendered by the frontend in its language. */
  prompt: LocalizedMessage;
  /** Absolute path of the encrypted private key file. */
  path: string;
  /** Prompt origin: "tunnel" (also when absent), "jumpTest", or "replace". */
  source?: "tunnel" | "jumpTest" | "replace";
  /** Jump-host library id; present when source is "jumpTest" or "replace". */
  hostId?: string;
}

export const onPassphraseRequired = (
  cb: (payload: PassphraseRequiredPayload) => void
): Promise<UnlistenFn> =>
  listen<PassphraseRequiredPayload>("tunnel://passphrase-required", (e) =>
    cb(e.payload)
  );

/** Answer a pending private-key passphrase prompt. */
export const submitPassphrase = (
  id: string,
  passphrase: string,
  save: boolean,
): Promise<void> => invoke("submit_passphrase", { id, passphrase, save });

/** Drop a pending passphrase wait (the modal's Cancel). */
export const cancelPassphrase = (id: string): Promise<void> =>
  invoke("cancel_passphrase", { id });

export interface HostKeyRequiredPayload {
  id: string;
  /** Structured prompt (Msg::HostKeyMismatch) rendered in the user's language. */
  prompt: LocalizedMessage;
  host: string;
  port: number;
  algorithm: string;
  /** Fingerprint the server presented now (SHA256:...). */
  actualFingerprint: string;
  /** Fingerprints recorded previously for this host:port. */
  expectedFingerprints: string[];
  /** Prompt origin: "tunnel" (also when absent), "jumpTest", or "replace". */
  source?: "tunnel" | "jumpTest" | "replace";
  /** Jump-host library id; present when source is "jumpTest" or "replace". */
  hostId?: string;
}

export const onHostKeyRequired = (
  cb: (payload: HostKeyRequiredPayload) => void
): Promise<UnlistenFn> =>
  listen<HostKeyRequiredPayload>("tunnel://host-key-required", (e) =>
    cb(e.payload)
  );

/** Answer a host-key mismatch prompt: trust = record the new key and retry. */
export const submitHostKey = (id: string, trust: boolean): Promise<void> =>
  invoke("submit_host_key", { id, trust });

/** Drop a pending host-key confirmation. */
export const cancelHostKey = (id: string): Promise<void> =>
  invoke("cancel_host_key", { id });

export interface NoticePayload {
  id: string;
  level: "success" | "warn" | "error";
  message: LocalizedMessage;
}

export const onNotice = (
  cb: (payload: NoticePayload) => void
): Promise<UnlistenFn> =>
  listen<NoticePayload>("tunnel://notice", (e) => cb(e.payload));

// ─── Tray health ─────────────────────────────────────────────────────────────
// The backend switches the tray icon by itself (it must also work while the
// window is hidden); only the tooltip text is the frontend's to supply.

/** Counts behind the current tray icon, sent whenever they change. */
export const onTrayHealthChanged = (
  cb: (health: TrayHealth) => void
): Promise<UnlistenFn> =>
  listen<TrayHealth>("tunnel://health-changed", (e) => cb(e.payload));

/** Tray "failed" item was clicked: the backend already showed the window. */
export const onTrayViewFailed = (cb: () => void): Promise<UnlistenFn> =>
  listen<null>("tray://view-failed", () => cb());

/** Replace the tray tooltip only; the menu is left alone. */
export const setTrayTooltip = (text: string): Promise<void> =>
  invoke("set_tray_tooltip", { text });

// ─── Updater / Process ───────────────────────────────────────────────────────

export interface UpdateInfo {
  version: string;
  /** Release notes from latest.json, when present. */
  body: string | null;
}

export interface DownloadProgress {
  /** Percent 0-100, or null while the total size is unknown. */
  percent: number | null;
  downloadedMb: number;
}

// The plugin's Update handle carries the download/install methods and cannot
// cross this boundary as plain data. Stash the latest handle module-locally
// (single-window app) — same pattern as pickExportPath wrapping the dialog
// plugin. useUpdater guards against re-checking mid-install so the handle
// can never be swapped while a download is in flight.
let pendingUpdate: Update | null = null;

export const checkForUpdate = (): Promise<UpdateInfo | null> =>
  check().then((u) => {
    pendingUpdate = u;
    return u ? { version: u.version, body: u.body ?? null } : null;
  });

export const downloadAndInstallUpdate = (
  onProgress: (p: DownloadProgress) => void,
): Promise<void> => {
  if (!pendingUpdate) return Promise.reject(new Error("no pending update"));
  let acc = 0;
  let contentLength: number | null = null;
  const mb = (bytes: number): number => Math.round((bytes / 1048576) * 10) / 10;
  return pendingUpdate
    .downloadAndInstall((event) => {
      switch (event.event) {
        case "Started":
          contentLength = event.data.contentLength ?? null;
          break;
        case "Progress":
          acc += event.data.chunkLength;
          onProgress({
            percent:
              contentLength != null && contentLength > 0
                ? Math.min(100, Math.round((acc / contentLength) * 100))
                : null,
            downloadedMb: mb(acc),
          });
          break;
        case "Finished":
          onProgress({ percent: 100, downloadedMb: mb(acc) });
          break;
      }
    })
    .then(() => {
      // Keep the handle on failure so a retry can reuse it; drop it once the
      // download+install succeeded (nothing left to install).
      pendingUpdate = null;
    });
};

export const relaunchApp = (): Promise<void> => relaunch();
