//! Lightweight mode: the window is hidden and the app-bar icon disappears, so
//! only the tray icon remains while tunnels keep running.
//!
//! This module is the single owner of window visibility and of the app-bar
//! icon. Invariant: a visible window is never in lightweight mode — every
//! path that shows the window also leaves lightweight mode.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;

use tauri::menu::MenuItem;
use tauri::{AppHandle, Manager, WebviewWindow, Wry};

use crate::model::Msg;

/// Whether the app is currently in lightweight mode.
static ENABLED: AtomicBool = AtomicBool::new(false);
/// Bumped by every `apply()`; a deferred step holding an older value is stale.
static GENERATION: AtomicU64 = AtomicU64::new(0);
/// Whether the window was fullscreen when lightweight mode was entered.
static WAS_FULLSCREEN: AtomicBool = AtomicBool::new(false);

/// Delay before hiding after leaving fullscreen on macOS. `set_fullscreen(false)`
/// is dispatched asynchronously on the main queue while `hide()` executes
/// synchronously, so hiding immediately would leave an empty desktop space.
#[cfg(target_os = "macos")]
const FULLSCREEN_EXIT_DELAY_MS: u64 = 600;

/// Tray "lightweight mode" item handle; replaced whenever the tray menu is
/// rebuilt (the old handle goes stale).
///
/// The checkmark is part of the item text instead of a native
/// `CheckMenuItem` state: the native mark did not render reliably in the
/// macOS status menu, while a text prefix always shows. While lightweight
/// mode is on, the item is also disabled — a state indicator only, so
/// leaving lightweight mode goes through "show main window".
#[derive(Default)]
pub struct LightweightMenuItem(pub Mutex<Option<MenuItem<Wry>>>);

pub fn is_enabled() -> bool {
    ENABLED.load(Ordering::SeqCst)
}

/// Tray label with a leading checkmark while lightweight mode is on.
/// Strips an existing prefix first so repeated syncs stay idempotent.
/// (The item's enabled state is synced separately in `sync_menu_item`.)
pub fn menu_label(base: &str) -> String {
    let base = base.strip_prefix("✓ ").unwrap_or(base);
    if is_enabled() {
        format!("✓ {base}")
    } else {
        base.to_string()
    }
}

fn failed(e: impl std::fmt::Display) -> Msg {
    Msg::LightweightFailed {
        detail: e.to_string(),
    }
}

fn main_window(app: &AppHandle) -> Result<WebviewWindow<Wry>, Msg> {
    app.get_webview_window("main").ok_or(Msg::MainWindowMissing)
}

/// Single idempotent entry point for both transitions.
pub fn apply(app: &AppHandle, enabled: bool) -> Result<(), Msg> {
    // Every transition invalidates a pending deferred hide.
    let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    if enabled {
        enter(app, generation)
    } else {
        leave(app)
    }
}

fn enter(app: &AppHandle, generation: u64) -> Result<(), Msg> {
    let win = main_window(app)?;
    if is_enabled() {
        // Already in lightweight mode: just make sure the window stays hidden.
        return win.hide().map_err(failed);
    }

    #[cfg(target_os = "macos")]
    if win.is_fullscreen().unwrap_or(false) {
        // Leave fullscreen first, then hide only after the asynchronous
        // transition has landed (see FULLSCREEN_EXIT_DELAY_MS).
        WAS_FULLSCREEN.store(true, Ordering::SeqCst);
        win.set_fullscreen(false).map_err(failed)?;
        let app = app.clone();
        let win = win.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(FULLSCREEN_EXIT_DELAY_MS)).await;
            if GENERATION.load(Ordering::SeqCst) != generation {
                return;
            }
            if let Err(e) = finish_enter(&app, &win) {
                tracing::error!("lightweight mode: deferred hide failed: {:?}", e);
            }
        });
        return Ok(());
    }

    // The fullscreen deferral is macOS-only; elsewhere the generation is only
    // used to invalidate deferred work, so silence the unused warning.
    #[cfg(not(target_os = "macos"))]
    let _ = generation;

    finish_enter(app, &win)
}

fn finish_enter(app: &AppHandle, win: &WebviewWindow<Wry>) -> Result<(), Msg> {
    // Hide the window first, then drop the app-bar icon: if the latter fails,
    // the window is at least in the recoverable "minimized to tray" state.
    win.hide().map_err(failed)?;
    set_app_bar_visible(app, win, false)?;
    ENABLED.store(true, Ordering::SeqCst);
    sync_menu_item(app);
    Ok(())
}

fn leave(app: &AppHandle) -> Result<(), Msg> {
    let win = main_window(app)?;
    // First error wins, but showing the window must never be skipped because
    // restoring the app-bar icon failed.
    let mut first_error: Option<Msg> = None;

    if is_enabled() {
        if let Err(e) = set_app_bar_visible(app, &win, true) {
            first_error = Some(e);
        }
    }

    if let Err(e) = reveal(&win) {
        if first_error.is_none() {
            first_error = Some(failed(e));
        }
    }

    if WAS_FULLSCREEN.swap(false, Ordering::SeqCst) {
        if let Err(e) = win.set_fullscreen(true) {
            if first_error.is_none() {
                first_error = Some(failed(e));
            }
        }
    }

    ENABLED.store(false, Ordering::SeqCst);
    sync_menu_item(app);

    match first_error {
        Some(e) => Err(e),
        None => Ok(()),
    }
}

fn reveal(win: &WebviewWindow<Wry>) -> tauri::Result<()> {
    // `set_focus` is a no-op for a minimized window on all three platforms, so
    // unminimize first.
    win.unminimize()?;
    win.show()?;
    win.set_focus()?;
    #[cfg(target_os = "windows")]
    {
        // Force the window to the foreground: Windows may ignore `set_focus`
        // when the process does not own the foreground window.
        let _ = win.set_always_on_top(true);
        let _ = win.set_always_on_top(false);
    }
    Ok(())
}

/// Show or hide the app-bar icon (macOS Dock / Windows and Linux taskbar).
/// Deliberately avoids `set_dock_visibility`: it clears `NSWindow.canHide`
/// without restoring it, breaking Cmd+H afterwards.
fn set_app_bar_visible(
    app: &AppHandle,
    win: &WebviewWindow<Wry>,
    visible: bool,
) -> Result<(), Msg> {
    #[cfg(target_os = "macos")]
    {
        let _ = win;
        let policy = if visible {
            tauri::ActivationPolicy::Regular
        } else {
            tauri::ActivationPolicy::Accessory
        };
        app.set_activation_policy(policy).map_err(failed)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        win.set_skip_taskbar(!visible).map_err(failed)
    }
}

/// Backend-initiated transitions (close button, tray, Dock reopen): on failure
/// log and surface a warning banner instead of failing silently.
pub fn apply_and_notify(app: &AppHandle, enabled: bool) -> bool {
    match apply(app, enabled) {
        Ok(()) => true,
        Err(msg) => {
            tracing::error!("lightweight mode: {:?}", msg);
            crate::tunnel::emit_notice(app, "lightweight", "warn", &msg);
            false
        }
    }
}

/// Password prompt arrived while the window may be hidden (D5): leave
/// lightweight mode, and reveal the window only when it is not visible —
/// never steal focus from a visible window.
pub fn ensure_visible(app: &AppHandle) -> Result<(), Msg> {
    let win = main_window(app)?;
    if win.is_visible().unwrap_or(false) {
        // A deferred fullscreen enter may still be pending (ENABLED is only
        // set once the hide lands). Invalidate it, otherwise the window would
        // hide ~600ms later with this prompt trapped inside. Undo the
        // fullscreen exit it performed so a later leave() cannot restore a
        // fullscreen state the user never had.
        GENERATION.fetch_add(1, Ordering::SeqCst);
        if WAS_FULLSCREEN.swap(false, Ordering::SeqCst) {
            if let Err(e) = win.set_fullscreen(true) {
                tracing::warn!("lightweight mode: failed to restore fullscreen: {}", e);
            }
        }
        if !is_enabled() {
            return Ok(());
        }
        // Restore the app-bar icon and the flag, but do not show/focus.
        let result = set_app_bar_visible(app, &win, true);
        ENABLED.store(false, Ordering::SeqCst);
        sync_menu_item(app);
        return result;
    }
    apply(app, false)
}

/// Tray left-click: hidden in lightweight mode → leave; visible → enter;
/// otherwise (e.g. minimized to tray) → reveal.
pub fn toggle_window(app: &AppHandle) {
    let Some(win) = app.get_webview_window("main") else {
        apply_and_notify(app, false);
        return;
    };
    if !is_enabled() && win.is_visible().unwrap_or(false) {
        apply_and_notify(app, true);
    } else {
        apply_and_notify(app, false);
    }
}

/// Write the backend state back into the tray item: leading-checkmark text,
/// plus disabled while lightweight mode is on (state indicator only —
/// leaving lightweight mode goes through "show main window").
/// Clone the handle and release the lock *before* `set_text`/`set_enabled`:
/// they dispatch to the main thread and wait, and the main thread may itself
/// try to lock this state (deadlock).
pub fn sync_menu_item(app: &AppHandle) {
    let item = {
        let state = app.state::<LightweightMenuItem>();
        let slot = match state.0.lock() {
            Ok(slot) => slot.clone(),
            Err(_) => None,
        };
        slot
    };
    if let Some(item) = item {
        let current = item.text().unwrap_or_default();
        if let Err(e) = item.set_text(menu_label(&current)) {
            tracing::warn!("lightweight mode: failed to sync tray item text: {}", e);
        }
        if let Err(e) = item.set_enabled(!is_enabled()) {
            tracing::warn!("lightweight mode: failed to sync tray item state: {}", e);
        }
    }
}
