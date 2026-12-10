//! One-shot export/import of all tunnel configs (plus keychain secrets).
//!
//! The export file is a self-contained JSON document. Secrets are embedded in
//! PLAINTEXT by explicit user consent — treat the file like a password.

use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::model::{
    apply_jump_host_snapshot, normalize_labels, unique_alias, JumpHost, Msg, TunnelConfig,
};
use crate::store;

pub const EXPORT_FORMAT: &str = "sshmgmt-tunnels";
pub const EXPORT_VERSION: u32 = 2;

/// Keychain-derived secrets for one tunnel. `None` means "not exported" —
/// never "delete the local one": the importer only writes `Some` values.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TunnelSecret {
    pub password: Option<String>,
    pub target_user: Option<String>,
    /// Per-hop passwords in hop order (index-aligned with `config.hops`).
    /// Absent in older export files → empty list; the legacy `password` field
    /// still carries the first hop's password for those files.
    #[serde(default)]
    pub hop_passwords: Vec<Option<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportedTunnel {
    pub config: TunnelConfig,
    #[serde(default)]
    pub secret: TunnelSecret,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportFile {
    pub format: String,
    pub version: u32,
    pub exported_at: u64,
    pub tunnels: Vec<ExportedTunnel>,
    /// Saved group display order. Optional (older export files lack it);
    /// absent means "no custom ordering".
    #[serde(default)]
    pub group_order: Option<Vec<String>>,
    /// Jump host library. Absent in v1 files → empty.
    #[serde(default)]
    pub jump_hosts: Vec<JumpHost>,
}

/// Assemble the export payload, pulling secrets from the keychain.
/// Keychain read failures degrade to `None` (store.rs already handles that),
/// so a locked/unavailable keychain never blocks an export.
pub fn build_export(tunnels: &[TunnelConfig], jump_hosts: &[JumpHost]) -> ExportFile {
    let exported_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let tunnels = tunnels
        .iter()
        .map(|c| {
            let hops = c.resolved_hops();
            let hop_passwords = hops
                .iter()
                .map(|h| store::get_password(&h.user, &h.host, h.port))
                .collect();
            // Legacy field: the first hop's password, so a v1.4 importer still
            // gets the entry-hop credential.
            let password = hops
                .first()
                .and_then(|h| store::get_password(&h.user, &h.host, h.port));
            let target_user = c
                .first_hop()
                .and_then(|h| store::get_target_user(&h.host, h.port));
            ExportedTunnel {
                secret: TunnelSecret {
                    password,
                    target_user,
                    hop_passwords,
                },
                config: c.clone(),
            }
        })
        .collect();
    ExportFile {
        format: EXPORT_FORMAT.to_string(),
        version: EXPORT_VERSION,
        exported_at,
        tunnels,
        group_order: {
            let order = store::load_group_order();
            if order.is_empty() { None } else { Some(order) }
        },
        jump_hosts: jump_hosts.to_vec(),
    }
}

/// Serialize and write the export file (pretty JSON so users can inspect it).
pub fn write_export(path: &Path, file: &ExportFile) -> Result<(), Msg> {
    let data = serde_json::to_string_pretty(file).map_err(|e| Msg::ExportSerializeFailed {
        detail: e.to_string(),
    })?;
    std::fs::write(path, data).map_err(|e| Msg::ExportWriteFailed {
        path: path.display().to_string(),
        detail: e.to_string(),
    })?;
    Ok(())
}

/// Read and validate an import file. Rejects unknown formats, versions newer
/// than what this build understands, and entries with empty id/name.
pub fn read_import(path: &Path) -> Result<ExportFile, Msg> {
    let data = std::fs::read_to_string(path).map_err(|e| Msg::ImportReadFailed {
        path: path.display().to_string(),
        detail: e.to_string(),
    })?;
    let file: ExportFile = serde_json::from_str(&data).map_err(|e| Msg::ImportInvalidJson {
        detail: e.to_string(),
    })?;
    if file.format != EXPORT_FORMAT {
        return Err(Msg::ImportUnknownFormat {
            format: file.format,
            expected: EXPORT_FORMAT.to_string(),
        });
    }
    if file.version > EXPORT_VERSION {
        return Err(Msg::ImportUnsupportedVersion {
            version: file.version,
            max_version: EXPORT_VERSION,
        });
    }
    for t in &file.tunnels {
        if t.config.id.trim().is_empty() {
            return Err(Msg::ImportEmptyId);
        }
        if t.config.name.trim().is_empty() {
            return Err(Msg::ImportEmptyName);
        }
    }
    Ok(file)
}

/// Split incoming tunnels into (to_import, skipped).
///
/// A tunnel conflicts when its id OR its name matches an existing config:
/// name is the identity users recognize across machines, while the id check
/// makes re-importing the same file on the same machine idempotent.
/// Skipped tunnels are left completely untouched (secret included).
pub fn split_new(
    existing: &[TunnelConfig],
    incoming: &[ExportedTunnel],
) -> (Vec<ExportedTunnel>, Vec<ExportedTunnel>) {
    let mut to_import = Vec::new();
    let mut skipped = Vec::new();
    for t in incoming {
        let conflict = existing
            .iter()
            .any(|e| e.id == t.config.id || e.name == t.config.name);
        if conflict {
            skipped.push(t.clone());
        } else {
            to_import.push(t.clone());
        }
    }
    (to_import, skipped)
}

#[derive(Debug, Clone, Default)]
pub struct JumpHostImportPlan {
    pub to_add: Vec<JumpHost>,
    pub skipped: usize,
    /// Entries renamed because their alias collided case-insensitively.
    pub aliased: usize,
}

/// Plan the jump host part of an import. Same id as a local entry → skip
/// (H2: never overwrite local). A new id with a conflicting alias keeps its
/// id (so tunnel links stay valid) but gets a suffixed alias (D6).
pub fn plan_jump_host_import(
    local: &[JumpHost],
    incoming: &[JumpHost],
) -> JumpHostImportPlan {
    let mut plan = JumpHostImportPlan::default();
    let mut accepted: Vec<JumpHost> = Vec::new();
    for incoming_host in incoming {
        if local.iter().any(|h| h.id == incoming_host.id) {
            plan.skipped += 1;
            continue;
        }
        let mut candidate = incoming_host.clone();
        candidate.alias = candidate.alias.trim().to_string();
        let mut taken: Vec<JumpHost> = local.to_vec();
        taken.extend(accepted.iter().cloned());
        let conflict = candidate.alias.is_empty()
            || taken
                .iter()
                .any(|h| h.alias.to_lowercase() == candidate.alias.to_lowercase());
        if conflict {
            let base = if candidate.alias.is_empty() {
                "jump"
            } else {
                candidate.alias.as_str()
            };
            candidate.alias = unique_alias(base, &taken, None);
            plan.aliased += 1;
        }
        accepted.push(candidate.clone());
        plan.to_add.push(candidate);
    }
    plan
}

/// Plan the tunnel part of an import:
/// 1. split by the existing id/name conflict rule;
/// 2. materialize linked snapshots from the local/incoming library, or turn a
///    dangling link into a sticky manual tunnel;
/// 3. adopt inline tunnels of v1/legacy files by `(user, host, port)`, adding
///    newly generated hosts to the third return value.
///
/// Pure: touches no keychain and no manager state.
pub fn plan_tunnel_import(
    existing: &[TunnelConfig],
    incoming: &[ExportedTunnel],
    local_hosts: &[JumpHost],
    incoming_hosts: &[JumpHost],
) -> (Vec<ExportedTunnel>, Vec<ExportedTunnel>, Vec<JumpHost>) {
    let (to_import, skipped) = split_new(existing, incoming);
    let host_plan = plan_jump_host_import(local_hosts, incoming_hosts);
    let mut available: Vec<JumpHost> = local_hosts.to_vec();
    available.extend(host_plan.to_add.iter().cloned());
    let mut adopted: Vec<JumpHost> = Vec::new();

    let mut out = Vec::new();
    for mut item in to_import {
        let cfg = &mut item.config;
        cfg.ensure_hops();
        cfg.environment = cfg
            .environment
            .clone()
            .map(|e| e.trim().to_uppercase())
            .filter(|e| !e.is_empty());
        cfg.group = cfg
            .group
            .clone()
            .map(|g| g.trim().to_string())
            .filter(|g| !g.is_empty());
        cfg.labels = normalize_labels(&cfg.labels);

        if let Some(id) = cfg.jump_host_id.clone() {
            if let Some(host) = available.iter().find(|h| h.id == id).cloned() {
                // Local library wins for inherited values; an explicit
                // override keeps the tunnel's own path.
                apply_jump_host_snapshot(cfg, &host);
                cfg.jump_host_manual = false;
            } else {
                // Dangling link: keep the snapshot, stay manual forever.
                cfg.jump_host_id = None;
                cfg.jump_host_manual = true;
            }
        } else if !cfg.jump_host_manual {
            adopt_imported_tunnel(cfg, &mut available, &mut adopted);
        }

        out.push(item);
    }
    (out, skipped, adopted)
}

/// Adopt one legacy inline tunnel into the import's host pool. Existing hosts
/// are never mutated (a conflicting identity becomes a per-tunnel override);
/// a new host inherits the tunnel's identity as its default.
fn adopt_imported_tunnel(
    cfg: &mut TunnelConfig,
    available: &mut Vec<JumpHost>,
    adopted: &mut Vec<JumpHost>,
) {
    let Some(first) = cfg.first_hop() else {
        return;
    };
    let position = available.iter().position(|h| {
        h.user == first.user && h.host == first.host && h.port == first.port
    });
    match position {
        Some(idx) => {
            let host_identity = available[idx].identity_file.clone();
            let (final_identity, override_flag) = match (cfg.identity_file.clone(), host_identity)
            {
                (Some(tunnel), Some(host)) if tunnel == host => (Some(tunnel), false),
                (Some(tunnel), Some(_)) => (Some(tunnel), true),
                (Some(tunnel), None) => (Some(tunnel), true),
                (None, host) => (host, false),
            };
            cfg.jump_host_id = Some(available[idx].id.clone());
            cfg.jump_host_manual = false;
            cfg.identity_override = override_flag;
            cfg.identity_file = final_identity;
        }
        None => {
            let base = if first.user.is_empty() {
                first.host.clone()
            } else {
                format!("{}@{}", first.user, first.host)
            };
            let host = JumpHost {
                id: uuid::Uuid::new_v4().to_string(),
                alias: unique_alias(&base, available, None),
                user: first.user.clone(),
                host: first.host.clone(),
                port: first.port,
                identity_file: cfg.identity_file.clone(),
                note: None,
            };
            cfg.jump_host_id = Some(host.id.clone());
            cfg.jump_host_manual = false;
            cfg.identity_override = false;
            available.push(host.clone());
            adopted.push(host);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{ForwardKind, ForwardSpec, Hop};

    fn config(id: &str, name: &str) -> TunnelConfig {
        TunnelConfig {
            id: id.to_string(),
            name: name.to_string(),
            raw_command: "ssh -L 5432:db:5432 jump".into(),
            jump_user: "user".into(),
            jump_host: "jump".into(),
            jump_port: 22,
            hops: vec![Hop { user: "user".into(), host: "jump".into(), port: 22 }],
            forwards: vec![ForwardSpec {
                local_port: 5432,
                remote_host: "db".into(),
                remote_port: 5432,
                kind: ForwardKind::Local,
                remote_bind: None,
            }],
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

    fn exported(id: &str, name: &str) -> ExportedTunnel {
        ExportedTunnel {
            config: config(id, name),
            secret: TunnelSecret::default(),
        }
    }

    #[test]
    fn split_new_passes_when_no_conflict() {        let existing = vec![config("a", "alpha")];
        let incoming = vec![exported("b", "beta")];
        let (to_import, skipped) = split_new(&existing, &incoming);
        assert_eq!(to_import.len(), 1);
        assert!(skipped.is_empty());
    }

    #[test]
    fn split_new_skips_on_name_conflict() {
        // Same name, different id: two machines created "the same" tunnel.
        let existing = vec![config("a", "alpha")];
        let incoming = vec![exported("z", "alpha")];
        let (to_import, skipped) = split_new(&existing, &incoming);
        assert!(to_import.is_empty());
        assert_eq!(skipped.len(), 1);
    }

    #[test]
    fn split_new_skips_on_id_conflict() {
        // Same id, different name: re-importing on the same machine.
        let existing = vec![config("a", "alpha")];
        let incoming = vec![exported("a", "renamed")];
        let (to_import, skipped) = split_new(&existing, &incoming);
        assert!(to_import.is_empty());
        assert_eq!(skipped.len(), 1);
    }

    #[test]
    fn export_file_roundtrips_without_secret() {
        let json = r#"{
            "format": "sshmgmt-tunnels",
            "version": 1,
            "exported_at": 1759180800,
            "tunnels": [
                { "config": {
                    "id": "a", "name": "alpha", "raw_command": "ssh",
                    "jump_user": "u", "jump_host": "h", "jump_port": 22,
                    "forwards": [], "bind_all": false,
                    "identity_file": null, "auto_reconnect": false
                } }
            ]
        }"#;
        let file: ExportFile = serde_json::from_str(json).unwrap();
        assert_eq!(file.format, EXPORT_FORMAT);
        assert_eq!(file.tunnels.len(), 1);
        assert!(file.tunnels[0].secret.password.is_none());
        assert!(file.tunnels[0].secret.target_user.is_none());
        // group_order is optional and defaults to None on older files.
        assert!(file.group_order.is_none());

        // Round-trip: serialize back and re-parse.
        let back: ExportFile = serde_json::from_str(&serde_json::to_string(&file).unwrap())
            .unwrap();
        assert_eq!(back.tunnels[0].config.id, "a");
    }

    #[test]
    fn export_file_roundtrips_with_group_order() {
        let json = r#"{
            "format": "sshmgmt-tunnels",
            "version": 1,
            "exported_at": 1759180800,
            "tunnels": [],
            "group_order": ["GI", "CD"]
        }"#;
        let file: ExportFile = serde_json::from_str(json).unwrap();
        assert_eq!(file.group_order, Some(vec!["GI".to_string(), "CD".to_string()]));

        let back: ExportFile = serde_json::from_str(&serde_json::to_string(&file).unwrap())
            .unwrap();
        assert_eq!(back.group_order, Some(vec!["GI".to_string(), "CD".to_string()]));
    }

    #[test]
    fn read_import_rejects_wrong_format() {
        let dir = std::env::temp_dir().join("portunnel-transfer-tests");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("wrong-format.json");
        std::fs::write(
            &path,
            r#"{"format": "something-else", "version": 1, "exported_at": 0, "tunnels": []}"#,
        )
        .unwrap();
        assert!(read_import(&path).is_err());
    }

    #[test]
    fn read_import_rejects_future_version() {
        let dir = std::env::temp_dir().join("portunnel-transfer-tests");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("future-version.json");
        std::fs::write(
            &path,
            r#"{"format": "sshmgmt-tunnels", "version": 99, "exported_at": 0, "tunnels": []}"#,
        )
        .unwrap();
        assert!(read_import(&path).is_err());
    }

    // ─── per-hop secrets (C5 / export-import) ───────────────────────────────

    #[test]
    fn secret_hop_passwords_default_empty_and_roundtrip() {
        assert!(TunnelSecret::default().hop_passwords.is_empty());

        let secret = TunnelSecret {
            password: Some("p1".into()),
            target_user: None,
            hop_passwords: vec![Some("p1".into()), None],
        };
        let back: TunnelSecret =
            serde_json::from_str(&serde_json::to_string(&secret).unwrap()).unwrap();
        assert_eq!(
            back.hop_passwords,
            vec![Some("p1".to_string()), None]
        );
        assert_eq!(back.password.as_deref(), Some("p1"));
    }

    #[test]
    fn legacy_export_without_hop_passwords_parses() {
        let secret: TunnelSecret =
            serde_json::from_str(r#"{"password":"p","target_user":"u"}"#).unwrap();
        assert_eq!(secret.password.as_deref(), Some("p"));
        assert_eq!(secret.target_user.as_deref(), Some("u"));
        assert!(secret.hop_passwords.is_empty());
    }

    #[test]
    fn multi_hop_export_keeps_hops_order() {
        // Structural assertion only — building an export reads the keychain.
        let secret = TunnelSecret {
            password: Some("first".into()),
            target_user: None,
            hop_passwords: vec![Some("first".into()), Some("second".into())],
        };
        let value = serde_json::to_value(&secret).unwrap();

        assert_eq!(value["password"], "first");
        let passwords = value["hop_passwords"].as_array().unwrap();
        assert_eq!(passwords.len(), 2);
        assert_eq!(passwords[0], "first");
        assert_eq!(passwords[1], "second");
    }

    // ─── labels in exports (R5.4) ────────────────────────────────────────────

    #[test]
    fn legacy_export_without_labels_imports_empty() {
        let json = r#"{
            "format": "sshmgmt-tunnels",
            "version": 1,
            "exported_at": 0,
            "tunnels": [
                { "config": {
                    "id": "a", "name": "alpha", "raw_command": "ssh",
                    "jump_user": "u", "jump_host": "h", "jump_port": 22,
                    "forwards": [], "bind_all": false,
                    "identity_file": null, "auto_reconnect": false
                } }
            ]
        }"#;
        let file: ExportFile = serde_json::from_str(json).unwrap();
        assert!(file.tunnels[0].config.labels.is_empty());
    }

    #[test]
    fn export_roundtrips_labels() {
        let mut cfg = config("a", "alpha");
        cfg.labels = vec!["Dev".into(), "prod".into()];
        let file = ExportFile {
            format: EXPORT_FORMAT.to_string(),
            version: EXPORT_VERSION,
            exported_at: 0,
            tunnels: vec![ExportedTunnel {
                config: cfg,
                secret: TunnelSecret::default(),
            }],
            group_order: None,
            jump_hosts: Vec::new(),
        };
        let back: ExportFile =
            serde_json::from_str(&serde_json::to_string(&file).unwrap()).unwrap();
        assert_eq!(
            back.tunnels[0].config.labels,
            vec!["Dev".to_string(), "prod".to_string()]
        );
    }

    #[test]
    fn export_version_is_2() {
        assert_eq!(EXPORT_VERSION, 2);
    }

    // ─── jump host library (B8) ─────────────────────────────────────────────

    fn host(id: &str, alias: &str, user: &str, host: &str, port: u16) -> JumpHost {
        JumpHost {
            id: id.into(),
            alias: alias.into(),
            user: user.into(),
            host: host.into(),
            port,
            identity_file: None,
            note: None,
        }
    }

    fn config_with_id(id: &str, name: &str) -> TunnelConfig {
        let mut cfg = config(id, name);
        cfg.id = id.into();
        cfg.name = name.into();
        cfg
    }

    #[test]
    fn v1_export_without_jump_hosts_parses_empty() {
        let json = r#"{
            "format": "sshmgmt-tunnels",
            "version": 1,
            "exported_at": 0,
            "tunnels": []
        }"#;
        let file: ExportFile = serde_json::from_str(json).unwrap();
        assert!(file.jump_hosts.is_empty());
    }

    #[test]
    fn export_roundtrips_jump_hosts_and_tunnel_links() {
        let mut cfg = config("a", "alpha");
        cfg.jump_host_id = Some("h1".into());
        cfg.identity_override = true;
        let file = ExportFile {
            format: EXPORT_FORMAT.to_string(),
            version: EXPORT_VERSION,
            exported_at: 0,
            tunnels: vec![ExportedTunnel {
                config: cfg,
                secret: TunnelSecret::default(),
            }],
            group_order: None,
            jump_hosts: vec![host("h1", "Ops", "u", "jump", 2222)],
        };
        let back: ExportFile =
            serde_json::from_str(&serde_json::to_string(&file).unwrap()).unwrap();
        assert_eq!(back.jump_hosts.len(), 1);
        assert_eq!(back.jump_hosts[0].alias, "Ops");
        assert_eq!(back.tunnels[0].config.jump_host_id.as_deref(), Some("h1"));
        assert!(back.tunnels[0].config.identity_override);
    }

    #[test]
    fn read_import_rejects_version_3() {
        let dir = std::env::temp_dir().join("portunnel-transfer-tests");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("version-3.json");
        std::fs::write(
            &path,
            r#"{"format": "sshmgmt-tunnels", "version": 3, "exported_at": 0, "tunnels": []}"#,
        )
        .unwrap();
        match read_import(&path) {
            Err(Msg::ImportUnsupportedVersion { version, max_version }) => {
                assert_eq!(version, 3);
                assert_eq!(max_version, 2);
            }
            other => panic!("expected ImportUnsupportedVersion, got {other:?}"),
        }
    }

    #[test]
    fn plan_import_skips_existing_id() {
        let local = vec![host("h1", "Ops", "u", "jump", 22)];
        let incoming = vec![
            host("h1", "Renamed", "u", "other", 22),
            host("h2", "Dev", "u", "dev", 22),
        ];
        let plan = plan_jump_host_import(&local, &incoming);
        assert_eq!(plan.skipped, 1);
        assert_eq!(plan.to_add.len(), 1);
        assert_eq!(plan.to_add[0].id, "h2");
        // The local entry is never overwritten.
        assert_eq!(plan.to_add[0].alias, "Dev");
    }

    #[test]
    fn plan_import_disambiguates_alias_case_insensitively() {
        let local = vec![host("h1", "Ops", "u", "jump", 22)];
        let incoming = vec![host("h2", "ops", "u", "other", 22)];
        let plan = plan_jump_host_import(&local, &incoming);
        assert_eq!(plan.to_add.len(), 1);
        assert_eq!(plan.to_add[0].id, "h2");
        assert_eq!(plan.to_add[0].alias, "ops-2");
        assert_eq!(plan.aliased, 1);
    }

    #[test]
    fn plan_import_same_file_is_idempotent() {
        let local_hosts = vec![host("h1", "Ops", "u", "jump", 22)];
        let local_tunnels = vec![config_with_id("t1", "alpha")];
        let incoming_hosts = vec![host("h2", "Dev", "u", "dev", 22)];
        let incoming = vec![ExportedTunnel {
            config: config_with_id("t1", "alpha"),
            secret: TunnelSecret::default(),
        }];

        // First import: host h2 is added.
        let plan = plan_jump_host_import(&local_hosts, &incoming_hosts);
        assert_eq!(plan.to_add.len(), 1);
        let mut merged_hosts = local_hosts.clone();
        merged_hosts.extend(plan.to_add);

        // Second import of the same file: host and tunnel both skipped.
        let plan2 = plan_jump_host_import(&merged_hosts, &incoming_hosts);
        assert!(plan2.to_add.is_empty());
        assert_eq!(plan2.skipped, 1);
        let (to_import, skipped, adopted) =
            plan_tunnel_import(&local_tunnels, &incoming, &merged_hosts, &incoming_hosts);
        assert!(to_import.is_empty());
        assert_eq!(skipped.len(), 1);
        assert!(adopted.is_empty());
    }

    #[test]
    fn plan_import_v1_generates_hosts_by_user_host_port() {
        let existing: Vec<TunnelConfig> = Vec::new();
        let mut first = config_with_id("t1", "one");
        first.jump_user = "ops".into();
        first.jump_host = "jump".into();
        first.jump_port = 22;
        first.hops.clear();
        let mut second = config_with_id("t2", "two");
        second.jump_user = "ops".into();
        second.jump_host = "jump".into();
        second.jump_port = 22;
        second.hops.clear();
        let incoming = vec![
            ExportedTunnel { config: first, secret: TunnelSecret::default() },
            ExportedTunnel { config: second, secret: TunnelSecret::default() },
        ];

        let (to_import, skipped, adopted) =
            plan_tunnel_import(&existing, &incoming, &[], &[]);
        assert_eq!(to_import.len(), 2);
        assert!(skipped.is_empty());
        assert_eq!(adopted.len(), 1);
        assert_eq!(adopted[0].alias, "ops@jump");
        let id = to_import[0].config.jump_host_id.clone().unwrap();
        assert_eq!(to_import[1].config.jump_host_id.as_deref(), Some(id.as_str()));
        assert_eq!(to_import[0].config.hops.len(), 1);
    }

    #[test]
    fn plan_import_v2_dangling_link_becomes_manual() {
        let mut cfg = config_with_id("t1", "alpha");
        cfg.jump_host_id = Some("missing".into());
        cfg.jump_user = "keep".into();
        cfg.jump_host = "keep-host".into();
        cfg.jump_port = 2200;
        cfg.hops.clear();
        let incoming = vec![ExportedTunnel {
            config: cfg,
            secret: TunnelSecret::default(),
        }];
        let (to_import, _, adopted) =
            plan_tunnel_import(&[], &incoming, &[], &[]);
        assert_eq!(to_import.len(), 1);
        assert_eq!(to_import[0].config.jump_host_id, None);
        assert!(to_import[0].config.jump_host_manual);
        assert_eq!(to_import[0].config.jump_host, "keep-host");
        assert_eq!(to_import[0].config.jump_port, 2200);
        assert!(adopted.is_empty());
    }

    #[test]
    fn plan_import_v2_relinks_and_rematerializes_snapshot() {
        let local_host = host("h1", "Ops", "new-user", "new-host", 2222);
        let mut cfg = config_with_id("t1", "alpha");
        cfg.jump_host_id = Some("h1".into());
        cfg.jump_user = "old-user".into();
        cfg.jump_host = "old-host".into();
        cfg.jump_port = 22;
        cfg.identity_override = false;
        cfg.identity_file = Some("/old".into());
        let incoming = vec![ExportedTunnel {
            config: cfg,
            secret: TunnelSecret::default(),
        }];
        let (to_import, _, _) =
            plan_tunnel_import(&[], &incoming, &[local_host.clone()], &[]);
        let c = &to_import[0].config;
        assert_eq!(c.jump_host_id.as_deref(), Some("h1"));
        assert_eq!(c.jump_host, "new-host");
        assert_eq!(c.jump_port, 2222);
        assert_eq!(c.hops[0].user, "new-user");
        assert!(!c.jump_host_manual);
    }

    #[test]
    fn export_import_roundtrip_empty_dir() {
        // Pure data-layer equivalent of exporting from one library and
        // importing into an empty local state; no keychain is touched.
        let hosts = vec![
            host("h1", "Ops", "ops", "jump", 22),
            host("h2", "Dev", "dev", "dev-jump", 2222),
        ];
        let mut cfg = config("t1", "alpha");
        cfg.jump_host_id = Some("h2".into());
        cfg.jump_user = "dev".into();
        cfg.jump_host = "dev-jump".into();
        cfg.jump_port = 2222;
        cfg.hops = vec![crate::model::Hop {
            user: "dev".into(),
            host: "dev-jump".into(),
            port: 2222,
        }];
        let file = ExportFile {
            format: EXPORT_FORMAT.to_string(),
            version: EXPORT_VERSION,
            exported_at: 0,
            tunnels: vec![ExportedTunnel {
                config: cfg,
                secret: TunnelSecret::default(),
            }],
            group_order: None,
            jump_hosts: hosts.clone(),
        };

        // Serialize → parse → plan against an empty local directory.
        let parsed: ExportFile =
            serde_json::from_str(&serde_json::to_string(&file).unwrap()).unwrap();
        assert_eq!(parsed.version, 2);
        let host_plan = plan_jump_host_import(&[], &parsed.jump_hosts);
        assert_eq!(host_plan.to_add.len(), 2);
        let (to_import, skipped, adopted) =
            plan_tunnel_import(&[], &parsed.tunnels, &[], &parsed.jump_hosts);
        assert_eq!(to_import.len(), 1);
        assert!(skipped.is_empty());
        assert!(adopted.is_empty());
        let linked = &to_import[0].config;
        assert_eq!(linked.jump_host_id.as_deref(), Some("h2"));
        assert_eq!(linked.jump_host, "dev-jump");
        assert_eq!(linked.jump_port, 2222);
        assert_eq!(linked.hops[0].user, "dev");
    }
}
