use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex, RwLock as StdRwLock};
use std::time::Duration;

use tauri::Manager;
use tokio::sync::{mpsc, oneshot, Mutex as TokioMutex};

use crate::model::{
    jump_host_reference_count, ForwardSpec, JumpHost, Msg, PasswordResponse, PassphraseResponse,
    TunnelConfig, TunnelInfo, TunnelState,
};
use crate::probe::{self, PortStatus};
use crate::tunnel::{
    self, HostKeyDecision, HostKeySenders, PassphraseSenders, PasswordSenders, StateMap,
    TunnelControl,
};

struct TunnelHandle {
    control_tx: mpsc::Sender<TunnelControl>,
}

/// One in-flight jump-host connection test (B6.1/D4): the oneshot cancel
/// signal the task races against, plus the registration seq used by
/// `finish_jump_test` to keep a late finisher from deleting a newer task's
/// slot (ABA guard).
pub struct JumpTestEntry {
    pub cancel_tx: oneshot::Sender<()>,
    pub seq: u64,
}

/// The authenticated session a `panel`-mode test deposited for the
/// authorized-keys panel (D12). Single instance: the frontend modal is
/// naturally exclusive, and `open_panel_session` retires any previous one.
pub struct JumpPanelSession {
    pub host_id: String,
    /// Registration seq of the panel-mode test that deposited this session
    /// (audit trail; matching is by host_id, the modal is single-instance).
    #[allow(dead_code)]
    pub seq: u64,
    pub session: Arc<TokioMutex<russh::client::Handle<crate::tunnel::SshClientHandler>>>,
}

pub struct TunnelManager {
    /// Persistent configs (source of truth for storage)
    configs: Vec<TunnelConfig>,
    /// Persistent jump host library (independent of running tunnels).
    jump_hosts: Vec<JumpHost>,
    /// Runtime handles for running tunnels
    handles: HashMap<String, TunnelHandle>,
    /// Live state per tunnel (updated from tunnel tasks)
    pub state_map: StateMap,
    /// Pending password responses (tunnel tasks wait on these)
    pub password_senders: PasswordSenders,
    /// Pending private-key passphrase responses (tunnel tasks wait on these)
    pub passphrase_senders: PassphraseSenders,
    /// Pending host-key mismatch confirmations (tunnel tasks wait on these)
    pub host_key_senders: HostKeySenders,
    /// In-flight jump-host tests, keyed by jump host id (B6.1: at most one
    /// per host; a second registration is refused, not cancelled).
        jump_tests: HashMap<String, JumpTestEntry>,
    /// Monotonic seq handed out by `register_jump_test` (ABA guard).
        jump_test_seq: u64,
    /// The keys panel's authenticated session, if one is open (D12).
        panel_session: Option<JumpPanelSession>,
}

impl TunnelManager {
    pub fn new(configs: Vec<TunnelConfig>, jump_hosts: Vec<JumpHost>) -> Self {
        Self {
            configs,
            jump_hosts,
            handles: HashMap::new(),
            state_map: Arc::new(StdRwLock::new(HashMap::new())),
            password_senders: Arc::new(StdMutex::new(HashMap::new())),
            passphrase_senders: Arc::new(StdMutex::new(HashMap::new())),
            host_key_senders: Arc::new(StdMutex::new(HashMap::new())),
            jump_tests: HashMap::new(),
            jump_test_seq: 0,
            panel_session: None,
        }
    }

    pub fn jump_hosts(&self) -> &[JumpHost] {
        &self.jump_hosts
    }

    pub fn get_jump_host(&self, id: &str) -> Option<&JumpHost> {
        self.jump_hosts.iter().find(|h| h.id == id)
    }

    pub fn set_jump_hosts(&mut self, hosts: Vec<JumpHost>) {
        self.jump_hosts = hosts;
    }

    pub fn set_configs(&mut self, configs: Vec<TunnelConfig>) {
        self.configs = configs;
        self.prune_states();
    }

    /// Live reference count for delete protection (never persisted).
    pub fn jump_host_usage(&self, id: &str) -> usize {
        jump_host_reference_count(&self.configs, id)
    }

    // ─── Jump-host test registry & keys-panel session (B1/B6/B9, D3/D4/D12) ──

    /// Register a jump-host test. A second concurrent test for the same host
    /// is REFUSED (D3 — never auto-cancel the previous one: it may be sitting
    /// in a password prompt the user is typing into). Returns the cancel
    /// receiver the task must race against.
        pub fn register_jump_test(&mut self, id: &str) -> Result<oneshot::Receiver<()>, Msg> {
        if self.jump_tests.contains_key(id) {
            let alias = self
                .get_jump_host(id)
                .map(|h| h.alias.clone())
                .unwrap_or_else(|| id.to_string());
            return Err(Msg::JumpTestAlreadyRunning { alias });
        }
        self.jump_test_seq += 1;
        let (cancel_tx, cancel_rx) = oneshot::channel::<()>();
        self.jump_tests.insert(
            id.to_string(),
            JumpTestEntry {
                cancel_tx,
                seq: self.jump_test_seq,
            },
        );
        Ok(cancel_rx)
    }

    /// Cancel the running test for `id`: remove the entry and fire the oneshot
    /// (the task's race branch then cleans its pending password slot). Returns
    /// false when no test is running — idempotent (B1.6).
        pub fn cancel_jump_test(&mut self, id: &str) -> bool {
        match self.jump_tests.remove(id) {
            Some(entry) => {
                let _ = entry.cancel_tx.send(());
                true
            }
            None => false,
        }
    }

    /// Task completion callback. Only the entry whose seq matches the task's
    /// own registration is removed: a cancelled task A finishing late must not
    /// delete task B's freshly registered slot (ABA guard).
        pub fn finish_jump_test(&mut self, id: &str, seq: u64) {
        if self.jump_tests.get(id).map(|e| e.seq) == Some(seq) {
            self.jump_tests.remove(id);
        }
    }

    /// The seq of the currently registered test for `id` (the command layer
    /// reads it in the same lock segment as `register_jump_test` and passes
    /// it to the spawned task).
    pub fn jump_test_seq_of(&self, id: &str) -> Option<u64> {
        self.jump_tests.get(id).map(|e| e.seq)
    }

    /// Deposit the authenticated panel session, retiring any previous one
    /// (single instance; a stale session is disconnected best-effort).
        pub fn open_panel_session(
        &mut self,
        host_id: &str,
        seq: u64,
        session: Arc<TokioMutex<russh::client::Handle<crate::tunnel::SshClientHandler>>>,
    ) {
        if let Some(old) = self.panel_session.take() {
            tokio::spawn(async move {
                let handle = old.session.lock().await;
                let _ = handle
                    .disconnect(russh::Disconnect::ByApplication, "", "en")
                    .await;
            });
        }
        self.panel_session = Some(JumpPanelSession {
            host_id: host_id.to_string(),
            seq,
            session,
        });
    }

    /// The panel session for `id`, only when it belongs to that host.
    /// (`Err(JumpPanelNotOpen)` is raised at the command layer.)
        pub fn panel_session_for(
        &self,
        id: &str,
    ) -> Option<Arc<TokioMutex<russh::client::Handle<crate::tunnel::SshClientHandler>>>> {
        self.panel_session
            .as_ref()
            .filter(|s| s.host_id == id)
            .map(|s| s.session.clone())
    }

    /// Close the panel session for `id`, returning its handle so the caller
    /// can disconnect. Returns None when no matching session exists —
    /// idempotent (JD2 pairs this with cancel_jump_test).
        pub fn close_panel_session(
        &mut self,
        id: &str,
    ) -> Option<Arc<TokioMutex<russh::client::Handle<crate::tunnel::SshClientHandler>>>> {
        if self.panel_session.as_ref().is_some_and(|s| s.host_id == id) {
            self.panel_session.take().map(|s| s.session)
        } else {
            None
        }
    }

    pub fn list_tunnels(&self) -> Vec<TunnelInfo> {
        let states = self.state_map.read().unwrap();
        self.configs
            .iter()
            .map(|c| TunnelInfo {
                state: states
                    .get(&c.id)
                    .cloned()
                    .unwrap_or(TunnelState::Disconnected),
                config: c.clone(),
            })
            .collect()
    }

    pub fn get_config(&self, id: &str) -> Option<&TunnelConfig> {
        self.configs.iter().find(|c| c.id == id)
    }

    /// Current live state of a tunnel (defaults to Disconnected if unknown).
    pub fn current_state(&self, id: &str) -> TunnelState {
        self.state_map
            .read()
            .unwrap()
            .get(id)
            .cloned()
            .unwrap_or(TunnelState::Disconnected)
    }

    /// Re-emit the current state so the UI refreshes (idempotent green refresh).
    pub fn reemit_state(&self, id: &str, app: &tauri::AppHandle) {
        let state = self.current_state(id);
        tunnel::emit_state(app, id, &state);
    }

    /// Mark a tunnel as served by an external (e.g. terminal `ssh -L`) connection:
    /// show Connected and spawn a lightweight monitor that re-probes the forwards
    /// and flips to Disconnected once the external tunnel disappears.
    pub fn mark_external(&mut self, id: &str, app: &tauri::AppHandle) {
        let Some(config) = self.configs.iter().find(|c| c.id == id).cloned() else {
            return;
        };

        tunnel::update_state(&self.state_map, id, TunnelState::Connected);
        tunnel::emit_state(app, id, &TunnelState::Connected);

        let (control_tx, mut control_rx) = mpsc::channel(8);
        let state_map = self.state_map.clone();
        let app = app.clone();
        let id_owned = id.to_string();
        let forwards: Vec<ForwardSpec> = config.forwards.clone();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    msg = control_rx.recv() => {
                        // Stop / channel dropped: cancel monitoring, leave the
                        // external tunnel untouched.
                        if matches!(msg, Some(TunnelControl::Stop) | None) {
                            tunnel::update_state(&state_map, &id_owned, TunnelState::Disconnected);
                            tunnel::emit_state(&app, &id_owned, &TunnelState::Disconnected);
                            break;
                        }
                        // Reconnect on an external tunnel is a no-op; keep watching.
                    }
                    _ = tokio::time::sleep(Duration::from_secs(5)) => {
                        if probe::probe_forwards(&forwards).await != PortStatus::Working {
                            // External tunnel gone — take over with an app-managed
                            // tunnel (the port is free now, so bind won't clash).
                            let mgr = app.state::<crate::commands::AppManager>();
                            let mut m = mgr.lock().await;
                            m.handles.remove(&id_owned); // drop this monitor's handle
                            m.start_tunnel(&id_owned, &app);
                            break;
                        }
                    }
                }
            }
        });

        self.handles
            .insert(id.to_string(), TunnelHandle { control_tx });
    }

    pub fn add_config(&mut self, config: TunnelConfig) {
        self.configs.push(config);
    }

    pub fn update_config(&mut self, config: TunnelConfig) -> bool {
        if let Some(existing) = self.configs.iter_mut().find(|c| c.id == config.id) {
            *existing = config;
            true
        } else {
            false
        }
    }

    pub fn remove_config(&mut self, id: &str) -> bool {
        let before = self.configs.len();
        self.configs.retain(|c| c.id != id);
        let removed = self.configs.len() < before;
        if removed {
            self.prune_states();
        }
        removed
    }

    /// Reset the live state of tunnels that no longer have a config. The
    /// state map is otherwise write-only, so a deleted `Failed` tunnel would
    /// keep its red entry (and the tray badge) forever. Entries are reset to
    /// Disconnected instead of removed: `list_tunnels` treats a missing key
    /// the same way, and nothing else has to learn about a vanished id.
    fn prune_states(&self) {
        let Ok(mut map) = self.state_map.write() else {
            return;
        };
        let orphaned: Vec<String> = map
            .keys()
            .filter(|id| !self.configs.iter().any(|c| &c.id == *id))
            .cloned()
            .collect();
        for id in orphaned {
            map.insert(id, TunnelState::Disconnected);
        }
    }

    pub fn configs(&self) -> &[TunnelConfig] {
        &self.configs
    }

    /// Start a tunnel. If already running, does nothing.
    pub fn start_tunnel(&mut self, id: &str, app: &tauri::AppHandle) -> bool {
        if self.is_running(id) {
            return false; // already running
        }
        // Drop a stale handle whose task has already exited (Failed / monitor ended).
        self.handles.remove(id);
        let Some(config) = self.configs.iter().find(|c| c.id == id).cloned() else {
            return false;
        };

        let (control_tx, control_rx) = mpsc::channel(8);
        let state_map = self.state_map.clone();
        let password_senders = self.password_senders.clone();
        let passphrase_senders = self.passphrase_senders.clone();
        let host_key_senders = self.host_key_senders.clone();
        let app = app.clone();

        tokio::spawn(tunnel::run_tunnel(
            config,
            control_rx,
            state_map,
            password_senders,
            passphrase_senders,
            host_key_senders,
            app,
        ));

        self.handles.insert(id.to_string(), TunnelHandle { control_tx });
        true
    }

    /// On startup, probe every configured tunnel's local ports and mark the ones
    /// already serving (app leftover or an external terminal `ssh -L`) as green +
    /// monitored. Tunnels the app already manages are skipped.
    pub async fn detect_existing(&mut self, app: &tauri::AppHandle) {
        let ids: Vec<(String, Vec<ForwardSpec>)> = self
            .configs
            .iter()
            .map(|c| (c.id.clone(), c.forwards.clone()))
            .collect();
        for (id, forwards) in ids {
            if self.is_running(&id) {
                continue;
            }
            if probe::probe_forwards(&forwards).await == PortStatus::Working {
                self.mark_external(&id, app);
            }
        }
    }

    /// Stop a tunnel. Returns false if not running.
    pub fn stop_tunnel(&mut self, id: &str) -> bool {
        if let Some(handle) = self.handles.remove(id) {
            let _ = handle.control_tx.try_send(TunnelControl::Stop);
            true
        } else {
            false
        }
    }

    /// Stop then immediately restart a tunnel.
    pub fn reconnect_tunnel(&mut self, id: &str, app: &tauri::AppHandle) -> bool {
        // Send Reconnect signal if running; otherwise start fresh
        if self.is_running(id) {
            if let Some(handle) = self.handles.get(id) {
                let _ = handle.control_tx.try_send(TunnelControl::Reconnect);
            }
            true
        } else {
            self.start_tunnel(id, app)
        }
    }

    /// Deliver a password response to a waiting tunnel task.
    pub fn submit_password(
        &self,
        id: &str,
        password: String,
        save: bool,
        username: Option<String>,
        pubkey_path: Option<String>,
    ) -> bool {
        let mut senders = self.password_senders.lock().unwrap();
        if let Some(tx) = senders.remove(id) {
            let _ = tx.send(PasswordResponse {
                password,
                save,
                username,
                pubkey_path,
            });
            true
        } else {
            false
        }
    }

    /// Deliver a private-key passphrase response to a waiting task.
    pub fn submit_passphrase(&self, id: &str, passphrase: String, save: bool) -> bool {
        let mut senders = self.passphrase_senders.lock().unwrap();
        if let Some(tx) = senders.remove(id) {
            let _ = tx.send(PassphraseResponse { passphrase, save });
            true
        } else {
            false
        }
    }

    /// Drop a pending passphrase wait: dropping the sender makes the waiting
    /// task's receiver resolve immediately as cancelled.
    pub fn cancel_passphrase(&self, id: &str) -> bool {
        self.passphrase_senders.lock().unwrap().remove(id).is_some()
    }

    /// Deliver the user's answer to a host-key mismatch prompt.
    pub fn submit_host_key(&self, id: &str, trust: bool) -> bool {
        let mut senders = self.host_key_senders.lock().unwrap();
        if let Some(tx) = senders.remove(id) {
            let _ = tx.send(HostKeyDecision { trust });
            true
        } else {
            false
        }
    }

    /// Drop a pending host-key confirmation (reject / modal closed).
    pub fn cancel_host_key(&self, id: &str) -> bool {
        self.host_key_senders.lock().unwrap().remove(id).is_some()
    }

    pub fn is_running(&self, id: &str) -> bool {
        self.handles
            .get(id)
            .map_or(false, |h| !h.control_tx.is_closed())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn host(id: &str, alias: &str) -> JumpHost {
        JumpHost {
            id: id.to_string(),
            alias: alias.to_string(),
            user: "u".to_string(),
            host: "h".to_string(),
            port: 22,
            identity_file: None,
            note: None,
        }
    }

    fn manager_with_hosts() -> TunnelManager {
        TunnelManager::new(Vec::new(), vec![host("h1", "Alpha"), host("h2", "Beta")])
    }

    fn tunnel_config(local_port: u16, remote_port: u16) -> TunnelConfig {
        crate::parser::parse_ssh_command(
            &format!("ssh -N -L {local_port}:localhost:{remote_port} u@h"),
            None,
        )
        .expect("parses")
    }

    fn set_live_state(m: &TunnelManager, id: &str, state: TunnelState) {
        tunnel::update_state(&m.state_map, id, state);
    }

    /// A deleted tunnel must not keep a live state: a leftover `Failed` would
    /// hold the tray badge on forever (the state map is otherwise write-only).
    #[test]
    fn removing_a_config_resets_its_live_state() {
        let config = tunnel_config(8080, 80);
        let id = config.id.clone();
        let mut m = TunnelManager::new(vec![config], Vec::new());
        set_live_state(&m, &id, TunnelState::Failed(Msg::MainWindowMissing));

        assert!(m.remove_config(&id));
        assert_eq!(m.current_state(&id), TunnelState::Disconnected);

        // Removing an id that is not there changes nothing.
        assert!(!m.remove_config(&id));
    }

    #[test]
    fn replacing_configs_resets_only_the_vanished_tunnels() {
        let (kept, gone) = (tunnel_config(8080, 80), tunnel_config(8081, 81));
        let (kept_id, gone_id) = (kept.id.clone(), gone.id.clone());
        let mut m = TunnelManager::new(vec![kept, gone], Vec::new());
        set_live_state(&m, &kept_id, TunnelState::Connected);
        set_live_state(&m, &gone_id, TunnelState::Failed(Msg::MainWindowMissing));

        let kept = m.configs().iter().find(|c| c.id == kept_id).cloned();
        m.set_configs(kept.into_iter().collect());

        assert_eq!(m.current_state(&kept_id), TunnelState::Connected);
        assert_eq!(m.current_state(&gone_id), TunnelState::Disconnected);
    }

    /// A8 (B6.1/D3): a second concurrent registration for the same host is
    /// refused with the alias in the message; a different host still works.
    #[test]
    fn second_registration_for_same_host_is_refused() {
        let mut m = manager_with_hosts();
        assert!(m.register_jump_test("h1").is_ok());
        let err = m.register_jump_test("h1").unwrap_err();
        assert_eq!(
            err,
            Msg::JumpTestAlreadyRunning {
                alias: "Alpha".to_string()
            }
        );
        // Another host is unaffected.
        assert!(m.register_jump_test("h2").is_ok());
    }

    /// B1.6: cancel is idempotent — a first cancel fires the oneshot and
    /// returns true; cancelling again (or an unknown id) returns false.
    #[tokio::test]
    async fn cancel_is_idempotent_and_fires_the_oneshot() {
        let mut m = manager_with_hosts();
        let mut cancel_rx = m.register_jump_test("h1").expect("registered");
        assert!(m.cancel_jump_test("h1"));
        assert!(!m.cancel_jump_test("h1"));
        assert!(!m.cancel_jump_test("nope"));
        // The task side actually observes the signal.
        assert!(cancel_rx.try_recv().is_ok());
    }

    /// finish only removes the entry when the seq matches the finishing
    /// task's own registration: a cancelled task A finishing after task B
    /// registered must not delete B's slot (ABA guard).
    #[test]
    fn finish_with_stale_seq_keeps_the_newer_entry() {
        let mut m = manager_with_hosts();
        let _rx_a = m.register_jump_test("h1").expect("task A registered");
        let seq_a = m.jump_test_seq;
        assert!(m.cancel_jump_test("h1"), "cancel task A");
        // Task A's late finish arrives AFTER task B has taken the slot.
        let _rx_b = m.register_jump_test("h1").expect("task B registered");
        let seq_b = m.jump_test_seq;
        assert_ne!(seq_a, seq_b);
        m.finish_jump_test("h1", seq_a); // stale — must be ignored
        assert!(m.jump_tests.contains_key("h1"), "task B's slot survives");
        m.finish_jump_test("h1", seq_b); // current — removes it
        assert!(!m.jump_tests.contains_key("h1"));
    }
}
