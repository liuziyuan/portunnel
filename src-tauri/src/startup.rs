//! Launch-at-login (autostart) and launch-kind detection.
//!
//! Release builds register a login item carrying `AUTOSTART_FLAG`. At the very
//! start of the process the flag decides whether this is a silent login launch
//! (enters lightweight mode) or a manual launch (shows the main window).
//! Development builds never register the autostart plugin and always behave as
//! a manual launch, so `npm run tauri dev` can run alongside an installed app
//! and never writes `target/debug` into the login item.
//!
//! Whether autostart is enabled is owned by the OS registration, not by a
//! saved preference. A failed query or toggle degrades the menu item to
//! disabled instead of blocking startup.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

use tauri::AppHandle;

use crate::model::Msg;
use crate::tray_menu::checkmark_label;

/// Argument appended to the login item's command line so a silent login
/// launch is distinguishable from a manual one.
pub const AUTOSTART_FLAG: &str = "--autostart";

static LOGIN_LAUNCH: OnceLock<bool> = OnceLock::new();
/// Whether the autostart API could be queried at startup (release only).
#[cfg_attr(debug_assertions, allow(dead_code))]
static AVAILABLE: AtomicBool = AtomicBool::new(false);
/// Last known OS registration state (release only).
#[cfg_attr(debug_assertions, allow(dead_code))]
static ENABLED: AtomicBool = AtomicBool::new(false);

pub fn has_autostart_flag<I>(args: I) -> bool
where
    I: IntoIterator<Item = String>,
{
    args.into_iter().any(|a| a == AUTOSTART_FLAG)
}

/// Read the launch kind once, at the earliest point of `run()`. Development
/// builds always count as a manual launch, even if the flag is passed.
pub fn record_launch_kind() {
    let has_flag = has_autostart_flag(std::env::args());
    let login = !cfg!(debug_assertions) && has_flag;
    LOGIN_LAUNCH.get_or_init(|| login);
}

pub fn is_login_launch() -> bool {
    LOGIN_LAUNCH.get().copied().unwrap_or(false)
}

#[cfg_attr(debug_assertions, allow(dead_code))]
pub fn is_available() -> bool {
    AVAILABLE.load(Ordering::SeqCst)
}

#[cfg_attr(debug_assertions, allow(dead_code))]
pub fn is_enabled() -> bool {
    ENABLED.load(Ordering::SeqCst)
}

/// Tray label with a leading checkmark while the OS registration exists.
#[cfg_attr(debug_assertions, allow(dead_code))]
pub fn menu_label(base: &str) -> String {
    checkmark_label(base, is_enabled())
}

/// Query the OS registration once at startup. When already registered, write
/// it again with the current executable path so moving the app heals itself.
/// Any failure only logs and leaves the menu item disabled (release only; the
/// dev build has no autostart plugin registered at all).
pub fn init(app: &AppHandle) {
    #[cfg(not(debug_assertions))]
    {
        use tauri_plugin_autostart::ManagerExt;
        let ext = app.autolaunch();
        match ext.is_enabled() {
            Ok(enabled) => {
                AVAILABLE.store(true, Ordering::SeqCst);
                ENABLED.store(enabled, Ordering::SeqCst);
                if enabled {
                    if let Err(e) = ext.enable() {
                        tracing::warn!("autostart: failed to refresh registration: {}", e);
                    }
                }
            }
            Err(e) => {
                tracing::warn!("autostart: unavailable: {}", e);
                AVAILABLE.store(false, Ordering::SeqCst);
                ENABLED.store(false, Ordering::SeqCst);
            }
        }
    }
    #[cfg(debug_assertions)]
    let _ = app;
}

/// Toggle the OS registration. The OS query is the source of truth; on
/// success the cached state and the tray item are updated, on failure the
/// checkmark stays put and the error is returned for a persistent banner.
pub fn toggle(app: &AppHandle) -> Result<(), Msg> {
    #[cfg(not(debug_assertions))]
    {
        use tauri_plugin_autostart::ManagerExt;
        let ext = app.autolaunch();
        let currently = ext
            .is_enabled()
            .map_err(|e| Msg::AutostartFailed {
                detail: e.to_string(),
            })?;
        let result = if currently { ext.disable() } else { ext.enable() };
        result.map_err(|e| Msg::AutostartFailed {
            detail: e.to_string(),
        })?;
        AVAILABLE.store(true, Ordering::SeqCst);
        ENABLED.store(!currently, Ordering::SeqCst);
        sync_menu_item(app);
        Ok(())
    }
    #[cfg(debug_assertions)]
    {
        let _ = app;
        Err(Msg::AutostartFailed {
            detail: "autostart is disabled in development builds".into(),
        })
    }
}

/// Write the cached registration state back into the tray item. Clone the
/// handle and release the lock before `set_text` / `set_enabled` (they
/// dispatch to the main thread and wait; see `tray_menu.rs`).
#[cfg_attr(debug_assertions, allow(dead_code))]
pub fn sync_menu_item(app: &AppHandle) {
    use tauri::Manager;
    let item = {
        let state = app.state::<crate::tray_menu::TrayMenuItems>();
        let handle = match state.autostart.lock() {
            Ok(slot) => slot.clone(),
            Err(_) => None,
        };
        handle
    };
    if let Some(item) = item {
        let current = item.text().unwrap_or_default();
        if let Err(e) = item.set_text(checkmark_label(&current, is_enabled())) {
            tracing::warn!("autostart: failed to sync tray item text: {}", e);
        }
        if let Err(e) = item.set_enabled(is_available()) {
            tracing::warn!("autostart: failed to sync tray item state: {}", e);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_the_autostart_flag_anywhere_in_args() {
        let args = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(has_autostart_flag(args(&["portunnel", AUTOSTART_FLAG])));
        assert!(has_autostart_flag(args(&[AUTOSTART_FLAG])));
        assert!(!has_autostart_flag(args(&["portunnel", "--other"])));
        assert!(!has_autostart_flag(args(&["portunnel"])));
    }
}
