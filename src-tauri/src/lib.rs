mod commands;
mod known_hosts;
mod lightweight;
mod manager;
mod model;
mod parser;
mod probe;
pub(crate) mod socks;
mod startup;
mod store;
mod transfer;
mod tray_menu;
mod tray_status;
mod tunnel;

use commands::AppManager;
use manager::TunnelManager;
use model::{Msg, TunnelConfig};
use store::load_tunnels;
use tauri::{
    menu::{IsMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, WindowEvent,
};
use tokio::sync::Mutex as TokioMutex;

/// Initialize tracing to stderr and a daily-rolled file under the data dir.
///
/// MUST run after `store::migrate_legacy_data_dir`: the rolling appender
/// creates `config_dir/logs`, and creating `config_dir` before the migration
/// would make the legacy three-state check never fire again.
///
/// File logging is best-effort: if the directory cannot be created (read-only
/// home, permissions), the app falls back to stderr only and keeps starting.
/// The appender is synchronous on purpose — quitting goes through
/// `app.exit(0)`, which does not guarantee a `non_blocking` worker guard is
/// dropped, so buffered tail logs could be lost.
fn init_logging() {
    use tracing_subscriber::layer::SubscriberExt;
    use tracing_subscriber::util::SubscriberInitExt;

    let filter = || {
        tracing_subscriber::EnvFilter::try_from_default_env()
            .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("portunnel=debug"))
    };

    let file_layer = match tracing_appender::rolling::Builder::new()
        .rotation(tracing_appender::rolling::Rotation::DAILY)
        .filename_prefix("portunnel")
        .filename_suffix("log")
        .max_log_files(7)
        .build(store::log_dir())
    {
        Ok(appender) => Some(
            tracing_subscriber::fmt::layer()
                // The file gets no ANSI escapes; stderr keeps terminal colors.
                .with_ansi(false)
                .with_writer(appender),
        ),
        Err(e) => {
            tracing_subscriber::registry()
                .with(filter())
                .with(tracing_subscriber::fmt::layer().with_writer(std::io::stderr))
                .init();
            tracing::warn!(
                "file logging disabled ({}): {}",
                store::log_dir().display(),
                e
            );
            return;
        }
    };

    tracing_subscriber::registry()
        .with(filter())
        .with(tracing_subscriber::fmt::layer().with_writer(std::io::stderr))
        .with(file_layer)
        .init();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Earliest possible point: decides whether this is a silent login launch
    // (autostart flag) or a manual one.
    startup::record_launch_kind();

    // Earliest possible point: must precede logging (whose rolling appender
    // creates config_dir/logs) and any load_tunnels()/save_*(), because both
    // would create the config dir and defeat the three-state legacy-dir check.
    let migration_warning = store::migrate_legacy_data_dir();

    init_logging();

    // Only now can the migration result be logged and handed to the frontend.
    if let Some(warning) = migration_warning {
        tracing::warn!("legacy data dir migration: {:?}", warning);
        store::set_startup_warning(warning);
    }

    let mut tunnels = load_tunnels();
    let mut hosts = store::load_jump_hosts();
    // Compute every startup fix on memory first, then persist once. A failed
    // save leaves the files untouched (the next start retries) and surfaces a
    // structured warning when no earlier startup warning claimed the slot.
    let env_changed = migrate_env_case(&mut tunnels);
    let hops_changed = migrate_hops(&mut tunnels);
    let jump_changed = model::reconcile_jump_hosts(&mut tunnels, &mut hosts);
    if env_changed || hops_changed || jump_changed {
        if let Err(e) = store::save_jump_hosts_and_tunnels(&hosts, &tunnels) {
            tracing::warn!("startup migration failed: {}", e);
            store::set_startup_warning(Msg::JumpHostMigrationFailed {
                detail: e.to_string(),
            });
        }
    }
    let manager = TunnelManager::new(tunnels, hosts);
    // The tray mirror reads the live state without the async manager lock, so
    // it keeps its own handle to the same map.
    let tray_state_map = manager.state_map.clone();

    // Release-only single-instance guard and launch-at-login registration.
    // Both must stay out of development builds: the single-instance lock is
    // keyed by the app identifier (a dev process would hand off to an installed
    // release build and exit), and autostart would register the debug binary.
    // The single-instance plugin must be registered before every other plugin.
    let builder = tauri::Builder::default();
    #[cfg(not(debug_assertions))]
    let builder = builder
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if !startup::has_autostart_flag(args) {
                lightweight::apply_and_notify(app, false);
            }
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![startup::AUTOSTART_FLAG]),
        ));
    // Development builds do not register either plugin; this keeps both crate
    // dependencies referenced so Cargo's unused-dependency lint stays quiet.
    #[cfg(debug_assertions)]
    {
        use tauri_plugin_autostart as _;
        use tauri_plugin_single_instance as _;
    }
    let builder = builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // Remember the main window's position, size and maximized state across
        // restarts. Fullscreen and visibility are deliberately NOT persisted:
        // fullscreen is owned by lightweight mode's own restore logic, and
        // visibility is owned by lightweight mode / minimize-to-tray.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::POSITION
                        | tauri_plugin_window_state::StateFlags::SIZE
                        | tauri_plugin_window_state::StateFlags::MAXIMIZED,
                )
                .build(),
        )
        .manage(TokioMutex::new(manager) as AppManager)
        .manage(tray_menu::TrayMenuItems::default())
        .manage(tray_status::TrayStatus::new(tray_state_map));

    // On macOS the default menu's predefined Quit is `terminate:`, which
    // bypasses every Tauri exit hook (including CloseRequested). Replace it
    // with a custom menu so quitting goes through our dispatcher. On other
    // platforms this must stay off or the window grows a menu bar.
    #[cfg(target_os = "macos")]
    let builder = builder.menu(build_app_menu);

    builder
        .setup(|app| {
            // Release only: query the OS autostart registration (and refresh
            // the path if already registered) before building the tray menu so
            // its initial checkmark/enabled state is right.
            startup::init(app.handle());
            setup_tray(app)?;
            setup_window_events(app);

            // Launch kind decides the initial window state; the main window is
            // declared hidden (visible: false) so neither a silent login launch
            // nor a rejected second instance flashes a window first. Both paths
            // run after the tray menu exists so item handles are registered.
            if startup::is_login_launch() {
                // Silent login launch: enter lightweight mode (window stays
                // hidden, app-bar icon hidden, only the tray remains).
                lightweight::apply_and_notify(app.handle(), true);
            } else if let Some(win) = app.get_webview_window("main") {
                if let Err(e) = win.show() {
                    tracing::warn!("failed to show main window at startup: {}", e);
                }
                if let Err(e) = win.set_focus() {
                    tracing::warn!("failed to focus main window at startup: {}", e);
                }
            }

            // Auto-detect tunnels already up on this machine (app leftover or a
            // manual `ssh -L` in a terminal) and reflect them as connected.
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                // Give the webview time to mount and attach its event listener so
                // the state-changed emits are not missed.
                tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
                let mgr = handle.state::<AppManager>();
                mgr.lock().await.detect_existing(&handle).await;
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_tunnels,
            commands::get_startup_warning,
            commands::get_data_dir,
            commands::get_log_dir,
            commands::open_log_dir,
            commands::list_jump_hosts,
            commands::add_jump_host,
            commands::update_jump_host,
            commands::delete_jump_host,
            commands::start_jump_test,
            commands::cancel_jump_test,
            commands::clear_jump_password,
            commands::jump_has_saved_password,
            commands::list_authorized_keys,
            commands::delete_authorized_keys,
            commands::upload_authorized_key,
            commands::replace_authorized_key,
            commands::close_jump_panel,
            commands::parse_command,
            commands::add_tunnel,
            commands::update_tunnel,
            commands::delete_tunnel,
            commands::connect_tunnel,
            commands::disconnect_tunnel,
            commands::reconnect_tunnel,
            commands::submit_password,
            commands::submit_passphrase,
            commands::cancel_passphrase,
            commands::submit_host_key,
            commands::cancel_host_key,
            commands::list_public_keys,
            commands::list_private_keys,
            commands::identity_path_exists,
            commands::delete_saved_password,
            commands::export_tunnels,
            commands::import_tunnels,
            commands::get_group_order,
            commands::set_group_order,
            commands::get_collapsed_groups,
            commands::set_collapsed_groups,
            commands::rebuild_tray,
            commands::set_tray_tooltip,
            commands::set_window_title,
            commands::set_lightweight_mode,
            commands::minimize_to_tray,
            commands::quit_app,
        ])
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|app, event| {
            // Dock icon click or relaunch while hidden: bring the window back.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                lightweight::apply_and_notify(app, false);
            }
            #[cfg(not(target_os = "macos"))]
            let _ = event;
        });
}

// ─── 一次性数据迁移 ────────────────────────────────────────────────────────────

// One-time migration: fold legacy lowercase environment names ("qa"/"prod")
// into their uppercase form so they merge with existing entries. Returns
// whether anything changed; the caller persists all startup fixes at once.
fn migrate_env_case(tunnels: &mut [TunnelConfig]) -> bool {
    let mut changed = false;
    for c in tunnels.iter_mut() {
        if let Some(env) = &c.environment {
            let up = env.trim().to_uppercase();
            if !up.is_empty() && env != &up {
                c.environment = Some(up);
                changed = true;
            } else if up.is_empty() {
                // An empty/whitespace environment is the same as "not set".
                c.environment = None;
                changed = true;
            }
        }
    }
    changed
}

// One-time migration: give configs written before the `hops` field existed an
// explicit hop chain (and repair a drifted legacy mirror). Idempotent via
// `ensure_hops`, so the file is rewritten only when something changed.
fn migrate_hops(tunnels: &mut [TunnelConfig]) -> bool {
    let mut changed = false;
    for c in tunnels.iter_mut() {
        if c.ensure_hops() {
            changed = true;
        }
    }
    changed
}

// ─── 系统托盘 ──────────────────────────────────────────────────────────────────

use commands::TrayLabels;
use tauri::Wry;

/// macOS application menu. Mirrors `tauri::menu::Menu::default` item for item,
/// except the predefined Quit: that one is `terminate:`, which skips every
/// Tauri exit hook, so it is replaced with a custom item routed through the
/// single menu dispatcher. The Edit submenu must stay: WKWebView's
/// Cmd+C/V/Z/A depend on it. The Window / Help ids must stay too, because
/// `init_app_menu` registers those menus with NSApp by id.
#[cfg(target_os = "macos")]
fn build_app_menu(app: &tauri::AppHandle) -> tauri::Result<Menu<Wry>> {
    use tauri::menu::{
        AboutMetadata, PredefinedMenuItem, Submenu, HELP_SUBMENU_ID, WINDOW_SUBMENU_ID,
    };

    let pkg = app.package_info();
    let name = pkg.name.clone();
    let about = AboutMetadata {
        name: Some(name.clone()),
        version: Some(pkg.version.to_string()),
        copyright: app.config().bundle.copyright.clone(),
        authors: app.config().bundle.publisher.clone().map(|p| vec![p]),
        ..Default::default()
    };
    // A fresh separator per slot: one instance cannot appear twice.
    let sep = || PredefinedMenuItem::separator(app);

    let app_sub = Submenu::with_items(
        app,
        &name,
        true,
        &[
            &PredefinedMenuItem::about(app, None, Some(about))?,
            &sep()?,
            &PredefinedMenuItem::services(app, None)?,
            &sep()?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &sep()?,
            // NOT PredefinedMenuItem::quit(): see the doc comment above.
            &MenuItem::with_id(
                app,
                "quit",
                format!("Quit {name}"),
                true,
                Some("CmdOrCtrl+Shift+Q"),
            )?,
        ],
    )?;
    let file = Submenu::with_items(
        app,
        "File",
        true,
        &[&PredefinedMenuItem::close_window(app, None)?],
    )?;
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &sep()?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let view = Submenu::with_items(
        app,
        "View",
        true,
        &[&PredefinedMenuItem::fullscreen(app, None)?],
    )?;
    let window = Submenu::with_id_and_items(
        app,
        WINDOW_SUBMENU_ID,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, None)?,
            &sep()?,
            // Cmd+W → CloseRequested → lightweight mode.
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;
    let help = Submenu::with_id_and_items(app, HELP_SUBMENU_ID, "Help", true, &[])?;

    Menu::with_items(app, &[&app_sub, &file, &edit, &view, &window, &help])
}

/// Build the tray menu from the given labels. Menu item ids are stable
/// ("show"/"failed"/"connect_all"/"disconnect_all"/"autostart"/"lightweight"/
/// "update"/"quit") regardless of language — `on_menu_event` dispatches on
/// ids, so language switches never touch event handling. "failed" and "update"
/// appear only when their label is present; "autostart" is compiled only into
/// release builds. Used both for the startup fallback (hardcoded zh, replaced
/// by the frontend's sync moments after mount) and by rebuild_tray.
pub(crate) fn build_tray_menu(
    app: &tauri::AppHandle,
    l: &TrayLabels,
) -> tauri::Result<Menu<Wry>> {
    let show_item = MenuItem::with_id(app, "show", &l.show, true, None::<&str>)?;
    let failed_item = match &l.failed {
        Some(label) => Some(MenuItem::with_id(app, "failed", label, true, None::<&str>)?),
        None => None,
    };
    let connect_all_item =
        MenuItem::with_id(app, "connect_all", &l.connect_all, true, None::<&str>)?;
    // Disabled when every tunnel is disconnected; kept in sync by
    // `tray_status::refresh` and initialised from the live state map here.
    let disconnect_all_item = MenuItem::with_id(
        app,
        "disconnect_all",
        &l.disconnect_all,
        tray_status::any_active(app),
        None::<&str>,
    )?;
    // Release only: a checkmark says the OS registration exists; disabled when
    // the autostart API could not be queried at startup.
    #[cfg(not(debug_assertions))]
    let autostart_item = Some(MenuItem::with_id(
        app,
        "autostart",
        startup::menu_label(&l.autostart),
        startup::is_available(),
        None::<&str>,
    )?);
    #[cfg(debug_assertions)]
    let autostart_item: Option<MenuItem<Wry>> = None;
    // Disabled while lightweight mode is on: a state indicator only, so
    // leaving lightweight mode goes through "show main window". The initial
    // value must reflect the current state because `rebuild_tray` (language
    // switch) can rebuild the menu at any time; afterwards the runtime state
    // is kept in sync by `lightweight::sync_menu_item`.
    let lightweight_item = MenuItem::with_id(
        app,
        "lightweight",
        lightweight::menu_label(&l.lightweight),
        !lightweight::is_enabled(),
        None::<&str>,
    )?;
    let update_item = match &l.update {
        Some(label) => Some(MenuItem::with_id(app, "update", label, true, None::<&str>)?),
        None => None,
    };
    let sep = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, "quit", &l.quit, true, None::<&str>)?;

    // A rebuilt menu invalidates the previous item handles, so always overwrite
    // the managed slots with the new ones.
    {
        let state = app.state::<tray_menu::TrayMenuItems>();
        let slots: [&std::sync::Mutex<Option<MenuItem<Wry>>>; 3] = [
            &state.lightweight,
            &state.disconnect_all,
            &state.autostart,
        ];
        let values: [Option<MenuItem<Wry>>; 3] = [
            Some(lightweight_item.clone()),
            Some(disconnect_all_item.clone()),
            autostart_item.clone(),
        ];
        for (slot, value) in slots.into_iter().zip(values) {
            if let Ok(mut guard) = slot.lock() {
                *guard = value;
            }
        }
    }

    // Order: show, failed, connect all, disconnect all, autostart, lightweight,
    // update, separator, quit. Conditional items appear only when present.
    let mut items: Vec<&dyn IsMenuItem<Wry>> = vec![&show_item];
    if let Some(item) = &failed_item {
        items.push(item);
    }
    items.push(&connect_all_item);
    items.push(&disconnect_all_item);
    if let Some(item) = &autostart_item {
        items.push(item);
    }
    items.push(&lightweight_item);
    if let Some(item) = &update_item {
        items.push(item);
    }
    items.push(&sep);
    items.push(&quit_item);
    Menu::with_items(app, &items)
}

fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    // Startup fallback labels (zh). The frontend calls rebuild_tray with the
    // user's language right after mount; English users may see zh for the
    // first 1-2 seconds (adjudication A2/G4, risk R4).
    let labels = TrayLabels {
        show: "显示主窗口".into(),
        failed: None,
        connect_all: "全部连接".into(),
        disconnect_all: "全部断开".into(),
        autostart: "登录时启动".into(),
        lightweight: "轻量模式".into(),
        update: None,
        quit: "退出".into(),
        tooltip: "SSH 隧道管理器".into(),
    };
    let menu = build_tray_menu(app.handle(), &labels)?;

    // The plain logo at native tray resolution (tray_status.rs); falls back to
    // the bundled window icon if composing failed.
    let icon = tray_status::idle_icon()
        .or_else(|| app.default_window_icon().cloned())
        .ok_or(tauri::Error::InvalidWindowHandle)?;

    TrayIconBuilder::with_id("main")
        .icon(icon)
        .menu(&menu)
        .tooltip(&labels.tooltip)
        // Left click toggles the window; the menu opens on right click only.
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                lightweight::toggle_window(app);
            }
        })
        // The single menu-event dispatcher: app-menu and tray-menu events all
        // arrive here, so never register a second one.
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => {
                lightweight::apply_and_notify(app, false);
            }
            // Jump straight to the failed tunnels: show the window, then let
            // the frontend switch to the tunnel page and the failed filter.
            "failed" => {
                lightweight::apply_and_notify(app, false);
                let _ = app.emit("tray://view-failed", ());
            }
            // The update item only brings the window forward (the update bar
            // is visible on every page); it never starts a download/install.
            "update" => {
                lightweight::apply_and_notify(app, false);
            }
            // Toggle the OS autostart registration; failures surface as a
            // persistent error banner and leave the checkmark unchanged.
            "autostart" => {
                if let Err(msg) = startup::toggle(app) {
                    tracing::error!("autostart toggle failed: {:?}", msg);
                    tunnel::emit_notice(app, "autostart", "error", &msg);
                }
            }
            // Tray quick actions: bulk connect / disconnect without waking the
            // window. The manager lock is async, so the work runs on a spawned
            // task; both helpers reuse the per-tunnel code paths.
            "connect_all" => {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    let mgr = app.state::<AppManager>();
                    commands::connect_all(mgr.inner(), &app).await;
                });
            }
            "disconnect_all" => {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    let mgr = app.state::<AppManager>();
                    commands::disconnect_all(mgr.inner(), &app).await;
                });
            }
            // Toggle against the backend flag (authoritative) and re-sync the
            // checkmark text afterwards.
            "lightweight" => {
                let target = !lightweight::is_enabled();
                lightweight::apply_and_notify(app, target);
                lightweight::sync_menu_item(app);
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .build(app)?;

    Ok(())
}

// ─── Window events: close → lightweight mode, minimize → hide ─────────────────

fn setup_window_events(app: &tauri::App) {
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    let win_clone = win.clone();
    let handle = app.handle().clone();
    win.on_window_event(move |event| match event {
        // The close button and Cmd+W (close_window) both land here. Preventing
        // the close and entering lightweight mode keeps the webview alive.
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            lightweight::apply_and_notify(&handle, true);
        }
        // Focused(false) fires when the window loses focus, which includes
        // minimize. We check is_minimized() after a short delay to distinguish
        // minimize from a plain focus-switch.
        WindowEvent::Focused(false) => {
            let w = win_clone.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                if w.is_minimized().unwrap_or(false) {
                    let _ = w.hide();
                }
            });
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use model::{ForwardKind, ForwardSpec, Hop};

    /// A config as written by v1.4 and earlier: no `hops`, legacy fields only.
    fn legacy_config(id: &str) -> TunnelConfig {
        TunnelConfig {
            id: id.to_string(),
            name: "t".into(),
            raw_command: "ssh -L 1:h:2 jump".into(),
            jump_user: "u".into(),
            jump_host: "jump".into(),
            jump_port: 2222,
            hops: Vec::new(),
            forwards: vec![ForwardSpec {
                local_port: 1,
                remote_host: "h".into(),
                remote_port: 2,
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

    #[test]
    fn migrate_hops_builds_single_hop_from_legacy() {
        let mut tunnels = vec![legacy_config("a")];

        assert!(migrate_hops(&mut tunnels));
        assert_eq!(
            tunnels[0].hops,
            vec![Hop { user: "u".into(), host: "jump".into(), port: 2222 }]
        );
    }

    #[test]
    fn migrate_hops_idempotent_second_run_false() {
        let mut tunnels = vec![legacy_config("a")];

        assert!(migrate_hops(&mut tunnels));
        assert!(!migrate_hops(&mut tunnels));
    }
}
