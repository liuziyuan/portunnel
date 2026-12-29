use serde::{Deserialize, Deserializer, Serialize, Serializer};
use uuid::Uuid;

/// One SSH hop: the machine we connect through (or, for the last hop, the
/// machine we log into and forward from).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Hop {
    pub user: String,
    pub host: String,
    pub port: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TunnelConfig {
    pub id: String,
    /// User-defined display name
    pub name: String,
    /// Original ssh command string (for display / re-parse)
    pub raw_command: String,
    /// SSH username (may contain '@', e.g. "liu.zy@pg.com").
    /// Legacy mirror of `hops[0].user`, kept for older app versions.
    pub jump_user: String,
    pub jump_host: String,
    pub jump_port: u16,
    /// Authoritative jump chain. Empty in configs written by older versions;
    /// `ensure_hops` fills it from the legacy mirror at load time.
    #[serde(default)]
    pub hops: Vec<Hop>,
    pub forwards: Vec<ForwardSpec>,
    /// -g flag: bind listener on 0.0.0.0 instead of 127.0.0.1
    pub bind_all: bool,
    /// -i flag: path to identity file
    pub identity_file: Option<String>,
    pub auto_reconnect: bool,
    /// Optional project/group name
    #[serde(default)]
    pub group: Option<String>,
    /// Optional environment label (e.g. dev, staging, prod)
    #[serde(default)]
    pub environment: Option<String>,
    /// User-defined labels. Absent in files written by older versions → empty.
    #[serde(default)]
    pub labels: Vec<String>,
    /// Link to a jump host in the library. Absent means no link.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jump_host_id: Option<String>,
    /// True when the user explicitly chose manual entry; such tunnels are
    /// never adopted by the automatic migration.
    #[serde(default, skip_serializing_if = "is_false")]
    pub jump_host_manual: bool,
    /// True when `identity_file` is a per-tunnel override rather than the
    /// materialized default of the linked jump host.
    #[serde(default, skip_serializing_if = "is_false")]
    pub identity_override: bool,
}

fn is_false(v: &bool) -> bool {
    !*v
}

/// A reusable jump host. Persisted in `jump_hosts.json`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct JumpHost {
    pub id: String,
    pub alias: String,
    pub user: String,
    /// Bare address; IPv6 without brackets (may contain ':').
    pub host: String,
    pub port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity_file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// User-supplied jump host form values. The id is server-generated.
#[derive(Debug, Clone, Deserialize)]
pub struct JumpHostInput {
    pub alias: String,
    pub user: String,
    pub host: String,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default)]
    pub identity_file: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
}

pub fn default_port() -> u16 {
    22
}

#[derive(Debug, Serialize)]
pub struct JumpHostSaveResult {
    pub host: JumpHost,
    pub affected_tunnels: usize,
    pub warnings: Vec<Msg>,
}

/// Jump-link metadata sent by the frontend when creating/updating a tunnel.
#[derive(Debug, Clone, Deserialize, Default)]
pub struct TunnelJumpLink {
    #[serde(default)]
    pub jump_host_id: Option<String>,
    #[serde(default)]
    pub manual: bool,
    #[serde(default)]
    pub identity_override: bool,
}

pub const MAX_LABELS: usize = 8;
pub const MAX_LABEL_CHARS: usize = 24;

/// Normalize user labels (R5.2). Order: trim → drop empty → truncate to
/// MAX_LABEL_CHARS code points → case-insensitive dedupe (first spelling wins)
/// → cap at MAX_LABELS → keep input order. Truncating before deduping means
/// two labels that differ only past character 24 collapse into one. Idempotent.
pub fn normalize_labels(raw: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for item in raw {
        let trimmed = item.trim();
        if trimmed.is_empty() {
            continue;
        }
        let truncated: String = trimmed.chars().take(MAX_LABEL_CHARS).collect();
        let lower = truncated.to_lowercase();
        if out.iter().any(|e| e.to_lowercase() == lower) {
            continue;
        }
        out.push(truncated);
        if out.len() == MAX_LABELS {
            break;
        }
    }
    out
}

pub const MAX_JUMP_HOST_ALIAS_CHARS: usize = 32;
pub const MAX_JUMP_HOST_NOTE_CHARS: usize = 200;

/// Trim text fields and turn blank optional values into `None`. Port is
/// validated separately (0 is rejected, not defaulted here).
pub fn normalize_jump_host_input(input: JumpHostInput) -> JumpHostInput {
    fn optional(value: Option<String>) -> Option<String> {
        value.map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
    }
    JumpHostInput {
        alias: input.alias.trim().to_string(),
        user: input.user.trim().to_string(),
        host: input.host.trim().to_string(),
        port: input.port,
        identity_file: optional(input.identity_file),
        note: optional(input.note),
    }
}

fn contains_forbidden_quote_backslash(value: &str) -> bool {
    value.contains('\'') || value.contains('"') || value.contains('\\')
}

/// Validate a normalized (or raw) jump host input. Rule order is fixed:
/// alias → user → host → port → identity → note; the first error is returned.
/// `self_id` excludes the entry being edited from the alias uniqueness check.
pub fn validate_jump_host(
    input: &JumpHostInput,
    existing: &[JumpHost],
    self_id: Option<&str>,
) -> Result<(), Msg> {
    let alias = input.alias.trim();
    if alias.is_empty() {
        return Err(Msg::JumpHostAliasRequired);
    }
    if alias.chars().count() > MAX_JUMP_HOST_ALIAS_CHARS {
        return Err(Msg::JumpHostAliasTooLong {
            max: MAX_JUMP_HOST_ALIAS_CHARS,
        });
    }
    let alias_lower = alias.to_lowercase();
    if existing.iter().any(|h| {
        Some(h.id.as_str()) != self_id && h.alias.to_lowercase() == alias_lower
    }) {
        return Err(Msg::JumpHostAliasDuplicate {
            alias: alias.to_string(),
        });
    }

    let user = input.user.trim();
    if user.is_empty() {
        return Err(Msg::JumpHostUserRequired);
    }
    if user.chars().any(char::is_whitespace) {
        return Err(Msg::JumpHostUserNoSpaces);
    }
    if contains_forbidden_quote_backslash(user) {
        return Err(Msg::JumpHostUserForbiddenChars);
    }

    let host = input.host.trim();
    if host.is_empty() {
        return Err(Msg::JumpHostHostRequired);
    }
    if host.chars().any(char::is_whitespace) {
        return Err(Msg::JumpHostHostNoSpaces);
    }
    if host.contains('@') {
        return Err(Msg::JumpHostHostNoAtSign);
    }
    if host.contains('[') || host.contains(']') {
        return Err(Msg::JumpHostHostNoBrackets);
    }
    if contains_forbidden_quote_backslash(host) {
        return Err(Msg::JumpHostHostForbiddenChars);
    }

    if input.port == 0 {
        return Err(Msg::JumpHostPortInvalid);
    }

    if let Some(identity) = &input.identity_file {
        if contains_forbidden_quote_backslash(identity.trim()) {
            return Err(Msg::JumpHostIdentityForbiddenChars);
        }
    }

    if let Some(note) = &input.note {
        if note.trim().chars().count() > MAX_JUMP_HOST_NOTE_CHARS {
            return Err(Msg::JumpHostNoteTooLong {
                max: MAX_JUMP_HOST_NOTE_CHARS,
            });
        }
    }

    Ok(())
}

/// Generate a unique alias for automatic migration/import. `base` is usually
/// `user@host`. Truncates to 32 code points and appends `-2`, `-3`, ... on a
/// case-insensitive conflict, trimming the base so the suffix fits. Entries
/// with `self_id` are excluded from the comparison.
pub fn unique_alias(base: &str, existing: &[JumpHost], self_id: Option<&str>) -> String {
    let base = base.trim();
    let base = if base.is_empty() { "jump" } else { base };
    let truncated: String = base.chars().take(MAX_JUMP_HOST_ALIAS_CHARS).collect();
    let taken = |candidate: &str| {
        let lower = candidate.to_lowercase();
        existing
            .iter()
            .any(|h| Some(h.id.as_str()) != self_id && h.alias.to_lowercase() == lower)
    };
    if !taken(&truncated) {
        return truncated;
    }
    for n in 2usize.. {
        let suffix = format!("-{n}");
        let suffix_len = suffix.chars().count();
        let keep = MAX_JUMP_HOST_ALIAS_CHARS.saturating_sub(suffix_len);
        let head: String = truncated.chars().take(keep).collect();
        let candidate = format!("{head}{suffix}");
        if !taken(&candidate) {
            return candidate;
        }
    }
    unreachable!("the suffix loop always finds a free alias")
}

/// Number of tunnels that reference `host_id` without being explicit manual
/// entries. Computed on demand; never persisted.
pub fn jump_host_reference_count(tunnels: &[TunnelConfig], host_id: &str) -> usize {
    tunnels
        .iter()
        .filter(|t| {
            !t.jump_host_manual && t.jump_host_id.as_deref() == Some(host_id)
        })
        .count()
}

/// Materialize a jump host snapshot into one tunnel. The connection layer
/// keeps reading only `TunnelConfig`, so `user/host/port`, `hops[0]` and the
/// inherited identity file must be copied here.
pub fn apply_jump_host_snapshot(cfg: &mut TunnelConfig, host: &JumpHost) {
    cfg.ensure_hops();
    cfg.jump_user = host.user.clone();
    cfg.jump_host = host.host.clone();
    cfg.jump_port = host.port;
    let hop = Hop {
        user: host.user.clone(),
        host: host.host.clone(),
        port: host.port,
    };
    if let Some(first) = cfg.hops.first_mut() {
        *first = hop;
    } else {
        cfg.hops.push(hop);
    }
    if !cfg.identity_override {
        cfg.identity_file = host.identity_file.clone();
    }
    cfg.jump_host_id = Some(host.id.clone());
    cfg.jump_host_manual = false;
}

/// Update every tunnel that references `host`, returning the affected count.
/// Does not touch running handles: new parameters apply on the next
/// start/reconnect only.
pub fn sync_tunnels_for_jump_host(
    tunnels: &mut [TunnelConfig],
    host: &JumpHost,
) -> usize {
    let mut affected = 0;
    for cfg in tunnels.iter_mut() {
        if !cfg.jump_host_manual && cfg.jump_host_id.as_deref() == Some(host.id.as_str()) {
            apply_jump_host_snapshot(cfg, host);
            affected += 1;
        }
    }
    affected
}

/// Adopt one inline tunnel into the host library (B7.1), mutating both sides.
/// Returns whether anything changed. Used by startup reconciliation and by
/// v1 import planning.
pub fn adopt_inline_jump_host(tunnels: &mut [TunnelConfig], hosts: &mut Vec<JumpHost>) -> bool {
    let mut changed = false;
    for cfg in tunnels.iter_mut() {
        // Step 1: explicit manual wins; clear a corrupt stale id.
        if cfg.jump_host_manual {
            if cfg.jump_host_id.is_some() {
                cfg.jump_host_id = None;
                changed = true;
            }
            continue;
        }
        // Step 2: linked tunnels are kept, or cleared when dangling.
        if let Some(id) = cfg.jump_host_id.clone() {
            if hosts.iter().any(|h| h.id == id) {
                continue;
            }
            cfg.jump_host_id = None;
            cfg.jump_host_manual = true;
            changed = true;
            continue;
        }
        // Step 3: candidate for adoption.
        let Some(first) = cfg.first_hop() else {
            continue;
        };
        let matched = hosts.iter().position(|h| {
            h.user == first.user && h.host == first.host && h.port == first.port
        });
        match matched {
            Some(host_idx) => {
                let tunnel_identity = cfg.identity_file.clone();
                let host_identity = hosts[host_idx].identity_file.clone();
                let (final_identity, override_flag) = match (tunnel_identity, host_identity) {
                    (Some(t), Some(h)) if t == h => (Some(t), false),
                    (Some(t), Some(_)) => (Some(t), true),
                    (Some(t), None) => {
                        // The tunnel's own key becomes the host default.
                        hosts[host_idx].identity_file = Some(t.clone());
                        (Some(t), false)
                    }
                    (None, Some(h)) => (Some(h), false),
                    (None, None) => (None, false),
                };
                cfg.jump_host_id = Some(hosts[host_idx].id.clone());
                cfg.jump_host_manual = false;
                cfg.identity_override = override_flag;
                cfg.identity_file = final_identity;
                changed = true;
            }
            None => {
                let base = if first.user.is_empty() {
                    first.host.clone()
                } else {
                    format!("{}@{}", first.user, first.host)
                };
                let host = JumpHost {
                    id: Uuid::new_v4().to_string(),
                    alias: unique_alias(&base, hosts, None),
                    user: first.user.clone(),
                    host: first.host.clone(),
                    port: first.port,
                    identity_file: cfg.identity_file.clone(),
                    note: None,
                };
                let host_id = host.id.clone();
                hosts.push(host);
                cfg.jump_host_id = Some(host_id);
                cfg.jump_host_manual = false;
                cfg.identity_override = false;
                changed = true;
            }
        }
    }
    changed
}

/// Startup reconciliation: clear dangling links (sticking them as manual) and
/// adopt inline tunnels. Idempotent: a second call returns false.
pub fn reconcile_jump_hosts(
    tunnels: &mut [TunnelConfig],
    hosts: &mut Vec<JumpHost>,
) -> bool {
    adopt_inline_jump_host(tunnels, hosts)
}

impl TunnelConfig {
    /// Reconcile `hops` with the legacy mirror. Returns whether anything
    /// changed (so callers can decide to persist):
    /// - empty hops + a legacy jump host → synthesize a single hop;
    /// - non-empty hops → rewrite the legacy fields to mirror the first hop
    ///   (repairs drift from older versions or hand-edited files).
    ///
    /// Idempotent: a second call on an already-consistent config returns false.
    pub fn ensure_hops(&mut self) -> bool {
        if self.hops.is_empty() {
            if self.jump_host.is_empty() {
                return false;
            }
            self.hops.push(Hop {
                user: self.jump_user.clone(),
                host: self.jump_host.clone(),
                port: self.jump_port,
            });
            return true;
        }

        let first = &self.hops[0];
        if first.user == self.jump_user
            && first.host == self.jump_host
            && first.port == self.jump_port
        {
            return false;
        }
        self.jump_user = first.user.clone();
        self.jump_host = first.host.clone();
        self.jump_port = first.port;
        true
    }

    /// First hop, falling back to the legacy mirror when `hops` is absent.
    /// None only when neither source names a host.
    pub fn first_hop(&self) -> Option<Hop> {
        if let Some(first) = self.hops.first() {
            return Some(first.clone());
        }
        if self.jump_host.is_empty() {
            None
        } else {
            Some(Hop {
                user: self.jump_user.clone(),
                host: self.jump_host.clone(),
                port: self.jump_port,
            })
        }
    }

    /// The full jump chain (hops + final destination). Falls back to a
    /// synthesized single hop for configs without `hops`. Empty when there is
    /// nothing to connect to (callers treat that as a fatal config error).
    pub fn resolved_hops(&self) -> Vec<Hop> {
        if !self.hops.is_empty() {
            self.hops.clone()
        } else {
            self.first_hop().into_iter().collect()
        }
    }
}

/// Kind of a forwarding rule. `Local` = classic `ssh -L` (fixed target through
/// the jump host); `Dynamic` = `ssh -D` (local SOCKS5 proxy whose target is
/// decided per-connection at SOCKS handshake time); `Remote` = `ssh -R`
/// (server-side listener that tunnels connections back to a local target).
///
/// `Unknown` carries a kind tag written by a newer version of the app. It is
/// round-tripped verbatim so upgrade/downgrade cycles never lose data — a
/// forward rule we cannot understand is skipped at runtime, not dropped from
/// the config file.
///
/// Serialization is hand-written on purpose: deriving the external tag would
/// make an unrecognized tag fail the whole config parse (L8).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum ForwardKind {
    #[default]
    Local,
    Dynamic,
    Remote,
    Unknown(String),
}

impl Serialize for ForwardKind {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let tag = match self {
            ForwardKind::Local => "local",
            ForwardKind::Dynamic => "dynamic",
            ForwardKind::Remote => "remote",
            ForwardKind::Unknown(raw) => raw.as_str(),
        };
        serializer.serialize_str(tag)
    }
}

impl<'de> Deserialize<'de> for ForwardKind {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Ok(match raw.as_str() {
            "local" => ForwardKind::Local,
            "dynamic" => ForwardKind::Dynamic,
            "remote" => ForwardKind::Remote,
            _ => ForwardKind::Unknown(raw),
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ForwardSpec {
    pub local_port: u16,
    pub remote_host: String,
    pub remote_port: u16,
    /// Rule kind. Absent in JSON written by older versions → Local.
    #[serde(default)]
    pub kind: ForwardKind,
    /// Remote-only: address the server should bind its listener to. `None`
    /// means the default, "localhost" (loopback on the server side).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_bind: Option<String>,
}

impl ForwardSpec {
    /// The port this rule listens on. Local and Dynamic listen locally;
    /// Remote listens on the server side (same field, other side of the wire).
    pub fn listen_port(&self) -> u16 {
        self.local_port
    }

    /// Fixed target (host, port). Local: reached through the jump host.
    /// Remote: the local service the server-side listener tunnels back to.
    /// None for Dynamic (target chosen per SOCKS connection) and Unknown.
    // Still no production caller after v1.5: the -R dispatcher routes by
    // RemoteRoute, and hop handling never needs this helper. Only tests call
    // it (pinning the Local/Remote/Dynamic/Unknown semantics), so the allow
    // stays.
    #[allow(dead_code)]
    pub fn target(&self) -> Option<(&str, u16)> {
        match &self.kind {
            ForwardKind::Local | ForwardKind::Remote => {
                Some((self.remote_host.as_str(), self.remote_port))
            }
            ForwardKind::Dynamic | ForwardKind::Unknown(_) => None,
        }
    }

    /// Whether this rule creates a listener on the local machine. Remote and
    /// Unknown rules have no local port to probe or kill.
    pub fn has_local_listener(&self) -> bool {
        matches!(&self.kind, ForwardKind::Local | ForwardKind::Dynamic)
    }

    /// Whether this version knows how to run the rule. Unknown kinds (from a
    /// newer app version) are preserved in configs but skipped at runtime.
    pub fn is_supported(&self) -> bool {
        !matches!(&self.kind, ForwardKind::Unknown(_))
    }

    /// Build a Dynamic rule. `remote_host`/`remote_port` are placeholders
    /// (""/0) carrying no meaning for Dynamic forwards.
    pub fn dynamic(local_port: u16) -> Self {
        Self {
            local_port,
            remote_host: String::new(),
            remote_port: 0,
            kind: ForwardKind::Dynamic,
            remote_bind: None,
        }
    }

    /// Build a Remote rule (`ssh -R`): the server listens on `listen_port`
    /// (0 = let the server pick) and tunnels connections back to the local
    /// `target_host:target_port`. `bind` is the server-side bind address;
    /// None means "localhost".
    pub fn remote(
        listen_port: u16,
        target_host: impl Into<String>,
        target_port: u16,
        bind: Option<String>,
    ) -> Self {
        Self {
            local_port: listen_port,
            remote_host: target_host.into(),
            remote_port: target_port,
            kind: ForwardKind::Remote,
            remote_bind: bind,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", content = "message")]
pub enum TunnelState {
    Disconnected,
    Connecting,
    Connected,
    Reconnecting,
    Failed(Msg),
    PasswordRequired,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TunnelInfo {
    pub config: TunnelConfig,
    pub state: TunnelState,
}

/// Structured user-facing message: a stable code plus interpolation params.
/// The backend never renders user-visible text; the frontend locales file
/// translates `code` (key: `msg.<camelCase variant>`) and interpolates
/// `params`. Logs keep using Debug output (English).
/// MUST stay field-identical with `Msg` in src/types.ts (see CLAUDE.md C1).
///
/// Serialization is adjacently tagged (same style as `TunnelState`):
/// `{"code": "bindFailed", "params": {"addr": "...", "detail": "..."}}`.
/// Optional (`Option`) params are omitted from `params` when `None`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(
    tag = "code",
    content = "params",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Msg {
    // ── Tunnel lifecycle / connection errors (tunnel.rs) ──
    NoSupportedForwards,
    MissingJumpConfig,
    ReconnectRequested,
    SshSessionClosed,
    SshChannelError,
    BindFailed { addr: String, detail: String },

    // ── Remote forward -R (tunnel.rs) ──
    RemoteForwardTimeout { port: u16, timeout_secs: u64 },
    RemotePortDenied { port: u16 },
    RemoteForwardFailed { port: u16, detail: String },
    RemotePortOutOfRange { port: u32 },
    RemotePortAllocated { addr: String, port: u16 },

    // ── Connection step errors (tunnel.rs; jump = entry/chain hops,
    //    target = second-layer login) ──
    JumpConnectTimeout { host: String, port: u16, timeout_secs: u64 },
    JumpConnectFailed { detail: String },
    HopChannelOpenFailed { host: String, port: u16, detail: String },
    HopConnectFailed { host: String, port: u16, detail: String },
    HopConnectTimeout { host: String, port: u16, timeout_secs: u64 },
    TargetChannelOpenFailed { host: String, port: u16, detail: String },
    TargetConnectFailed { detail: String },

    // ── Auth (tunnel.rs; classification and the two-phase flow are
    //    unchanged, only the message carrier changes) ──
    JumpKeyAuthError { detail: String },
    JumpPasswordPhaseError { detail: String },
    TargetKeyAuthError { detail: String },
    TargetPasswordPhaseError { detail: String },
    /// Single-hop auth failure carries no hop fields; the multi-hop form
    /// (hop_index/hop_total Some) is rendered from the multi template.
    HopAuthFailed {
        user: String,
        host: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        hop_index: Option<usize>,
        #[serde(skip_serializing_if = "Option::is_none")]
        hop_total: Option<usize>,
    },
    TargetAuthFailed { host: String },

    // ── Success / warning notices (tunnel.rs emit_notice) ──
    PubkeyUploaded {
        host: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        hop_index: Option<usize>,
        #[serde(skip_serializing_if = "Option::is_none")]
        hop_total: Option<usize>,
    },
    PubkeyUploadFailed {
        host: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        hop_index: Option<usize>,
        #[serde(skip_serializing_if = "Option::is_none")]
        hop_total: Option<usize>,
    },
    TargetPubkeyUploaded { host: String },
    TargetPubkeyUploadFailed { host: String },

    // ── Password prompt payloads (tunnel.rs password_payload) ──
    PromptJumpPassword { user: String, host: String },
    PromptTargetLogin { host: String },
    /// Passphrase prompt for an encrypted local private key (tunnel.rs).
    PromptKeyPassphrase { path: String },
    /// The passphrase entered did not unlock the key; the key is skipped.
    KeyPassphraseRejected { path: String },
    /// First contact with a host: its key was recorded (trust on first use).
    HostKeyRecorded { host: String, port: u16, algorithm: String, fingerprint: String },
    /// The server's host key conflicts with a recorded one; connection blocked.
    HostKeyMismatch {
        host: String,
        port: u16,
        algorithm: String,
        actual_fingerprint: String,
        expected_fingerprints: Vec<String>,
    },
    /// The server's host key is explicitly revoked in `~/.ssh/known_hosts`;
    /// connection blocked with no way to trust it from the prompt.
    HostKeyRevoked {
        host: String,
        port: u16,
        algorithm: String,
        fingerprint: String,
    },
    /// The user chose to trust the changed host key, but recording it in
    /// known_hosts failed; connection blocked with no silent retry.
    HostKeyTrustFailed { host: String, port: u16, detail: String },
    /// The app known_hosts store was corrupt and no valid backup existed, so
    /// recorded host keys were lost and hosts fall back to first-contact TOFU
    /// (the corrupt file is kept at `preserved_as`).
    HostKeyStoreCorruptPreserved { path: String, preserved_as: String },

    // ── Parser errors (parser.rs) ──
    ParseTokenizeFailed { detail: String },
    ParseFlagNeedsArg { flag: String },
    ParseInvalidPort { value: String },
    ParseNoDestination,
    ParseNoForwards,
    ParseInvalidLocalPort { value: String },
    ParseInvalidRemotePort { value: String },
    ParseInvalidLSpec { spec: String },
    ParseInvalidDSpec { spec: String },
    ParseInvalidRSpec { spec: String },
    ParseInvalidRListenPort { value: String },
    ParseREmptyTarget { spec: String },
    ParseInvalidRTargetPort { value: String },
    ParseJEmptyHop { spec: String },
    ParseJEmptyHost { hop: String },

    // ── Command layer (commands.rs) ──
    TunnelNotFound,
    NoPendingPassword,
    NoPendingPassphrase,
    NoPendingHostKey,
    ImportKeychainFailed { name: String, detail: String },
    ImportHopKeychainFailed {
        name: String,
        hop_index: usize,
        hop_total: usize,
        detail: String,
    },
    ImportTargetUserKeychainFailed { name: String, detail: String },
    /// Fallback wrapper for low-level IO/serialization errors at the command
    /// boundary; the frontend also maps non-JSON errors onto this code.
    CommandFailed { detail: String },

    // ── Jump host library (model.rs / commands.rs / lib.rs) ──
    JumpHostAliasRequired,
    JumpHostAliasTooLong { max: usize },
    JumpHostAliasDuplicate { alias: String },
    JumpHostUserRequired,
    JumpHostUserNoSpaces,
    JumpHostUserForbiddenChars,
    JumpHostHostRequired,
    JumpHostHostNoSpaces,
    JumpHostHostNoAtSign,
    JumpHostHostNoBrackets,
    JumpHostHostForbiddenChars,
    JumpHostPortInvalid,
    JumpHostIdentityForbiddenChars,
    JumpHostNoteTooLong { max: usize },
    JumpHostNotFound,
    JumpHostInUse { count: usize },
    JumpHostSyncFailed { detail: String },
    JumpHostMigrationFailed { detail: String },
    JumpHostIdentityMissing { path: String },

    // ── Jump-host test & authorized-keys panel (tunnel.rs / manager.rs / commands.rs) ──
    /// B6.1 (D3): a connection test is already running for this host — refuse,
    /// never auto-cancel the previous one.
    JumpTestAlreadyRunning { alias: String },
    /// Panel session lookup raced a close/restart; the frontend can retry (B9.6).
    JumpPanelNotOpen,
    /// Reading the remote authorized_keys failed (B9.6).
    AuthorizedKeysReadFailed { detail: String },
    /// Writing the remote authorized_keys failed; the original file is intact (B9.4/H3).
    AuthorizedKeysWriteFailed { detail: String },
    /// Replace picked a .pub with no paired private key — the login retry can
    /// never succeed, so nothing was written and the old key stays (D8/JD1).
    JumpReplaceNoPrivateKey { name: String },
    /// The appended new key failed its login verification; the old key is
    /// untouched and the new key stays on the remote (B10.1).
    JumpReplaceLoginFailed { detail: String },
    /// The new private key could not be unlocked, so the login retry never
    /// ran; old key untouched and the new key stays on the remote.
    JumpReplaceKeyUnlockFailed { path: String },
    /// The server rejected the appended new key on its login verification;
    /// old key untouched and the new key stays on the remote.
    JumpReplaceKeyRejected,

    // ── Startup migration warnings (store.rs, pulled via get_startup_warning) ──
    MigrationFailed { legacy_dir: String, detail: String },
    MigrationPartialFailed {
        legacy_dir: String,
        new_dir: String,
        /// Joined by the frontend with the language-specific list separator.
        failures: Vec<String>,
    },

    // ── Config corruption protection (store.rs load path) ──
    /// Main config file was corrupt; restored from `<name>.bak`.
    ConfigCorruptRecovered { path: String },
    /// Main config file is corrupt and no valid backup exists; the raw bytes
    /// were moved aside to `preserved_as` and the app starts with an empty list.
    ConfigCorruptPreserved { path: String, preserved_as: String },
    /// Some entries in a parseable config file were invalid and skipped; the
    /// original file survives in the backup on the next save.
    ConfigEntriesSkipped { count: u32 },

    // ── Import / export (transfer.rs) ──
    ExportSerializeFailed { detail: String },
    ExportWriteFailed { path: String, detail: String },
    ImportReadFailed { path: String, detail: String },
    ImportInvalidJson { detail: String },
    ImportUnknownFormat { format: String, expected: String },
    ImportUnsupportedVersion { version: u32, max_version: u32 },
    ImportEmptyId,
    ImportEmptyName,

    // ── UI support commands (rebuild_tray / set_window_title failure paths) ──
    TrayMissing,
    TrayUpdateFailed { detail: String },
    MainWindowMissing,
    /// Lightweight-mode transitions (hide / show / app-bar icon) failed.
    LightweightFailed { detail: String },
    /// Toggling launch-at-login failed (autostart registration write).
    AutostartFailed { detail: String },
    SetTitleFailed { detail: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PublicKeyInfo {
    /// Absolute path to the .pub file
    pub path: String,
    /// File name only (e.g. "id_ed25519.pub")
    pub name: String,
    /// Full public key text (type base64 comment)
    pub content: String,
    /// Whether the paired private key exists next to it
    pub has_private: bool,
}

/// One candidate private key file found under ~/.ssh.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrivateKeyInfo {
    /// Absolute path to the private key file
    pub path: String,
    /// File name only (e.g. "id_ed25519")
    pub name: String,
}

/// Private key candidates plus the directory they were found in.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrivateKeyList {
    /// Absolute ~/.ssh path; used as the file picker's default directory.
    pub ssh_dir: String,
    pub keys: Vec<PrivateKeyInfo>,
}

#[derive(Debug)]
pub struct PasswordResponse {
    pub password: String,
    pub save: bool,
    /// Username entered by the user (second-layer target host login).
    /// None for the jump host (username comes from config).
    pub username: Option<String>,
    /// Path to the local .pub file to upload after auth. None = don't upload.
    pub pubkey_path: Option<String>,
}

/// User's answer to a private-key passphrase prompt (tunnel.rs).
#[derive(Debug)]
pub struct PassphraseResponse {
    pub passphrase: String,
    /// Remember the passphrase in the system keychain.
    pub save: bool,
}

// ─── Jump-host test & authorized-keys panel (D10–D12) ────────────────────────

/// What a jump-host connection test is for: `verify` disconnects right after a
/// successful auth (B1.3); `panel` keeps the authenticated session alive in
/// `TunnelManager::panel_session` for the authorized-keys panel (D12).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum JumpTestMode {
    Verify,
    Panel,
}

/// One line of a remote authorized_keys file, kept verbatim. Unparseable lines
/// carry empty `key_type`/`blob_b64`, `parse_ok: false`, and can never be
/// deleted (H1 — the filter keeps them unconditionally).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthorizedKeyEntry {
    /// The raw line, byte-for-byte (newline stripped; `\r` kept).
    pub line: String,
    pub key_type: String,
    pub blob_b64: String,
    /// May be empty; kept only for display.
    pub comment: String,
    pub parse_ok: bool,
}

/// Result of a bulk delete: counts for the frontend's before/after feedback (B9.4).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthorizedKeysDeleteResult {
    pub removed: usize,
    pub before: usize,
    pub after: usize,
}

/// Result of uploading one local .pub to the remote (B9.5). `added: false`
/// means the key's blob was already present — nothing was written.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthorizedKeyUploadResult {
    pub added: bool,
}

/// Result of "upload & replace" (B10). `replaced` is true only when the old
/// key's line was removed after the new key passed a real login attempt.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthorizedKeyReplaceResult {
    pub replaced: bool,
    /// True when the new key is (or was left) on the remote.
    pub new_key_added: bool,
    /// Structured warning for the failure variants (D8/B10.1).
    pub warning: Option<Msg>,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Legacy JSON without a `kind` field must read back as Local — existing
    /// tunnels keep behaving exactly as before the upgrade.
    #[test]
    fn legacy_json_without_kind_reads_local() {
        let json = r#"{"local_port":10008,"remote_host":"db.internal","remote_port":3306}"#;
        let f: ForwardSpec = serde_json::from_str(json).unwrap();
        assert_eq!(f.kind, ForwardKind::Local);
        assert_eq!(f.listen_port(), 10008);
        assert_eq!(f.target(), Some(("db.internal", 3306)));
    }

    #[test]
    fn dynamic_constructor_sets_placeholders() {
        let f = ForwardSpec::dynamic(1080);
        assert_eq!(f.kind, ForwardKind::Dynamic);
        assert_eq!(f.local_port, 1080);
        assert_eq!(f.remote_host, "");
        assert_eq!(f.remote_port, 0);
        // Dynamic has no fixed target; it still listens on its own port.
        assert_eq!(f.target(), None);
        assert_eq!(f.listen_port(), 1080);
    }

    #[test]
    fn kind_serializes_lowercase_and_roundtrips() {
        let f = ForwardSpec::dynamic(1080);
        let json = serde_json::to_string(&f).unwrap();
        assert!(json.contains(r#""kind":"dynamic""#), "json was: {}", json);
        let back: ForwardSpec = serde_json::from_str(&json).unwrap();
        assert_eq!(back.kind, ForwardKind::Dynamic);
    }

    fn spec(kind: ForwardKind) -> ForwardSpec {
        ForwardSpec {
            local_port: 1,
            remote_host: "host".into(),
            remote_port: 2,
            kind,
            remote_bind: None,
        }
    }

    #[test]
    fn remote_constructor_and_serde_roundtrip() {
        let f = ForwardSpec::remote(8080, "127.0.0.1", 3000, Some("0.0.0.0".into()));
        assert_eq!(f.kind, ForwardKind::Remote);
        assert_eq!(f.listen_port(), 8080);
        assert_eq!(f.target(), Some(("127.0.0.1", 3000)));
        assert!(!f.has_local_listener());
        assert!(f.is_supported());

        let json = serde_json::to_string(&f).unwrap();
        assert!(json.contains(r#""kind":"remote""#), "json was: {}", json);
        assert!(json.contains(r#""remote_bind":"0.0.0.0""#), "json was: {}", json);
        let back: ForwardSpec = serde_json::from_str(&json).unwrap();
        assert_eq!(back.kind, ForwardKind::Remote);
        assert_eq!(back.remote_bind.as_deref(), Some("0.0.0.0"));
        assert_eq!(back.target(), Some(("127.0.0.1", 3000)));
    }

    /// A kind written by a newer app version must parse and round-trip
    /// verbatim — never fail the whole config (L8).
    #[test]
    fn unknown_kind_is_preserved_verbatim() {
        let json =
            r#"{"local_port":1,"remote_host":"h","remote_port":2,"kind":"socks-udp"}"#;
        let f: ForwardSpec = serde_json::from_str(json).unwrap();
        assert_eq!(f.kind, ForwardKind::Unknown("socks-udp".into()));
        assert!(!f.is_supported());
        assert!(!f.has_local_listener());
        assert_eq!(f.target(), None);

        let out = serde_json::to_string(&f).unwrap();
        assert!(out.contains(r#""kind":"socks-udp""#), "json was: {}", out);
    }

    #[test]
    fn has_local_listener_matrix() {
        assert!(spec(ForwardKind::Local).has_local_listener());
        assert!(spec(ForwardKind::Dynamic).has_local_listener());
        assert!(!spec(ForwardKind::Remote).has_local_listener());
        assert!(!spec(ForwardKind::Unknown("x".into())).has_local_listener());
    }

    #[test]
    fn is_supported_matrix() {
        assert!(spec(ForwardKind::Local).is_supported());
        assert!(spec(ForwardKind::Dynamic).is_supported());
        assert!(spec(ForwardKind::Remote).is_supported());
        assert!(!spec(ForwardKind::Unknown("x".into())).is_supported());
    }

    #[test]
    fn target_matrix() {
        assert_eq!(spec(ForwardKind::Local).target(), Some(("host", 2)));
        assert_eq!(spec(ForwardKind::Remote).target(), Some(("host", 2)));
        assert_eq!(spec(ForwardKind::Dynamic).target(), None);
        assert_eq!(spec(ForwardKind::Unknown("x".into())).target(), None);
    }

    #[test]
    fn remote_bind_omitted_when_none() {
        let f = ForwardSpec::remote(8080, "localhost", 3000, None);
        let json = serde_json::to_string(&f).unwrap();
        assert!(!json.contains("remote_bind"), "json was: {}", json);
        let back: ForwardSpec = serde_json::from_str(&json).unwrap();
        assert_eq!(back.remote_bind, None);
    }

    // ─── hops / legacy mirror (C5) ───────────────────────────────────────────

    fn tunnel_config() -> TunnelConfig {
        TunnelConfig {
            id: "id".into(),
            name: "t".into(),
            raw_command: "ssh -L 1:h:2 jump".into(),
            jump_user: "legacy-user".into(),
            jump_host: "legacy-host".into(),
            jump_port: 2222,
            hops: Vec::new(),
            forwards: vec![spec(ForwardKind::Local)],
            bind_all: false,
            identity_file: None,
            auto_reconnect: true,
            group: None,
            environment: None,
            labels: Vec::new(),
            jump_host_id: None,
            jump_host_manual: false,
            identity_override: false,
        }
    }

    #[test]
    fn legacy_config_without_hops_gets_single_hop() {
        let json = r#"{"id":"a","name":"n","raw_command":"ssh","jump_user":"u",
            "jump_host":"h","jump_port":2200,"forwards":[],"bind_all":false,
            "identity_file":null,"auto_reconnect":true}"#;
        let mut cfg: TunnelConfig = serde_json::from_str(json).unwrap();
        assert!(cfg.hops.is_empty());

        // Runtime resolution already works before migration runs.
        assert_eq!(
            cfg.resolved_hops(),
            vec![Hop { user: "u".into(), host: "h".into(), port: 2200 }]
        );

        assert!(cfg.ensure_hops());
        assert_eq!(cfg.hops.len(), 1);
        assert_eq!(cfg.hops[0].host, "h");
    }

    #[test]
    fn ensure_hops_syncs_legacy_mirror_from_first_hop() {
        let mut cfg = tunnel_config();
        cfg.hops = vec![
            Hop { user: "new-u".into(), host: "new-h".into(), port: 22 },
            Hop { user: "final".into(), host: "final-h".into(), port: 22 },
        ];
        assert!(cfg.ensure_hops());
        assert_eq!(cfg.jump_user, "new-u");
        assert_eq!(cfg.jump_host, "new-h");
        assert_eq!(cfg.jump_port, 22);
    }

    #[test]
    fn ensure_hops_is_idempotent() {
        let mut cfg = tunnel_config();
        assert!(cfg.ensure_hops());
        assert!(!cfg.ensure_hops());
    }

    #[test]
    fn serialization_double_writes_hops_and_first_hop() {
        let mut cfg = tunnel_config();
        cfg.hops = vec![
            Hop { user: "u1".into(), host: "h1".into(), port: 2222 },
            Hop { user: "u2".into(), host: "h2".into(), port: 22 },
        ];
        cfg.ensure_hops();

        let json = serde_json::to_string(&cfg).unwrap();
        assert!(
            json.contains(r#""hops":[{"user":"u1","host":"h1","port":2222}"#),
            "json was: {}",
            json
        );
        assert!(json.contains(r#""jump_host":"h1""#), "json was: {}", json);
    }

    #[test]
    fn first_hop_falls_back_to_legacy_fields() {
        let cfg = tunnel_config();
        assert_eq!(
            cfg.first_hop(),
            Some(Hop { user: "legacy-user".into(), host: "legacy-host".into(), port: 2222 })
        );
    }

    #[test]
    fn resolved_hops_empty_when_nothing_to_synthesize() {
        let mut cfg = tunnel_config();
        cfg.jump_user = String::new();
        cfg.jump_host = String::new();
        cfg.jump_port = 22;
        assert_eq!(cfg.first_hop(), None);
        assert!(cfg.resolved_hops().is_empty());
        assert!(!cfg.ensure_hops());
    }

    // ─── labels (R5.1/R5.2) ─────────────────────────────────────────────────

    #[test]
    fn legacy_json_without_labels_reads_empty() {
        let json = r#"{"id":"a","name":"n","raw_command":"ssh","jump_user":"u",
            "jump_host":"h","jump_port":22,"forwards":[],"bind_all":false,
            "identity_file":null,"auto_reconnect":true}"#;
        let cfg: TunnelConfig = serde_json::from_str(json).unwrap();
        assert!(cfg.labels.is_empty());
    }

    fn labels(raw: &[&str]) -> Vec<String> {
        raw.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn normalize_labels_trims_and_drops_empty() {
        assert_eq!(
            normalize_labels(&labels(&["  dev ", "", "   ", "prod"])),
            labels(&["dev", "prod"])
        );
    }

    #[test]
    fn normalize_labels_truncates_to_24_chars() {
        let long = "中".repeat(30);
        let out = normalize_labels(&[long]);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].chars().count(), MAX_LABEL_CHARS);
        assert_eq!(out[0], "中".repeat(24));
    }

    #[test]
    fn normalize_labels_dedupes_case_insensitive_keep_first() {
        assert_eq!(
            normalize_labels(&labels(&["Dev", "dev", "DEV", "Prod"])),
            labels(&["Dev", "Prod"])
        );
    }

    #[test]
    fn normalize_labels_caps_at_8() {
        let raw: Vec<String> = (0..12).map(|i| format!("l{i}")).collect();
        let out = normalize_labels(&raw);
        assert_eq!(out.len(), MAX_LABELS);
        assert_eq!(out[0], "l0");
        assert_eq!(out[7], "l7");
    }

    #[test]
    fn normalize_labels_preserves_order_and_is_idempotent() {
        let first = normalize_labels(&labels(&["b", "a", "c", "a"]));
        assert_eq!(first, labels(&["b", "a", "c"]));
        assert_eq!(normalize_labels(&first), first);
    }

    #[test]
    fn normalize_labels_dedupes_after_truncation() {
        // Two labels identical in their first 24 chars collapse into one.
        let a = format!("{}x", "a".repeat(24));
        let b = format!("{}y", "a".repeat(24));
        assert_eq!(normalize_labels(&[a, b]), vec!["a".repeat(24)]);
    }

    // ─── Msg serde shape (adjacently tagged, camelCase) ──────────────────────

    #[test]
    fn msg_unit_variant_serializes_as_code_only() {
        let json = serde_json::to_string(&Msg::NoSupportedForwards).unwrap();
        assert_eq!(json, r#"{"code":"noSupportedForwards"}"#);
        let back: Msg = serde_json::from_str(&json).unwrap();
        assert_eq!(back, Msg::NoSupportedForwards);
    }

    #[test]
    fn msg_parametrized_variant_carries_camel_case_params() {
        let msg = Msg::BindFailed {
            addr: "127.0.0.1:8080".into(),
            detail: "boom".into(),
        };
        let json = serde_json::to_string(&msg).unwrap();
        assert_eq!(
            json,
            r#"{"code":"bindFailed","params":{"addr":"127.0.0.1:8080","detail":"boom"}}"#
        );
        let back: Msg = serde_json::from_str(&json).unwrap();
        assert_eq!(back, msg);
    }

    /// None-valued Option params must be omitted from `params` entirely, so
    /// the single-hop JSON shape stays byte-stable for the frontend.
    #[test]
    fn msg_optional_params_omitted_when_none() {
        let single = Msg::HopAuthFailed {
            user: "u".into(),
            host: "h".into(),
            hop_index: None,
            hop_total: None,
        };
        let json = serde_json::to_string(&single).unwrap();
        assert_eq!(
            json,
            r#"{"code":"hopAuthFailed","params":{"user":"u","host":"h"}}"#
        );

        let multi = Msg::HopAuthFailed {
            user: "u2".into(),
            host: "h2".into(),
            hop_index: Some(2),
            hop_total: Some(3),
        };
        let json = serde_json::to_string(&multi).unwrap();
        assert_eq!(
            json,
            r#"{"code":"hopAuthFailed","params":{"user":"u2","host":"h2","hopIndex":2,"hopTotal":3}}"#
        );
        let back: Msg = serde_json::from_str(&json).unwrap();
        assert_eq!(back, multi);
    }

    // ─── jump host library ──────────────────────────────────────────────────

    fn jh(
        id: &str,
        alias: &str,
        user: &str,
        host: &str,
        port: u16,
        identity_file: Option<&str>,
    ) -> JumpHost {
        JumpHost {
            id: id.into(),
            alias: alias.into(),
            user: user.into(),
            host: host.into(),
            port,
            identity_file: identity_file.map(str::to_string),
            note: None,
        }
    }

    fn jh_input(alias: &str, user: &str, host: &str, port: u16) -> JumpHostInput {
        JumpHostInput {
            alias: alias.into(),
            user: user.into(),
            host: host.into(),
            port,
            identity_file: None,
            note: None,
        }
    }

    fn linked(
        id: &str,
        host_id: &str,
        user: &str,
        host: &str,
        port: u16,
    ) -> TunnelConfig {
        let mut cfg = tunnel_config();
        cfg.id = id.into();
        cfg.jump_user = user.into();
        cfg.jump_host = host.into();
        cfg.jump_port = port;
        cfg.hops = vec![Hop {
            user: user.into(),
            host: host.into(),
            port,
        }];
        cfg.jump_host_id = Some(host_id.into());
        cfg
    }

    #[test]
    fn jumphost_serde_roundtrip_and_optional_fields_omitted() {
        let host = jh("id-1", "Ops", "liu", "jump.example", 2222, None);
        let json = serde_json::to_string(&host).unwrap();
        assert!(!json.contains("identity_file"), "json was: {json}");
        assert!(!json.contains("note"), "json was: {json}");
        let back: JumpHost = serde_json::from_str(&json).unwrap();
        assert_eq!(back, host);

        let json = r#"{"id":"i","alias":"a","user":"u","host":"h","port":22,"identity_file":null,"note":null}"#;
        let parsed: JumpHost = serde_json::from_str(json).unwrap();
        assert_eq!(parsed.identity_file, None);
        assert_eq!(parsed.note, None);
    }

    #[test]
    fn jumphost_input_defaults_port_to_22() {
        let input: JumpHostInput =
            serde_json::from_str(r#"{"alias":"a","user":"u","host":"h"}"#).unwrap();
        assert_eq!(input.port, 22);
        assert!(input.identity_file.is_none());
        assert!(input.note.is_none());
    }

    #[test]
    fn validate_alias_required_too_long_duplicate() {
        let existing = vec![jh("1", "Ops", "u", "h", 22, None)];
        assert_eq!(
            validate_jump_host(&jh_input("   ", "u", "h", 22), &existing, None),
            Err(Msg::JumpHostAliasRequired)
        );
        let too_long = "a".repeat(MAX_JUMP_HOST_ALIAS_CHARS + 1);
        assert_eq!(
            validate_jump_host(&jh_input(&too_long, "u", "h", 22), &existing, None),
            Err(Msg::JumpHostAliasTooLong {
                max: MAX_JUMP_HOST_ALIAS_CHARS
            })
        );
        assert_eq!(
            validate_jump_host(&jh_input("Ops", "u", "h", 22), &existing, None),
            Err(Msg::JumpHostAliasDuplicate {
                alias: "Ops".into()
            })
        );
        assert!(validate_jump_host(
            &jh_input(&"a".repeat(MAX_JUMP_HOST_ALIAS_CHARS), "u", "h", 22),
            &existing,
            None
        )
        .is_ok());
    }

    #[test]
    fn validate_alias_duplicate_case_insensitive() {
        let existing = vec![jh("1", "Ops", "u", "h", 22, None)];
        assert_eq!(
            validate_jump_host(&jh_input("oPs", "u", "h", 22), &existing, None),
            Err(Msg::JumpHostAliasDuplicate {
                alias: "oPs".into()
            })
        );
    }

    #[test]
    fn validate_alias_update_excludes_self() {
        let existing = vec![
            jh("1", "Ops", "u", "h", 22, None),
            jh("2", "Dev", "u", "h", 22, None),
        ];
        assert!(validate_jump_host(&jh_input("Ops", "u", "h", 22), &existing, Some("1"))
            .is_ok());
        assert!(validate_jump_host(&jh_input("Dev", "u", "h", 22), &existing, Some("1"))
            .is_err());
    }

    #[test]
    fn validate_user_rules() {
        let none: Vec<JumpHost> = Vec::new();
        assert_eq!(
            validate_jump_host(&jh_input("a", " ", "h", 22), &none, None),
            Err(Msg::JumpHostUserRequired)
        );
        assert_eq!(
            validate_jump_host(&jh_input("a", "u ser", "h", 22), &none, None),
            Err(Msg::JumpHostUserNoSpaces)
        );
        assert_eq!(
            validate_jump_host(&jh_input("a", "u'ser", "h", 22), &none, None),
            Err(Msg::JumpHostUserForbiddenChars)
        );
        // Usernames may contain '@' (e.g. AD accounts).
        assert!(validate_jump_host(&jh_input("a", "liu.zy@pg.com", "h", 22), &none, None)
            .is_ok());
    }

    #[test]
    fn validate_host_rules() {
        let none: Vec<JumpHost> = Vec::new();
        assert_eq!(
            validate_jump_host(&jh_input("a", "u", " ", 22), &none, None),
            Err(Msg::JumpHostHostRequired)
        );
        assert_eq!(
            validate_jump_host(&jh_input("a", "u", "a b", 22), &none, None),
            Err(Msg::JumpHostHostNoSpaces)
        );
        assert_eq!(
            validate_jump_host(&jh_input("a", "u", "a@b", 22), &none, None),
            Err(Msg::JumpHostHostNoAtSign)
        );
        assert_eq!(
            validate_jump_host(&jh_input("a", "u", "[::1]", 22), &none, None),
            Err(Msg::JumpHostHostNoBrackets)
        );
        assert_eq!(
            validate_jump_host(&jh_input("a", "u", "a\"b", 22), &none, None),
            Err(Msg::JumpHostHostForbiddenChars)
        );
        // Bare IPv6 is allowed.
        assert!(validate_jump_host(&jh_input("a", "u", "::1", 22), &none, None).is_ok());
    }

    #[test]
    fn validate_port_rules() {
        let none: Vec<JumpHost> = Vec::new();
        assert_eq!(
            validate_jump_host(&jh_input("a", "u", "h", 0), &none, None),
            Err(Msg::JumpHostPortInvalid)
        );
        assert!(validate_jump_host(&jh_input("a", "u", "h", 1), &none, None).is_ok());
        assert!(validate_jump_host(&jh_input("a", "u", "h", 65535), &none, None).is_ok());
    }

    #[test]
    fn validate_identity_and_note_rules() {
        let none: Vec<JumpHost> = Vec::new();
        let mut input = jh_input("a", "u", "h", 22);
        input.identity_file = Some("/a\"b".into());
        assert_eq!(
            validate_jump_host(&input, &none, None),
            Err(Msg::JumpHostIdentityForbiddenChars)
        );

        let mut input = jh_input("a", "u", "h", 22);
        input.note = Some("中".repeat(MAX_JUMP_HOST_NOTE_CHARS));
        assert!(validate_jump_host(&input, &none, None).is_ok());

        let mut input = jh_input("a", "u", "h", 22);
        input.note = Some("中".repeat(MAX_JUMP_HOST_NOTE_CHARS + 1));
        assert_eq!(
            validate_jump_host(&input, &none, None),
            Err(Msg::JumpHostNoteTooLong {
                max: MAX_JUMP_HOST_NOTE_CHARS
            })
        );
    }

    #[test]
    fn unique_alias_truncates_to_32_code_points() {
        let long = "a".repeat(40);
        let alias = unique_alias(&long, &[], None);
        assert_eq!(alias.chars().count(), MAX_JUMP_HOST_ALIAS_CHARS);
        assert_eq!(alias, "a".repeat(MAX_JUMP_HOST_ALIAS_CHARS));
    }

    #[test]
    fn unique_alias_suffixes_case_insensitive() {
        let existing = vec![jh("1", "Ops", "u", "h", 22, None)];
        assert_eq!(unique_alias("ops", &existing, None), "ops-2");
        let existing = vec![
            jh("1", "Ops", "u", "h", 22, None),
            jh("2", "ops-2", "u", "h", 22, None),
        ];
        assert_eq!(unique_alias("OPS", &existing, None), "OPS-3");
        // Suffix keeps the total within 32 code points.
        let base = "b".repeat(31);
        let existing = vec![jh("1", &base, "u", "h", 22, None)];
        let alias = unique_alias(&base, &existing, None);
        assert!(alias.chars().count() <= MAX_JUMP_HOST_ALIAS_CHARS);
        assert!(alias.ends_with("-2"));
    }

    #[test]
    fn jump_host_reference_count_counts_only_linked_non_manual() {
        let mut manual = linked("t3", "h1", "u", "h", 22);
        manual.jump_host_manual = true;
        let tunnels = vec![
            linked("t1", "h1", "u", "h", 22),
            linked("t2", "h1", "u", "h", 22),
            manual,
            linked("t4", "h2", "u", "h", 22),
        ];
        assert_eq!(jump_host_reference_count(&tunnels, "h1"), 2);
        assert_eq!(jump_host_reference_count(&tunnels, "h2"), 1);
        assert_eq!(jump_host_reference_count(&tunnels, "missing"), 0);
    }

    #[test]
    fn legacy_config_without_jump_fields_reads_defaults() {
        let json = r#"{"id":"a","name":"n","raw_command":"ssh","jump_user":"u",
            "jump_host":"h","jump_port":22,"forwards":[],"bind_all":false,
            "identity_file":null,"auto_reconnect":true}"#;
        let cfg: TunnelConfig = serde_json::from_str(json).unwrap();
        assert_eq!(cfg.jump_host_id, None);
        assert!(!cfg.jump_host_manual);
        assert!(!cfg.identity_override);
    }

    #[test]
    fn apply_snapshot_writes_fields_hops_and_inherited_identity() {
        let host = jh("h1", "Ops", "ops", "jump.example", 2222, Some("/keys/id"));
        let mut cfg = tunnel_config();
        cfg.identity_file = None;
        apply_jump_host_snapshot(&mut cfg, &host);
        assert_eq!(cfg.jump_user, "ops");
        assert_eq!(cfg.jump_host, "jump.example");
        assert_eq!(cfg.jump_port, 2222);
        assert_eq!(
            cfg.hops[0],
            Hop {
                user: "ops".into(),
                host: "jump.example".into(),
                port: 2222
            }
        );
        assert_eq!(cfg.identity_file.as_deref(), Some("/keys/id"));
        assert_eq!(cfg.jump_host_id.as_deref(), Some("h1"));
        assert!(!cfg.jump_host_manual);
    }

    #[test]
    fn apply_snapshot_keeps_identity_override() {
        let host = jh("h1", "Ops", "ops", "jump.example", 22, Some("/keys/host"));
        let mut cfg = tunnel_config();
        cfg.identity_override = true;
        cfg.identity_file = Some("/keys/own".into());
        apply_jump_host_snapshot(&mut cfg, &host);
        assert_eq!(cfg.identity_file.as_deref(), Some("/keys/own"));
        assert_eq!(cfg.jump_host_id.as_deref(), Some("h1"));
    }

    #[test]
    fn sync_updates_only_referencing_tunnels() {
        let host = jh("h1", "Ops", "new-user", "new-host", 2200, Some("/keys/new"));
        let mut manual = linked("t3", "h1", "old", "old-host", 22);
        manual.jump_host_manual = true;
        let mut tunnels = vec![
            linked("t1", "h1", "old", "old-host", 22),
            linked("t2", "h1", "old", "old-host", 22),
            manual,
            linked("t4", "other", "old", "old-host", 22),
        ];
        let affected = sync_tunnels_for_jump_host(&mut tunnels, &host);
        assert_eq!(affected, 2);
        for idx in [0usize, 1] {
            assert_eq!(tunnels[idx].jump_host, "new-host");
            assert_eq!(tunnels[idx].hops[0].host, "new-host");
            assert_eq!(tunnels[idx].identity_file.as_deref(), Some("/keys/new"));
        }
        assert_eq!(tunnels[2].jump_host, "old-host");
        assert_eq!(tunnels[3].jump_host, "old-host");
    }

    #[test]
    fn sync_skips_identity_override() {
        let host = jh("h1", "Ops", "u", "h", 22, Some("/keys/host"));
        let mut cfg = linked("t1", "h1", "u", "h", 22);
        cfg.identity_override = true;
        cfg.identity_file = Some("/keys/own".into());
        let mut tunnels = vec![cfg];
        assert_eq!(sync_tunnels_for_jump_host(&mut tunnels, &host), 1);
        assert_eq!(tunnels[0].identity_file.as_deref(), Some("/keys/own"));
    }

    #[test]
    fn reconcile_groups_by_user_host_port_and_backfills_ids() {
        let mut tunnels = vec![
            linked("t1", "ignored", "ops", "jump", 22),
            linked("t2", "ignored", "ops", "jump", 22),
        ];
        // Both start unlinked.
        for t in &mut tunnels {
            t.jump_host_id = None;
            t.jump_host_manual = false;
        }
        let mut hosts = Vec::new();
        assert!(reconcile_jump_hosts(&mut tunnels, &mut hosts));
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].alias, "ops@jump");
        assert_eq!(tunnels[0].jump_host_id.as_deref(), Some(hosts[0].id.as_str()));
        assert_eq!(tunnels[1].jump_host_id.as_deref(), Some(hosts[0].id.as_str()));
        assert!(!tunnels[0].identity_override);
    }

    #[test]
    fn reconcile_reuses_existing_host() {
        let mut hosts = vec![jh("h1", "Ops", "ops", "jump", 22, None)];
        let mut tunnels = vec![linked("t1", "nope", "ops", "jump", 22)];
        tunnels[0].jump_host_id = None;
        assert!(reconcile_jump_hosts(&mut tunnels, &mut hosts));
        assert_eq!(hosts.len(), 1);
        assert_eq!(tunnels[0].jump_host_id.as_deref(), Some("h1"));
    }

    #[test]
    fn reconcile_merges_consistent_identity_into_host_default() {
        let mut hosts = vec![jh("h1", "Ops", "ops", "jump", 22, Some("/k"))];
        let mut tunnels = vec![linked("t1", "nope", "ops", "jump", 22)];
        tunnels[0].jump_host_id = None;
        tunnels[0].identity_file = Some("/k".into());
        assert!(reconcile_jump_hosts(&mut tunnels, &mut hosts));
        assert_eq!(hosts[0].identity_file.as_deref(), Some("/k"));
        assert!(!tunnels[0].identity_override);
    }

    #[test]
    fn reconcile_keeps_conflicting_identity_as_override() {
        let mut hosts = vec![jh("h1", "Ops", "ops", "jump", 22, Some("/host"))];
        let mut tunnels = vec![linked("t1", "nope", "ops", "jump", 22)];
        tunnels[0].jump_host_id = None;
        tunnels[0].identity_file = Some("/own".into());
        assert!(reconcile_jump_hosts(&mut tunnels, &mut hosts));
        assert_eq!(hosts[0].identity_file.as_deref(), Some("/host"));
        assert!(tunnels[0].identity_override);
        assert_eq!(tunnels[0].identity_file.as_deref(), Some("/own"));
    }

    #[test]
    fn reconcile_clears_dangling_and_marks_manual_keeping_snapshot() {
        let mut tunnels = vec![linked("t1", "missing", "ops", "jump", 2222)];
        tunnels[0].identity_file = Some("/snapshot".into());
        let mut hosts = Vec::new();
        assert!(reconcile_jump_hosts(&mut tunnels, &mut hosts));
        assert_eq!(tunnels[0].jump_host_id, None);
        assert!(tunnels[0].jump_host_manual);
        assert_eq!(tunnels[0].jump_host, "jump");
        assert_eq!(tunnels[0].jump_port, 2222);
        assert_eq!(tunnels[0].identity_file.as_deref(), Some("/snapshot"));
        assert!(hosts.is_empty());
    }

    #[test]
    fn reconcile_skips_explicit_manual_tunnels() {
        let mut tunnels = vec![linked("t1", "missing", "ops", "jump", 22)];
        tunnels[0].jump_host_id = None;
        tunnels[0].jump_host_manual = true;
        let mut hosts = Vec::new();
        assert!(!reconcile_jump_hosts(&mut tunnels, &mut hosts));
        assert!(hosts.is_empty());
        assert_eq!(tunnels[0].jump_host_id, None);
    }

    #[test]
    fn reconcile_is_idempotent() {
        let mut tunnels = vec![linked("t1", "nope", "ops", "jump", 22)];
        tunnels[0].jump_host_id = None;
        let mut hosts = Vec::new();
        assert!(reconcile_jump_hosts(&mut tunnels, &mut hosts));
        let host_count = hosts.len();
        assert!(!reconcile_jump_hosts(&mut tunnels, &mut hosts));
        assert_eq!(hosts.len(), host_count);
    }

    #[test]
    fn reconcile_tunnel_without_hops_untouched() {
        let mut cfg = tunnel_config();
        cfg.jump_user = String::new();
        cfg.jump_host = String::new();
        cfg.hops.clear();
        cfg.jump_host_id = None;
        cfg.jump_host_manual = false;
        let mut tunnels = vec![cfg];
        let mut hosts = Vec::new();
        assert!(!reconcile_jump_hosts(&mut tunnels, &mut hosts));
        assert!(hosts.is_empty());
        assert_eq!(tunnels[0].jump_host_id, None);
    }
}
