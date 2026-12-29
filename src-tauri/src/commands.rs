use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::State;
use tokio::sync::Mutex as TokioMutex;
use uuid::Uuid;

use crate::lightweight;
use crate::model::{
    apply_jump_host_snapshot, normalize_jump_host_input, normalize_labels,
    sync_tunnels_for_jump_host, validate_jump_host, ForwardKind, JumpHost, JumpHostInput,
    JumpHostSaveResult, Msg, TunnelConfig, TunnelInfo, TunnelJumpLink, TunnelState,
};
use crate::manager::TunnelManager;
use crate::parser::parse_ssh_command;
use crate::probe::{self, PortStatus};
use crate::store;
use crate::transfer;
use crate::tunnel;

pub type AppManager = TokioMutex<TunnelManager>;

/// Wrap a low-level anyhow error at the command boundary. The detail is
/// English technical text (IO/keychain errors); the frontend renders the
/// commandFailed template around it.
fn command_failed(e: anyhow::Error) -> Msg {
    Msg::CommandFailed {
        detail: e.to_string(),
    }
}

// Environment names are case-normalized to uppercase so "qa" and "QA" can
// never become two separate environments. An empty/whitespace value means
// "not set".
fn normalize_env(env: Option<String>) -> Option<String> {
    env.map(|e| {
        let t = e.trim();
        if t.is_empty() { None } else { Some(t.to_uppercase()) }
    })
    .flatten()
}

/// Expand a leading "~/" against the user's home dir, matching the default
/// identity lookup rules used at connect time.
fn expand_tilde_path(path: &str) -> PathBuf {
    if let Some(rest) = path.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(path)
}

/// Non-blocking warning when the configured identity file does not exist.
/// B2.5: this must never prevent saving.
fn identity_warnings(host: &JumpHost) -> Vec<Msg> {
    match &host.identity_file {
        Some(path) if !expand_tilde_path(path).exists() => {
            vec![Msg::JumpHostIdentityMissing { path: path.clone() }]
        }
        _ => Vec::new(),
    }
}

// ─── Query ────────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn list_tunnels(mgr: State<'_, AppManager>) -> Result<Vec<TunnelInfo>, Msg> {
    Ok(mgr.lock().await.list_tunnels())
}

#[tauri::command]
pub async fn parse_command(raw: String) -> Result<TunnelConfig, Msg> {
    parse_ssh_command(&raw, None)
}

/// Structured startup warnings (migration + config corruption), if any.
#[tauri::command]
pub async fn get_startup_warning() -> Vec<Msg> {
    store::startup_warnings()
}

/// Read-only support command for the settings page (R8.7): the authoritative
/// data directory for the current platform. No writes, no failure path.
#[tauri::command]
pub async fn get_data_dir() -> String {
    store::data_dir_display()
}

/// Read-only support command: absolute path of the log directory.
#[tauri::command]
pub async fn get_log_dir() -> String {
    store::log_dir().display().to_string()
}

/// Ensure the log directory exists and open it in the system file manager.
/// Uses the opener plugin from the Rust side so the webview needs no
/// filesystem-opening capability.
#[tauri::command]
pub async fn open_log_dir(app: tauri::AppHandle) -> Result<(), Msg> {
    use tauri_plugin_opener::OpenerExt;
    let dir = store::log_dir();
    std::fs::create_dir_all(&dir).map_err(|e| Msg::CommandFailed {
        detail: format!("{}: {e}", dir.display()),
    })?;
    app.opener()
        .open_path(dir.display().to_string(), None::<&str>)
        .map_err(|e| Msg::CommandFailed {
            detail: e.to_string(),
        })
}

// ─── Jump host library ────────────────────────────────────────────────────────

#[tauri::command]
pub async fn list_jump_hosts(
    mgr: State<'_, AppManager>,
) -> Result<Vec<JumpHost>, Msg> {
    Ok(mgr.lock().await.jump_hosts().to_vec())
}

#[tauri::command]
pub async fn add_jump_host(
    input: JumpHostInput,
    mgr: State<'_, AppManager>,
) -> Result<JumpHostSaveResult, Msg> {
    let mut m = mgr.lock().await;
    let input = normalize_jump_host_input(input);
    validate_jump_host(&input, m.jump_hosts(), None)?;

    let host = JumpHost {
        id: Uuid::new_v4().to_string(),
        alias: input.alias,
        user: input.user,
        host: input.host,
        port: input.port,
        identity_file: input.identity_file,
        note: input.note,
    };
    let warnings = identity_warnings(&host);

    let mut next_hosts = m.jump_hosts().to_vec();
    next_hosts.push(host.clone());
    store::save_jump_hosts(&next_hosts).map_err(command_failed)?;
    m.set_jump_hosts(next_hosts);

    Ok(JumpHostSaveResult {
        host,
        affected_tunnels: 0,
        warnings,
    })
}

#[tauri::command]
pub async fn update_jump_host(
    id: String,
    input: JumpHostInput,
    mgr: State<'_, AppManager>,
) -> Result<JumpHostSaveResult, Msg> {
    let mut m = mgr.lock().await;
    if m.get_jump_host(&id).is_none() {
        return Err(Msg::JumpHostNotFound);
    }
    let input = normalize_jump_host_input(input);
    validate_jump_host(&input, m.jump_hosts(), Some(&id))?;

    let new_host = JumpHost {
        id: id.clone(),
        alias: input.alias,
        user: input.user,
        host: input.host,
        port: input.port,
        identity_file: input.identity_file,
        note: input.note,
    };
    let warnings = identity_warnings(&new_host);

    // Compute on clones first; commit memory only after both files are saved.
    let mut next_configs = m.configs().to_vec();
    let affected = sync_tunnels_for_jump_host(&mut next_configs, &new_host);
    let mut next_hosts = m.jump_hosts().to_vec();
    if let Some(slot) = next_hosts.iter_mut().find(|h| h.id == id) {
        *slot = new_host.clone();
    }

    store::save_jump_hosts_and_tunnels(&next_hosts, &next_configs).map_err(|e| {
        Msg::JumpHostSyncFailed {
            detail: e.to_string(),
        }
    })?;
    m.set_jump_hosts(next_hosts);
    m.set_configs(next_configs);

    Ok(JumpHostSaveResult {
        host: new_host,
        affected_tunnels: affected,
        warnings,
    })
}

#[tauri::command]
pub async fn delete_jump_host(
    id: String,
    mgr: State<'_, AppManager>,
) -> Result<(), Msg> {
    let mut m = mgr.lock().await;
    if m.get_jump_host(&id).is_none() {
        return Err(Msg::JumpHostNotFound);
    }
    let count = m.jump_host_usage(&id);
    if count > 0 {
        return Err(Msg::JumpHostInUse { count });
    }
    // §4.10: kill any zombie test task / panel session BEFORE persisting, so
    // a deleted host can never raise a password prompt again. Both cleanups
    // are idempotent; the task side finishes against a missing entry without
    // error.
    m.cancel_jump_test(&id);
    if let Some(session) = m.close_panel_session(&id) {
        tokio::spawn(async move {
            let s = session.lock().await;
            let _ = s
                .disconnect(russh::Disconnect::ByApplication, "", "en")
                .await;
        });
    }
    let next_hosts: Vec<JumpHost> =
        m.jump_hosts().iter().filter(|h| h.id != id).cloned().collect();
    store::save_jump_hosts(&next_hosts).map_err(command_failed)?;
    m.set_jump_hosts(next_hosts);
    Ok(())
}

// ─── Jump-host connection test & keys panel (B1/B5/B8/B9/B10) ────────────────

/// Start a one-shot connection test for a jump host (B1.1). Returns the
/// registration seq; the actual result arrives on `jump://test-result` (the
/// test can sit in a password prompt for minutes — a synchronous return would
/// block the IPC, D10). Registration refuses a second concurrent test for the
/// same host (D3/A8). The password-senders Arc is cloned into the task so the
/// task never re-locks the manager for prompts.
#[tauri::command]
pub async fn start_jump_test(
    id: String,
    mode: crate::model::JumpTestMode,
    mgr: State<'_, AppManager>,
    app: tauri::AppHandle,
) -> Result<u64, Msg> {
    let (host, cancel_rx, seq, password_senders, passphrase_senders, host_key_senders) = {
        let mut m = mgr.lock().await;
        let host = m
            .get_jump_host(&id)
            .ok_or(Msg::JumpHostNotFound)?
            .clone();
        let cancel_rx = m.register_jump_test(&id)?;
        let seq = m
            .jump_test_seq_of(&id)
            .expect("register_jump_test just inserted the entry");
        let password_senders = m.password_senders.clone();
        let passphrase_senders = m.passphrase_senders.clone();
        let host_key_senders = m.host_key_senders.clone();
        (host, cancel_rx, seq, password_senders, passphrase_senders, host_key_senders)
    };
    tokio::spawn(tunnel::run_jump_test(
        host,
        mode,
        seq,
        cancel_rx,
        password_senders,
        passphrase_senders,
        host_key_senders,
        app.clone(),
    ));
    Ok(seq)
}

/// Cancel the running test for a jump host (B1.6/B5.2). Idempotent; returns
/// whether a test was actually cancelled. NEVER calls disconnect_tunnel —
/// the test shares nothing with tunnels (B6.2).
#[tauri::command]
pub async fn cancel_jump_test(
    id: String,
    mgr: State<'_, AppManager>,
) -> Result<bool, Msg> {
    let mut m = mgr.lock().await;
    Ok(m.cancel_jump_test(&id))
}

/// Clear the keychain password saved for this jump host (B8.2). Idempotency
/// is `store::delete_password`'s NoEntry → Ok(()) semantics (A5): this
/// command is a thin single-entry wrapper (the jump host has no second layer,
/// so `password_delete_targets`' multi-target sweep does not apply).
#[tauri::command]
pub async fn clear_jump_password(
    id: String,
    mgr: State<'_, AppManager>,
) -> Result<(), Msg> {
    let host = {
        let m = mgr.lock().await;
        m.get_jump_host(&id)
            .ok_or(Msg::JumpHostNotFound)?
            .clone()
    };
    store::delete_password(&host.user, &host.host, host.port)
        .map_err(command_failed)
}

/// Whether a keychain password is saved for this jump host (B8.2): the row
/// menu disables "clear saved password" when there is none. Read-only.
#[tauri::command]
pub async fn jump_has_saved_password(
    id: String,
    mgr: State<'_, AppManager>,
) -> Result<bool, Msg> {
    let host = {
        let m = mgr.lock().await;
        m.get_jump_host(&id)
            .ok_or(Msg::JumpHostNotFound)?
            .clone()
    };
    Ok(store::get_password(&host.user, &host.host, host.port).is_some())
}

/// The panel session for `id`, or JumpPanelNotOpen (§4.2: the command layer
/// raises the structured error; the frontend offers retry).
async fn panel_session(
    id: &str,
    mgr: &State<'_, AppManager>,
) -> Result<Arc<TokioMutex<russh::client::Handle<crate::tunnel::SshClientHandler>>>, Msg> {
    let m = mgr.lock().await;
    m.panel_session_for(id).ok_or(Msg::JumpPanelNotOpen)
}

/// List the remote authorized_keys for the panel (B9.2/B9.3). Live read, no
/// persistence (N6/N8); parse errors travel as entries with parse_ok=false.
#[tauri::command]
pub async fn list_authorized_keys(
    id: String,
    mgr: State<'_, AppManager>,
) -> Result<Vec<crate::model::AuthorizedKeyEntry>, Msg> {
    let session = panel_session(&id, &mgr).await?;
    let s = session.lock().await;
    let raw = tunnel::read_authorized_keys(&s)
        .await
        .map_err(|e| Msg::AuthorizedKeysReadFailed { detail: e.to_string() })?;
    Ok(tunnel::parse_authorized_keys(&raw))
}

/// Delete the given whole lines from the remote authorized_keys (B9.4).
/// read → parse → filter (exact whole lines; unparseable lines survive
/// unconditionally) → atomic write. removed == 0 skips the write entirely
/// (the selection is already gone remotely — the frontend asks to refresh).
#[tauri::command]
pub async fn delete_authorized_keys(
    id: String,
    lines: Vec<String>,
    mgr: State<'_, AppManager>,
) -> Result<crate::model::AuthorizedKeysDeleteResult, Msg> {
    let session = panel_session(&id, &mgr).await?;
    let s = session.lock().await;
    let raw = tunnel::read_authorized_keys(&s)
        .await
        .map_err(|e| Msg::AuthorizedKeysReadFailed { detail: e.to_string() })?;
    let before = tunnel::parse_authorized_keys(&raw)
        .into_iter()
        .filter(|e| e.parse_ok)
        .count();
    let (content, removed) = tunnel::filter_authorized_keys(&raw, &lines);
    if removed == 0 {
        return Ok(crate::model::AuthorizedKeysDeleteResult {
            removed: 0,
            before,
            after: before,
        });
    }
    tunnel::write_authorized_keys(&s, &content)
        .await
        .map_err(|e| Msg::AuthorizedKeysWriteFailed { detail: e.to_string() })?;
    Ok(crate::model::AuthorizedKeysDeleteResult {
        removed,
        before,
        after: before - removed,
    })
}

/// Append one local .pub to the remote authorized_keys (B9.5). Blob-level
/// idempotence: an identical key blob already on the remote reports
/// `added: false` and writes nothing (same key, different comment counts as
/// present).
#[tauri::command]
pub async fn upload_authorized_key(
    id: String,
    path: String,
    mgr: State<'_, AppManager>,
) -> Result<crate::model::AuthorizedKeyUploadResult, Msg> {
    let session = panel_session(&id, &mgr).await?;
    let pubkey = tunnel::read_pubkey_file(&path).ok_or(Msg::CommandFailed {
        detail: format!("cannot read public key {}: expected a non-empty .pub under ~/.ssh", path),
    })?;
    let s = session.lock().await;
    let raw = tunnel::read_authorized_keys(&s)
        .await
        .map_err(|e| Msg::AuthorizedKeysReadFailed { detail: e.to_string() })?;
    let new_blob = pubkey.split_whitespace().nth(1).unwrap_or_default();
    let already = tunnel::parse_authorized_keys(&raw)
        .into_iter()
        .any(|e| e.parse_ok && e.blob_b64 == new_blob);
    if already {
        return Ok(crate::model::AuthorizedKeyUploadResult { added: false });
    }
    tunnel::append_authorized_key(&s, &pubkey)
        .await
        .map_err(|e| Msg::AuthorizedKeysWriteFailed { detail: e.to_string() })?;
    Ok(crate::model::AuthorizedKeyUploadResult { added: true })
}

/// "Upload & replace" (B10): append the new key, verify the paired private
/// key can really log in (fresh 15s connection, key auth only), and remove
/// the old line only after a successful login. A missing paired private key
/// refuses BEFORE any remote write (D8/JD1).
#[tauri::command]
pub async fn replace_authorized_key(
    id: String,
    old_line: String,
    pub_path: String,
    mgr: State<'_, AppManager>,
    app: tauri::AppHandle,
) -> Result<crate::model::AuthorizedKeyReplaceResult, Msg> {
    let session = panel_session(&id, &mgr).await?;
    let host = {
        let m = mgr.lock().await;
        m.get_jump_host(&id).ok_or(Msg::JumpHostNotFound)?.clone()
    };
    let hop = crate::model::Hop {
        user: host.user,
        host: host.host,
        port: host.port,
    };
    let pubkey = tunnel::read_pubkey_file(&pub_path).ok_or(Msg::CommandFailed {
        detail: format!("cannot read public key {}: expected a non-empty .pub under ~/.ssh", pub_path),
    })?;
    let pub_name = std::path::Path::new(&pub_path)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| pub_path.clone());
    // Paired private key = same path without the .pub extension (H6).
    let paired_private = {
        let priv_path = std::path::Path::new(&pub_path).with_extension("");
        priv_path
            .exists()
            .then(|| priv_path.to_string_lossy().to_string())
    };

    let passphrase_senders = {
        let m = mgr.lock().await;
        m.passphrase_senders.clone()
    };
    let host_key_senders = {
        let m = mgr.lock().await;
        m.host_key_senders.clone()
    };

    let result = tunnel::replace_authorized_key_flow(
        {
            let session = session.clone();
            move |pk: String| {
                let session = session.clone();
                async move {
                    let s = session.lock().await;
                    tunnel::append_authorized_key(&s, &pk)
                        .await
                        .map_err(|e| Msg::CommandFailed {
                            detail: e.to_string(),
                        })
                }
            }
        },
        {
            let session = session.clone();
            let old = old_line.clone();
            move |_line: String| {
                let session = session.clone();
                let old = old.clone();
                async move {
                    let s = session.lock().await;
                    let raw = tunnel::read_authorized_keys(&s)
                        .await
                        .map_err(|e| Msg::AuthorizedKeysReadFailed {
                            detail: e.to_string(),
                        })?;
                    let (content, removed) =
                        tunnel::filter_authorized_keys(&raw, &[old]);
                    tunnel::write_authorized_keys(&s, &content)
                        .await
                        .map_err(|e| Msg::AuthorizedKeysWriteFailed {
                            detail: e.to_string(),
                        })?;
                    Ok(removed)
                }
            }
        },
        {
            let hop = hop.clone();
            let paired_private = paired_private.clone();
            let host_id = id.clone();
            let app = app.clone();
            let passphrase_senders = passphrase_senders.clone();
            let host_key_senders = host_key_senders.clone();
            move || {
                let hop = hop.clone();
                let paired_private = paired_private.clone();
                let host_id = host_id.clone();
                let app = app.clone();
                let passphrase_senders = passphrase_senders.clone();
                let host_key_senders = host_key_senders.clone();
                async move {
                    match paired_private {
                        Some(p) => {
                            let session_id = format!("jumptest:{host_id}");
                            let key_pass_cache: tunnel::KeyPassCache = std::sync::Arc::new(
                                std::sync::Mutex::new(std::collections::HashMap::new()),
                            );
                            tunnel::verify_private_key_login(
                                &hop,
                                &p,
                                &session_id,
                                &passphrase_senders,
                                &host_key_senders,
                                &key_pass_cache,
                                &app,
                                tunnel::PwCtx {
                                    source: tunnel::PW_SOURCE_REPLACE,
                                    host_id: Some(host_id.as_str()),
                                },
                            )
                            .await
                        }
                        // Unreachable through the flow (it short-circuits on
                        // a missing pair first); kept defensive.
                        None => Ok(false),
                    }
                }
            }
        },
        paired_private,
        pub_name,
        old_line,
        pubkey,
    )
    .await;
    Ok(result)
}

/// Close the keys panel session (D12) and — per JD2 — cancel a still-running
/// test for the same host (idempotent), so a panel login that is stuck in a
/// password prompt cannot outlive its closed panel. Both cleanups are
/// best-effort; a dead session still closes successfully.
#[tauri::command]
pub async fn close_jump_panel(
    id: String,
    mgr: State<'_, AppManager>,
) -> Result<(), Msg> {
    let session = {
        let mut m = mgr.lock().await;
        let session = m.close_panel_session(&id);
        m.cancel_jump_test(&id); // JD2; idempotent
        session
    };
    if let Some(session) = session {
        tokio::spawn(async move {
            let s = session.lock().await;
            let _ = s
                .disconnect(russh::Disconnect::ByApplication, "", "en")
                .await;
        });
    }
    Ok(())
}

// ─── CRUD ─────────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn add_tunnel(
    raw_command: String,
    name: Option<String>,
    group: Option<String>,
    environment: Option<String>,
    labels: Option<Vec<String>>,
    jump: Option<TunnelJumpLink>,
    mgr: State<'_, AppManager>,
) -> Result<TunnelConfig, Msg> {
    let mut config = parse_ssh_command(&raw_command, name)?;
    config.group = group.map(|g| g.trim().to_string()).filter(|g| !g.is_empty());
    config.environment = normalize_env(environment);
    config.labels = normalize_labels(&labels.unwrap_or_default());
    let mut m = mgr.lock().await;

    // A missing `jump` argument (or `manual: true`) means an explicit manual
    // tunnel: never let it be adopted by the startup migration later (B4.3/D1).
    let linked_id = jump.as_ref().and_then(|j| {
        if j.manual {
            None
        } else {
            j.jump_host_id.as_deref()
        }
    });
    match linked_id {
        Some(id) => {
            let host = m.get_jump_host(id).ok_or(Msg::JumpHostNotFound)?.clone();
            config.identity_override = jump
                .as_ref()
                .map(|j| j.identity_override)
                .unwrap_or(false);
            apply_jump_host_snapshot(&mut config, &host);
        }
        None => {
            config.jump_host_id = None;
            config.jump_host_manual = true;
            config.identity_override = false;
        }
    }

    m.add_config(config.clone());
    store::save_tunnels(m.configs()).map_err(command_failed)?;
    Ok(config)
}

#[tauri::command]
pub async fn update_tunnel(
    config: TunnelConfig,
    mgr: State<'_, AppManager>,
) -> Result<(), Msg> {
    let mut m = mgr.lock().await;
    // Normalize user-supplied fields the same way add_tunnel does, so an edit
    // can't reintroduce a lowercase environment or an untrimmed group.
    let mut config = config;
    config.group = config.group.map(|g| g.trim().to_string()).filter(|g| !g.is_empty());
    config.environment = normalize_env(config.environment);
    config.labels = normalize_labels(&config.labels);

    // The backend treats `jump_host_id` as authoritative and forces the
    // matching markers, so older IPC callers cannot leave a tunnel in the
    // ambiguous "no id and not manual" state.
    if let Some(id) = config.jump_host_id.clone() {
        let host = m.get_jump_host(&id).ok_or(Msg::JumpHostNotFound)?.clone();
        apply_jump_host_snapshot(&mut config, &host);
        config.jump_host_manual = false;
    } else {
        config.jump_host_id = None;
        config.jump_host_manual = true;
        config.identity_override = false;
    }

    if !m.update_config(config) {
        return Err(Msg::TunnelNotFound);
    }
    store::save_tunnels(m.configs()).map_err(command_failed)
}

#[tauri::command]
pub async fn delete_tunnel(
    id: String,
    mgr: State<'_, AppManager>,
    app: tauri::AppHandle,
) -> Result<(), Msg> {
    let mut m = mgr.lock().await;
    m.stop_tunnel(&id);
    if !m.remove_config(&id) {
        return Err(Msg::TunnelNotFound);
    }
    // Removing the config also drops the tunnel's live state. No task is left
    // to broadcast that, so the tray mirror has to be told directly.
    crate::tray_status::refresh(&app);
    store::save_tunnels(m.configs()).map_err(command_failed)
}

// ─── Connection control ───────────────────────────────────────────────────────

#[tauri::command]
pub async fn connect_tunnel(
    id: String,
    mgr: State<'_, AppManager>,
    app: tauri::AppHandle,
) -> Result<(), Msg> {
    // Fast path: if the app already manages this tunnel, just refresh / nudge it.
    let forwards = {
        let mut m = mgr.lock().await;
        if m.is_running(&id) {
            match m.current_state(&id) {
                // Already connected → re-emit so the UI shows green, nothing to do.
                TunnelState::Connected => m.reemit_state(&id, &app),
                // Stuck / failed → kick a reconnect.
                _ => {
                    m.reconnect_tunnel(&id, &app);
                }
            }
            return Ok(());
        }
        m.get_config(&id)
            .ok_or(Msg::TunnelNotFound)?
            .forwards
            .clone()
    };

    // Not managed by the app: probe the local ports before binding, so an already
    // established tunnel (possibly a manual `ssh -L` in a terminal) is handled
    // gracefully instead of looping forever on a failed bind.
    let status = probe::probe_forwards(&forwards).await;

    let mut m = mgr.lock().await;
    match status {
        // Ports free → start normally.
        PortStatus::Free => {
            m.start_tunnel(&id, &app);
        }
        // External tunnel is healthy → show green and monitor it.
        PortStatus::Working => {
            m.mark_external(&id, &app);
        }
        // External tunnel is squatting the port but broken → free it, then start.
        // Only local listener ports are killed: a Remote rule's port is on the
        // server side and may legitimately coincide with an unrelated local
        // process (B5).
        PortStatus::Broken => {
            for port in probe::local_listen_ports(&forwards) {
                probe::kill_port_listeners(port);
            }
            m.start_tunnel(&id, &app);
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn disconnect_tunnel(
    id: String,
    mgr: State<'_, AppManager>,
    app: tauri::AppHandle,
) -> Result<(), Msg> {
    disconnect_one(mgr.inner(), &id, &app).await;
    Ok(())
}

/// Stop one tunnel and, when it is not running, clear a Failed state back to
/// Disconnected. A Failed tunnel's task has already exited, so there is no
/// Stop to deliver to; "Disconnect" still has to mean "no longer trying" — a
/// bulk disconnect (or the tray's "disconnect all") would otherwise leave the
/// red light and the tray badge on. Shared by the per-tunnel command and the
/// tray actions.
pub(crate) async fn disconnect_one(mgr: &AppManager, id: &str, app: &tauri::AppHandle) {
    let mut m = mgr.lock().await;
    m.stop_tunnel(id);
    if !m.is_running(id) {
        if let TunnelState::Failed(_) = m.current_state(id) {
            tunnel::update_state(&m.state_map, id, TunnelState::Disconnected);
            drop(m);
            tunnel::emit_state(app, id, &TunnelState::Disconnected);
        }
    }
}

/// Tray "disconnect all": stop every configured tunnel, including turning
/// Failed (red) ones back to Disconnected. Runs silently — no window wakeup.
pub(crate) async fn disconnect_all(mgr: &AppManager, app: &tauri::AppHandle) {
    let ids: Vec<String> = {
        let m = mgr.lock().await;
        m.configs().iter().map(|c| c.id.clone()).collect()
    };
    for id in ids {
        disconnect_one(mgr, &id, app).await;
    }
}

/// Tray "connect all": start every tunnel that is not running (including
/// Failed ones — the same effect as clicking Connect on each row). Running
/// tunnels are left untouched.
pub(crate) async fn connect_all(mgr: &AppManager, app: &tauri::AppHandle) {
    let mut m = mgr.lock().await;
    let ids: Vec<String> = m.configs().iter().map(|c| c.id.clone()).collect();
    for id in ids {
        if !m.is_running(&id) {
            m.start_tunnel(&id, app);
        }
    }
}

#[tauri::command]
pub async fn reconnect_tunnel(
    id: String,
    mgr: State<'_, AppManager>,
    app: tauri::AppHandle,
) -> Result<(), Msg> {
    mgr.lock().await.reconnect_tunnel(&id, &app);
    Ok(())
}

// ─── Import / Export ──────────────────────────────────────────────────────────

#[derive(Serialize)]
pub struct ImportSummary {
    pub imported: usize,
    pub skipped: usize,
    pub skipped_names: Vec<String>,
    /// Non-fatal keychain write failures (configs were still imported),
    /// as structured messages the frontend renders in its language.
    pub warnings: Vec<Msg>,
    pub jump_hosts_imported: usize,
    pub jump_hosts_skipped: usize,
}

#[derive(Serialize)]
pub struct ExportSummary {
    pub tunnels: usize,
    pub jump_hosts: usize,
}

/// Write every tunnel config (plus keychain secrets, plaintext) to `path`.
/// The path comes from the frontend dialog plugin; the file never touches JS.
#[tauri::command]
pub async fn export_tunnels(
    path: String,
    mgr: State<'_, AppManager>,
) -> Result<ExportSummary, Msg> {
    let m = mgr.lock().await;
    let file = transfer::build_export(m.configs(), m.jump_hosts());
    let summary = ExportSummary {
        tunnels: file.tunnels.len(),
        jump_hosts: file.jump_hosts.len(),
    };
    transfer::write_export(std::path::Path::new(&path), &file)?;
    Ok(summary)
}

/// Merge tunnels from an export file into the local list. Conflicting tunnels
/// (same id or name) are skipped entirely — including their secrets, so a
/// local keychain entry is never overwritten by an import. Keychain write
/// failures are collected into `warnings` instead of failing the import.
#[tauri::command]
pub async fn import_tunnels(
    path: String,
    mgr: State<'_, AppManager>,
) -> Result<ImportSummary, Msg> {
    let file = transfer::read_import(std::path::Path::new(&path))?;
    let mut m = mgr.lock().await;
    let local_configs = m.configs().to_vec();
    let local_hosts = m.jump_hosts().to_vec();

    let host_plan = transfer::plan_jump_host_import(&local_hosts, &file.jump_hosts);
    let (to_import, skipped, adopted_hosts) = transfer::plan_tunnel_import(
        &local_configs,
        &file.tunnels,
        &local_hosts,
        &file.jump_hosts,
    );

    let mut warnings = Vec::new();
    for item in &to_import {
        let c = &item.config;
        let hops = c.resolved_hops();
        // Only write Some secrets — null means "not exported", never "delete".
        if item.secret.hop_passwords.is_empty() {
            // Legacy export file: `password` belongs to the first hop.
            if let (Some(pw), Some(first)) = (&item.secret.password, hops.first()) {
                if let Err(e) = store::set_password(&first.user, &first.host, first.port, pw) {
                    warnings.push(Msg::ImportKeychainFailed {
                        name: c.name.clone(),
                        detail: e.to_string(),
                    });
                }
            }
        } else {
            for (i, pw) in item.secret.hop_passwords.iter().enumerate() {
                let Some(pw) = pw else { continue };
                match hops.get(i) {
                    Some(hop) => {
                        if let Err(e) =
                            store::set_password(&hop.user, &hop.host, hop.port, pw)
                        {
                            warnings.push(Msg::ImportHopKeychainFailed {
                                name: c.name.clone(),
                                hop_index: i + 1,
                                hop_total: hops.len(),
                                detail: e.to_string(),
                            });
                        }
                    }
                    None => tracing::warn!(
                        "hop_passwords[{}] out of range for tunnel {} ({} hops)",
                        i,
                        c.name,
                        hops.len()
                    ),
                }
            }
        }
    }

    // Remembered target-host usernames: only for successfully imported
    // tunnels (conflicts never reach `to_import`). A failed write is a
    // warning, not an import failure.
    for w in transfer::plan_target_user_writes(&to_import) {
        if let Err(e) = store::set_target_user(&w.host, w.port, &w.user) {
            warnings.push(Msg::ImportTargetUserKeychainFailed {
                name: w.name.clone(),
                detail: format!("{}:{}: {e}", w.host, w.port),
            });
        }
    }

    // Build the next state on clones; commit the manager only after both
    // files were written successfully.
    let mut next_hosts = local_hosts.clone();
    for host in host_plan.to_add.iter().chain(adopted_hosts.iter()) {
        if !next_hosts.iter().any(|h| h.id == host.id) {
            next_hosts.push(host.clone());
        }
    }
    let mut next_configs = local_configs.clone();
    next_configs.extend(to_import.iter().map(|t| t.config.clone()));
    let configs_changed = !to_import.is_empty();
    let hosts_changed = next_hosts.len() != local_hosts.len();
    if configs_changed || hosts_changed {
        store::save_jump_hosts_and_tunnels(&next_hosts, &next_configs)
            .map_err(command_failed)?;
        m.set_jump_hosts(next_hosts);
        m.set_configs(next_configs);
    }
    // Bring the group ordering along too when the export file carries it.
    if let Some(order) = &file.group_order {
        if !order.is_empty() {
            store::save_group_order(order).map_err(command_failed)?;
        }
    }
    Ok(ImportSummary {
        imported: to_import.len(),
        skipped: skipped.len(),
        skipped_names: skipped.iter().map(|t| t.config.name.clone()).collect(),
        warnings,
        jump_hosts_imported: host_plan.to_add.len(),
        jump_hosts_skipped: host_plan.skipped,
    })
}

// ─── Group ordering ───────────────────────────────────────────────────────────

#[tauri::command]
pub async fn get_group_order() -> Result<Vec<String>, Msg> {
    Ok(store::load_group_order())
}

#[tauri::command]
pub async fn set_group_order(order: Vec<String>) -> Result<(), Msg> {
    store::save_group_order(&order).map_err(command_failed)
}

#[tauri::command]
pub async fn get_collapsed_groups() -> Result<Vec<String>, Msg> {
    Ok(store::load_collapsed_groups())
}

#[tauri::command]
pub async fn set_collapsed_groups(groups: Vec<String>) -> Result<(), Msg> {
    store::save_collapsed_groups(&groups).map_err(command_failed)
}

// ─── Password ─────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn submit_password(
    id: String,
    password: String,
    save: bool,
    username: Option<String>,
    pubkey_path: Option<String>,
    mgr: State<'_, AppManager>,
) -> Result<(), Msg> {
    let m = mgr.lock().await;
    if !m.submit_password(&id, password, save, username, pubkey_path) {
        return Err(Msg::NoPendingPassword);
    }
    Ok(())
}

/// Answer a pending private-key passphrase prompt.
#[tauri::command]
pub async fn submit_passphrase(
    id: String,
    passphrase: String,
    save: bool,
    mgr: State<'_, AppManager>,
) -> Result<(), Msg> {
    let m = mgr.lock().await;
    if !m.submit_passphrase(&id, passphrase, save) {
        return Err(Msg::NoPendingPassphrase);
    }
    Ok(())
}

/// Drop a pending passphrase wait (the modal's Cancel). The waiting task's
/// receiver resolves as cancelled immediately; tunnel / jump-test teardown
/// itself still goes through disconnect_tunnel / cancel_jump_test.
#[tauri::command]
pub async fn cancel_passphrase(id: String, mgr: State<'_, AppManager>) -> Result<(), Msg> {
    let m = mgr.lock().await;
    m.cancel_passphrase(&id);
    Ok(())
}

/// Answer a host-key mismatch prompt: trust = record the new key and let the
/// waiting connect retry once; reject = abort the connection.
#[tauri::command]
pub async fn submit_host_key(id: String, trust: bool, mgr: State<'_, AppManager>) -> Result<(), Msg> {
    let m = mgr.lock().await;
    if !m.submit_host_key(&id, trust) {
        return Err(Msg::NoPendingHostKey);
    }
    Ok(())
}

/// Drop a pending host-key confirmation (modal Cancel / Esc).
#[tauri::command]
pub async fn cancel_host_key(id: String, mgr: State<'_, AppManager>) -> Result<(), Msg> {
    let m = mgr.lock().await;
    m.cancel_host_key(&id);
    Ok(())
}

/// List the local public keys under ~/.ssh so the user can pick which one to
/// upload. Ordered ed25519 → ecdsa → rsa → others.
#[tauri::command]
pub async fn list_public_keys() -> Result<Vec<crate::model::PublicKeyInfo>, Msg> {
    Ok(tunnel::list_public_keys())
}

/// List private key candidates under ~/.ssh plus the directory itself, so the
/// jump host editor can offer a datalist and point the native file picker at
/// the right folder. Read-only: names only, never key contents.
#[tauri::command]
pub async fn list_private_keys() -> Result<crate::model::PrivateKeyList, Msg> {
    Ok(tunnel::list_private_keys())
}

/// Non-blocking pre-save check for the tunnel editor's identity override:
/// whether the configured path exists (with `~/` expansion, matching the
/// connect-time lookup). A missing path never blocks saving; the caller only
/// warns.
#[tauri::command]
pub async fn identity_path_exists(path: String) -> bool {
    expand_tilde_path(&path).exists()
}

// ─── Keychain helpers ─────────────────────────────────────────────────────────

/// Every keychain password entry that could belong to this tunnel: each hop of
/// the jump chain, plus the target host of every `:22` Local forward (its
/// username comes from the remembered target-user entry). Deduplicated.
/// Targets without a remembered username cannot be reconstructed and are
/// skipped — the second-layer prompt never auto-reads saved passwords, so an
/// orphaned entry has no runtime effect.
fn password_delete_targets(
    config: &TunnelConfig,
    remembered_user: impl Fn(&str, u16) -> Option<String>,
) -> Vec<(String, String, u16)> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();

    for hop in config.resolved_hops() {
        if seen.insert((hop.user.clone(), hop.host.clone(), hop.port)) {
            out.push((hop.user, hop.host, hop.port));
        }
    }

    for forward in &config.forwards {
        if forward.kind != ForwardKind::Local || forward.remote_port != 22 {
            continue;
        }
        let Some(user) = remembered_user(&forward.remote_host, forward.remote_port) else {
            tracing::debug!(
                "No remembered username for {}:{}; skipping saved-password cleanup",
                forward.remote_host,
                forward.remote_port
            );
            continue;
        };
        if seen.insert((user.clone(), forward.remote_host.clone(), forward.remote_port)) {
            out.push((user, forward.remote_host.clone(), forward.remote_port));
        }
    }

    out
}

#[tauri::command]
pub async fn delete_saved_password(
    id: String,
    mgr: State<'_, AppManager>,
) -> Result<(), Msg> {
    // Clone the config and release the manager lock before the blocking
    // keychain calls.
    let config = {
        let m = mgr.lock().await;
        m.get_config(&id).cloned()
    };
    let Some(config) = config else {
        return Ok(());
    };

    // Attempt every entry; report the first real failure. Missing entries are
    // treated as success by store::delete_password, so this stays idempotent.
    let mut first_error: Option<String> = None;
    for (user, host, port) in password_delete_targets(&config, store::get_target_user) {
        if let Err(e) = store::delete_password(&user, &host, port) {
            if first_error.is_none() {
                first_error = Some(e.to_string());
            }
        }
    }
    if let Some(e) = first_error {
        return Err(Msg::CommandFailed { detail: e });
    }
    Ok(())
}

// ─── Language UI support: tray rebuild / window title (G4) ───────────────────

/// Labels for the tray menu and tooltip, supplied by the frontend in the
/// user's language (D3: the backend never knows about languages). Menu item
/// ids stay fixed regardless of language — the event dispatch matches on ids:
/// "show" / "failed" / "connect_all" / "disconnect_all" / "lightweight" /
/// "update" / "quit". `failed` and `update` are present only when the
/// corresponding conditional item should appear.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayLabels {
    pub show: String,
    pub failed: Option<String>,
    pub connect_all: String,
    pub disconnect_all: String,
    pub lightweight: String,
    pub update: Option<String>,
    pub quit: String,
    pub tooltip: String,
}

/// Current launch-at-login state for the settings page.
#[tauri::command]
pub fn get_autostart_state(app: tauri::AppHandle) -> crate::startup::AutostartState {
    crate::startup::state(&app)
}

/// Enable or disable launch at login from the settings page; returns the new
/// state on success, or a structured failure for a persistent banner.
#[tauri::command]
pub fn set_autostart_enabled(
    enabled: bool,
    app: tauri::AppHandle,
) -> Result<crate::startup::AutostartState, Msg> {
    crate::startup::set_enabled(&app, enabled)
}

/// Replace the tray menu and tooltip in place (same tray icon, same event
/// handlers). Tauri's set_menu/set_tooltip dispatch to the main thread, so
/// no explicit run_on_main_thread is needed here.
#[tauri::command]
pub async fn rebuild_tray(labels: TrayLabels, app: tauri::AppHandle) -> Result<(), Msg> {
    let tray = app.tray_by_id("main").ok_or(Msg::TrayMissing)?;
    let menu =
        crate::build_tray_menu(&app, &labels).map_err(|e| Msg::TrayUpdateFailed {
            detail: e.to_string(),
        })?;
    tray.set_menu(Some(menu)).map_err(|e| Msg::TrayUpdateFailed {
        detail: e.to_string(),
    })?;
    tray.set_tooltip(Some(labels.tooltip.as_str())).map_err(|e| {
        Msg::TrayUpdateFailed {
            detail: e.to_string(),
        }
    })?;
    Ok(())
}

/// Replace only the tray tooltip. The frontend owns the text (language and
/// tunnel-health counts); `rebuild_tray` stays the entry point for the menu.
#[tauri::command]
pub async fn set_tray_tooltip(text: String, app: tauri::AppHandle) -> Result<(), Msg> {
    let tray = app.tray_by_id("main").ok_or(Msg::TrayMissing)?;
    tray.set_tooltip(Some(text.as_str())).map_err(|e| Msg::TrayUpdateFailed {
        detail: e.to_string(),
    })
}

/// Clear the main window title; the in-app header carries the brand. The
/// static title in tauri.conf.json is empty so the title bar starts blank.
#[tauri::command]
pub async fn set_window_title(title: String, app: tauri::AppHandle) -> Result<(), Msg> {
    use tauri::Manager;
    let win = app
        .get_webview_window("main")
        .ok_or(Msg::MainWindowMissing)?;
    win.set_title(&title).map_err(|e| Msg::SetTitleFailed {
        detail: e.to_string(),
    })
}

// ─── Window lifecycle: lightweight mode / tray / quit ────────────────────────

/// Enter (`true`) or leave (`false`) lightweight mode. Synchronous commands run
/// on the main thread, which keeps the transition order deterministic.
#[tauri::command]
pub fn set_lightweight_mode(enabled: bool, app: tauri::AppHandle) -> Result<(), Msg> {
    if enabled {
        lightweight::apply(&app, true)
    } else {
        // Reveal only when hidden; a visible window must keep its focus (D5).
        lightweight::ensure_visible(&app)
    }
}

/// Minimize to tray: the existing Focused(false) handler hides the window a
/// moment later, keeping the app-bar icon (unlike lightweight mode).
#[tauri::command]
pub fn minimize_to_tray(app: tauri::AppHandle) -> Result<(), Msg> {
    use tauri::Manager;
    let win = app
        .get_webview_window("main")
        .ok_or(Msg::MainWindowMissing)?;
    win.minimize().map_err(|e| Msg::CommandFailed {
        detail: e.to_string(),
    })
}

#[tauri::command]
pub fn quit_app(app: tauri::AppHandle) {
    app.exit(0);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(hops: serde_json::Value, forwards: serde_json::Value) -> TunnelConfig {
        serde_json::from_value(serde_json::json!({
            "id": "t1",
            "name": "T",
            "raw_command": "",
            "jump_user": "u",
            "jump_host": "h",
            "jump_port": 22,
            "hops": hops,
            "forwards": forwards,
            "bind_all": false,
            "identity_file": null,
            "auto_reconnect": true
        }))
        .expect("valid TunnelConfig")
    }

    fn hop(user: &str, host: &str, port: u16) -> serde_json::Value {
        serde_json::json!({ "user": user, "host": host, "port": port })
    }

    fn forward(kind: &str, host: &str, port: u16) -> serde_json::Value {
        serde_json::json!({
            "local_port": 1080,
            "remote_host": host,
            "remote_port": port,
            "kind": kind
        })
    }

    #[test]
    fn includes_every_hop_and_resolved_target() {
        let cfg = config(
            serde_json::json!([hop("u", "jump", 22)]),
            serde_json::json!([forward("local", "target", 22)]),
        );
        let got = password_delete_targets(&cfg, |h, p| {
            if h == "target" && p == 22 {
                Some("tu".to_string())
            } else {
                None
            }
        });
        assert_eq!(
            got,
            vec![
                ("u".into(), "jump".into(), 22),
                ("tu".into(), "target".into(), 22),
            ]
        );
    }

    #[test]
    fn deduplicates_hops_and_targets() {
        let cfg = config(
            serde_json::json!([hop("u", "jump", 22), hop("u", "jump", 22)]),
            serde_json::json!([
                forward("local", "target", 22),
                forward("local", "target", 22)
            ]),
        );
        let got = password_delete_targets(&cfg, |_, _| Some("tu".into()));
        assert_eq!(got.len(), 2);
        assert!(got.contains(&("u".into(), "jump".into(), 22)));
        assert!(got.contains(&("tu".into(), "target".into(), 22)));
    }

    #[test]
    fn skips_target_without_remembered_username() {
        let cfg = config(
            serde_json::json!([hop("u", "jump", 22)]),
            serde_json::json!([forward("local", "target", 22)]),
        );
        let got = password_delete_targets(&cfg, |_, _| None);
        assert_eq!(got, vec![("u".into(), "jump".into(), 22)]);
    }

    #[test]
    fn ignores_non_local_and_non_22_forward_targets() {
        let cfg = config(
            serde_json::json!([hop("u", "jump", 22)]),
            serde_json::json!([
                forward("dynamic", "socks", 22),
                forward("remote", "local-service", 22),
                forward("local", "db", 5432)
            ]),
        );
        let got = password_delete_targets(&cfg, |_, _| Some("tu".into()));
        assert_eq!(got, vec![("u".into(), "jump".into(), 22)]);
    }

    #[test]
    fn includes_all_hops_of_a_chain() {
        let cfg = config(
            serde_json::json!([
                hop("u1", "jump1", 22),
                hop("u2", "jump2", 2222)
            ]),
            serde_json::json!([]),
        );
        let got = password_delete_targets(&cfg, |_, _| None);
        assert_eq!(
            got,
            vec![
                ("u1".into(), "jump1".into(), 22),
                ("u2".into(), "jump2".into(), 2222),
            ]
        );
    }
}
