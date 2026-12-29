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

/// Argument appended to the login item's command line so a silent login
/// launch is distinguishable from a manual one.
pub const AUTOSTART_FLAG: &str = "--autostart";

/// State shown by the settings page: whether the feature works in this build
/// and whether the OS registration currently exists.
#[derive(Clone, Copy, Debug, serde::Serialize)]
pub struct AutostartState {
    pub available: bool,
    pub enabled: bool,
}

static LOGIN_LAUNCH: OnceLock<bool> = OnceLock::new();
/// Whether the autostart API could be queried.
#[cfg_attr(debug_assertions, allow(dead_code))]
static AVAILABLE: AtomicBool = AtomicBool::new(false);
/// Last known OS registration state.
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

/// Query the OS registration once at startup. When already registered, write
/// it again with the current executable path so moving the app heals itself.
/// Any failure only logs (release only; the dev build has no autostart plugin
/// registered at all and reports unavailable).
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

/// Current autostart state for the settings page. Queries the OS live so a
/// registration changed outside the app is reflected; a failed query degrades
/// to `available: false` instead of failing the settings page.
pub fn state(app: &AppHandle) -> AutostartState {
    #[cfg(not(debug_assertions))]
    {
        use tauri_plugin_autostart::ManagerExt;
        match app.autolaunch().is_enabled() {
            Ok(enabled) => {
                AVAILABLE.store(true, Ordering::SeqCst);
                ENABLED.store(enabled, Ordering::SeqCst);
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
    let available = AVAILABLE.load(Ordering::SeqCst);
    AutostartState {
        available,
        enabled: available && ENABLED.load(Ordering::SeqCst),
    }
}

/// Enable or disable the OS registration. On success the cached state is
/// updated and returned; on failure the state is untouched and a structured
/// error is returned for a persistent banner.
pub fn set_enabled(app: &AppHandle, enabled: bool) -> Result<AutostartState, Msg> {
    #[cfg(not(debug_assertions))]
    {
        use tauri_plugin_autostart::ManagerExt;
        let ext = app.autolaunch();
        let result = if enabled { ext.enable() } else { ext.disable() };
        result.map_err(|e| Msg::AutostartFailed {
            detail: e.to_string(),
        })?;
        AVAILABLE.store(true, Ordering::SeqCst);
        ENABLED.store(enabled, Ordering::SeqCst);
        Ok(AutostartState {
            available: true,
            enabled,
        })
    }
    #[cfg(debug_assertions)]
    {
        let _ = (app, enabled);
        Err(Msg::AutostartFailed {
            detail: "autostart is disabled in development builds".into(),
        })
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
