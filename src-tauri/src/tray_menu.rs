//! Shared handles for the tray menu items that are mutated in place.
//!
//! Rebuilding the menu (language switch, state change) invalidates every old
//! item handle, so `build_tray_menu` overwrites these slots on every build.
//! Callers clone the handle and release the lock *before* calling `set_text` /
//! `set_enabled`: those dispatch to the main thread and wait, while the main
//! thread may itself try to lock this state (deadlock).

use std::sync::Mutex;

use tauri::menu::MenuItem;
use tauri::Wry;

/// Checkmark prefix used by both state-indicator items ("lightweight" and
/// "autostart"). A native `CheckMenuItem` did not render reliably in the macOS
/// status menu, while a text prefix always shows.
const CHECKMARK: &str = "✓ ";

#[derive(Default)]
pub struct TrayMenuItems {
    pub lightweight: Mutex<Option<MenuItem<Wry>>>,
    pub disconnect_all: Mutex<Option<MenuItem<Wry>>>,
    pub autostart: Mutex<Option<MenuItem<Wry>>>,
}

/// Add or strip the leading checkmark. Idempotent: strips an existing prefix
/// first so repeated syncs never accumulate marks.
pub fn checkmark_label(base: &str, checked: bool) -> String {
    let base = base.strip_prefix(CHECKMARK).unwrap_or(base);
    if checked {
        format!("{CHECKMARK}{base}")
    } else {
        base.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checkmark_is_idempotent() {
        assert_eq!(checkmark_label("Lightweight mode", true), "✓ Lightweight mode");
        assert_eq!(checkmark_label("✓ Lightweight mode", true), "✓ Lightweight mode");
        assert_eq!(checkmark_label("✓ Lightweight mode", false), "Lightweight mode");
        assert_eq!(checkmark_label("Lightweight mode", false), "Lightweight mode");
    }
}
