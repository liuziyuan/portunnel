//! Host-key verification (trust on first use + change detection).
//!
//! Trust sources:
//! - The app-managed `known_hosts.json` in the data directory (written by
//!   this app; atomic writes via `store::write_atomic`). First-seen hosts are
//!   recorded here.
//! - The user's `~/.ssh/known_hosts`, read-only. This app never writes it.
//!
//! Rule: a server key matching any recorded key for (host, port) is trusted.
//! A key matching a `@revoked` line in `~/.ssh/known_hosts` is always
//! rejected (`Revoked`) — it can never be overridden by the host-key prompt.
//! No record anywhere -> first contact: record the key in the app store and
//! report `Unknown` so the caller can surface the fingerprint once. Records
//! exist but none matches -> `Mismatch`: the caller blocks the handshake and
//! asks the user before anything is replaced.
//!
//! Keys are compared by key material (`PublicKey`'s PartialEq ignores the RSA
//! signature-hash variant), never by algorithm-name strings.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::Result;
use hmac::{Hmac, Mac};
use russh_keys::key::PublicKey;
use russh_keys::PublicKeyBase64;
use serde::{Deserialize, Serialize};
use sha1::Sha1;

use crate::model::Msg;
use crate::store;

const APP_KNOWN_HOSTS_FILE: &str = "known_hosts.json";

/// Process-wide lock serializing every load -> modify -> write of the app
/// known_hosts store. Concurrent first contacts from different tunnels would
/// otherwise read the same snapshot and overwrite each other's records.
static APP_STORE_LOCK: Mutex<()> = Mutex::new(());

fn lock_app_store() -> MutexGuard<'static, ()> {
    // A panic in a previous holder must not poison host-key checks; the
    // guarded state is just the lock itself (the store is on disk).
    APP_STORE_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct KnownHostEntry {
    host: String,
    port: u16,
    algorithm: String,
    /// Base64 of the SSH wire-format public key blob (`public_key_base64()`).
    key_base64: String,
    #[serde(default)]
    recorded_at: u64,
}

/// Result of checking a server key against the trust sources.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostKeyOutcome {
    /// Matches a recorded key from either source.
    Match,
    /// No record for (host, port) anywhere. The key has just been recorded in
    /// the app store (trust on first use).
    Unknown {
        algorithm: String,
        fingerprint: String,
    },
    /// Records exist for (host, port) but none of them matches this key.
    Mismatch {
        algorithm: String,
        fingerprint: String,
        expected: Vec<String>,
    },
    /// The key matches a `@revoked` line in `~/.ssh/known_hosts` for this
    /// host. Always a hard rejection: never recorded, never promptable.
    Revoked {
        algorithm: String,
        fingerprint: String,
    },
}

/// Display form matching OpenSSH (`SHA256:<base64>`).
pub fn fingerprint(key: &PublicKey) -> String {
    format!("SHA256:{}", key.fingerprint())
}

/// Key-type name used for display and storage. RSA is normalized to
/// `ssh-rsa` (russh's `name()` reports the signature hash variant).
pub fn algorithm_name(key: &PublicKey) -> String {
    match key {
        PublicKey::RSA { .. } => "ssh-rsa".to_string(),
        other => other.name().to_string(),
    }
}

fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn app_store_path() -> PathBuf {
    store::config_dir().join(APP_KNOWN_HOSTS_FILE)
}

fn ssh_known_hosts_path() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".ssh").join("known_hosts"))
}

// ─── App store IO ─────────────────────────────────────────────────────────────

/// Load the app store. A missing file is empty (first run). A corrupt or
/// unreadable file must never silently become "no records" (which would
/// re-TOFU every host): the raw bytes are preserved aside and the valid
/// `<name>.bak` copy written by `store::write_atomic` is restored instead.
/// When no valid backup exists, the returned warning tells the caller to
/// surface the loss to the user.
fn load_app_entries_from_with_warning(path: &Path) -> (Vec<KnownHostEntry>, Option<Msg>) {
    let data = match std::fs::read_to_string(path) {
        Ok(data) => data,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return (Vec::new(), None),
        Err(e) => {
            tracing::warn!(
                "Failed to read known_hosts store {}: {}; trying backup",
                path.display(),
                e
            );
            return recover_app_entries_from_backup(path);
        }
    };
    match serde_json::from_str::<Vec<KnownHostEntry>>(&data) {
        Ok(entries) => (entries, None),
        Err(e) => {
            tracing::warn!(
                "Corrupt known_hosts store {}: {}; trying backup",
                path.display(),
                e
            );
            recover_app_entries_from_backup(path)
        }
    }
}

#[cfg(test)]
fn load_app_entries_from(path: &Path) -> Vec<KnownHostEntry> {
    load_app_entries_from_with_warning(path).0
}

fn parse_app_entries(data: &str) -> Option<Vec<KnownHostEntry>> {
    serde_json::from_str::<Vec<KnownHostEntry>>(data).ok()
}

/// Corrupt/unreadable main store: preserve the raw file, then try the `.bak`
/// copy. A valid backup is returned and written back to the main path (only
/// once the corrupt original has been moved aside, so raw bytes are never
/// lost). When no valid backup exists, returns an empty list plus a warning
/// so the caller can tell the user their recorded host keys were lost.
/// Callers must hold `APP_STORE_LOCK`.
fn recover_app_entries_from_backup(path: &Path) -> (Vec<KnownHostEntry>, Option<Msg>) {
    let preserved = store::preserve_corrupt_file(path);
    let bak = store::backup_path(path);
    let bak_data = std::fs::read_to_string(&bak).ok();
    let bak_entries = bak_data.as_deref().and_then(parse_app_entries);
    let Some(entries) = bak_entries else {
        let preserved_as = preserved
            .as_ref()
            .map(|p| p.display().to_string())
            .unwrap_or_else(|| path.display().to_string());
        tracing::warn!(
            "No valid known_hosts backup at {}; host-key records unavailable (raw file preserved as {})",
            bak.display(),
            preserved_as
        );
        return (
            Vec::new(),
            Some(Msg::HostKeyStoreCorruptPreserved {
                path: path.display().to_string(),
                preserved_as,
            }),
        );
    };
    if let (Some(_), Some(bak_data)) = (preserved, bak_data.as_deref()) {
        if let Err(e) = store::write_atomic(path, bak_data) {
            tracing::warn!(
                "Failed to restore known_hosts store {} from backup: {}",
                path.display(),
                e
            );
        }
    }
    (entries, None)
}

fn save_app_entries_to(path: &Path, entries: &[KnownHostEntry]) -> Result<()> {
    let data = serde_json::to_string_pretty(entries)?;
    store::write_atomic(path, &data)
}

// ─── ~/.ssh/known_hosts parsing (read-only) ──────────────────────────────────

/// One usable line of an OpenSSH known_hosts file.
#[derive(Debug, Clone)]
struct SshKnownHostLine {
    /// Comma-separated host patterns (may include `!` negations and
    /// `|1|salt|hash` entries).
    patterns: Vec<String>,
    key: PublicKey,
}

/// Parsed contents of an OpenSSH known_hosts file.
#[derive(Debug, Clone, Default)]
struct ParsedSshKnownHosts {
    /// Plain host-key records (used for match / expected fingerprints).
    lines: Vec<SshKnownHostLine>,
    /// `@revoked` records (only used to hard-reject a matching key).
    revoked: Vec<SshKnownHostLine>,
}

/// Parse an OpenSSH known_hosts text. `@revoked` lines are collected
/// separately; other marker lines (`@cert-authority`, unknown markers) and
/// unparseable lines are skipped (logged at debug) rather than failing the
/// whole file.
fn parse_ssh_known_hosts_full(content: &str) -> ParsedSshKnownHosts {
    let mut out = ParsedSshKnownHosts::default();
    for (idx, raw) in content.lines().enumerate() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut fields = line.split_whitespace();
        let Some(first) = fields.next() else { continue };
        let (patterns_field, revoked) = if let Some(marker) = first.strip_prefix('@') {
            match marker {
                "revoked" => {
                    // `@revoked <host-patterns> <keytype> <base64key>`
                    let Some(patterns) = fields.next() else { continue };
                    (patterns, true)
                }
                // @cert-authority / unknown markers: not plain host keys.
                _ => continue,
            }
        } else {
            (first, false)
        };
        let Some(_key_type) = fields.next() else { continue };
        let Some(key_b64) = fields.next() else { continue };
        match russh_keys::parse_public_key_base64(key_b64) {
            Ok(key) => {
                let patterns: Vec<String> = patterns_field
                    .split(',')
                    .filter(|p| !p.is_empty())
                    .map(|p| p.to_string())
                    .collect();
                if !patterns.is_empty() {
                    let parsed = SshKnownHostLine { patterns, key };
                    if revoked {
                        out.revoked.push(parsed);
                    } else {
                        out.lines.push(parsed);
                    }
                }
            }
            Err(e) => tracing::debug!(
                "known_hosts line {}: unparseable key ({}); skipped",
                idx + 1,
                e
            ),
        }
    }
    out
}

/// Plain host-key records only (compat wrapper used by tests).
#[cfg(test)]
fn parse_ssh_known_hosts(content: &str) -> Vec<SshKnownHostLine> {
    parse_ssh_known_hosts_full(content).lines
}

/// The host token OpenSSH stores in known_hosts for (host, port).
fn host_token(host: &str, port: u16) -> String {
    if port == 22 {
        host.to_string()
    } else {
        format!("[{host}]:{port}")
    }
}

/// `*` matches any sequence, `?` any single character (OpenSSH host patterns).
fn wildcard_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star: Option<usize> = None;
    let mut mark = 0usize;
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            mark = ti;
            pi += 1;
        } else if let Some(s) = star {
            pi = s + 1;
            mark += 1;
            ti = mark;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

/// Does one known_hosts host-pattern entry match (host, port)?
fn pattern_matches(pattern: &str, host: &str, port: u16) -> bool {
    let token = host_token(host, port);
    if let Some(rest) = pattern.strip_prefix("|1|") {
        // Hashed hostname: HMAC-SHA1(salt, token) == hash.
        let Some((salt_b64, hash_b64)) = rest.split_once('|') else {
            return false;
        };
        use base64::Engine;
        let engine = base64::engine::general_purpose::STANDARD;
        let (Ok(salt), Ok(expected)) = (engine.decode(salt_b64), engine.decode(hash_b64)) else {
            return false;
        };
        let Ok(mut mac) = Hmac::<Sha1>::new_from_slice(&salt) else {
            return false;
        };
        mac.update(token.as_bytes());
        return mac.verify_slice(&expected).is_ok();
    }
    if pattern.contains('*') || pattern.contains('?') {
        return wildcard_match(pattern, &token);
    }
    pattern == token
}

/// Does a known_hosts host-pattern list match (host, port)?
///
/// Follows OpenSSH semantics: a negated pattern (`!pattern`) that matches
/// excludes the whole line (even if another positive pattern also matches);
/// otherwise any matching positive pattern includes the line. Negation is
/// stripped before hashed/wildcard handling, so `!|1|salt|hash` works too.
fn patterns_match(patterns: &[String], host: &str, port: u16) -> bool {
    let mut matched = false;
    for pattern in patterns {
        if let Some(negated) = pattern.strip_prefix('!') {
            if pattern_matches(negated, host, port) {
                return false;
            }
        } else if pattern_matches(pattern, host, port) {
            matched = true;
        }
    }
    matched
}

/// (matched, has_record_for_this_host) across all parsed lines.
fn ssh_lines_match(
    lines: &[SshKnownHostLine],
    host: &str,
    port: u16,
    key: &PublicKey,
) -> (bool, bool) {
    let mut has_record = false;
    let mut matched = false;
    for line in lines {
        if !patterns_match(&line.patterns, host, port) {
            continue;
        }
        has_record = true;
        if &line.key == key {
            matched = true;
        }
    }
    (matched, has_record)
}

/// Pure trust decision over already-loaded sources. `revoked` lines take
/// priority over every other rule: a revoked key is always rejected.
fn evaluate_with_revoked(
    app_entries: &[KnownHostEntry],
    ssh_lines: &[SshKnownHostLine],
    revoked: &[SshKnownHostLine],
    host: &str,
    port: u16,
    key: &PublicKey,
) -> HostKeyOutcome {
    let alg = algorithm_name(key);
    let fp = fingerprint(key);
    let incoming_b64 = key.public_key_base64();

    if revoked.iter().any(|line| {
        &line.key == key && patterns_match(&line.patterns, host, port)
    }) {
        return HostKeyOutcome::Revoked {
            algorithm: alg,
            fingerprint: fp,
        };
    }

    let mut has_record = false;
    let mut matched = false;
    let mut expected: Vec<String> = Vec::new();

    for e in app_entries
        .iter()
        .filter(|e| e.host == host && e.port == port)
    {
        has_record = true;
        if e.key_base64 == incoming_b64 {
            matched = true;
        }
        if let Ok(recorded) = russh_keys::parse_public_key_base64(&e.key_base64) {
            let stored_fp = fingerprint(&recorded);
            if !expected.contains(&stored_fp) {
                expected.push(stored_fp);
            }
        }
    }

    let (ssh_matched, ssh_has) = ssh_lines_match(ssh_lines, host, port, key);
    has_record |= ssh_has;
    matched |= ssh_matched;

    if matched {
        return HostKeyOutcome::Match;
    }
    if !has_record {
        return HostKeyOutcome::Unknown {
            algorithm: alg,
            fingerprint: fp,
        };
    }
    for line in ssh_lines {
        if patterns_match(&line.patterns, host, port) {
            let stored_fp = fingerprint(&line.key);
            if !expected.contains(&stored_fp) {
                expected.push(stored_fp);
            }
        }
    }
    HostKeyOutcome::Mismatch {
        algorithm: alg,
        fingerprint: fp,
        expected,
    }
}

#[cfg(test)]
fn evaluate(
    app_entries: &[KnownHostEntry],
    ssh_lines: &[SshKnownHostLine],
    host: &str,
    port: u16,
    key: &PublicKey,
) -> HostKeyOutcome {
    evaluate_with_revoked(app_entries, ssh_lines, &[], host, port, key)
}

fn load_ssh_known_hosts() -> ParsedSshKnownHosts {
    ssh_known_hosts_path()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .map(|content| parse_ssh_known_hosts_full(&content))
        .unwrap_or_default()
}

fn verify_or_record_at(
    store_path: &Path,
    ssh: &ParsedSshKnownHosts,
    host: &str,
    port: u16,
    key: &PublicKey,
) -> (HostKeyOutcome, Option<Msg>) {
    // Hold the process-wide lock across load -> decide -> write so concurrent
    // first contacts cannot overwrite each other's records.
    let _guard = lock_app_store();
    // Load (including corrupt-file recovery from `.bak`) and the TOFU write
    // below share this critical section.
    let (app_entries, store_warning) = load_app_entries_from_with_warning(store_path);
    let outcome = evaluate_with_revoked(&app_entries, &ssh.lines, &ssh.revoked, host, port, key);
    if let HostKeyOutcome::Unknown { .. } = outcome {
        // TOFU: first contact. Record the key so later handshakes can detect
        // a change. Recording failure is logged but does not block the
        // connection (the next attempt simply records again).
        let mut entries = app_entries;
        entries.retain(|e| !(e.host == host && e.port == port));
        entries.push(KnownHostEntry {
            host: host.to_string(),
            port,
            algorithm: algorithm_name(key),
            key_base64: key.public_key_base64(),
            recorded_at: now_unix(),
        });
        if let Err(e) = save_app_entries_to(store_path, &entries) {
            tracing::warn!("Failed to record host key for {}:{}: {}", host, port, e);
        }
    }
    (outcome, store_warning)
}

/// Verify (or first-trust) the server key for (host, port). On `Unknown` the
/// key is recorded in the app store before returning. `Revoked` keys are
/// never recorded. The second tuple element carries a user-facing warning
/// when the app store was corrupt and could not be recovered from backup
/// (callers must surface it; throttled by the caller).
pub fn verify_or_record(
    host: &str,
    port: u16,
    key: &PublicKey,
) -> (HostKeyOutcome, Option<Msg>) {
    let ssh = load_ssh_known_hosts();
    verify_or_record_at(&app_store_path(), &ssh, host, port, key)
}

fn trust_new_key_at(
    path: &Path,
    host: &str,
    port: u16,
    algorithm: &str,
    key_base64: &str,
) -> Result<()> {
    let _guard = lock_app_store();
    // The handshake that produced the conflict already surfaced any store
    // loss warning; here the impossible-to-recover store simply starts fresh.
    let mut entries = load_app_entries_from_with_warning(path).0;
    entries.retain(|e| !(e.host == host && e.port == port));
    entries.push(KnownHostEntry {
        host: host.to_string(),
        port,
        algorithm: algorithm.to_string(),
        key_base64: key_base64.to_string(),
        recorded_at: now_unix(),
    });
    save_app_entries_to(path, &entries)
}

/// Replace every recorded app key for (host, port) with this key (the user
/// explicitly chose to trust a changed host key).
pub fn trust_new_key(host: &str, port: u16, algorithm: &str, key_base64: &str) -> Result<()> {
    trust_new_key_at(&app_store_path(), host, port, algorithm, key_base64)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_key(tag: u8) -> (PublicKey, key::KeyPair) {
        // generate_ed25519 uses the OS RNG; keep the key pair around so the
        // public key can be cloned repeatedly.
        let kp = key::KeyPair::generate_ed25519().expect("ed25519 keygen");
        let _ = tag;
        let pubkey = kp.clone_public_key().expect("public key");
        (pubkey, kp)
    }

    use russh_keys::key;

    fn entry(host: &str, port: u16, key: &PublicKey) -> KnownHostEntry {
        KnownHostEntry {
            host: host.to_string(),
            port,
            algorithm: algorithm_name(key),
            key_base64: key.public_key_base64(),
            recorded_at: 0,
        }
    }

    #[test]
    fn wildcard_matches_like_openssh() {
        assert!(wildcard_match("*.example.com", "a.example.com"));
        assert!(wildcard_match("*.example.com", "a.b.example.com"));
        assert!(!wildcard_match("*.example.com", "example.com"));
        assert!(wildcard_match("host?0", "host10"));
        assert!(!wildcard_match("host?0", "host100"));
        assert!(wildcard_match("[*.example.com]:2222", "[a.example.com]:2222"));
    }

    #[test]
    fn host_tokens_follow_openssh_port_rules() {
        assert_eq!(host_token("example.com", 22), "example.com");
        assert_eq!(host_token("example.com", 2222), "[example.com]:2222");
    }

    #[test]
    fn matches_exact_and_nonstandard_port_records() {
        let (k, _kp) = test_key(1);
        let (other, _kp2) = test_key(2);
        let lines = parse_ssh_known_hosts(&format!(
            "host.example.com {alg} {b64}\n[other.example.com]:2222 {alg} {b64}\n",
            alg = algorithm_name(&k),
            b64 = k.public_key_base64(),
        ));

        let (m, h) = ssh_lines_match(&lines, "host.example.com", 22, &k);
        assert!(m && h);
        let (m, h) = ssh_lines_match(&lines, "other.example.com", 2222, &k);
        assert!(m && h);
        // Same host on the default port must not match a [host]:2222 record.
        let (m, h) = ssh_lines_match(&lines, "other.example.com", 22, &k);
        assert!(!m && !h);
        // Different key on a recorded host: record exists but no match.
        let (m, h) = ssh_lines_match(&lines, "host.example.com", 22, &other);
        assert!(!m && h);
    }

    #[test]
    fn parses_hashed_hostnames_and_skips_markers_and_garbage() {
        use base64::Engine;
        let engine = base64::engine::general_purpose::STANDARD;
        let (k, _kp) = test_key(3);
        let b64 = k.public_key_base64();
        let salt = b"0123456789abcdef";
        let mut mac = Hmac::<Sha1>::new_from_slice(salt).unwrap();
        mac.update(b"secret.example.com");
        let hash = mac.finalize().into_bytes();
        let hashed = format!("|1|{}|{}", engine.encode(salt), engine.encode(hash));
        let content = format!(
            "# comment\n\
             @cert-authority *.example.com {alg} {b64}\n\
             @revoked bad.example.com {alg} {b64}\n\
             garbage line\n\
             {hashed} {alg} {b64}\n\
             plain.example.com {alg} not-base64!!!\n",
            alg = algorithm_name(&k),
            b64 = b64,
        );
        let lines = parse_ssh_known_hosts(&content);
        assert_eq!(lines.len(), 1, "markers and garbage lines are skipped");

        let (m, h) = ssh_lines_match(&lines, "secret.example.com", 22, &k);
        assert!(m && h, "hashed hostname matches HMAC over the host token");
        let (m, h) = ssh_lines_match(&lines, "other.example.com", 22, &k);
        assert!(!m && !h);
    }

    #[test]
    fn evaluate_paths() {
        let (k, _kp) = test_key(4);
        let (other, _kp2) = test_key(5);
        let app = vec![entry("app.example.com", 22, &k)];
        let ssh = parse_ssh_known_hosts(&format!(
            "ssh.example.com {alg} {b64}\n",
            alg = algorithm_name(&k),
            b64 = k.public_key_base64()
        ));

        // App-store match.
        assert_eq!(
            evaluate(&app, &ssh, "app.example.com", 22, &k),
            HostKeyOutcome::Match
        );
        // ~/.ssh/known_hosts match.
        assert_eq!(
            evaluate(&app, &ssh, "ssh.example.com", 22, &k),
            HostKeyOutcome::Match
        );
        // Unknown host: no record anywhere.
        assert!(matches!(
            evaluate(&app, &ssh, "new.example.com", 22, &k),
            HostKeyOutcome::Unknown { .. }
        ));
        // Unknown port on a recorded host name: records are per (host, port).
        assert!(matches!(
            evaluate(&app, &ssh, "app.example.com", 2222, &k),
            HostKeyOutcome::Unknown { .. }
        ));
        // Changed key against the app store: expected carries the old print.
        match evaluate(&app, &ssh, "app.example.com", 22, &other) {
            HostKeyOutcome::Mismatch {
                fingerprint: actual,
                expected,
                ..
            } => {
                assert_eq!(actual, fingerprint(&other));
                assert_eq!(expected, vec![fingerprint(&k)]);
            }
            other_outcome => panic!("expected mismatch, got {other_outcome:?}"),
        }
        // Changed key against ~/.ssh/known_hosts only.
        match evaluate(&app, &ssh, "ssh.example.com", 22, &other) {
            HostKeyOutcome::Mismatch { expected, .. } => {
                assert_eq!(expected, vec![fingerprint(&k)]);
            }
            other_outcome => panic!("expected mismatch, got {other_outcome:?}"),
        }
    }

    #[test]
    fn evaluate_collects_multiple_expected_fingerprints() {
        let (k1, _a) = test_key(6);
        let (k2, _b) = test_key(7);
        let (incoming, _c) = test_key(8);
        let app = vec![entry("h", 22, &k1), entry("h", 22, &k2)];
        match evaluate(&app, &[], "h", 22, &incoming) {
            HostKeyOutcome::Mismatch { expected, .. } => {
                assert_eq!(expected.len(), 2);
                assert!(expected.contains(&fingerprint(&k1)));
                assert!(expected.contains(&fingerprint(&k2)));
            }
            other_outcome => panic!("expected mismatch, got {other_outcome:?}"),
        }
    }

    #[test]
    fn parses_revoked_and_skips_cert_authority() {
        let (k, _kp) = test_key(10);
        let content = format!(
            "@cert-authority *.example.com {alg} {b64}\n\
             @revoked revoked.example.com {alg} {b64}\n\
             @revoked *.wild.example.com {alg} {b64}\n\
             @unknown-marker x.example.com {alg} {b64}\n\
             plain.example.com {alg} {b64}\n",
            alg = algorithm_name(&k),
            b64 = k.public_key_base64(),
        );
        let parsed = parse_ssh_known_hosts_full(&content);
        assert_eq!(parsed.lines.len(), 1, "only the plain line is a host record");
        assert_eq!(parsed.revoked.len(), 2, "@revoked lines are collected");
        assert_eq!(parsed.revoked[0].patterns, vec!["revoked.example.com"]);
        assert_eq!(parsed.revoked[1].patterns, vec!["*.wild.example.com"]);
    }

    #[test]
    fn revoked_key_is_rejected_and_never_recorded() {
        let (k, _kp) = test_key(11);
        let content = format!(
            "@revoked revoked.example.com {alg} {b64}\n",
            alg = algorithm_name(&k),
            b64 = k.public_key_base64(),
        );
        let parsed = parse_ssh_known_hosts_full(&content);
        let dir = std::env::temp_dir().join(format!(
            "portunnel-known-hosts-revoked-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(APP_KNOWN_HOSTS_FILE);

        // Even with a matching app-store record, a revoked key is rejected.
        save_app_entries_to(&path, &[entry("revoked.example.com", 22, &k)]).unwrap();
        let (outcome, warning) = verify_or_record_at(&path, &parsed, "revoked.example.com", 22, &k);
        assert_eq!(
            outcome,
            HostKeyOutcome::Revoked {
                algorithm: algorithm_name(&k),
                fingerprint: fingerprint(&k),
            }
        );
        assert!(warning.is_none());
        // And it never enters the store: on an unknown host the store stays absent.
        let fresh = dir.join("fresh.json");
        let (outcome, _warning) = verify_or_record_at(&fresh, &parsed, "revoked.example.com", 22, &k);
        assert!(matches!(outcome, HostKeyOutcome::Revoked { .. }));
        assert!(!fresh.exists(), "revoked keys must not be recorded");

        // Host pattern does not match: unaffected (first contact).
        let (outcome, _warning) = verify_or_record_at(&fresh, &parsed, "other.example.com", 22, &k);
        assert!(matches!(outcome, HostKeyOutcome::Unknown { .. }));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn revoked_line_ignores_different_key_and_non_matching_host() {
        let (revoked_key, _a) = test_key(12);
        let (other_key, _b) = test_key(13);
        let content = format!(
            "@revoked bad.example.com {alg} {b64}\n",
            alg = algorithm_name(&revoked_key),
            b64 = revoked_key.public_key_base64(),
        );
        let parsed = parse_ssh_known_hosts_full(&content);

        // Different key on the revoked host: revoked line is not a prior
        // record, so this is first contact (Unknown), not Mismatch/Revoked.
        assert!(matches!(
            evaluate_with_revoked(
                &[],
                &parsed.lines,
                &parsed.revoked,
                "bad.example.com",
                22,
                &other_key
            ),
            HostKeyOutcome::Unknown { .. }
        ));
        // Revoked key on a different host: unaffected.
        assert!(matches!(
            evaluate_with_revoked(
                &[],
                &parsed.lines,
                &parsed.revoked,
                "good.example.com",
                22,
                &revoked_key
            ),
            HostKeyOutcome::Unknown { .. }
        ));
        // Wildcard and hashed host patterns on @revoked are honored.
        let wildcard = format!(
            "@revoked *.example.com {alg} {b64}\n",
            alg = algorithm_name(&revoked_key),
            b64 = revoked_key.public_key_base64(),
        );
        let wildcard_parsed = parse_ssh_known_hosts_full(&wildcard);
        assert!(matches!(
            evaluate_with_revoked(
                &[],
                &wildcard_parsed.lines,
                &wildcard_parsed.revoked,
                "a.example.com",
                22,
                &revoked_key
            ),
            HostKeyOutcome::Revoked { .. }
        ));
    }

    #[test]
    fn concurrent_first_contacts_do_not_lose_records() {
        let dir = std::env::temp_dir().join(format!(
            "portunnel-known-hosts-concurrent-test-{}-{}",
            std::process::id(),
            now_unix()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(APP_KNOWN_HOSTS_FILE);

        let (key, _kp) = test_key(14);
        let n = 8usize;
        let mut handles = Vec::new();
        for i in 0..n {
            let path = path.clone();
            let key = key.clone();
            handles.push(std::thread::spawn(move || {
                let ssh = ParsedSshKnownHosts::default();
                verify_or_record_at(&path, &ssh, &format!("host{i}.example.com"), 22, &key)
            }));
        }
        for h in handles {
            let (outcome, warning) = h.join().unwrap();
            assert!(matches!(outcome, HostKeyOutcome::Unknown { .. }));
            assert!(warning.is_none());
        }
        let loaded = load_app_entries_from(&path);
        assert_eq!(loaded.len(), n, "every concurrent first contact must survive");
        for i in 0..n {
            assert!(loaded
                .iter()
                .any(|e| e.host == format!("host{i}.example.com")));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_store_recovers_from_valid_backup() {
        let dir = std::env::temp_dir().join(format!(
            "portunnel-known-hosts-recover-test-{}-{}",
            std::process::id(),
            now_unix()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(APP_KNOWN_HOSTS_FILE);
        let (k, _kp) = test_key(15);
        let entries = vec![entry("h.example.com", 22, &k)];
        save_app_entries_to(&path, &entries).unwrap();
        // Make a corrupt main file while a valid .bak exists.
        std::fs::write(&path, "{not json").unwrap();
        std::fs::write(store::backup_path(&path), serde_json::to_string(&entries).unwrap())
            .unwrap();

        let loaded = load_app_entries_from(&path);
        assert_eq!(loaded, entries);
        // The restored main file is valid again.
        let restored = std::fs::read_to_string(&path).unwrap();
        assert_eq!(parse_app_entries(&restored).unwrap(), entries);
        // The corrupt original was preserved aside.
        let preserved = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .any(|e| e.file_name().to_string_lossy().contains(".corrupt-"));
        assert!(preserved, "corrupt original must be preserved");

        // Both files corrupt: no panic, raw original preserved, empty result
        // plus a user-facing warning (never a silent empty list).
        let dir2 = std::env::temp_dir().join(format!(
            "portunnel-known-hosts-recover-both-test-{}-{}",
            std::process::id(),
            now_unix()
        ));
        let _ = std::fs::remove_dir_all(&dir2);
        std::fs::create_dir_all(&dir2).unwrap();
        let path2 = dir2.join(APP_KNOWN_HOSTS_FILE);
        std::fs::write(&path2, "garbage main").unwrap();
        std::fs::write(store::backup_path(&path2), "garbage bak").unwrap();
        let (entries, warning) = load_app_entries_from_with_warning(&path2);
        assert!(entries.is_empty());
        match warning {
            Some(Msg::HostKeyStoreCorruptPreserved {
                path: p,
                preserved_as,
            }) => {
                assert_eq!(p, path2.display().to_string());
                let preserved = std::path::Path::new(&preserved_as);
                assert!(preserved.exists(), "preserved file must exist");
                assert_eq!(
                    std::fs::read_to_string(preserved).unwrap(),
                    "garbage main"
                );
            }
            other => panic!("expected a lost-store warning, got {other:?}"),
        }
        let preserved2 = std::fs::read_dir(&dir2)
            .unwrap()
            .filter_map(|e| e.ok())
            .find(|e| e.file_name().to_string_lossy().contains(".corrupt-"));
        let preserved2 = preserved2.expect("corrupt main preserved");
        assert_eq!(
            std::fs::read_to_string(preserved2.path()).unwrap(),
            "garbage main"
        );
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&dir2);
    }

    #[test]
    fn recoverable_or_missing_store_reports_no_warning() {
        let dir = std::env::temp_dir().join(format!(
            "portunnel-known-hosts-warning-test-{}-{}",
            std::process::id(),
            now_unix()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(APP_KNOWN_HOSTS_FILE);
        let (k, _kp) = test_key(19);
        let entries = vec![entry("h.example.com", 22, &k)];

        // Missing file (first run): empty, no warning.
        let (loaded, warning) = load_app_entries_from_with_warning(&path);
        assert!(loaded.is_empty());
        assert!(warning.is_none());

        // Valid file: entries returned, no warning.
        save_app_entries_to(&path, &entries).unwrap();
        let (loaded, warning) = load_app_entries_from_with_warning(&path);
        assert_eq!(loaded, entries);
        assert!(warning.is_none());

        // Corrupt file with valid backup: recovery succeeds silently.
        std::fs::write(&path, "{not json").unwrap();
        std::fs::write(
            store::backup_path(&path),
            serde_json::to_string(&entries).unwrap(),
        )
        .unwrap();
        let (loaded, warning) = load_app_entries_from_with_warning(&path);
        assert_eq!(loaded, entries);
        assert!(warning.is_none());

        // Unrecoverable corruption during verify_or_record: the returned
        // warning is propagated while the handshake falls back to TOFU.
        let path2 = dir.join("unrecoverable.json");
        std::fs::write(&path2, "garbage").unwrap();
        let ssh = ParsedSshKnownHosts::default();
        let (outcome, warning) = verify_or_record_at(&path2, &ssh, "h.example.com", 22, &k);
        assert!(matches!(outcome, HostKeyOutcome::Unknown { .. }));
        assert!(matches!(
            warning,
            Some(Msg::HostKeyStoreCorruptPreserved { .. })
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn negated_patterns_follow_openssh_semantics() {
        let (k, _kp) = test_key(16);
        let (other, _kp2) = test_key(17);
        let content = format!(
            "!bad.example.com,*.example.com {alg} {b64}\n\
             *.other.test,!skip.other.test {alg} {b64}\n",
            alg = algorithm_name(&k),
            b64 = k.public_key_base64(),
        );
        let lines = parse_ssh_known_hosts(&content);

        // Negated match excludes the whole line even though *.example.com
        // would otherwise match: treated as no record for this host.
        let (m, h) = ssh_lines_match(&lines, "bad.example.com", 22, &k);
        assert!(!m && !h);
        assert!(matches!(
            evaluate(&[], &lines, "bad.example.com", 22, &k),
            HostKeyOutcome::Unknown { .. }
        ));
        assert!(matches!(
            evaluate(&[], &lines, "bad.example.com", 22, &other),
            HostKeyOutcome::Unknown { .. }
        ));
        // Sibling hosts under the wildcard still match.
        let (m, h) = ssh_lines_match(&lines, "good.example.com", 22, &k);
        assert!(m && h);
        // Negation order in the pattern list does not matter.
        let (m, h) = ssh_lines_match(&lines, "skip.other.test", 22, &k);
        assert!(!m && !h);
        let (m, h) = ssh_lines_match(&lines, "stay.other.test", 22, &k);
        assert!(m && h);
    }

    #[test]
    fn negated_patterns_apply_to_revoked_and_hashed_hosts() {
        use base64::Engine;
        let engine = base64::engine::general_purpose::STANDARD;
        let (k, _kp) = test_key(18);
        let alg = algorithm_name(&k);
        let b64 = k.public_key_base64();

        // @revoked also honors `!` exclusions.
        let revoked = format!(
            "@revoked !ok.example.com,*.example.com {alg} {b64}\n"
        );
        let parsed = parse_ssh_known_hosts_full(&revoked);
        assert!(matches!(
            evaluate_with_revoked(
                &[],
                &parsed.lines,
                &parsed.revoked,
                "other.example.com",
                22,
                &k
            ),
            HostKeyOutcome::Revoked { .. }
        ));
        assert!(matches!(
            evaluate_with_revoked(
                &[],
                &parsed.lines,
                &parsed.revoked,
                "ok.example.com",
                22,
                &k
            ),
            HostKeyOutcome::Unknown { .. }
        ));

        // Negation is stripped before hashed-host handling.
        let salt = b"0123456789abcdef";
        let mut mac = Hmac::<Sha1>::new_from_slice(salt).unwrap();
        mac.update(b"bad.example.com");
        let hash = mac.finalize().into_bytes();
        let hashed = format!("|1|{}|{}", engine.encode(salt), engine.encode(hash));

        let negated_hashed = format!("!{hashed},*.example.com {alg} {b64}\n");
        let lines = parse_ssh_known_hosts(&negated_hashed);
        let (m, h) = ssh_lines_match(&lines, "bad.example.com", 22, &k);
        assert!(!m && !h, "negated hashed pattern excludes the line");
        let (m, h) = ssh_lines_match(&lines, "good.example.com", 22, &k);
        assert!(m && h);

        // A plain positive hashed entry still matches.
        let plain_hashed = format!("{hashed} {alg} {b64}\n");
        let lines = parse_ssh_known_hosts(&plain_hashed);
        let (m, h) = ssh_lines_match(&lines, "bad.example.com", 22, &k);
        assert!(m && h);
    }

    #[test]
    fn app_store_round_trip_through_temp_dir() {
        let dir = std::env::temp_dir().join(format!(
            "portunnel-known-hosts-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(APP_KNOWN_HOSTS_FILE);

        let (k, _kp) = test_key(9);
        let entries = vec![entry("h.example.com", 22, &k)];
        save_app_entries_to(&path, &entries).unwrap();
        let loaded = load_app_entries_from(&path);
        assert_eq!(loaded, entries);
        // The stored blob parses back to an equal key.
        let parsed = russh_keys::parse_public_key_base64(&loaded[0].key_base64).unwrap();
        assert_eq!(parsed, k);
        // Corrupt store behaves like "no records".
        std::fs::write(&path, "not json").unwrap();
        assert!(load_app_entries_from(&path).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
