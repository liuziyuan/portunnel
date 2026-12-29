use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex, RwLock as StdRwLock};
use std::time::Duration;

use anyhow::{anyhow, Result};
use tauri::{Emitter, Manager};
use tokio::io::copy_bidirectional;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot, Mutex as TokioMutex};

use crate::model::{ForwardKind, Hop, Msg, PassphraseResponse, PasswordResponse, TunnelConfig, TunnelState};
use crate::socks;
use crate::store;

// Shared state maps, accessible from both tunnel tasks and commands
pub type StateMap = Arc<StdRwLock<HashMap<String, TunnelState>>>;
pub type PasswordSenders = Arc<StdMutex<HashMap<String, oneshot::Sender<PasswordResponse>>>>;
/// Pending private-key passphrase prompts, keyed like the password senders.
pub type PassphraseSenders = Arc<StdMutex<HashMap<String, oneshot::Sender<PassphraseResponse>>>>;
/// Passphrases unlocked during one connection attempt (key path -> passphrase)
/// so multi-hop / two-phase auth never prompts twice for the same key file.
/// Dropped when the connection attempt ends; never persisted.
pub type KeyPassCache = Arc<StdMutex<HashMap<String, String>>>;

/// A host-key conflict captured inside `check_server_key` (see known_hosts.rs).
/// Carries the full server key so the user can choose to trust it, plus the
/// previously recorded fingerprints for display.
#[derive(Debug, Clone)]
pub(crate) struct HostKeyConflict {
    pub host: String,
    pub port: u16,
    pub algorithm: String,
    pub fingerprint: String,
    pub key_base64: String,
    pub expected: Vec<String>,
}
pub(crate) type HostKeyConflictSlot = Arc<StdMutex<Option<HostKeyRejection>>>;

/// What `check_server_key` recorded to explain a rejected handshake.
#[derive(Debug, Clone)]
pub(crate) enum HostKeyRejection {
    /// Key conflicts with a recorded one: confirm with the user, possibly
    /// trust and retry.
    Conflict(HostKeyConflict),
    /// Key is listed in `@revoked` in `~/.ssh/known_hosts`: a hard Fatal
    /// error that must never be turned into a confirmation prompt.
    Revoked {
        host: String,
        port: u16,
        algorithm: String,
        fingerprint: String,
    },
}

/// The user's answer to a host-key mismatch prompt.
pub struct HostKeyDecision {
    pub trust: bool,
}
/// Pending host-key confirmations, keyed like the password / passphrase senders.
pub type HostKeySenders = Arc<StdMutex<HashMap<String, oneshot::Sender<HostKeyDecision>>>>;

pub enum TunnelControl {
    Stop,
    Reconnect,
}

// ─── SSH client handler ───────────────────────────────────────────────────────

/// A server-initiated `forwarded-tcpip` connection, produced when a `-R`
/// listener on the server receives a connection. Handed from the SSH read loop
/// to the tunnel task through an unbounded channel.
pub(crate) struct ForwardedConn {
    pub listen_addr: String,
    pub listen_port: u16,
    pub channel: russh::Channel<russh::client::Msg>,
}

/// At most one lost-known_hosts warning per process: the corrupt file is
/// moved aside on first read, but a failed preserve could otherwise repeat the
/// warning on every connection.
static HOST_KEY_STORE_WARNED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

pub(crate) struct SshClientHandler {
    disconnect_tx: Option<oneshot::Sender<()>>,
    /// Present only on connections of the FINAL hop when the tunnel has
    /// Remote rules: tcpip_forward is requested on that hop and
    /// forwarded-tcpip callbacks arrive on that same connection. Intermediate
    /// hops always carry None.
    forward_tx: Option<mpsc::UnboundedSender<ForwardedConn>>,
    /// Destination this connection dials; the server's host key is verified
    /// against it (known_hosts.rs).
    host: String,
    port: u16,
    /// Written by `check_server_key` when the server key conflicts with a
    /// recorded one; read by the connect wrapper to surface a structured
    /// Fatal error instead of the generic retriable handshake failure.
    host_key_conflict: HostKeyConflictSlot,
    app: tauri::AppHandle,
    notice_id: String,
}

/// When the russh connection task exits (keepalive failure, EOF, etc.),
/// it drops the handler. We use Drop to signal the tunnel task.
impl Drop for SshClientHandler {
    fn drop(&mut self) {
        if let Some(tx) = self.disconnect_tx.take() {
            let _ = tx.send(());
        }
    }
}

#[async_trait::async_trait]
impl russh::client::Handler for SshClientHandler {
    type Error = anyhow::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &russh_keys::key::PublicKey,
    ) -> Result<bool, Self::Error> {
        use crate::known_hosts::{verify_or_record, HostKeyOutcome};
        use russh_keys::PublicKeyBase64;

        let (outcome, store_warning) =
            verify_or_record(&self.host, self.port, server_public_key);
        if let Some(msg) = store_warning {
            // Losing the app store must be visible: without it every host
            // silently falls back to first-contact TOFU. Emit a persistent
            // warning once per process so repeated connections do not spam.
            if !HOST_KEY_STORE_WARNED.swap(true, std::sync::atomic::Ordering::SeqCst) {
                emit_notice(&self.app, &self.notice_id, "warn", &msg);
            }
        }
        match outcome {
            HostKeyOutcome::Match => Ok(true),
            HostKeyOutcome::Unknown { algorithm, fingerprint } => {
                // First contact: recorded in the app store (TOFU). Surface the
                // fingerprint once so first trust is visible, then continue.
                tracing::info!(
                    "First contact with {}:{} — recorded host key ({algorithm} {fingerprint})",
                    self.host,
                    self.port
                );
                emit_notice(
                    &self.app,
                    &self.notice_id,
                    "success",
                    &Msg::HostKeyRecorded {
                        host: self.host.clone(),
                        port: self.port,
                        algorithm,
                        fingerprint,
                    },
                );
                Ok(true)
            }
            HostKeyOutcome::Mismatch { algorithm, fingerprint, expected } => {
                tracing::warn!(
                    "Host key mismatch for {}:{} (got {algorithm} {fingerprint})",
                    self.host,
                    self.port
                );
                *self.host_key_conflict.lock().unwrap() =
                    Some(HostKeyRejection::Conflict(HostKeyConflict {
                        host: self.host.clone(),
                        port: self.port,
                        algorithm,
                        fingerprint,
                        key_base64: server_public_key.public_key_base64(),
                        expected,
                    }));
                // Returning false makes russh abort the handshake before any
                // authentication happens; the connect wrapper maps the slot
                // into a Fatal HostKeyMismatch error.
                Ok(false)
            }
            HostKeyOutcome::Revoked { algorithm, fingerprint } => {
                tracing::warn!(
                    "Host key for {}:{} is revoked (got {algorithm} {fingerprint})",
                    self.host,
                    self.port
                );
                *self.host_key_conflict.lock().unwrap() = Some(HostKeyRejection::Revoked {
                    host: self.host.clone(),
                    port: self.port,
                    algorithm,
                    fingerprint,
                });
                // Hard rejection: aborts the handshake and maps to Fatal
                // HostKeyRevoked (no prompt, no retry, no auto-reconnect).
                Ok(false)
            }
        }
    }

    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: russh::Channel<russh::client::Msg>,
        connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        _session: &mut russh::client::Session,
    ) -> Result<(), Self::Error> {
        // Runs inside the connection's read loop: hand the channel off and
        // return immediately. Returning Err here would interrupt the whole
        // connection (russh propagates it through `?`), so every failure is
        // swallowed. russh has already confirmed the channel; dropping it
        // closed the server-side connection.
        let Ok(listen_port) = u16::try_from(connected_port) else {
            return Ok(());
        };
        if let Some(tx) = &self.forward_tx {
            let _ = tx.send(ForwardedConn {
                listen_addr: connected_address.to_string(),
                listen_port,
                channel,
            });
        }
        Ok(())
    }
}

// ─── State helpers ────────────────────────────────────────────────────────────

pub(crate) fn update_state(state_map: &StateMap, id: &str, state: TunnelState) {
    if let Ok(mut map) = state_map.write() {
        map.insert(id.to_string(), state);
    }
}

pub(crate) fn emit_state(app: &tauri::AppHandle, id: &str, state: &TunnelState) {
    let _ = app.emit(
        "tunnel://state-changed",
        serde_json::json!({ "id": id, "state": state }),
    );
    // The tray icon mirrors tunnel health from this single broadcast exit, so
    // every path that changes a state updates it without extra plumbing.
    crate::tray_status::refresh(app);
}

/// Emit a transient banner notice to the UI (success / warn / error). The
/// message is a structured `Msg`; the frontend locales translate it in the
/// user's language at receive time.
pub(crate) fn emit_notice(app: &tauri::AppHandle, id: &str, level: &str, msg: &Msg) {
    let _ = app.emit(
        "tunnel://notice",
        serde_json::json!({
            "id": id,
            "level": level,
            "message": serde_json::to_value(msg).unwrap_or(serde_json::Value::Null),
        }),
    );
}

// ─── Connect result classification ────────────────────────────────────────────

/// Why a connection attempt ended. Fatal errors (auth failures) stop the tunnel
/// with a red Failed state and do NOT trigger auto-reconnect; Retriable errors
/// (network/session drops) go through the normal backoff-reconnect path.
#[derive(Debug)]
pub(crate) enum ConnectError {
    /// Do not reconnect. Carries the structured message shown on the red light.
    Fatal(Msg),
    /// Reconnect with backoff (if auto_reconnect is on).
    Retriable(Msg),
}

/// Result of authenticating one session. `pubkey_uploaded` is None when no
/// upload was requested, Some(true/false) for success/failure of the upload.
pub(crate) struct AuthOutcome {
    pub(crate) authed: bool,
    pub(crate) pubkey_uploaded: Option<bool>,
}

/// Where a password prompt originates (D5). Carried down to
/// `password_payload` so the event carries explicit `source`/`hostId` fields
/// and the frontend can route Cancel (B5.2: jump-test cancel must NEVER go
/// through `disconnect_tunnel`).
#[derive(Debug, Clone, Copy)]
pub(crate) struct PwCtx<'a> {
    /// `"tunnel"` or `"jumpTest"`.
    pub source: &'a str,
    /// Jump-host library id; Some only for jump-test prompts (D5).
    pub host_id: Option<&'a str>,
}

pub(crate) const PW_SOURCE_TUNNEL: &str = "tunnel";
/// Temporary `allow` — the jump-test path (S5) takes this into use.
pub(crate) const PW_SOURCE_JUMP_TEST: &str = "jumpTest";
/// Prompt origin for a jump-test "replace key" flow: the test already
/// finished, so Cancel only needs to drop the waiting prompt (no tunnel or
/// running test to abort).
pub(crate) const PW_SOURCE_REPLACE: &str = "replace";

/// An authenticated jump chain plus what the forwarding layer needs.
/// `chain` is ordered entry hop → final hop; all forwarding uses the final
/// handle. `disconnect_rxs` holds one raw signal per hop. `forward_rx` is Some
/// only when the tunnel has Remote rules (sender lives on the final hop).
struct EstablishedSession {
    chain: Vec<russh::client::Handle<SshClientHandler>>,
    disconnect_rxs: Vec<oneshot::Receiver<()>>,
    forward_rx: Option<mpsc::UnboundedReceiver<ForwardedConn>>,
}

// ─── Remote-forward support (-R) ──────────────────────────────────────────────

/// Max time to wait for the server to acknowledge a tcpip-forward request.
/// russh has no built-in timeout; without this a black-holed session would
/// leave the tunnel stuck on "Connecting" forever.
const TCPIP_FORWARD_TIMEOUT: Duration = Duration::from_secs(15);

/// Max time to wait for a cancel_tcpip_forward acknowledgement. Cleanup must
/// not hang: closing the connection revokes server-side listeners anyway.
const TCPIP_CANCEL_TIMEOUT: Duration = Duration::from_secs(3);

/// A failed tcpip-forward request, before user-facing classification.
enum TcpipForwardErr {
    TimedOut,
    Russh(russh::Error),
}

/// A successfully requested server-side listener. `listen_addr`/`listen_port`
/// are what the server reports back, i.e. what incoming forwarded-tcpip
/// connections carry; `target_*` is the local service to pump to.
struct RemoteRoute {
    listen_addr: String,
    listen_port: u16,
    target_host: String,
    target_port: u16,
}

/// Join handles for tasks owned by one connection attempt. Drop aborts them:
/// every early-return path must stop listeners/dispatchers instead of
/// detaching them (M1 — a leaked listener keeps a port occupied and turns
/// every later reconnect into a bind failure).
struct TaskSet(Vec<tokio::task::JoinHandle<()>>);

impl TaskSet {
    fn new() -> Self {
        Self(Vec::new())
    }

    fn push(&mut self, handle: tokio::task::JoinHandle<()>) {
        self.0.push(handle);
    }

    /// Abort every registered task and forget them. Idempotent; a second call
    /// (e.g. from Drop after the normal cleanup path) is a no-op.
    fn abort_all(&mut self) {
        for handle in self.0.drain(..) {
            handle.abort();
        }
    }
}

impl Drop for TaskSet {
    fn drop(&mut self) {
        self.abort_all();
    }
}

/// Map a failed tcpip-forward request to the tunnel error taxonomy (B3).
/// A server-side refusal is permanent for this config (port taken or remote
/// forwarding disabled) → Fatal, no reconnect. Session-level failures and
/// timeouts are network-class → Retriable.
fn classify_tcpip_forward_err(port: u16, err: TcpipForwardErr) -> ConnectError {
    match err {
        TcpipForwardErr::TimedOut => ConnectError::Retriable(Msg::RemoteForwardTimeout {
            port,
            timeout_secs: TCPIP_FORWARD_TIMEOUT.as_secs(),
        }),
        TcpipForwardErr::Russh(russh::Error::RequestDenied) => {
            ConnectError::Fatal(Msg::RemotePortDenied { port })
        }
        TcpipForwardErr::Russh(e) => ConnectError::Retriable(Msg::RemoteForwardFailed {
            port,
            detail: e.to_string(),
        }),
    }
}

/// Best-effort cancel of the listeners already granted during this attempt.
/// Uses the actual (server-reported) port, which matters for `-R 0`.
async fn cancel_remote_forwards(
    session: &russh::client::Handle<SshClientHandler>,
    applied: &[(String, u32)],
) {
    for (addr, port) in applied {
        match tokio::time::timeout(
            TCPIP_CANCEL_TIMEOUT,
            session.cancel_tcpip_forward(addr.as_str(), *port),
        )
        .await
        {
            Ok(Ok(())) => {}
            Ok(Err(e)) => tracing::warn!("cancel_tcpip_forward {}:{} failed: {}", addr, port, e),
            Err(_) => tracing::warn!("cancel_tcpip_forward {}:{} timed out", addr, port),
        }
    }
}

/// Pump one forwarded connection to its local target. Errors only close this
/// one connection; they never signal session death (handler Drop handles that).
async fn pump_forwarded(conn: ForwardedConn, host: String, port: u16) {
    let mut tcp = match TcpStream::connect((host.as_str(), port)).await {
        Ok(s) => s,
        Err(e) => {
            tracing::warn!(
                "Remote forward: cannot connect to local target {}:{}: {}",
                host,
                port,
                e
            );
            return; // dropping `conn` closes the server-side channel
        }
    };
    let mut ssh_stream = conn.channel.into_stream();
    if let Err(e) = copy_bidirectional(&mut tcp, &mut ssh_stream).await {
        tracing::debug!("remote forward pump ended: {}", e);
    }
}

/// Abort this attempt's tasks, cancel granted server listeners, close the
/// session, and hand back the bind error. Used when any listener fails to
/// bind after other tasks were already spawned (M1).
async fn cleanup_failed_bind(
    tasks: &mut TaskSet,
    session: &Arc<TokioMutex<russh::client::Handle<SshClientHandler>>>,
    applied: &[(String, u32)],
    bind: &str,
    err: std::io::Error,
    intermediates: &[russh::client::Handle<SshClientHandler>],
) -> ConnectError {
    tasks.abort_all();
    {
        let sess = session.lock().await;
        cancel_remote_forwards(&sess, applied).await;
        let _ = sess
            .disconnect(russh::Disconnect::ByApplication, "", "en")
            .await;
    }
    disconnect_chain_reverse(intermediates).await;
    ConnectError::Retriable(Msg::BindFailed {
        addr: bind.to_string(),
        detail: err.to_string(),
    })
}

/// Resolve once when ANY hop's session ends. Each receiver is watched in its
/// own JoinSet task; the JoinSet is dropped (aborting the watchers) as soon as
/// the first completes, so this task never leaks watchers. A receiver
/// resolving with `Err` means its sender was dropped — that hop's handler is
/// gone, which is equally a session end. The tunnel treats one aggregate
/// signal exactly like the single disconnect signal of v1.4.
async fn forward_first_signal(rxs: Vec<oneshot::Receiver<()>>, done: oneshot::Sender<()>) {
    let mut watchers = tokio::task::JoinSet::new();
    for rx in rxs {
        watchers.spawn(async move {
            let _ = rx.await;
        });
    }
    if watchers.join_next().await.is_some() {
        let _ = done.send(());
    }
}

// ─── Main tunnel loop ─────────────────────────────────────────────────────────

/// Spawned once per tunnel. Handles connect → auth → forward → disconnect → reconnect.
pub async fn run_tunnel(
    config: TunnelConfig,
    mut control_rx: mpsc::Receiver<TunnelControl>,
    state_map: StateMap,
    password_senders: PasswordSenders,
    passphrase_senders: PassphraseSenders,
    host_key_senders: HostKeySenders,
    app: tauri::AppHandle,
) {
    let id = config.id.clone();
    let mut backoff_secs: u64 = 1;

    loop {
        update_state(&state_map, &id, TunnelState::Connecting);
        emit_state(&app, &id, &TunnelState::Connecting);

        let result = connect_and_forward(
            &config,
            &mut control_rx,
            &state_map,
            &password_senders,
            &passphrase_senders,
            &host_key_senders,
            &app,
        )
        .await;

        match result {
            Ok(()) => {
                // Clean stop via TunnelControl::Stop
                update_state(&state_map, &id, TunnelState::Disconnected);
                emit_state(&app, &id, &TunnelState::Disconnected);
                break;
            }
            Err(ConnectError::Fatal(msg)) => {
                // Auth failure etc. — stop with a red Failed light, no reconnect.
                tracing::warn!("Tunnel {} fatal: {:?}", id, msg);
                update_state(&state_map, &id, TunnelState::Failed(msg.clone()));
                emit_state(&app, &id, &TunnelState::Failed(msg));
                break;
            }
            Err(ConnectError::Retriable(e)) => {
                if !config.auto_reconnect {
                    update_state(&state_map, &id, TunnelState::Failed(e.clone()));
                    emit_state(&app, &id, &TunnelState::Failed(e));
                    break;
                }

                // Check for an explicit Stop before sleeping
                if let Ok(TunnelControl::Stop) = control_rx.try_recv() {
                    update_state(&state_map, &id, TunnelState::Disconnected);
                    emit_state(&app, &id, &TunnelState::Disconnected);
                    break;
                }

                tracing::info!(
                    "Tunnel {} error: {:?}. Reconnecting in {}s",
                    id, e, backoff_secs
                );
                update_state(&state_map, &id, TunnelState::Reconnecting);
                emit_state(&app, &id, &TunnelState::Reconnecting);

                let delay = Duration::from_secs(backoff_secs);
                backoff_secs = (backoff_secs * 2).min(30);

                // Sleep, but allow early wake-up via Reconnect / Stop control
                tokio::select! {
                    _ = tokio::time::sleep(delay) => {}
                    msg = control_rx.recv() => {
                        match msg {
                            Some(TunnelControl::Stop) | None => {
                                update_state(&state_map, &id, TunnelState::Disconnected);
                                emit_state(&app, &id, &TunnelState::Disconnected);
                                break;
                            }
                            Some(TunnelControl::Reconnect) => {
                                // Skip sleep, reconnect immediately
                                backoff_secs = 1;
                            }
                        }
                    }
                }
            }
        }
    }
}

// ─── Connect + forward ────────────────────────────────────────────────────────

async fn connect_and_forward(
    config: &TunnelConfig,
    control_rx: &mut mpsc::Receiver<TunnelControl>,
    state_map: &StateMap,
    password_senders: &PasswordSenders,
    passphrase_senders: &PassphraseSenders,
    host_key_senders: &HostKeySenders,
    app: &tauri::AppHandle,
) -> Result<(), ConnectError> {
    // Rules whose kind this version does not understand (written by a newer
    // app) are preserved in the config but cannot run. If nothing can run at
    // all, fail loudly and stop: a red light is honest, a fake green is not.
    if config.forwards.iter().all(|f| !f.is_supported()) {
        return Err(ConnectError::Fatal(Msg::NoSupportedForwards));
    }

    // Establishing the session (TCP connect, jump-host key/password auth, and
    // any second-layer target-host auth) can block for a long time — most
    // notably the password/keyboard-interactive prompt, which waits up to 5
    // minutes for the user. Nothing inside `establish_session` polls
    // `control_rx`, so without racing it here a Stop/Reconnect sent while the
    // tunnel is still "Connecting" (yellow) would just sit in the channel and
    // only take effect once the connection attempt happened to finish or
    // time out — the Disconnect button would appear to do nothing. Racing
    // establishment against `control_rx` makes Stop/Reconnect take effect
    // immediately at any point up through "Connected".
    let EstablishedSession {
        mut chain,
        disconnect_rxs,
        forward_rx,
    } = tokio::select! {
        res = establish_session(config, password_senders, passphrase_senders, host_key_senders, app) => res?,
        ctrl = control_rx.recv() => {
            // Abort: `establish_session`'s future (and everything it was
            // awaiting — the TCP connect, an SSH session, a password wait)
            // is dropped right here. Also clear any pending password prompt
            // for this tunnel so a still-open modal isn't left waiting on a
            // channel nobody will ever answer.
            password_senders.lock().unwrap().remove(&config.id);
            passphrase_senders.lock().unwrap().remove(&config.id);
            host_key_senders.lock().unwrap().remove(&config.id);
            return match ctrl {
                Some(TunnelControl::Stop) | None => Ok(()),
                Some(TunnelControl::Reconnect) => {
                    Err(ConnectError::Retriable(Msg::ReconnectRequested))
                }
            };
        }
    };

    // ── Ask the server for every -R listener before turning green. Green
    // means "the server accepts connections on every requested port"; a
    // partial success would be a lie. Requests run in rule order on the FINAL
    // hop of the chain (the only connection that can receive forwarded-tcpip).
    // On any failure, cancel the already-granted listeners, tear the chain
    // down farthest-first (which also drops the handler tasks), then return
    // the classified error.
    let final_idx = match chain.len().checked_sub(1) {
        Some(idx) => idx,
        None => return Err(ConnectError::Fatal(Msg::MissingJumpConfig)),
    };
    let mut applied: Vec<(String, u32)> = Vec::new();
    let mut routes: Vec<RemoteRoute> = Vec::new();
    let mut allocated_dynamic: Vec<(String, u16)> = Vec::new();
    for forward in &config.forwards {
        if forward.kind != ForwardKind::Remote {
            continue;
        }
        // None → the safe loopback default; Some("") keeps OpenSSH's
        // "all interfaces" spelling and is passed through verbatim.
        let addr = forward
            .remote_bind
            .clone()
            .unwrap_or_else(|| "localhost".to_string());
        let requested = forward.listen_port();
        let result = {
            // The final hop is the forwarding outlet; the mutable borrow is
            // scoped to the request so the chain stays usable for cleanup.
            let final_handle = &mut chain[final_idx];
            tokio::time::timeout(
                TCPIP_FORWARD_TIMEOUT,
                final_handle.tcpip_forward(addr.as_str(), requested as u32),
            )
            .await
        };

        let failure = match result {
            Ok(Ok(allocated)) => {
                // -R 0: the server reports the port it picked; otherwise the
                // reply carries 0 and our requested port is authoritative.
                let actual = if requested != 0 {
                    requested as u32
                } else {
                    allocated
                };
                applied.push((addr.clone(), actual));
                match u16::try_from(actual) {
                    Ok(actual_port) => {
                        if requested == 0 {
                            allocated_dynamic.push((addr.clone(), actual_port));
                        }
                        routes.push(RemoteRoute {
                            listen_addr: addr.clone(),
                            listen_port: actual_port,
                            target_host: forward.remote_host.clone(),
                            target_port: forward.remote_port,
                        });
                        None
                    }
                    // Not representable in a u16 — treat as an internal error
                    // but still cancel the grant we just received.
                    Err(_) => Some(ConnectError::Retriable(Msg::RemotePortOutOfRange {
                        port: actual,
                    })),
                }
            }
            Ok(Err(e)) => Some(classify_tcpip_forward_err(
                requested,
                TcpipForwardErr::Russh(e),
            )),
            Err(_) => Some(classify_tcpip_forward_err(
                requested,
                TcpipForwardErr::TimedOut,
            )),
        };

        if let Some(err) = failure {
            cancel_remote_forwards(&chain[final_idx], &applied).await;
            disconnect_chain_reverse(&chain).await;
            return Err(err);
        }
    }

    // Both hops verified and every server-side listener granted — now green.
    update_state(state_map, &config.id, TunnelState::Connected);
    emit_state(app, &config.id, &TunnelState::Connected);

    // Announce server-assigned ports only after every rule succeeded, so a
    // later failure can never leave a misleading "port X" notice behind.
    for (addr, port) in &allocated_dynamic {
        let shown_addr = if addr.is_empty() { "0.0.0.0" } else { addr.as_str() };
        emit_notice(
            app,
            &config.id,
            "success",
            &Msg::RemotePortAllocated {
                addr: shown_addr.to_string(),
                port: *port,
            },
        );
    }

    // The final hop is the sole forwarding outlet (-L/-D channels, -R
    // dispatch, :22 checks all already used it only above). Keep the middle
    // hops for ordered teardown.
    let final_handle = chain.pop().expect("establish_session returns a non-empty chain");
    let intermediates = chain;
    let session = Arc::new(TokioMutex::new(final_handle));

    // session_error_notify: any listener task signals session death here
    let session_error = Arc::new(tokio::sync::Notify::new());
    let mut tasks = TaskSet::new();

    // Any hop's disconnect signal wakes the tunnel exactly once. Spawned
    // outside the establishment race (invariant 1) and aborted with the rest.
    let (disconnect_tx, mut disconnect_rx) = oneshot::channel::<()>();
    tasks.push(tokio::spawn(forward_first_signal(
        disconnect_rxs,
        disconnect_tx,
    )));

    for forward in &config.forwards {
        let bind_addr = if config.bind_all { "0.0.0.0" } else { "127.0.0.1" };

        match &forward.kind {
            ForwardKind::Local => {
                let bind = format!("{}:{}", bind_addr, forward.local_port);

                let listener = match TcpListener::bind(&bind).await {
                    Ok(l) => l,
                    Err(e) => {
                        return Err(
                            cleanup_failed_bind(
                                &mut tasks,
                                &session,
                                &applied,
                                &bind,
                                e,
                                &intermediates,
                            )
                            .await,
                        )
                    }
                };

                tracing::info!("Listening on {} → {}:{}", bind, forward.remote_host, forward.remote_port);

                let session = session.clone();
                let remote_host = forward.remote_host.clone();
                let remote_port = forward.remote_port;
                let notify = session_error.clone();

                let h = tokio::spawn(async move {
                    loop {
                        let (tcp_stream, peer) = match listener.accept().await {
                            Ok(v) => v,
                            Err(e) => {
                                tracing::debug!("accept() error: {}", e);
                                break;
                            }
                        };
                        tracing::debug!("New connection {} → {}:{}", peer, remote_host, remote_port);

                        let session = session.clone();
                        let rhost = remote_host.clone();
                        let rport = remote_port;
                        let notify = notify.clone();

                        tokio::spawn(async move {
                            let ch_result = {
                                let sess = session.lock().await;
                                sess.channel_open_direct_tcpip(&rhost, rport as u32, "127.0.0.1", 0)
                                    .await
                            };

                            match ch_result {
                                Ok(channel) => {
                                    let mut ssh_stream = channel.into_stream();
                                    let mut tcp = tcp_stream;
                                    if let Err(e) = copy_bidirectional(&mut tcp, &mut ssh_stream).await {
                                        tracing::debug!("pump ended: {}", e);
                                    }
                                }
                                Err(e) => {
                                    tracing::warn!("channel_open_direct_tcpip error: {}", e);
                                    notify.notify_one();
                                }
                            }
                        });
                    }
                });

                tasks.push(h);
            }
            ForwardKind::Dynamic => {
                // Dynamic rules get a local SOCKS5 proxy instead of a fixed
                // target: each client picks its destination at handshake time.
                // Spawned outside the establishment race like the -L listener;
                // its handle joins the same abort list.
                let bind = format!("{}:{}", bind_addr, forward.listen_port());

                let listener = match TcpListener::bind(&bind).await {
                    Ok(l) => l,
                    Err(e) => {
                        return Err(
                            cleanup_failed_bind(
                                &mut tasks,
                                &session,
                                &applied,
                                &bind,
                                e,
                                &intermediates,
                            )
                            .await,
                        )
                    }
                };

                tracing::info!("SOCKS5 proxy listening on {}", bind);

                let session = session.clone();
                let notify = session_error.clone();
                let h = tokio::spawn(socks::serve_dynamic(listener, session, notify));
                tasks.push(h);
            }
            // Remote rules create no local listener; the server-side listener
            // is requested before "Connected" and dispatched by the -R task.
            ForwardKind::Remote => {}
            ForwardKind::Unknown(raw) => {
                tracing::warn!(
                    "Skipping unsupported forward rule kind {:?} on tunnel {}",
                    raw,
                    config.id
                );
            }
        }
    }

    // Dispatch server-pushed forwarded-tcpip connections to their local
    // targets. Spawned after the establishment race (invariant 1) and owned by
    // TaskSet. Per-connection pumps are independent tasks: the dispatch loop
    // never waits on IO beyond the channel itself.
    if let Some(mut rx) = forward_rx {
        let routes = Arc::new(routes);
        let h = tokio::spawn(async move {
            while let Some(conn) = rx.recv().await {
                match routes.iter().find(|r| {
                    r.listen_addr == conn.listen_addr && r.listen_port == conn.listen_port
                }) {
                    Some(route) => {
                        let host = route.target_host.clone();
                        let port = route.target_port;
                        tokio::spawn(pump_forwarded(conn, host, port));
                    }
                    // Address normalization drift or a grant we no longer
                    // track: drop the channel rather than guess a target.
                    None => tracing::warn!(
                        "forwarded-tcpip for unknown listener {}:{}",
                        conn.listen_addr,
                        conn.listen_port
                    ),
                }
            }
        });
        tasks.push(h);
    }

    // Wait: Stop/Reconnect control | any-hop disconnect | listener error
    let result = tokio::select! {
        msg = control_rx.recv() => match msg {
            Some(TunnelControl::Stop) | None => Ok(()),
            Some(TunnelControl::Reconnect) => Err(ConnectError::Retriable(Msg::ReconnectRequested)),
        },
        _ = &mut disconnect_rx => Err(ConnectError::Retriable(Msg::SshSessionClosed)),
        _ = session_error.notified() => Err(ConnectError::Retriable(Msg::SshChannelError)),
    };

    // Cleanup: stop accepting (listeners + dispatch + signal watcher), cancel
    // the server-side listeners on the final hop using their actual ports
    // (crucial for -R 0), disconnect the final hop, then the middle hops
    // farthest-first. Cancelling is best-effort: closing the session revokes
    // server-side listeners regardless.
    tasks.abort_all();
    {
        let sess = session.lock().await;
        cancel_remote_forwards(&sess, &applied).await;
        let _ = sess.disconnect(russh::Disconnect::ByApplication, "", "en").await;
    }
    disconnect_chain_reverse(&intermediates).await;

    result
}

/// Connect and authenticate every hop of the jump chain, then (for `:22`
/// Local targets) the second-layer login check. Hops are established serially:
/// the entry hop over direct TCP, each later hop over a fresh direct-tcpip
/// channel on the previous hop. Every hop keeps its own two-phase auth (keys
/// on one connection, password/keyboard-interactive on a fresh one) so each
/// attempt gets an independent MaxAuthTries budget.
///
/// Returns the authenticated chain (entry → final) plus one raw disconnect
/// signal per hop. Deliberately does NOT touch `state_map` / emit `Connected` —
/// the caller does that only after this future wins its race against
/// `control_rx` and every -R listener is granted.
async fn establish_session(
    config: &TunnelConfig,
    password_senders: &PasswordSenders,
    passphrase_senders: &PassphraseSenders,
    host_key_senders: &HostKeySenders,
    app: &tauri::AppHandle,
) -> Result<EstablishedSession, ConnectError> {
    let ssh_config = Arc::new(russh::client::Config {
        keepalive_interval: Some(Duration::from_secs(15)),
        keepalive_max: 3,
        ..Default::default()
    });

    let hops = config.resolved_hops();
    if hops.is_empty() {
        return Err(ConnectError::Fatal(Msg::MissingJumpConfig));
    }
    let total = hops.len();

    // Only tunnels with Remote rules need the forwarded-tcpip channel, and
    // only the FINAL hop carries its sender: tcpip_forward is requested there
    // and forwarded-tcpip arrives on that same connection.
    let (forward_tx, forward_rx) = if config
        .forwards
        .iter()
        .any(|f| f.kind == ForwardKind::Remote)
    {
        let (tx, rx) = mpsc::unbounded_channel();
        (Some(tx), Some(rx))
    } else {
        (None, None)
    };

    // Passphrases unlocked during this connection attempt are remembered in
    // memory (key path -> passphrase) so repeated key loading across hops and
    // the target second layer never prompts twice for the same key file.
    let key_pass_cache: KeyPassCache = Arc::new(StdMutex::new(HashMap::new()));

    let mut chain: Vec<russh::client::Handle<SshClientHandler>> = Vec::new();
    let mut disconnect_rxs: Vec<oneshot::Receiver<()>> = Vec::new();

    for (idx, hop) in hops.iter().enumerate() {
        let is_final = idx + 1 == total;
        let hop_forward_tx = if is_final { forward_tx.clone() } else { None };
        let hop_ctx = if total > 1 {
            Some((idx + 1, total))
        } else {
            None
        };

        let (session, disconnect_rx, _pubkey_uploaded) = auth_single_hop(
            &chain,
            chain.last(),
            hop,
            config.identity_file.as_deref(),
            ssh_config.clone(),
            hop_forward_tx,
            hop_ctx,
            &config.id,
            &config.id,
            password_senders,
            passphrase_senders,
            host_key_senders,
            &key_pass_cache,
            app,
            PwCtx { source: PW_SOURCE_TUNNEL, host_id: None },
        )
        .await?;

        chain.push(session);
        disconnect_rxs.push(disconnect_rx);
    }

    // Second layer: every Local forward whose target is an SSH host (:22)
    // must authenticate through the final hop — green means both the chain and
    // the target are truly reachable. A failure here is fatal (red, no
    // reconnect). This is a connection-time action only; data forwarding still
    // goes over the final hop's direct-tcpip path.
    let final_user = hops.last().expect("hops is non-empty").user.clone();
    for forward in &config.forwards {
        // Only Local rules have a fixed target to pre-authenticate. Dynamic
        // rules pick their destination per SOCKS connection, and Remote rules'
        // target is a local service, so the kind check is explicit.
        if forward.kind != ForwardKind::Local || forward.remote_port != 22 {
            continue;
        }
        let final_handle = chain.last().expect("chain is non-empty");
        let outcome = match setup_second_layer(
            final_handle,
            config,
            forward,
            &final_user,
            password_senders,
            passphrase_senders,
            host_key_senders,
            &key_pass_cache,
            app,
        )
        .await
        {
            Ok(o) => o,
            Err(e) => {
                let _ = final_handle
                    .disconnect(russh::Disconnect::ByApplication, "", "en")
                    .await;
                disconnect_chain_reverse(&chain[..chain.len() - 1]).await;
                return Err(e);
            }
        };
        if !outcome.authed {
            let _ = final_handle
                .disconnect(russh::Disconnect::ByApplication, "", "en")
                .await;
            disconnect_chain_reverse(&chain[..chain.len() - 1]).await;
            return Err(ConnectError::Fatal(Msg::TargetAuthFailed {
                host: forward.remote_host.clone(),
            }));
        }
        if outcome.pubkey_uploaded == Some(true) {
            emit_notice(
                app,
                &config.id,
                "success",
                &Msg::TargetPubkeyUploaded {
                    host: forward.remote_host.clone(),
                },
            );
        } else if outcome.pubkey_uploaded == Some(false) {
            emit_notice(
                app,
                &config.id,
                "warn",
                &Msg::TargetPubkeyUploadFailed {
                    host: forward.remote_host.clone(),
                },
            );
        }
    }

    Ok(EstablishedSession {
        chain,
        disconnect_rxs,
        forward_rx,
    })
}

/// Two-phase auth for ONE hop: phase 1 tries local key files on its own
/// connection; on failure the connection is retired and a brand-new one is
/// opened for phase 2 (password / keyboard-interactive, saved-password
/// attempt first, keychain rejection deletes the entry). This is the exact
/// body of the former `establish_session` per-hop loop, extracted so the
/// jump-host test path shares it verbatim (B1.2/N9).
///
/// On failure the hop's own session AND `prev_chain` are already disconnected
/// (best-effort, farthest first); the caller only needs to propagate the
/// error. On success the caller owns the authenticated session and its
/// disconnect signal.
///
/// `session_id` keys the `password_senders` slot and doubles as the password
/// payload id (tunnel: config id; jump test: `jumptest:{host_id}`).
/// `notice_id` is the emit_notice id (pubkey upload feedback).
/// `ctx` is the prompt-origin context for the password payload (D5).
#[allow(clippy::too_many_arguments)]
async fn auth_single_hop(
    prev_chain: &[russh::client::Handle<SshClientHandler>],
    prev: Option<&russh::client::Handle<SshClientHandler>>,
    hop: &Hop,
    identity_file: Option<&str>,
    ssh_config: Arc<russh::client::Config>,
    forward_tx: Option<mpsc::UnboundedSender<ForwardedConn>>,
    hop_ctx: Option<(usize, usize)>,
    session_id: &str,
    notice_id: &str,
    password_senders: &PasswordSenders,
    passphrase_senders: &PassphraseSenders,
    host_key_senders: &HostKeySenders,
    key_pass_cache: &KeyPassCache,
    app: &tauri::AppHandle,
    ctx: PwCtx<'_>,
) -> Result<
    (
        russh::client::Handle<SshClientHandler>,
        oneshot::Receiver<()>,
        // AuthOutcome.pubkey_uploaded of this hop, for the jump-test result
        // event; the tunnel path ignores it (it emits the notice itself).
        Option<bool>,
    ),
    ConnectError,
> {
    // 1-based hop position for the structured failure/upload messages. A None
    // hop_ctx is the single-hop case (v1.4 byte-stable shape: hop fields
    // omitted), matching the hop_ctx computation in `establish_session`.
    let (idx, total) = match hop_ctx {
        Some((one_based, total)) => (one_based - 1, total),
        None => (0, 1),
    };

    // Phase 1: a fresh connection that only tries local key files. The
    // entry hop connects directly; later hops open a channel over the
    // already-authenticated chain.
    let opened = open_hop_confirmed(
        prev,
        hop,
        ssh_config.clone(),
        forward_tx.clone(),
        session_id,
        host_key_senders,
        app,
        notice_id,
        ctx,
    )
    .await;
    let (mut session, mut disconnect_rx) = match opened {
        Ok(v) => v,
        Err(e) => {
            disconnect_chain_reverse(prev_chain).await;
            return Err(e);
        }
    };

    let mut pubkey_authed = false;
    for key_path in key_paths(identity_file) {
        let p = std::path::Path::new(&key_path);
        if !p.exists() {
            continue;
        }
        // Unencrypted key, remembered/cached passphrase, or an interactive
        // passphrase prompt. The passphrase itself is never logged.
        if let Some(kp) = load_private_key_interactive(
            &key_path,
            session_id,
            passphrase_senders,
            key_pass_cache,
            notice_id,
            app,
            ctx,
        )
        .await
        {
            match try_publickey_auth(&mut session, &hop.user, kp, &key_path, "jump").await {
                Ok(true) => {
                    pubkey_authed = true;
                    break;
                }
                Ok(false) => {}
                Err(e) => {
                    let _ = session
                        .disconnect(russh::Disconnect::ByApplication, "", "en")
                        .await;
                    disconnect_chain_reverse(prev_chain).await;
                    return Err(ConnectError::Retriable(Msg::JumpKeyAuthError {
                        detail: e.to_string(),
                    }));
                }
            }
        }
    }

    // ssh-agent identities are the last public-key stop before the password
    // phase (Unix only; Windows agents are unsupported by russh-keys 0.44).
    if !pubkey_authed && try_agent_auth(&mut session, &hop.user, "jump").await {
        pubkey_authed = true;
    }

    let outcome = if pubkey_authed {
        AuthOutcome {
            authed: true,
            pubkey_uploaded: None,
        }
    } else {
        // Phase 2: retire the key-only connection and open a brand-new one
        // (fresh TCP+SSH for the entry hop, a new channel through the same
        // previous hops otherwise) so the password attempt gets a clean
        // MaxAuthTries budget. Whether phase 1 merely refused every key or
        // was disconnected outright, this mirrors a second ssh invocation.
        let _ = session
            .disconnect(russh::Disconnect::ByApplication, "", "en")
            .await;
        match open_hop_confirmed(
            prev,
            hop,
            ssh_config.clone(),
            forward_tx,
            session_id,
            host_key_senders,
            app,
            notice_id,
            ctx,
        )
        .await
        {
            Ok((s2, rx2)) => {
                session = s2;
                disconnect_rx = rx2;
            }
            Err(e) => {
                disconnect_chain_reverse(prev_chain).await;
                return Err(e);
            }
        }

        match password_phase(
            &mut session,
            Some(hop.user.as_str()),
            &hop.host,
            hop.port,
            "jump",
            session_id,
            password_senders,
            app,
            hop_ctx,
            ctx,
        )
        .await
        {
            Ok(o) => o,
            Err(e) => {
                let _ = session
                    .disconnect(russh::Disconnect::ByApplication, "", "en")
                    .await;
                disconnect_chain_reverse(prev_chain).await;
                return Err(ConnectError::Retriable(Msg::JumpPasswordPhaseError {
                    detail: e.to_string(),
                }));
            }
        }
    };

    if !outcome.authed {
        // Wrong credentials on this hop — stop, don't loop the prompt.
        let _ = session
            .disconnect(russh::Disconnect::ByApplication, "", "en")
            .await;
        disconnect_chain_reverse(prev_chain).await;
        return Err(ConnectError::Fatal(hop_auth_failure_msg(
            idx,
            total,
            &hop.user,
            &hop.host,
        )));
    }
    match outcome.pubkey_uploaded {
        Some(true) => {
            let msg = if total == 1 {
                Msg::PubkeyUploaded {
                    host: hop.host.clone(),
                    hop_index: None,
                    hop_total: None,
                }
            } else {
                Msg::PubkeyUploaded {
                    host: hop.host.clone(),
                    hop_index: Some(idx + 1),
                    hop_total: Some(total),
                }
            };
            emit_notice(app, notice_id, "success", &msg);
        }
        Some(false) => {
            let msg = if total == 1 {
                Msg::PubkeyUploadFailed {
                    host: hop.host.clone(),
                    hop_index: None,
                    hop_total: None,
                }
            } else {
                Msg::PubkeyUploadFailed {
                    host: hop.host.clone(),
                    hop_index: Some(idx + 1),
                    hop_total: Some(total),
                }
            };
            emit_notice(app, notice_id, "warn", &msg);
        }
        None => {}
    }

    Ok((session, disconnect_rx, outcome.pubkey_uploaded))
}

/// Max time to wait for the initial TCP+SSH handshake to the jump host.
/// Without this, an unreachable/black-holed jump host would leave the tunnel
/// stuck on "Connecting" (yellow) indefinitely instead of failing/retrying —
/// the two-phase auth race in `connect_and_forward` still lets the user
/// disconnect manually while stuck, but this avoids relying on that.
const JUMP_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

/// Open a fresh TCP+SSH connection to one hop. Called once for the key-based
/// auth attempt and, on a separate call, for the password /
/// keyboard-interactive attempt — each connection gets its own MaxAuthTries
/// budget from the server, mirroring how two independent `ssh` invocations
/// would behave.
async fn connect_jump_host(
    ssh_config: Arc<russh::client::Config>,
    hop: &Hop,
    forward_tx: Option<mpsc::UnboundedSender<ForwardedConn>>,
    conflict_slot: &HostKeyConflictSlot,
    app: &tauri::AppHandle,
    notice_id: &str,
) -> Result<(russh::client::Handle<SshClientHandler>, oneshot::Receiver<()>), ConnectError> {
    let (disconnect_tx, disconnect_rx) = oneshot::channel::<()>();
    let handler = SshClientHandler {
        disconnect_tx: Some(disconnect_tx),
        forward_tx,
        host: hop.host.clone(),
        port: hop.port,
        host_key_conflict: conflict_slot.clone(),
        app: app.clone(),
        notice_id: notice_id.to_string(),
    };
    let connect_fut = russh::client::connect(
        ssh_config,
        (hop.host.as_str(), hop.port),
        handler,
    );
    let session = tokio::time::timeout(JUMP_CONNECT_TIMEOUT, connect_fut)
        .await
        .map_err(|_| {
            ConnectError::Retriable(Msg::JumpConnectTimeout {
                host: hop.host.clone(),
                port: hop.port,
                timeout_secs: JUMP_CONNECT_TIMEOUT.as_secs(),
            })
        })?
        .map_err(|e| {
            // A rejected host key must never be misclassified as a retriable
            // network failure (that would auto-reconnect in a loop). Peek so a
            // Conflict stays in the slot for the confirmation flow.
            if let Some(msg) = host_key_conflict_msg(conflict_slot) {
                return ConnectError::Fatal(msg);
            }
            ConnectError::Retriable(Msg::JumpConnectFailed {
                detail: e.to_string(),
            })
        })?;
    Ok((session, disconnect_rx))
}

/// Open one hop's first (key-auth) connection: direct TCP for the entry hop,
/// a fresh direct-tcpip channel through the already-authenticated prev hop
/// otherwise.
async fn open_hop_connection(
    prev: Option<&russh::client::Handle<SshClientHandler>>,
    hop: &Hop,
    ssh_config: Arc<russh::client::Config>,
    forward_tx: Option<mpsc::UnboundedSender<ForwardedConn>>,
    conflict_slot: &HostKeyConflictSlot,
    app: &tauri::AppHandle,
    notice_id: &str,
) -> Result<(russh::client::Handle<SshClientHandler>, oneshot::Receiver<()>), ConnectError> {
    match prev {
        None => {
            connect_jump_host(ssh_config, hop, forward_tx, conflict_slot, app, notice_id).await
        }
        Some(prev) => {
            open_hop_session(prev, hop, ssh_config, forward_tx, conflict_slot, app, notice_id).await
        }
    }
}

/// Open one hop's connection with host-key confirmation: when the server key
/// conflicts with a recorded one, the handshake is rejected first (Fatal
/// HostKeyMismatch), then the user is asked; on "trust" the new key is
/// recorded and the open is retried exactly once. No further loops.
#[allow(clippy::too_many_arguments)]
async fn open_hop_confirmed(
    prev: Option<&russh::client::Handle<SshClientHandler>>,
    hop: &Hop,
    ssh_config: Arc<russh::client::Config>,
    forward_tx: Option<mpsc::UnboundedSender<ForwardedConn>>,
    session_id: &str,
    host_key_senders: &HostKeySenders,
    app: &tauri::AppHandle,
    notice_id: &str,
    ctx: PwCtx<'_>,
) -> Result<(russh::client::Handle<SshClientHandler>, oneshot::Receiver<()>), ConnectError> {
    let slot: HostKeyConflictSlot = Arc::new(StdMutex::new(None));
    match open_hop_connection(
        prev,
        hop,
        ssh_config.clone(),
        forward_tx.clone(),
        &slot,
        app,
        notice_id,
    )
    .await
    {
        Ok(v) => Ok(v),
        Err(err @ ConnectError::Fatal(Msg::HostKeyMismatch { .. })) => {
            let Some(conflict) = take_host_key_mismatch(&slot) else {
                return Err(err);
            };
            match confirm_host_key_change(&conflict, session_id, host_key_senders, app, ctx).await {
                Ok(true) => {}
                Ok(false) => return Err(host_key_mismatch_error(&conflict)),
                Err(msg) => return Err(ConnectError::Fatal(msg)),
            }
            let retry_slot: HostKeyConflictSlot = Arc::new(StdMutex::new(None));
            open_hop_connection(prev, hop, ssh_config, forward_tx, &retry_slot, app, notice_id).await
        }
        Err(e) => Err(e),
    }
}

/// Open a new SSH session to `hop` through the authenticated `prev`
/// connection: a direct-tcpip channel over `prev`, then a client handshake on
/// that channel stream. The whole open+handshake is bounded by
/// `JUMP_CONNECT_TIMEOUT`; keepalive is on (shared Config) so a later death
/// of this hop is detected by its own connection.
async fn open_hop_session(
    prev: &russh::client::Handle<SshClientHandler>,
    hop: &Hop,
    ssh_config: Arc<russh::client::Config>,
    forward_tx: Option<mpsc::UnboundedSender<ForwardedConn>>,
    conflict_slot: &HostKeyConflictSlot,
    app: &tauri::AppHandle,
    notice_id: &str,
) -> Result<(russh::client::Handle<SshClientHandler>, oneshot::Receiver<()>), ConnectError> {
    let (disconnect_tx, disconnect_rx) = oneshot::channel::<()>();
    let handler = SshClientHandler {
        disconnect_tx: Some(disconnect_tx),
        forward_tx,
        host: hop.host.clone(),
        port: hop.port,
        host_key_conflict: conflict_slot.clone(),
        app: app.clone(),
        notice_id: notice_id.to_string(),
    };
    let host = hop.host.clone();
    let port = hop.port;
    let conflict_for_err = conflict_slot.clone();
    let connect_fut = async move {
        let channel = prev
            .channel_open_direct_tcpip(&host, port as u32, "127.0.0.1", 0)
            .await
            .map_err(|e| {
                ConnectError::Retriable(Msg::HopChannelOpenFailed {
                    host: host.clone(),
                    port,
                    detail: e.to_string(),
                })
            })?;
        let stream = channel.into_stream();
        russh::client::connect_stream(ssh_config, stream, handler)
            .await
            .map_err(|e| {
                if let Some(msg) = host_key_conflict_msg(&conflict_for_err) {
                    return ConnectError::Fatal(msg);
                }
                ConnectError::Retriable(Msg::HopConnectFailed {
                    host: host.clone(),
                    port,
                    detail: e.to_string(),
                })
            })
    };
    let session = tokio::time::timeout(JUMP_CONNECT_TIMEOUT, connect_fut)
        .await
        .map_err(|_| {
            ConnectError::Retriable(Msg::HopConnectTimeout {
                host: hop.host.clone(),
                port: hop.port,
                timeout_secs: JUMP_CONNECT_TIMEOUT.as_secs(),
            })
        })??;
    Ok((session, disconnect_rx))
}

/// Best-effort disconnect of every hop, farthest first. Closing the far end
/// before the near end avoids the nearer hops logging misleading
/// "connection lost" errors for a teardown we initiated.
async fn disconnect_chain_reverse(chain: &[russh::client::Handle<SshClientHandler>]) {
    for handle in chain.iter().rev() {
        let _ = handle
            .disconnect(russh::Disconnect::ByApplication, "", "en")
            .await;
    }
}

/// Structured auth-failure message for a hop. Single-hop carries no hop
/// fields (byte-stable v1.4 shape); multi-hop names the hop that failed (C2).
/// The single/multi distinction is rendered by the frontend locales.
fn hop_auth_failure_msg(index: usize, total: usize, user: &str, host: &str) -> Msg {
    if total <= 1 {
        Msg::HopAuthFailed {
            user: user.to_string(),
            host: host.to_string(),
            hop_index: None,
            hop_total: None,
        }
    } else {
        Msg::HopAuthFailed {
            user: user.to_string(),
            host: host.to_string(),
            hop_index: Some(index + 1),
            hop_total: Some(total),
        }
    }
}

// ─── Authentication ───────────────────────────────────────────────────────────

/// Try public-key auth with one loaded key.
///
/// True when loading a private key failed only because it is encrypted and
/// needs a passphrase (OpenSSH format / legacy PEM -> KeyIsEncrypted, or
/// ssh_key::Error::Encrypted). Other errors (corrupt / unsupported) are not
/// passphrase-fixable; encrypted PKCS#8 is handled via `key_load_needs_passphrase`.
fn is_encrypted_key_error(e: &russh_keys::Error) -> bool {
    match e {
        russh_keys::Error::KeyIsEncrypted => true,
        russh_keys::Error::SshKey(inner) => matches!(inner, ssh_key::Error::Encrypted),
        _ => false,
    }
}

/// True when the file is an encrypted PKCS#8 PEM
/// (`-----BEGIN ENCRYPTED PRIVATE KEY-----`). russh-keys reports an opaque DER
/// error (`TagUnexpected`) for these when loaded without a passphrase instead
/// of `KeyIsEncrypted`, so the PEM header is the reliable signal that a
/// passphrase prompt is required.
fn is_encrypted_pkcs8_key_file(path: &std::path::Path) -> bool {
    let Ok(content) = std::fs::read_to_string(path) else {
        return false;
    };
    content
        .lines()
        .any(|line| line.trim() == "-----BEGIN ENCRYPTED PRIVATE KEY-----")
}

/// True when a key failed to load solely because it needs a passphrase;
/// covers OpenSSH / legacy PEM errors and encrypted PKCS#8 PEM files.
fn key_load_needs_passphrase(path: &std::path::Path, e: &russh_keys::Error) -> bool {
    is_encrypted_key_error(e) || is_encrypted_pkcs8_key_file(path)
}

/// Turn a host-key conflict into its structured Fatal error message.
fn host_key_mismatch_msg(c: &HostKeyConflict) -> Msg {
    Msg::HostKeyMismatch {
        host: c.host.clone(),
        port: c.port,
        algorithm: c.algorithm.clone(),
        actual_fingerprint: c.fingerprint.clone(),
        expected_fingerprints: c.expected.clone(),
    }
}

/// Turn a recorded host-key rejection into its structured Fatal error message.
fn host_key_rejection_msg(r: &HostKeyRejection) -> Msg {
    match r {
        HostKeyRejection::Conflict(c) => host_key_mismatch_msg(c),
        HostKeyRejection::Revoked {
            host,
            port,
            algorithm,
            fingerprint,
        } => Msg::HostKeyRevoked {
            host: host.clone(),
            port: *port,
            algorithm: algorithm.clone(),
            fingerprint: fingerprint.clone(),
        },
    }
}

fn host_key_mismatch_error(c: &HostKeyConflict) -> ConnectError {
    ConnectError::Fatal(host_key_mismatch_msg(c))
}

/// Map the rejection captured during a failed handshake to its structured
/// Fatal Msg without consuming the slot. A Conflict must stay in place so the
/// confirmation flow can still take it via `take_host_key_mismatch`; a Revoked
/// entry is terminal and never reaches the confirmation prompt.
fn host_key_conflict_msg(slot: &HostKeyConflictSlot) -> Option<Msg> {
    slot.lock().unwrap().as_ref().map(host_key_rejection_msg)
}

/// Take the captured conflict for the confirmation flow only. Revoked keys
/// yield `None`: they must never reach the trust prompt.
fn take_host_key_mismatch(slot: &HostKeyConflictSlot) -> Option<HostKeyConflict> {
    match slot.lock().unwrap().take() {
        Some(HostKeyRejection::Conflict(c)) => Some(c),
        _ => None,
    }
}

/// Ask the user whether to trust a changed host key. Same wait contract as
/// the password prompt: sender registered by session id, 5-minute timeout,
/// Stop/Reconnect/cancel drops the future and the caller's cancel branch
/// removes the slot.
async fn request_host_key_decision(
    conflict: &HostKeyConflict,
    session_id: &str,
    host_key_senders: &HostKeySenders,
    app: &tauri::AppHandle,
    ctx: PwCtx<'_>,
) -> Option<bool> {
    let (tx, rx) = oneshot::channel::<HostKeyDecision>();
    host_key_senders
        .lock()
        .unwrap()
        .insert(session_id.to_string(), tx);
    let msg = host_key_mismatch_msg(conflict);
    let mut payload = serde_json::json!({
        "id": session_id,
        "prompt": serde_json::to_value(&msg).unwrap_or(serde_json::Value::Null),
        "host": conflict.host,
        "port": conflict.port,
        "algorithm": conflict.algorithm,
        "actualFingerprint": conflict.fingerprint,
        "expectedFingerprints": conflict.expected,
        "source": ctx.source,
    });
    if let Some(host_id) = ctx.host_id {
        payload["hostId"] = serde_json::json!(host_id);
    }
    let _ = app.emit("tunnel://host-key-required", payload);

    match tokio::time::timeout(Duration::from_secs(300), rx).await {
        Ok(Ok(decision)) => Some(decision.trust),
        Ok(Err(_)) => {
            tracing::warn!("Host-key decision channel dropped");
            None
        }
        Err(_) => {
            tracing::warn!("Host-key confirmation timed out");
            host_key_senders.lock().unwrap().remove(session_id);
            None
        }
    }
}

/// Show the host-key mismatch prompt; on "trust" record the new key so the
/// explicit retry in the caller matches. `Ok(true)` means the new key was
/// recorded; `Ok(false)` covers reject/cancel/timeout; `Err` reports a failed
/// trust write so the caller can surface it instead of retrying blindly.
async fn confirm_host_key_change(
    conflict: &HostKeyConflict,
    session_id: &str,
    host_key_senders: &HostKeySenders,
    app: &tauri::AppHandle,
    ctx: PwCtx<'_>,
) -> Result<bool, Msg> {
    let Some(trust) =
        request_host_key_decision(conflict, session_id, host_key_senders, app, ctx).await
    else {
        return Ok(false);
    };
    if !trust {
        return Ok(false);
    }
    crate::known_hosts::trust_new_key(
        &conflict.host,
        conflict.port,
        &conflict.algorithm,
        &conflict.key_base64,
    )
    .map_err(|e| {
        tracing::warn!(
            "Failed to record trusted host key for {}:{}: {}",
            conflict.host,
            conflict.port,
            e
        );
        Msg::HostKeyTrustFailed {
            host: conflict.host.clone(),
            port: conflict.port,
            detail: e.to_string(),
        }
    })?;
    Ok(true)
}

/// Ask the user for a private-key passphrase. Mirrors the password prompt
/// contract: sender registered by session id, 5-minute wait, on timeout the
/// slot is removed; Stop/Reconnect/cancel drops this future and the caller's
/// cancel branch removes the slot. `source`/`hostId` let the frontend route
/// Cancel (jump test -> cancel test, tunnel -> disconnect).
async fn request_passphrase(
    key_path: &str,
    session_id: &str,
    passphrase_senders: &PassphraseSenders,
    app: &tauri::AppHandle,
    ctx: PwCtx<'_>,
) -> Option<PassphraseResponse> {
    let (tx, rx) = oneshot::channel::<PassphraseResponse>();
    {
        passphrase_senders
            .lock()
            .unwrap()
            .insert(session_id.to_string(), tx);
    }
    let prompt = Msg::PromptKeyPassphrase {
        path: key_path.to_string(),
    };
    let mut payload = serde_json::json!({
        "id": session_id,
        "prompt": serde_json::to_value(&prompt).unwrap_or(serde_json::Value::Null),
        "path": key_path,
        "source": ctx.source,
    });
    if let Some(host_id) = ctx.host_id {
        payload["hostId"] = serde_json::json!(host_id);
    }
    let _ = app.emit("tunnel://passphrase-required", payload);

    match tokio::time::timeout(Duration::from_secs(300), rx).await {
        Ok(Ok(resp)) => Some(resp),
        Ok(Err(_)) => {
            tracing::warn!("Passphrase channel dropped");
            None
        }
        Err(_) => {
            tracing::warn!("Passphrase prompt timed out");
            passphrase_senders.lock().unwrap().remove(session_id);
            None
        }
    }
}

/// Open one local private key for public-key auth: plain load first; if the
/// key is encrypted, try the passphrase unlocked earlier in this connection
/// attempt, then the keychain-remembered one, then prompt the user. A wrong
/// passphrase emits a warn notice and skips the key (the flow continues to
/// the next key / agent / password phase). The passphrase is never logged.
#[allow(clippy::too_many_arguments)]
async fn load_private_key_interactive(
    key_path: &str,
    session_id: &str,
    passphrase_senders: &PassphraseSenders,
    key_pass_cache: &KeyPassCache,
    notice_id: &str,
    app: &tauri::AppHandle,
    ctx: PwCtx<'_>,
) -> Option<russh_keys::key::KeyPair> {
    let p = std::path::Path::new(key_path);
    match russh_keys::load_secret_key(p, None) {
        Ok(kp) => return Some(kp),
        Err(e) if key_load_needs_passphrase(p, &e) => {
            tracing::debug!("Private key {} is encrypted; passphrase required", key_path);
        }
        Err(e) => {
            tracing::debug!("Cannot load key {}: {}", key_path, e);
            return None;
        }
    }

    // Already unlocked earlier during this same connection attempt.
    let cached = key_pass_cache.lock().unwrap().get(key_path).cloned();
    if let Some(pass) = cached {
        match russh_keys::load_secret_key(p, Some(&pass)) {
            Ok(kp) => return Some(kp),
            Err(e) => {
                // Key file changed under us; drop the stale cached passphrase.
                tracing::debug!("Cached passphrase no longer unlocks {}: {}", key_path, e);
                key_pass_cache.lock().unwrap().remove(key_path);
            }
        }
    }

    // Remembered passphrase in the system keychain.
    if let Some(pass) = store::get_key_passphrase(key_path) {
        match russh_keys::load_secret_key(p, Some(&pass)) {
            Ok(kp) => {
                key_pass_cache
                    .lock()
                    .unwrap()
                    .insert(key_path.to_string(), pass);
                return Some(kp);
            }
            Err(e) => {
                tracing::warn!("Saved passphrase rejected for {}: {}", key_path, e);
                let _ = store::delete_key_passphrase(key_path);
            }
        }
    }

    let resp = request_passphrase(key_path, session_id, passphrase_senders, app, ctx).await?;
    match russh_keys::load_secret_key(p, Some(&resp.passphrase)) {
        Ok(kp) => {
            key_pass_cache
                .lock()
                .unwrap()
                .insert(key_path.to_string(), resp.passphrase.clone());
            if resp.save {
                if let Err(e) = store::set_key_passphrase(key_path, &resp.passphrase) {
                    tracing::warn!("Failed to save passphrase for {}: {}", key_path, e);
                }
            }
            Some(kp)
        }
        Err(e) => {
            tracing::warn!("Passphrase did not unlock {}: {}", key_path, e);
            emit_notice(
                app,
                notice_id,
                "warn",
                &Msg::KeyPassphraseRejected {
                    path: key_path.to_string(),
                },
            );
            None
        }
    }
}

/// Try the identities offered by the local ssh-agent (Unix only; Windows
/// agents are unsupported by russh-keys 0.44). Runs on the same public-key
/// connection as the key-file loop, so it shares that phase's MaxAuthTries
/// budget and never affects the password phase's fresh connection.
#[cfg(unix)]
async fn try_agent_auth(
    session: &mut russh::client::Handle<SshClientHandler>,
    user: &str,
    layer: &str,
) -> bool {
    use russh_keys::agent::client::AgentClient;
    use russh_keys::key::PublicKey;

    let mut agent = match AgentClient::connect_env().await {
        Ok(a) => a,
        Err(e) => {
            tracing::debug!("ssh-agent unavailable ({}): {}", layer, e);
            return false;
        }
    };
    let identities: Vec<PublicKey> = match agent.request_identities().await {
        Ok(ids) => ids,
        Err(e) => {
            tracing::debug!("ssh-agent request_identities failed ({}): {}", layer, e);
            return false;
        }
    };
    if identities.is_empty() {
        tracing::debug!("ssh-agent has no identities ({})", layer);
        return false;
    }
    for identity in identities {
        let (returned, result) = session.authenticate_future(user, identity, agent).await;
        match result {
            Ok(true) => {
                tracing::info!("Auth OK via ssh-agent ({})", layer);
                return true;
            }
            Ok(false) => {}
            Err(e) => tracing::debug!("ssh-agent auth error ({}): {}", layer, e),
        }
        agent = returned;
    }
    false
}

#[cfg(not(unix))]
async fn try_agent_auth(
    _session: &mut russh::client::Handle<SshClientHandler>,
    _user: &str,
    _layer: &str,
) -> bool {
    false
}

/// For RSA keys, modern servers reject the legacy `ssh-rsa` (SHA-1) signature
/// and require `rsa-sha2-256/512`. russh's `authenticate_publickey` defaults to
/// the key's own hash (SHA-1 for a freshly loaded RSA key), which such servers
/// deny — even though the key is authorized (openssh negotiates rsa-sha2
/// automatically). So for RSA we retry with SHA2_512 then SHA2_256 before the
/// original. Non-RSA keys are used as-is.
async fn try_publickey_auth(
    session: &mut russh::client::Handle<SshClientHandler>,
    user: &str,
    kp: russh_keys::key::KeyPair,
    key_path: &str,
    layer: &str,
) -> Result<bool> {
    use russh_keys::key::{KeyPair, SignatureHash};

    // Build the ordered list of key variants to try.
    let mut candidates: Vec<KeyPair> = Vec::new();
    if matches!(kp, KeyPair::RSA { .. }) {
        for hash in [SignatureHash::SHA2_512, SignatureHash::SHA2_256] {
            if let Some(variant) = kp.with_signature_hash(hash) {
                candidates.push(variant);
            }
        }
    }
    candidates.push(kp); // original hash last (SHA-1 for RSA, native otherwise)

    for variant in candidates {
        if let Ok(true) = session
            .authenticate_publickey(user, Arc::new(variant))
            .await
        {
            tracing::info!("Auth OK via key {} ({})", key_path, layer);
            return Ok(true);
        }
    }
    Ok(false)
}

/// Try `password` auth first; if the server rejects it outright, fall back to
/// `keyboard-interactive` using the same password as the answer to every
/// prompt. Some jump hosts (common in AD/Kerberos-integrated environments)
/// disable the `password` method entirely and only offer `keyboard-
/// interactive` — which is what an interactive terminal shows as an ordinary
/// "Password:" prompt, so `ssh(1)` falls back to it transparently, but a
/// library that only speaks `password` (like a bare call to
/// `authenticate_password`) gets flatly rejected.
async fn try_password_or_kbi(
    session: &mut russh::client::Handle<SshClientHandler>,
    user: &str,
    password: &str,
    layer: &str,
) -> Result<bool> {
    if let Ok(true) = session.authenticate_password(user, password).await {
        return Ok(true);
    }
    match authenticate_keyboard_interactive(session, user, password).await {
        Ok(true) => {
            tracing::info!("Auth OK via keyboard-interactive ({})", layer);
            Ok(true)
        }
        Ok(false) => Ok(false),
        Err(e) => {
            tracing::debug!("keyboard-interactive attempt failed ({}): {}", layer, e);
            Ok(false)
        }
    }
}

/// Drive a full keyboard-interactive exchange, answering every prompt the
/// server sends with `password` (the common case: a single "Password:"
/// prompt with echo off). Bails out after a handful of rounds to avoid
/// looping forever against a misbehaving server.
async fn authenticate_keyboard_interactive(
    session: &mut russh::client::Handle<SshClientHandler>,
    user: &str,
    password: &str,
) -> Result<bool> {
    use russh::client::KeyboardInteractiveAuthResponse as KbResponse;

    let mut response = session
        .authenticate_keyboard_interactive_start(user, None)
        .await?;

    for _ in 0..8 {
        match response {
            KbResponse::Success => return Ok(true),
            KbResponse::Failure => return Ok(false),
            KbResponse::InfoRequest { prompts, .. } => {
                let answers = vec![password.to_string(); prompts.len()];
                response = session
                    .authenticate_keyboard_interactive_respond(answers)
                    .await?;
            }
        }
    }
    Ok(false)
}

/// Build the `tunnel://password-required` payload. Single-hop (hop=None) has
/// exactly the v1.4 key set plus `source`; multi-hop adds 1-based
/// `hopIndex`/`hopTotal` so the UI can label which hop is asking (C2).
/// `prompt` is a structured `Msg` rendered by the frontend in the user's
/// language. `ctx` carries the explicit prompt origin (D5): tunnel prompts
/// always say `"tunnel"`, jump-test prompts say `"jumpTest"` plus the library
/// `hostId` the frontend routes cancellation to (B5.2).
fn password_payload(
    id: &str,
    prompt: &Msg,
    layer: &str,
    host: &str,
    need_username: bool,
    hop: Option<(usize, usize)>,
    ctx: PwCtx<'_>,
) -> serde_json::Value {
    let mut payload = serde_json::json!({
        "id": id,
        "prompt": serde_json::to_value(prompt).unwrap_or(serde_json::Value::Null),
        "layer": layer,
        "host": host,
        "needUsername": need_username,
        "source": ctx.source,
    });
    if let Some(host_id) = ctx.host_id {
        payload["hostId"] = serde_json::json!(host_id);
    }
    if let Some((index, total)) = hop {
        payload["hopIndex"] = serde_json::json!(index);
        payload["hopTotal"] = serde_json::json!(total);
    }
    payload
}

/// Authenticate a session against `host:port` using password / keyboard-
/// interactive only — public-key attempts, if any, must already have
/// happened on a *separate* connection (see `connect_and_forward`'s two-phase
/// jump-host auth) so they can't burn through the server's MaxAuthTries
/// budget before this ever runs.
///
/// - `user`: known username (jump host). `None` means the username is unknown
///   and must be entered by the user in the prompt (second-layer target host).
/// - `layer`: "jump" | "target", forwarded to the UI so it can label the prompt.
///
/// Tries in order: saved keychain password → prompt the user. On a
/// successful prompt, optionally uploads the local public key.
#[allow(clippy::too_many_arguments)]
async fn password_phase(
    session: &mut russh::client::Handle<SshClientHandler>,
    user: Option<&str>,
    host: &str,
    port: u16,
    layer: &str,
    id: &str,
    password_senders: &PasswordSenders,
    app: &tauri::AppHandle,
    hop: Option<(usize, usize)>,
    ctx: PwCtx<'_>,
) -> Result<AuthOutcome> {
    let need_username = user.is_none();

    // Saved password in keychain — only when we already know the username.
    if let Some(user) = user {
        if let Some(pw) = store::get_password(user, host, port) {
            if try_password_or_kbi(session, user, &pw, layer).await? {
                tracing::info!("Auth OK via saved password ({})", layer);
                return Ok(AuthOutcome { authed: true, pubkey_uploaded: None });
            }
            // The server explicitly rejected the saved credential (password
            // changed, or an MFA one-time code has expired). Drop it now so
            // every reconnect stops burning an extra auth attempt against the
            // server's MaxAuthTries budget. Failures are non-fatal: the user
            // is about to be prompted anyway.
            match store::delete_password(user, host, port) {
                Ok(()) => tracing::warn!(
                    "Saved password rejected ({}); removed from keychain",
                    layer
                ),
                Err(e) => tracing::warn!(
                    "Saved password rejected ({}); keychain cleanup failed: {}",
                    layer,
                    e
                ),
            }
        }
    }

    // Prompt user.
    let (tx, rx) = oneshot::channel::<PasswordResponse>();
    {
        password_senders.lock().unwrap().insert(id.to_string(), tx);
    }
    let prompt = match user {
        Some(u) => Msg::PromptJumpPassword {
            user: u.to_string(),
            host: host.to_string(),
        },
        None => Msg::PromptTargetLogin {
            host: host.to_string(),
        },
    };
    let payload = password_payload(id, &prompt, layer, host, need_username, hop, ctx);
    let _ = app.emit("tunnel://password-required", payload);

    match tokio::time::timeout(Duration::from_secs(300), rx).await {
        Ok(Ok(resp)) => {
            // Effective username: config username, or the one the user typed.
            let effective_user = match user {
                Some(u) => u.to_string(),
                None => match resp.username.as_deref().map(str::trim) {
                    Some(u) if !u.is_empty() => u.to_string(),
                    _ => {
                        tracing::warn!("No username provided for target host {}", host);
                        return Ok(AuthOutcome { authed: false, pubkey_uploaded: None });
                    }
                },
            };

            if try_password_or_kbi(session, &effective_user, &resp.password, layer).await? {
                if resp.save {
                    let _ = store::set_password(&effective_user, host, port, &resp.password);
                }
                // Target host (username was prompted): remember the username so
                // the next connection can attempt public-key auth without a prompt.
                if need_username {
                    let _ = store::set_target_user(host, port, &effective_user);
                }
                let mut uploaded: Option<bool> = None;
                if let Some(pub_path) = resp.pubkey_path.as_deref() {
                    match read_pubkey_file(pub_path) {
                        Some(pubkey) => {
                            if let Err(e) = append_authorized_key(session, &pubkey).await {
                                tracing::warn!("Upload pubkey to {} failed: {}", host, e);
                                uploaded = Some(false);
                            } else {
                                tracing::info!("Uploaded {} to {} ({})", pub_path, host, layer);
                                uploaded = Some(true);
                            }
                        }
                        None => {
                            tracing::warn!("Cannot read pubkey file {}; skip upload", pub_path);
                            uploaded = Some(false);
                        }
                    }
                }
                return Ok(AuthOutcome { authed: true, pubkey_uploaded: uploaded });
            }
        }
        Ok(Err(_)) => tracing::warn!("Password channel dropped"),
        Err(_) => {
            tracing::warn!("Password prompt timed out");
            password_senders.lock().unwrap().remove(id);
        }
    }

    Ok(AuthOutcome { authed: false, pubkey_uploaded: None })
}

/// Establish a one-shot second-layer SSH session to the target host through the
/// jump host, authenticate, and optionally upload the public key. The session is
/// closed immediately — data forwarding stays on the single-hop direct-tcpip path.
///
/// Auth strategy mirrors the jump host: try local private keys first (on their
/// own connection, so a low MaxAuthTries can't starve the password attempt), and
/// only fall back to a password prompt on a fresh connection if every key fails.
/// The public-key attempt needs a username; we use the remembered one (from a
/// prior successful login) or derive a default from the jump username by
/// stripping the "@domain" realm (e.g. "liu.zy@pg.com" → "liu.zy").
/// Open a fresh SSH session to target:port over a new direct-tcpip channel.
/// Each call gets its own MaxAuthTries budget, just like the jump-host phases.
async fn open_target_session(
    jump: &russh::client::Handle<SshClientHandler>,
    host: &str,
    port: u16,
    conflict_slot: &HostKeyConflictSlot,
    app: &tauri::AppHandle,
    notice_id: &str,
) -> Result<russh::client::Handle<SshClientHandler>, ConnectError> {
    let channel = jump
        .channel_open_direct_tcpip(host, port as u32, "127.0.0.1", 0)
        .await
        .map_err(|e| {
            ConnectError::Retriable(Msg::TargetChannelOpenFailed {
                host: host.to_string(),
                port,
                detail: e.to_string(),
            })
        })?;
    let stream = channel.into_stream();
    let ssh_config = Arc::new(russh::client::Config::default());
    let (tx, _rx) = oneshot::channel::<()>();
    let handler = SshClientHandler {
        disconnect_tx: Some(tx),
        forward_tx: None,
        host: host.to_string(),
        port,
        host_key_conflict: conflict_slot.clone(),
        app: app.clone(),
        notice_id: notice_id.to_string(),
    };
    russh::client::connect_stream(ssh_config, stream, handler)
        .await
        .map_err(|e| {
            if let Some(msg) = host_key_conflict_msg(conflict_slot) {
                return ConnectError::Fatal(msg);
            }
            ConnectError::Retriable(Msg::TargetConnectFailed {
                detail: e.to_string(),
            })
        })
}

/// Target-session variant of `open_hop_confirmed`: reject + ask + record +
/// retry once on a host-key mismatch. The mismatch source is the target host
/// reached through the jump host — a compromised jump host could otherwise
/// fake that server and harvest the target password.
async fn open_target_confirmed(
    jump: &russh::client::Handle<SshClientHandler>,
    host: &str,
    port: u16,
    session_id: &str,
    host_key_senders: &HostKeySenders,
    app: &tauri::AppHandle,
) -> Result<russh::client::Handle<SshClientHandler>, ConnectError> {
    let ctx = PwCtx {
        source: PW_SOURCE_TUNNEL,
        host_id: None,
    };
    let notice_id = session_id;
    let slot: HostKeyConflictSlot = Arc::new(StdMutex::new(None));
    match open_target_session(jump, host, port, &slot, app, notice_id).await {
        Ok(v) => Ok(v),
        Err(err @ ConnectError::Fatal(Msg::HostKeyMismatch { .. })) => {
            let Some(conflict) = take_host_key_mismatch(&slot) else {
                return Err(err);
            };
            match confirm_host_key_change(&conflict, session_id, host_key_senders, app, ctx).await {
                Ok(true) => {}
                Ok(false) => return Err(host_key_mismatch_error(&conflict)),
                Err(msg) => return Err(ConnectError::Fatal(msg)),
            }
            let retry_slot: HostKeyConflictSlot = Arc::new(StdMutex::new(None));
            open_target_session(jump, host, port, &retry_slot, app, notice_id).await
        }
        Err(e) => Err(e),
    }
}

/// Direct (entry-hop) connect variant of `open_hop_confirmed`, used by the
/// replace-key login verification.
async fn connect_jump_confirmed(
    ssh_config: Arc<russh::client::Config>,
    hop: &Hop,
    session_id: &str,
    host_key_senders: &HostKeySenders,
    app: &tauri::AppHandle,
    notice_id: &str,
    ctx: PwCtx<'_>,
) -> Result<(russh::client::Handle<SshClientHandler>, oneshot::Receiver<()>), ConnectError> {
    let slot: HostKeyConflictSlot = Arc::new(StdMutex::new(None));
    match connect_jump_host(ssh_config.clone(), hop, None, &slot, app, notice_id).await {
        Ok(v) => Ok(v),
        Err(err @ ConnectError::Fatal(Msg::HostKeyMismatch { .. })) => {
            let Some(conflict) = take_host_key_mismatch(&slot) else {
                return Err(err);
            };
            match confirm_host_key_change(&conflict, session_id, host_key_senders, app, ctx).await {
                Ok(true) => {}
                Ok(false) => return Err(host_key_mismatch_error(&conflict)),
                Err(msg) => return Err(ConnectError::Fatal(msg)),
            }
            let retry_slot: HostKeyConflictSlot = Arc::new(StdMutex::new(None));
            connect_jump_host(ssh_config, hop, None, &retry_slot, app, notice_id).await
        }
        Err(e) => Err(e),
    }
}

#[allow(clippy::too_many_arguments)]
async fn setup_second_layer(
    jump: &russh::client::Handle<SshClientHandler>,
    config: &TunnelConfig,
    forward: &crate::model::ForwardSpec,
    jump_user: &str,
    password_senders: &PasswordSenders,
    passphrase_senders: &PassphraseSenders,
    host_key_senders: &HostKeySenders,
    key_pass_cache: &KeyPassCache,
    app: &tauri::AppHandle,
) -> Result<AuthOutcome, ConnectError> {
    let id = &config.id;
    let host = &forward.remote_host;
    let port = forward.remote_port;

    // Candidate username for the pubkey attempt: remembered first, else derived
    // from the final hop's username by stripping the "@domain" realm.
    let candidate_user = store::get_target_user(host, port).or_else(|| {
        let ju = jump_user;
        let derived = ju.rsplit_once('@').map(|(u, _)| u).unwrap_or(ju);
        if derived.is_empty() { None } else { Some(derived.to_string()) }
    });

    // Phase 1: public-key auth on its own connection.
    if let Some(user) = candidate_user {
        let mut session = open_target_confirmed(jump, host, port, id, host_key_senders, app).await?;
        let mut pubkey_authed = false;
        for key_path in key_paths(config.identity_file.as_deref()) {
            let p = std::path::Path::new(&key_path);
            if !p.exists() {
                continue;
            }
            if let Some(kp) = load_private_key_interactive(
                &key_path,
                id,
                passphrase_senders,
                key_pass_cache,
                id,
                app,
                PwCtx { source: PW_SOURCE_TUNNEL, host_id: None },
            )
            .await
            {
                if try_publickey_auth(&mut session, &user, kp, &key_path, "target")
                    .await
                    .map_err(|e| {
                        ConnectError::Retriable(Msg::TargetKeyAuthError {
                            detail: e.to_string(),
                        })
                    })?
                {
                    pubkey_authed = true;
                    break;
                }
            }
        }
        if !pubkey_authed && try_agent_auth(&mut session, &user, "target").await {
            pubkey_authed = true;
        }
        if pubkey_authed {
            let _ = session
                .disconnect(russh::Disconnect::ByApplication, "", "en")
                .await;
            return Ok(AuthOutcome { authed: true, pubkey_uploaded: None });
        }
        let _ = session
            .disconnect(russh::Disconnect::ByApplication, "", "en")
            .await;
    }

    // Phase 2: password prompt on a brand-new connection (clean auth budget).
    // Username unknown → prompt (need_username=true). Port fixed at 22.
    let mut session = open_target_confirmed(jump, host, port, id, host_key_senders, app).await?;
    let outcome = password_phase(
        &mut session,
        None,
        host,
        port,
        "target",
        id,
        password_senders,
        app,
        None,
        PwCtx { source: PW_SOURCE_TUNNEL, host_id: None },
    )
    .await
    .map_err(|e| {
        ConnectError::Retriable(Msg::TargetPasswordPhaseError {
            detail: e.to_string(),
        })
    })?;

    let _ = session
        .disconnect(russh::Disconnect::ByApplication, "", "en")
        .await;

    Ok(outcome)
}

/// Read a specific .pub file's text, trimmed. None if unreadable/empty or the
/// path is not a .pub under ~/.ssh (guard against arbitrary reads).
pub(crate) fn read_pubkey_file(path: &str) -> Option<String> {
    let p = std::path::Path::new(path);
    // Only allow reading .pub files inside ~/.ssh.
    let ssh_dir = dirs::home_dir()?.join(".ssh");
    if p.extension().and_then(|e| e.to_str()) != Some("pub") {
        return None;
    }
    if p.parent() != Some(ssh_dir.as_path()) {
        return None;
    }
    let content = std::fs::read_to_string(p).ok()?;
    let trimmed = content.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// List local private key candidates under ~/.ssh, so the jump host editor
/// can offer a datalist. Only names are inspected: reading key contents is the
/// connection path's job. Metadata files (config, known_hosts, ...), hidden
/// files and any *.pub companion are skipped; everything else is offered,
/// because users are free to name their keys however they like.
pub(crate) fn list_private_keys() -> crate::model::PrivateKeyList {
    use crate::model::{PrivateKeyInfo, PrivateKeyList};
    let Some(ssh_dir) = dirs::home_dir().map(|h| h.join(".ssh")) else {
        return PrivateKeyList { ssh_dir: String::new(), keys: Vec::new() };
    };
    let ssh_dir_str = ssh_dir.to_string_lossy().to_string();

    let mut keys: Vec<PrivateKeyInfo> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&ssh_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = entry.file_type() else {
                continue;
            };
            // Skip directories; symlinked keys are kept (common with agents).
            if meta.is_dir() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if !is_private_key_candidate(name) {
                continue;
            }
            keys.push(PrivateKeyInfo {
                path: path.to_string_lossy().to_string(),
                name: name.to_string(),
            });
        }
    }

    // Preferred default keys first, then the rest alphabetically.
    let rank = |name: &str| match name {
        "id_ed25519" => 0,
        "id_rsa" => 1,
        "id_ecdsa" => 2,
        "id_ed25519_sk" => 3,
        "id_ecdsa_sk" => 4,
        _ => 5,
    };
    keys.sort_by(|a, b| {
        rank(&a.name)
            .cmp(&rank(&b.name))
            .then_with(|| a.name.cmp(&b.name))
    });

    PrivateKeyList {
        ssh_dir: ssh_dir_str,
        keys,
    }
}

/// True when a ~/.ssh entry name can plausibly be a private key file: not a
/// hidden file, not a *.pub companion, and not one of SSH's own metadata
/// files. Content is deliberately not read here.
fn is_private_key_candidate(name: &str) -> bool {
    if name.starts_with('.') || name.ends_with(".pub") {
        return false;
    }
    !matches!(
        name,
        "config"
            | "config.d"
            | "environment"
            | "known_hosts"
            | "known_hosts.old"
            | "authorized_keys"
            | "authorized_keys2"
    )
}

/// List local public keys under ~/.ssh, preferring ed25519/ecdsa/rsa order,
/// then any other *.pub. `has_private` is true when the paired private key
/// (same name without .pub) exists.
pub(crate) fn list_public_keys() -> Vec<crate::model::PublicKeyInfo> {
    use crate::model::PublicKeyInfo;
    let Some(ssh_dir) = dirs::home_dir().map(|h| h.join(".ssh")) else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(&ssh_dir) else {
        return Vec::new();
    };

    let mut keys: Vec<PublicKeyInfo> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("pub") {
            continue;
        }
        let Ok(content) = std::fs::read_to_string(&path) else {
            continue;
        };
        let content = content.trim().to_string();
        if content.is_empty() {
            continue;
        }
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default()
            .to_string();
        // Paired private key = same path without the .pub extension.
        let priv_path = path.with_extension("");
        let has_private = priv_path.exists();
        keys.push(PublicKeyInfo {
            path: path.to_string_lossy().to_string(),
            name,
            content,
            has_private,
        });
    }

    // Preferred order first, then the rest alphabetically.
    let rank = |name: &str| match name {
        "id_ed25519.pub" => 0,
        "id_ecdsa.pub" => 1,
        "id_rsa.pub" => 2,
        _ => 3,
    };
    keys.sort_by(|a, b| {
        rank(&a.name)
            .cmp(&rank(&b.name))
            .then_with(|| a.name.cmp(&b.name))
    });
    keys
}

/// Append `pubkey` to the remote host's ~/.ssh/authorized_keys if not present.
pub(crate) async fn append_authorized_key(
    session: &russh::client::Handle<SshClientHandler>,
    pubkey: &str,
) -> Result<()> {
    let shell_cmd = format!(
        r#"mkdir -p ~/.ssh && chmod 700 ~/.ssh && grep -qxF '{key}' ~/.ssh/authorized_keys 2>/dev/null || echo '{key}' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && echo OK"#,
        key = pubkey.replace('\'', r"'\''")
    );

    let mut channel = session
        .channel_open_session()
        .await
        .map_err(|e| anyhow!("open session channel: {}", e))?;
    channel
        .exec(true, shell_cmd.as_str())
        .await
        .map_err(|e| anyhow!("exec failed: {}", e))?;

    let mut stdout = Vec::new();
    while let Some(msg) = channel.wait().await {
        use russh::ChannelMsg;
        match msg {
            ChannelMsg::Data { data } => stdout.extend_from_slice(&data),
            ChannelMsg::ExitStatus { exit_status } => {
                if exit_status != 0 {
                    return Err(anyhow!("remote command exit status {}", exit_status));
                }
            }
            ChannelMsg::Eof => break,
            _ => {}
        }
    }

    let output = String::from_utf8_lossy(&stdout);
    if !output.trim().contains("OK") {
        return Err(anyhow!("unexpected output: {}", output.trim()));
    }
    Ok(())
}

fn key_paths(identity_file: Option<&str>) -> Vec<String> {
    if let Some(f) = identity_file {
        return vec![f.to_string()];
    }
    let Some(home) = dirs::home_dir() else {
        return Vec::new();
    };
    ["id_ed25519", "id_rsa", "id_ecdsa", "id_ed25519_sk", "id_ecdsa_sk"]
        .iter()
        .map(|name| home.join(".ssh").join(name).to_string_lossy().to_string())
        .collect()
}

// ─── Jump-host test helpers (authorized_keys + failure classification) ───────

/// `true` when a line is a parseable authorized_keys key entry: non-empty,
/// not a comment, first token looks like a key type (`ssh-`/`ecdsa-`/`sk-`
/// prefix, covering `ssh-ed25519`, `ecdsa-sha2-*` and sk- variants), and the
/// second token decodes as strict base64. Lines with an options prefix
/// (`command="..." ssh-ed25519 AAA...`) fail the type check on purpose so
/// they can never be selected for deletion (H1: unparseable lines are kept).
fn is_parsable_key_line(line: &str) -> bool {
    use base64::Engine as _;
    let mut tokens = line.split_whitespace();
    let Some(key_type) = tokens.next() else {
        return false;
    };
    let Some(blob) = tokens.next() else {
        return false;
    };
    // Anything after the blob is the comment; its presence is fine.
    if !key_type.starts_with("ssh-")
        && !key_type.starts_with("ecdsa-")
        && !key_type.starts_with("sk-")
    {
        return false;
    }
    base64::engine::general_purpose::STANDARD.decode(blob).is_ok()
}

/// Parse a remote authorized_keys file into display entries (B9.3/H1).
/// Empty lines and `#` comments are structural: they produce NO entry (the
/// read-filter-write path preserves them via the raw content; the panel never
/// shows them). Unparseable lines produce an entry with `parse_ok: false` and
/// empty type/blob so the panel can show them verbatim and keep them
/// undeletable. The raw line is kept byte-for-byte (minus the `\n`; a `\r`
/// stays as-is so fingerprints compare against what the frontend sees).
pub(crate) fn parse_authorized_keys(raw: &str) -> Vec<crate::model::AuthorizedKeyEntry> {
    use crate::model::AuthorizedKeyEntry;
    let mut out = Vec::new();
    for line in raw.split('\n') {
        let bare = line.strip_suffix('\r').unwrap_or(line);
        if bare.trim().is_empty() || bare.starts_with('#') {
            continue; // structural line (blank or comment): not an entry
        }
        let parts: Vec<&str> = bare.split_whitespace().collect();
        let key_type = parts.first().copied().unwrap_or("");
        let blob = parts.get(1).copied().unwrap_or("");
        let comment = if parts.len() > 2 {
            parts[2..].join(" ")
        } else {
            String::new()
        };
        let parse_ok = is_parsable_key_line(bare);
        out.push(AuthorizedKeyEntry {
            line: line.to_string(),
            key_type: if parse_ok { key_type.to_string() } else { String::new() },
            blob_b64: if parse_ok { blob.to_string() } else { String::new() },
            comment,
            parse_ok,
        });
    }
    out
}

/// Remove exactly the given whole lines from an authorized_keys file (A6).
/// Matching is whole-line exact after `\r`-tolerance (a trailing `\r` on the
/// remote line does not defeat a LF-only request). Lines that are not
/// parseable key entries are ALWAYS kept even when listed — deleting a line
/// the panel could not parse would silently drop configuration (H1). Empty
/// lines, comments and every unlisted line are preserved byte-for-byte: no
/// reordering, no re-encoding, nothing added or removed beyond the deleted
/// lines and their newlines. Deleting every entry yields an empty string (a
/// legal empty authorized_keys). Duplicate lines are all removed: repeated
/// entries for the same key carry the same intent. Returns the new content
/// and the number of removed lines.
pub(crate) fn filter_authorized_keys(raw: &str, remove_lines: &[String]) -> (String, usize) {
    let mut removed = 0usize;
    let mut kept: Vec<&str> = Vec::new();
    for line in raw.split('\n') {
        let bare = line.strip_suffix('\r').unwrap_or(line);
        if remove_lines.iter().any(|r| r == bare) && is_parsable_key_line(bare) {
            removed += 1;
            continue;
        }
        kept.push(line);
    }
    (kept.join("\n"), removed)
}

/// Run one remote command, capture stdout and the exit status. The loop does
/// NOT break on Eof: OpenSSH sends EOF before ExitStatus, and breaking early
/// would miss failures (the same shape as `append_authorized_key` but strict).
async fn exec_capture(
    session: &russh::client::Handle<SshClientHandler>,
    cmd: &str,
) -> Result<(String, Option<u32>)> {
    let mut channel = session
        .channel_open_session()
        .await
        .map_err(|e| anyhow!("open session channel: {}", e))?;
    channel
        .exec(true, cmd)
        .await
        .map_err(|e| anyhow!("exec failed: {}", e))?;
    let mut stdout = Vec::new();
    let mut status = None;
    while let Some(msg) = channel.wait().await {
        use russh::ChannelMsg;
        match msg {
            ChannelMsg::Data { data } => stdout.extend_from_slice(&data),
            ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
            _ => {}
        }
    }
    Ok((String::from_utf8_lossy(&stdout).into_owned(), status))
}

/// Read the remote `~/.ssh/authorized_keys` verbatim (B9.2). The command
/// appends a sentinel line; a read that dies mid-channel produces no sentinel
/// and fails, which distinguishes "file missing/empty" (sentinel present,
/// empty content) from a broken transport. No normalization: the raw content
/// goes straight to the pure functions.
pub(crate) async fn read_authorized_keys(
    session: &russh::client::Handle<SshClientHandler>,
) -> Result<String> {
    const MARKER: &str = "__PORTUNNEL_EOF__";
    let (stdout, status) = exec_capture(
        session,
        "cat ~/.ssh/authorized_keys 2>/dev/null; echo __PORTUNNEL_EOF__",
    )
    .await?;
    if status != Some(0) {
        return Err(anyhow!("remote cat exited with {:?}", status));
    }
    let idx = stdout
        .find(MARKER)
        .ok_or_else(|| anyhow!("missing EOF marker; channel interrupted"))?;
    Ok(stdout[..idx].to_string())
}

/// Atomically replace the remote `~/.ssh/authorized_keys` with `content`
/// (B9.4/H3). The content travels over the channel's stdin — it never becomes
/// part of the shell command, so no quoting/escaping exists to get wrong
/// (D7). `umask 077` + `chmod 600` give the temp file the owner-only
/// permission set sshd requires (600 always satisfies it; the historical
/// per-bit mode is intentionally not replicated). `mv` within the same
/// directory is an atomic rename: any failure before it leaves the original
/// file untouched, and after it the replacement is already in effect. A `mv`
/// failure can leave the `authorized_keys.portunnel.tmp` residue behind; the
/// next write reuses the same name, and sshd ignores it.
pub(crate) async fn write_authorized_keys(
    session: &russh::client::Handle<SshClientHandler>,
    content: &str,
) -> Result<()> {
    const SCRIPT: &str = "umask 077; cat > ~/.ssh/authorized_keys.portunnel.tmp\nchmod 600 ~/.ssh/authorized_keys.portunnel.tmp\nmv -f ~/.ssh/authorized_keys.portunnel.tmp ~/.ssh/authorized_keys && echo __PORTUNNEL_OK__";
    let mut channel = session
        .channel_open_session()
        .await
        .map_err(|e| anyhow!("open session channel: {}", e))?;
    channel
        .exec(true, SCRIPT)
        .await
        .map_err(|e| anyhow!("exec failed: {}", e))?;
    channel
        .data(content.as_bytes())
        .await
        .map_err(|e| anyhow!("stdin write failed: {}", e))?;
    channel
        .eof()
        .await
        .map_err(|e| anyhow!("stdin close failed: {}", e))?;

    let mut stdout = Vec::new();
    let mut status = None;
    while let Some(msg) = channel.wait().await {
        use russh::ChannelMsg;
        match msg {
            ChannelMsg::Data { data } => stdout.extend_from_slice(&data),
            ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
            _ => {}
        }
    }
    let output = String::from_utf8_lossy(&stdout);
    if status != Some(0) {
        return Err(anyhow!(
            "remote write exited with {:?}; output: {}",
            status,
            output.trim()
        ));
    }
    if !output.contains("__PORTUNNEL_OK__") {
        return Err(anyhow!("remote write not confirmed; output: {}", output.trim()));
    }
    Ok(())
}

/// Map a connect/auth error to the test outcome kind (B1.4). The 15s
/// handshake timeout is `timeout`. Explicit auth failure is `auth`: that
/// covers a rejected password AND a password prompt abandoned by its own
/// 300s timeout — both come back as `!authed` and are wrapped in
/// `Fatal(HopAuthFailed)`. A user-initiated cancel never reaches this
/// function (the cancel branch of `run_jump_test` emits `cancelled`
/// directly). Only russh-level errors escaping `password_phase` are wrapped
/// into `Retriable(JumpPasswordPhaseError)` and classify as `unreachable`,
/// next to the connect/channel failures. The original Msg travels back for
/// the row/banners. Tests NEVER retry (no backoff loop in `run_jump_test`).
pub(crate) fn classify_test_outcome(err: ConnectError) -> (&'static str, Option<Msg>) {
    match err {
        ConnectError::Retriable(msg @ Msg::JumpConnectTimeout { .. }) => ("timeout", Some(msg)),
        // A changed host key is not an auth failure; give it its own kind so
        // the UI shows the right advice instead of "password wrong". A revoked
        // key is likewise a host-key failure, not an auth failure.
        ConnectError::Fatal(msg @ Msg::HostKeyMismatch { .. }) => ("hostKey", Some(msg)),
        ConnectError::Fatal(msg @ Msg::HostKeyRevoked { .. }) => ("hostKey", Some(msg)),
        ConnectError::Fatal(msg) => ("auth", Some(msg)),
        ConnectError::Retriable(msg) => ("unreachable", Some(msg)),
    }
}

/// Verify that the private key at `path` can actually log in to `hop` (D9):
/// a fresh connection (15s handshake timeout, same budget as the tunnel
/// entry), the key loaded from disk, public-key auth only — no keychain read,
/// no password prompt. Used by "upload & replace" before the old key may be
/// deleted (B10.1). Errors come back as structured Msgs; a key that loads but
/// is rejected returns `Ok(false)`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn verify_private_key_login(
    hop: &Hop,
    private_key_path: &str,
    session_id: &str,
    passphrase_senders: &PassphraseSenders,
    host_key_senders: &HostKeySenders,
    key_pass_cache: &KeyPassCache,
    app: &tauri::AppHandle,
    ctx: PwCtx<'_>,
) -> std::result::Result<bool, Msg> {
    let ssh_config = Arc::new(russh::client::Config {
        keepalive_interval: Some(Duration::from_secs(15)),
        keepalive_max: 3,
        ..Default::default()
    });
    let notice_id = ctx.host_id.unwrap_or(session_id);
    let (mut session, _disconnect_rx) = connect_jump_confirmed(
        ssh_config,
        hop,
        session_id,
        host_key_senders,
        app,
        notice_id,
        ctx,
    )
    .await
    .map_err(|e| match e {
        ConnectError::Fatal(m) | ConnectError::Retriable(m) => m,
    })?;
    let loaded = load_private_key_interactive(
        private_key_path,
        session_id,
        passphrase_senders,
        key_pass_cache,
        notice_id,
        app,
        ctx,
    )
    .await;
    let outcome = match loaded {
        Some(kp) => try_publickey_auth(&mut session, &hop.user, kp, private_key_path, "jumptest")
            .await
            .map_err(|e| Msg::JumpReplaceLoginFailed {
                detail: e.to_string(),
            }),
        None => Err(Msg::JumpReplaceKeyUnlockFailed {
            path: private_key_path.to_string(),
        }),
    };
    let _ = session
        .disconnect(russh::Disconnect::ByApplication, "", "en")
        .await;
    outcome
}

/// Emit one `jump://test-result` event (D10). `kind` is one of
/// verified/timeout/unreachable/auth/cancelled/failed; `message` carries the
/// structured failure reason when present, `pubkey_uploaded` the upload
/// outcome when the user asked for one.
fn emit_jump_test_result(
    app: &tauri::AppHandle,
    host_id: &str,
    seq: u64,
    kind: &str,
    message: Option<&Msg>,
    pubkey_uploaded: Option<bool>,
) {
    let mut outcome = serde_json::json!({ "kind": kind });
    if let Some(m) = message {
        outcome["message"] = serde_json::to_value(m).unwrap_or(serde_json::Value::Null);
    }
    if let Some(uploaded) = pubkey_uploaded {
        outcome["pubkey_uploaded"] = serde_json::json!(uploaded);
    }
    let _ = app.emit(
        "jump://test-result",
        serde_json::json!({ "host_id": host_id, "seq": seq, "outcome": outcome }),
    );
}

/// Drive one jump-host connection test to completion (B1, §4.1). The task
/// races the whole connect+auth future against the cancel oneshot (D4): on
/// cancel the future is dropped mid-flight (dropping it closes the russh
/// session), the pending password slot is removed so a still-open modal is
/// not left waiting, and a `cancelled` result is emitted. Verify mode
/// disconnects immediately after a successful auth (B1.3 — no listener, no
/// reconnect task, no state-map entry); panel mode deposits the
/// authenticated session in the manager BEFORE emitting the result (§4.1
/// ordering: the frontend may call `list_authorized_keys` as soon as the
/// event arrives). There is NO retry loop — a failure is final (B1.4).
/// Never touches the tunnel state map or `tunnel://state-changed` (B6.2).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn run_jump_test(
    host: crate::model::JumpHost,
    mode: crate::model::JumpTestMode,
    seq: u64,
    mut cancel_rx: oneshot::Receiver<()>,
    password_senders: PasswordSenders,
    passphrase_senders: PassphraseSenders,
    host_key_senders: HostKeySenders,
    app: tauri::AppHandle,
) {
    let session_id = format!("jumptest:{}", host.id);
    let hop = Hop {
        user: host.user.clone(),
        host: host.host.clone(),
        port: host.port,
    };
    let ssh_config = Arc::new(russh::client::Config {
        keepalive_interval: Some(Duration::from_secs(15)),
        keepalive_max: 3,
        ..Default::default()
    });

    let key_pass_cache: KeyPassCache = Arc::new(StdMutex::new(HashMap::new()));
    let auth_fut = auth_single_hop(
        &[], // no previous hops: the test connects to the entry hop directly
        None,
        &hop,
        host.identity_file.as_deref(),
        ssh_config,
        None, // no forwarding on a test connection
        None, // single hop: no hop context
        &session_id,
        &host.id, // pubkey-upload notices carry the host id, not a tunnel id
        &password_senders,
        &passphrase_senders,
        &host_key_senders,
        &key_pass_cache,
        &app,
        PwCtx { source: PW_SOURCE_JUMP_TEST, host_id: Some(&host.id) },
    );

    tokio::select! {
        // B1.6/A3: the cancel branch wins immediately at any point of the
        // connect+auth, including a 5-minute password wait. Dropping
        // `auth_fut` here closes the hop's connection.
        _ = &mut cancel_rx => {
            password_senders.lock().unwrap().remove(&session_id);
            passphrase_senders.lock().unwrap().remove(&session_id);
            host_key_senders.lock().unwrap().remove(&session_id);
            emit_jump_test_result(&app, &host.id, seq, "cancelled", None, None);
        }
        res = auth_fut => match res {
            Ok((session, _disconnect_rx, pubkey_uploaded)) => match mode {
                crate::model::JumpTestMode::Verify => {
                    // B1.3: test-through means disconnect now.
                    let _ = session
                        .disconnect(russh::Disconnect::ByApplication, "", "en")
                        .await;
                    emit_jump_test_result(&app, &host.id, seq, "verified", None, pubkey_uploaded);
                }

                crate::model::JumpTestMode::Panel => {
                    // D12/§4.1: store the session BEFORE emitting so the
                    // panel can use it the moment the event arrives; finish
                    // the registry entry in the same short lock.
                    let session = Arc::new(TokioMutex::new(session));
                    {
                        let mgr = app.state::<crate::commands::AppManager>();
                        let mut m = mgr.lock().await;
                        m.open_panel_session(&host.id, seq, session);
                        m.finish_jump_test(&host.id, seq);
                    }
                    emit_jump_test_result(&app, &host.id, seq, "verified", None, pubkey_uploaded);
                    return;
                }
            },
            Err(e) => {
                let (kind, msg) = classify_test_outcome(e);
                emit_jump_test_result(&app, &host.id, seq, kind, msg.as_ref(), None);
            }
        }
    }

    // Every non-panel exit finishes the registry entry through a short
    // AppManager lock (same shape as mark_external's task callback).
    let mgr = app.state::<crate::commands::AppManager>();
    mgr.lock().await.finish_jump_test(&host.id, seq);
}

/// "Upload & replace" state machine (B10, §4.9), fully injected so tests can
/// drive every branch without a remote host (A7). Strict ordering: append
/// FIRST, remove only after a real login attempt with the new key succeeded
/// (B10.2 — no branch ever removes before appending).
///
/// Steps:
/// 1. No paired private key → refuse BEFORE any remote write: nothing
///    appended, nothing removed (D8/JD1).
/// 2. `append(new_pub)` fails → nothing changed remotely, warning verbatim.
/// 3. `try_login()`:
///    - Ok(true)  → `remove(old_line)`; its failure leaves both keys in
///      place (new key already on the remote) and the warning verbatim.
///    - Ok(false) / Err → old key untouched, new key stays, login-failure
///      warning (Err passes the original structured Msg through: a connect
///      timeout should read as a timeout, not as "rejected").
#[allow(clippy::type_complexity)]
pub(crate) async fn replace_authorized_key_flow<Append, AppendFut, Remove, RemoveFut, TryLogin, TryLoginFut>(
    append: Append,
    remove: Remove,
    try_login: TryLogin,
    paired_private: Option<String>,
    // Display name of the selected local .pub (for the no-private-key
    // warning); the flow itself only needs the file's content.
    pub_name: String,
    old_line: String,
    new_pub: String,
) -> crate::model::AuthorizedKeyReplaceResult
where
    Append: FnOnce(String) -> AppendFut,
    AppendFut: std::future::Future<Output = std::result::Result<(), Msg>>,
    Remove: FnOnce(String) -> RemoveFut,
    RemoveFut: std::future::Future<Output = std::result::Result<usize, Msg>>,
    TryLogin: FnOnce() -> TryLoginFut,
    TryLoginFut: std::future::Future<Output = std::result::Result<bool, Msg>>,
{
    use crate::model::AuthorizedKeyReplaceResult;

    // Step 1: no paired private key — the login retry can never succeed.
    let Some(_private) = paired_private.as_ref() else {
        return AuthorizedKeyReplaceResult {
            replaced: false,
            new_key_added: false,
            warning: Some(Msg::JumpReplaceNoPrivateKey { name: pub_name }),
        };
    };

    // Step 2: append the new key first (B10.2).
    if let Err(e) = append(new_pub).await {
        return AuthorizedKeyReplaceResult {
            replaced: false,
            new_key_added: false,
            warning: Some(e),
        };
    }

    // Step 3: verify the new key can actually log in, then (and only then)
    // remove the old line.
    match try_login().await {
        Ok(true) => match remove(old_line).await {
            Ok(_) => AuthorizedKeyReplaceResult {
                replaced: true,
                new_key_added: true,
                warning: None,
            },
            Err(e) => AuthorizedKeyReplaceResult {
                replaced: false,
                new_key_added: true,
                warning: Some(e),
            },
        },
        Ok(false) => AuthorizedKeyReplaceResult {
            replaced: false,
            new_key_added: true,
            warning: Some(Msg::JumpReplaceKeyRejected),
        },
        Err(e) => AuthorizedKeyReplaceResult {
            replaced: false,
            new_key_added: true,
            warning: Some(e),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    // ─── private key candidates ──────────────────────────────────────────────

    #[test]
    fn private_key_candidates_skip_metadata_and_public_half() {
        assert!(is_private_key_candidate("id_ed25519"));
        assert!(is_private_key_candidate("id_rsa"));
        assert!(is_private_key_candidate("work_key"));
        assert!(!is_private_key_candidate("id_ed25519.pub"));
        assert!(!is_private_key_candidate("config"));
        assert!(!is_private_key_candidate("config.d"));
        assert!(!is_private_key_candidate("known_hosts"));
        assert!(!is_private_key_candidate("known_hosts.old"));
        assert!(!is_private_key_candidate("authorized_keys"));
        assert!(!is_private_key_candidate("authorized_keys2"));
        assert!(!is_private_key_candidate("environment"));
        assert!(!is_private_key_candidate(".env"));
    }

    // ─── tcpip-forward error classification (B3) ─────────────────────────────

    #[test]
    fn request_denied_is_fatal_with_port() {
        match classify_tcpip_forward_err(8080, TcpipForwardErr::Russh(russh::Error::RequestDenied))
        {
            ConnectError::Fatal(Msg::RemotePortDenied { port }) => {
                assert_eq!(port, 8080);
            }
            other => panic!("expected Fatal(RemotePortDenied), got {:?}", other),
        }
    }

    #[test]
    fn disconnect_error_is_retriable() {
        assert!(matches!(
            classify_tcpip_forward_err(8080, TcpipForwardErr::Russh(russh::Error::Disconnect)),
            ConnectError::Retriable(Msg::RemoteForwardFailed { .. })
        ));
    }

    #[test]
    fn timeout_is_retriable() {
        assert!(matches!(
            classify_tcpip_forward_err(8080, TcpipForwardErr::TimedOut),
            ConnectError::Retriable(Msg::RemoteForwardTimeout { port: 8080, .. })
        ));
    }

    // ─── TaskSet (M1) ────────────────────────────────────────────────────────

    /// Sets an observable flag when the owning task's future is dropped, which
    /// is what aborting a tokio task does.
    struct DropFlag(Arc<AtomicBool>);

    impl Drop for DropFlag {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    async fn wait_for_flag(flag: &AtomicBool) -> bool {
        for _ in 0..100 {
            if flag.load(Ordering::SeqCst) {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        false
    }

    fn spawn_flagged_task(flag: &Arc<AtomicBool>) -> tokio::task::JoinHandle<()> {
        let flag = flag.clone();
        tokio::spawn(async move {
            let _guard = DropFlag(flag);
            std::future::pending::<()>().await;
        })
    }

    #[tokio::test]
    async fn taskset_drop_aborts_registered_tasks() {
        let flag = Arc::new(AtomicBool::new(false));
        {
            let mut tasks = TaskSet::new();
            tasks.push(spawn_flagged_task(&flag));
            tokio::time::sleep(Duration::from_millis(30)).await;
            assert!(
                !flag.load(Ordering::SeqCst),
                "task should still be running before the set is dropped"
            );
        }
        assert!(
            wait_for_flag(&flag).await,
            "dropping the TaskSet must abort its tasks"
        );
    }

    #[tokio::test]
    async fn taskset_abort_all_is_idempotent() {
        let flag = Arc::new(AtomicBool::new(false));
        let mut tasks = TaskSet::new();
        tasks.push(spawn_flagged_task(&flag));
        // Let the task actually start (and construct its Drop guard) so the
        // assertions below observe cancellation, not "never polled".
        tokio::time::sleep(Duration::from_millis(30)).await;
        tasks.abort_all();
        tasks.abort_all();
        assert!(wait_for_flag(&flag).await);
    }

    // ─── hop auth message (C2) ──────────────────────────────────────────────

    #[test]
    fn hop_auth_failure_msg_single_hop_has_no_hop_fields() {
        assert_eq!(
            hop_auth_failure_msg(0, 1, "u", "h"),
            Msg::HopAuthFailed {
                user: "u".into(),
                host: "h".into(),
                hop_index: None,
                hop_total: None
            }
        );
    }

    #[test]
    fn hop_auth_failure_msg_multi_hop_names_the_hop() {
        assert_eq!(
            hop_auth_failure_msg(1, 3, "u2", "h2"),
            Msg::HopAuthFailed {
                user: "u2".into(),
                host: "h2".into(),
                hop_index: Some(2),
                hop_total: Some(3)
            }
        );
    }

    // ─── disconnect aggregation (C3) ────────────────────────────────────────

    #[tokio::test]
    async fn forward_first_signal_fires_on_any_hop() {
        let (tx1, rx1) = oneshot::channel::<()>();
        let (_tx2, rx2) = oneshot::channel::<()>();
        let (done_tx, done_rx) = oneshot::channel::<()>();
        let task = tokio::spawn(forward_first_signal(vec![rx1, rx2], done_tx));

        tx1.send(()).unwrap();
        let fired = tokio::time::timeout(Duration::from_secs(1), done_rx).await;
        assert!(matches!(fired, Ok(Ok(()))), "aggregate signal should fire");
        task.await.unwrap();
    }

    #[tokio::test]
    async fn forward_first_signal_fires_on_sender_drop() {
        let (tx1, rx1) = oneshot::channel::<()>();
        // Keep the second hop's sender alive so only the dropped one fires.
        let (_tx2, rx2) = oneshot::channel::<()>();
        let (done_tx, done_rx) = oneshot::channel::<()>();
        let task = tokio::spawn(forward_first_signal(vec![rx1, rx2], done_tx));

        // Dropping one hop's sender means that hop's handler is gone.
        drop(tx1);
        let fired = tokio::time::timeout(Duration::from_secs(1), done_rx).await;
        assert!(matches!(fired, Ok(Ok(()))), "sender drop should fire signal");
        task.await.unwrap();
    }

    // ─── password payload hop context (C2) ──────────────────────────────────

    #[test]
    fn password_payload_single_hop_has_no_hop_fields() {
        let prompt = Msg::PromptJumpPassword {
            user: "u".into(),
            host: "host".into(),
        };
        let v = password_payload(
            "id",
            &prompt,
            "jump",
            "host",
            false,
            None,
            PwCtx { source: PW_SOURCE_TUNNEL, host_id: None },
        );

        assert_eq!(v["id"], "id");
        assert_eq!(v["prompt"]["code"], "promptJumpPassword");
        assert_eq!(v["prompt"]["params"]["user"], "u");
        assert_eq!(v["layer"], "jump");
        assert_eq!(v["host"], "host");
        assert_eq!(v["needUsername"], false);
        // D5: tunnel prompts carry the explicit tunnel source (no hostId).
        assert_eq!(v["source"], "tunnel");
        assert!(v.get("hostId").is_none());
        assert!(v.get("hopIndex").is_none());
        assert!(v.get("hopTotal").is_none());
        // v1.4 key set plus the explicit `source` field (no extra fields).
        assert_eq!(v.as_object().unwrap().len(), 6);
    }

    #[test]
    fn password_payload_multi_hop_carries_index_and_total() {
        let prompt = Msg::PromptTargetLogin { host: "h2".into() };
        let v = password_payload(
            "id",
            &prompt,
            "jump",
            "h2",
            false,
            Some((2, 3)),
            PwCtx { source: PW_SOURCE_TUNNEL, host_id: None },
        );

        assert_eq!(v["prompt"]["code"], "promptTargetLogin");
        assert_eq!(v["hopIndex"], 2);
        assert_eq!(v["hopTotal"], 3);
        assert_eq!(v["host"], "h2");
    }

    #[test]
    fn password_payload_jump_test_carries_source_and_host_id() {
        let prompt = Msg::PromptJumpPassword {
            user: "u".into(),
            host: "h".into(),
        };
        let v = password_payload(
            "jumptest:h1",
            &prompt,
            "jump",
            "h",
            false,
            None,
            PwCtx { source: PW_SOURCE_JUMP_TEST, host_id: Some("h1") },
        );

        // D5/B5.2: the jump-test origin is self-describing so Cancel routes to
        // cancel_jump_test, never disconnect_tunnel.
        assert_eq!(v["source"], "jumpTest");
        assert_eq!(v["hostId"], "h1");
        assert_eq!(v["id"], "jumptest:h1");
    }

    // ─── authorized_keys parse + filter (A6, B9.3/B9.4/H1) ──────────────────

    const K1: &str = "ssh-ed25519 AAAA k1@example";
    const K2: &str = "ssh-rsa BBBB k2@example";

    #[test]
    fn parse_keeps_parseable_lines_and_flags_bad_ones() {
        let raw = format!(
            "# lead comment\n\n{K1}\ngarbage line no keys\ncommand=\"x\" {K1}\n{K2}\r\n"
        );
        let entries = parse_authorized_keys(&raw);
        // Structural lines (comment/empty) produce no entry.
        assert_eq!(entries.len(), 4);
        assert!(entries[0].parse_ok);
        assert_eq!(entries[0].line, K1);
        assert_eq!(entries[0].key_type, "ssh-ed25519");
        assert_eq!(entries[0].blob_b64, "AAAA");
        assert_eq!(entries[0].comment, "k1@example");
        // A token-less line is a failed entry, verbatim.
        assert!(!entries[1].parse_ok);
        assert_eq!(entries[1].line, "garbage line no keys");
        // An options prefix fails the type check (must stay undeletable).
        assert!(!entries[2].parse_ok);
        assert_eq!(entries[2].key_type, "");
        // CRLF: the raw line keeps its \r, matching happens on the bare line.
        assert!(entries[3].parse_ok);
        assert_eq!(entries[3].line, format!("{K2}\r"));
    }

    #[test]
    fn parse_never_yields_entries_for_empty_or_comment_lines() {
        let entries = parse_authorized_keys("# c\n\n   \n\r\n");
        assert!(entries.is_empty());
    }

    /// A6-1: exact-line removal keeps every other byte intact.
    #[test]
    fn filter_removes_exact_line_and_keeps_rest_byte_for_byte() {
        let raw = format!("{K1}\n# comment\n\n{K2}\n");
        let (out, removed) =
            filter_authorized_keys(&raw, &[K2.to_string()]);
        assert_eq!(removed, 1);
        assert_eq!(out, format!("{K1}\n# comment\n\n"));
    }

    /// A6-2: unparseable lines survive even when explicitly listed.
    #[test]
    fn filter_always_keeps_unparseable_lines_even_if_listed() {
        let raw = format!("garbage line\n{K1}\ncommand=\"x\" {K1}\n");
        let (out, removed) = filter_authorized_keys(
            &raw,
            &["garbage line".to_string(), K1.to_string()],
        );
        assert_eq!(removed, 1); // only the real key entry went away
        assert_eq!(out, format!("garbage line\ncommand=\"x\" {K1}\n"));
    }

    /// A6-3: empty lines and comments survive — even when listed for removal
    /// (they can never parse as key entries, so the filter keeps them).
    #[test]
    fn filter_keeps_blank_and_comment_lines() {
        let raw = format!("# c\n\n{K1}\n\n# tail\n");
        let (out, removed) = filter_authorized_keys(
            &raw,
            &["# c".to_string(), "".to_string(), K1.to_string()],
        );
        assert_eq!(removed, 1);
        assert_eq!(out, "# c\n\n\n# tail\n");
    }

    /// A6-4: duplicate lines are all removed (same key, same intent).
    #[test]
    fn filter_removes_every_duplicate_of_a_listed_line() {
        let raw = format!("{K1}\n{K1}\n{K2}\n");
        let (out, removed) = filter_authorized_keys(&raw, &[K1.to_string()]);
        assert_eq!(removed, 2);
        assert_eq!(out, format!("{K2}\n"));
    }

    /// A6-5: deleting every entry yields an empty file (legal remotely).
    #[test]
    fn filter_to_empty_when_everything_is_removed() {
        let raw = format!("{K1}\n{K2}\n");
        let (out, removed) =
            filter_authorized_keys(&raw, &[K1.to_string(), K2.to_string()]);
        assert_eq!(removed, 2);
        assert_eq!(out, "");
    }

    /// A6-6: a trailing \r on the remote line does not defeat an LF request.
    #[test]
    fn filter_matches_with_crlf_tolerance() {
        let raw = format!("{K1}\r\n{K2}\r\n");
        let (out, removed) = filter_authorized_keys(&raw, &[K1.to_string()]);
        assert_eq!(removed, 1);
        // Surviving lines keep their original bytes, \r included.
        assert_eq!(out, format!("{K2}\r\n"));
    }

    // ─── test outcome classification (B1.4) ──────────────────────────────────

    #[test]
    fn classify_maps_handshake_timeout_to_timeout_kind() {
        let err = ConnectError::Retriable(Msg::JumpConnectTimeout {
            host: "h".into(),
            port: 22,
            timeout_secs: 15,
        });
        let (kind, msg) = classify_test_outcome(err);
        assert_eq!(kind, "timeout");
        assert!(
            matches!(msg, Some(Msg::JumpConnectTimeout { .. })),
            "timeout keeps its message so the failed row/banner can show it"
        );
    }

    #[test]
    fn classify_maps_auth_failure_to_auth_kind_with_message() {
        let err = ConnectError::Fatal(Msg::HopAuthFailed {
            user: "u".into(),
            host: "h".into(),
            hop_index: None,
            hop_total: None,
        });
        let (kind, msg) = classify_test_outcome(err);
        assert_eq!(kind, "auth");
        assert!(matches!(msg, Some(Msg::HopAuthFailed { .. })));
    }

    #[test]
    fn classify_maps_other_network_errors_to_unreachable_kind() {
        let err = ConnectError::Retriable(Msg::JumpConnectFailed {
            detail: "refused".into(),
        });
        let (kind, msg) = classify_test_outcome(err);
        assert_eq!(kind, "unreachable");
        assert!(matches!(msg, Some(Msg::JumpConnectFailed { .. })));
    }

    // ─── upload & replace flow (A7, B10.1–B10.3) ─────────────────────────────

    const OLD_LINE: &str = "ssh-ed25519 AAAA old@example";

    /// A7 success branch: append → try_login(ok) → remove, old line deleted,
    /// new key on the remote, no warning. The order log proves the strict
    /// append-before-remove ordering (B10.2).
    #[tokio::test]
    async fn replace_flow_success_removes_old_after_login_ok() {
        let order: Arc<StdMutex<Vec<&'static str>>> = Arc::default();
        let remote: Arc<StdMutex<Vec<String>>> =
            Arc::new(StdMutex::new(vec![OLD_LINE.to_string()]));

        let result = replace_authorized_key_flow(
            {
                let order = order.clone();
                let remote = remote.clone();
                move |pk: String| {
                    let order = order.clone();
                    let remote = remote.clone();
                    async move {
                        order.lock().unwrap().push("append");
                        remote.lock().unwrap().push(pk);
                        Ok(())
                    }
                }
            },
            {
                let order = order.clone();
                let remote = remote.clone();
                move |line: String| {
                    let order = order.clone();
                    let remote = remote.clone();
                    async move {
                        order.lock().unwrap().push("remove");
                        let mut r = remote.lock().unwrap();
                        let before = r.len();
                        r.retain(|l| l != &line);
                        Ok(before - r.len())
                    }
                }
            },
            {
                let order = order.clone();
                move || {
                    let order = order.clone();
                    async move {
                        order.lock().unwrap().push("try_login");
                        Ok::<bool, Msg>(true)
                    }
                }
            },
            Some("/home/u/.ssh/id_new".to_string()),
            "id_new.pub".to_string(),
            OLD_LINE.to_string(),
            "ssh-ed25519 AAAA new@example".to_string(),
        )
        .await;

        assert!(result.replaced);
        assert!(result.new_key_added);
        assert!(result.warning.is_none());
        assert_eq!(
            order.lock().unwrap().as_slice(),
            &["append", "try_login", "remove"]
        );
        assert_eq!(*remote.lock().unwrap(), vec!["ssh-ed25519 AAAA new@example"]);
    }

    /// A7 failure branch: login attempt rejected → old key UNTOUCHED, new key
    /// stays, warning produced (B10.1). remove is never reached.
    #[tokio::test]
    async fn replace_flow_login_rejected_keeps_old_key_and_warns() {
        let order: Arc<StdMutex<Vec<&'static str>>> = Arc::default();
        let remote: Arc<StdMutex<Vec<String>>> =
            Arc::new(StdMutex::new(vec![OLD_LINE.to_string()]));

        let result = replace_authorized_key_flow(
            {
                let order = order.clone();
                let remote = remote.clone();
                move |pk: String| {
                    let order = order.clone();
                    let remote = remote.clone();
                    async move {
                        order.lock().unwrap().push("append");
                        remote.lock().unwrap().push(pk);
                        Ok(())
                    }
                }
            },
            {
                let order = order.clone();
                move |_: String| {
                    let order = order.clone();
                    async move {
                        order.lock().unwrap().push("remove");
                        Ok::<usize, Msg>(1)
                    }
                }
            },
            {
                let order = order.clone();
                move || {
                    let order = order.clone();
                    async move {
                        order.lock().unwrap().push("try_login");
                        Ok::<bool, Msg>(false)
                    }
                }
            },
            Some("/home/u/.ssh/id_new".to_string()),
            "id_new.pub".to_string(),
            OLD_LINE.to_string(),
            "ssh-ed25519 AAAA new@example".to_string(),
        )
        .await;

        assert!(!result.replaced);
        assert!(result.new_key_added);
        assert!(matches!(
            result.warning,
            Some(Msg::JumpReplaceKeyRejected)
        ));
        assert_eq!(
            order.lock().unwrap().as_slice(),
            &["append", "try_login"]
        );
        // Old key intact; the appended new key stays (shown as-is in the UI).
        assert_eq!(
            *remote.lock().unwrap(),
            vec![OLD_LINE, "ssh-ed25519 AAAA new@example"]
        );
    }

    /// A7 / B10.3 / JD1: no paired private key → the flow refuses BEFORE any
    /// remote write (append/remove never called): old key kept, nothing added.
    #[tokio::test]
    async fn replace_flow_without_private_key_short_circuits() {
        let order: Arc<StdMutex<Vec<&'static str>>> = Arc::default();
        let remote: Arc<StdMutex<Vec<String>>> =
            Arc::new(StdMutex::new(vec![OLD_LINE.to_string()]));

        let result = replace_authorized_key_flow(
            {
                let order = order.clone();
                move |_: String| {
                    let order = order.clone();
                    async move {
                        order.lock().unwrap().push("append");
                        Ok::<(), Msg>(())
                    }
                }
            },
            {
                let order = order.clone();
                move |_: String| {
                    let order = order.clone();
                    async move {
                        order.lock().unwrap().push("remove");
                        Ok::<usize, Msg>(1)
                    }
                }
            },
            {
                let order = order.clone();
                move || {
                    let order = order.clone();
                    async move {
                        order.lock().unwrap().push("try_login");
                        Ok::<bool, Msg>(true)
                    }
                }
            },
            None, // the B10.3 branch under test
            "id_new.pub".to_string(),
            OLD_LINE.to_string(),
            "ssh-ed25519 AAAA new@example".to_string(),
        )
        .await;

        assert!(!result.replaced);
        assert!(!result.new_key_added);
        assert_eq!(
            result.warning,
            Some(Msg::JumpReplaceNoPrivateKey {
                name: "id_new.pub".to_string()
            })
        );
        // Strict: nothing ran — no append, no login, no remove.
        assert!(order.lock().unwrap().is_empty());
        assert_eq!(*remote.lock().unwrap(), vec![OLD_LINE]);
    }

    /// Append failure leaves the remote unchanged and surfaces the verbatim
    /// warning (B10.1 second sentence: the failure is reported as-is).
    #[tokio::test]
    async fn replace_flow_append_failure_changes_nothing() {
        let result = replace_authorized_key_flow(
            move |_: String| {
                async move {
                    Err(Msg::CommandFailed {
                        detail: "remote write failed".to_string(),
                    })
                }
            },
            move |_: String| async move { Ok::<usize, Msg>(1) },
            || async move { Ok::<bool, Msg>(true) },
            Some("/home/u/.ssh/id_new".to_string()),
            "id_new.pub".to_string(),
            OLD_LINE.to_string(),
            "ssh-ed25519 AAAA new@example".to_string(),
        )
        .await;

        assert!(!result.replaced);
        assert!(!result.new_key_added);
        assert!(matches!(
            result.warning,
            Some(Msg::CommandFailed { .. })
        ));
    }

    #[test]
    fn classify_test_outcome_marks_host_key_mismatch() {
        let (kind, msg) = classify_test_outcome(ConnectError::Fatal(Msg::HostKeyMismatch {
            host: "h".into(),
            port: 22,
            algorithm: "ssh-ed25519".into(),
            actual_fingerprint: "SHA256:new".into(),
            expected_fingerprints: vec!["SHA256:old".into()],
        }));
        assert_eq!(kind, "hostKey");
        assert!(matches!(msg, Some(Msg::HostKeyMismatch { .. })));
    }

    #[test]
    fn classify_test_outcome_marks_revoked_as_host_key() {
        let (kind, msg) = classify_test_outcome(ConnectError::Fatal(Msg::HostKeyRevoked {
            host: "h".into(),
            port: 22,
            algorithm: "ssh-ed25519".into(),
            fingerprint: "SHA256:bad".into(),
        }));
        assert_eq!(kind, "hostKey");
        assert!(matches!(msg, Some(Msg::HostKeyRevoked { .. })));
    }

    #[test]
    fn revoked_rejection_maps_to_fatal_and_never_to_conflict_prompt() {
        let slot: HostKeyConflictSlot = Arc::new(StdMutex::new(Some(
            HostKeyRejection::Revoked {
                host: "h".into(),
                port: 22,
                algorithm: "ssh-ed25519".into(),
                fingerprint: "SHA256:bad".into(),
            },
        )));
        // Must never be taken by the confirmation flow.
        assert!(take_host_key_mismatch(&slot).is_none());
        // The slot was consumed by the mismatch take; re-arm and check the
        // error mapping path instead.
        *slot.lock().unwrap() = Some(HostKeyRejection::Revoked {
            host: "h".into(),
            port: 22,
            algorithm: "ssh-ed25519".into(),
            fingerprint: "SHA256:bad".into(),
        });
        let msg = host_key_conflict_msg(&slot).expect("revoked maps to a Fatal Msg");
        assert!(matches!(msg, Msg::HostKeyRevoked { .. }));
    }

    #[test]
    fn conflict_stays_in_slot_for_confirmation_after_error_mapping() {
        let slot: HostKeyConflictSlot = Arc::new(StdMutex::new(Some(
            HostKeyRejection::Conflict(HostKeyConflict {
                host: "h".into(),
                port: 22,
                algorithm: "ssh-ed25519".into(),
                fingerprint: "SHA256:new".into(),
                key_base64: "AAAA".into(),
                expected: vec!["SHA256:old".into()],
            }),
        )));
        // Error mapping reports a Fatal HostKeyMismatch without consuming the
        // slot...
        let msg = host_key_conflict_msg(&slot).expect("conflict maps to a Fatal Msg");
        assert!(matches!(msg, Msg::HostKeyMismatch { .. }));
        // ...so the confirmation flow can still take the conflict and prompt.
        let conflict = take_host_key_mismatch(&slot).expect("conflict must remain for the prompt");
        assert_eq!(conflict.fingerprint, "SHA256:new");
        assert!(take_host_key_mismatch(&slot).is_none());
    }

    #[test]
    fn encrypted_pkcs8_key_is_recognized_and_unlocks_with_passphrase() {
        let kp = russh_keys::key::KeyPair::generate_ed25519().expect("generate ed25519 key");
        let mut pem = Vec::new();
        russh_keys::encode_pkcs8_pem_encrypted(&kp, b"secret", 10, &mut pem)
            .expect("encode encrypted pkcs8");
        let path = std::env::temp_dir().join(format!(
            "portunnel-enc-pkcs8-{}.key",
            uuid::Uuid::new_v4()
        ));
        std::fs::write(&path, &pem).expect("write temp key");

        let err = russh_keys::load_secret_key(&path, None)
            .expect_err("encrypted pkcs8 key must not load without a passphrase");
        // russh-keys returns an opaque DER error rather than KeyIsEncrypted;
        // the PEM header must still route the key into the passphrase flow.
        assert!(!is_encrypted_key_error(&err));
        assert!(is_encrypted_pkcs8_key_file(&path));
        assert!(key_load_needs_passphrase(&path, &err));
        assert!(russh_keys::load_secret_key(&path, Some("secret")).is_ok());

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn encrypted_key_errors_are_recognized() {
        assert!(is_encrypted_key_error(&russh_keys::Error::KeyIsEncrypted));
        assert!(is_encrypted_key_error(&russh_keys::Error::SshKey(
            ssh_key::Error::Encrypted
        )));
        assert!(!is_encrypted_key_error(&russh_keys::Error::CouldNotReadKey));
        assert!(!is_encrypted_key_error(&russh_keys::Error::KeyIsCorrupt));
    }
}
