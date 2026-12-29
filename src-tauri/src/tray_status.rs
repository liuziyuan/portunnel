//! Tray icon as a mirror of tunnel health.
//!
//! Four levels, checked in this order:
//!
//! | Level          | Condition                    | Icon           |
//! |----------------|------------------------------|----------------|
//! | `Failed`       | any tunnel is `Failed`       | red badge      |
//! | `Reconnecting` | any tunnel is `Reconnecting` | orange badge   |
//! | `Healthy`      | any tunnel is `Connected`    | green badge    |
//! | `Idle`         | anything else                | the plain logo |
//!
//! The icon is switched here on the backend, from `tunnel::emit_state` (the
//! single state-broadcast exit), so it also works while the window is hidden
//! or before the webview has mounted. Only the counts are broadcast; the
//! frontend owns the user-visible tooltip text.
//!
//! The four icons are composed at runtime from the 512px logo. The badge is
//! stamped at source scale and the whole image is downscaled once, so the logo
//! lands on exactly the same pixels in every level and does not shift when the
//! icon switches. Composing is code-as-spec: geometry and colours live in the
//! constants below and are covered by unit tests, with no generated binaries
//! to keep in step with a script.

use std::sync::{Mutex, OnceLock};

use image::imageops::{self, FilterType};
use image::{Rgba, RgbaImage};
use tauri::image::Image;
use tauri::{Emitter, Manager};

use crate::model::{Msg, TunnelState};
use crate::tunnel::StateMap;

/// Carries the counts behind the current icon. Payload is `Counts`.
pub const HEALTH_CHANGED_EVENT: &str = "tunnel://health-changed";

const TRAY_ID: &str = "main";
const SRC_PNG: &[u8] = include_bytes!("../icons/icon.png");
/// macOS scales whatever it gets to 18pt, so 36px is 1:1 on a 2x display.
/// Elsewhere the tray starts at 16px and the shell scales down from 32px.
#[cfg(target_os = "macos")]
const ICON_PX: u32 = 36;
#[cfg(not(target_os = "macos"))]
const ICON_PX: u32 = 32;

const RED: Rgba<u8> = Rgba([0xe2, 0x36, 0x40, 255]);
const ORANGE: Rgba<u8> = Rgba([0xf2, 0x84, 0x0c, 255]);
const GREEN: Rgba<u8> = Rgba([0x1e, 0x9e, 0x58, 255]);
const WHITE: Rgba<u8> = Rgba([255, 255, 255, 255]);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TrayLevel {
    Idle,
    Healthy,
    Reconnecting,
    Failed,
}

const LEVELS: [TrayLevel; 4] = [
    TrayLevel::Idle,
    TrayLevel::Healthy,
    TrayLevel::Reconnecting,
    TrayLevel::Failed,
];

impl TrayLevel {
    fn index(self) -> usize {
        self as usize
    }
}

/// Serde field names are the frontend's `TrayHealth`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize)]
pub struct Counts {
    pub failed: u32,
    pub reconnecting: u32,
    pub connected: u32,
    pub connecting: u32,
}

impl Counts {
    /// Any tunnel that is not `Disconnected` — the condition for enabling the
    /// tray's "Disconnect all" item (red lights included).
    pub fn has_active(&self) -> bool {
        self.failed + self.reconnecting + self.connected + self.connecting > 0
    }
}

/// Fold live tunnel states into the tray level and its counts. `Connecting`
/// and `PasswordRequired` count only towards `connecting` (used by the
/// "Disconnect all" enable rule and the quit-item count), never towards the
/// badge: a tunnel still connecting must not make the badge flicker, and a
/// password prompt already brings the window back by itself.
pub fn tally<'a, I>(states: I) -> (TrayLevel, Counts)
where
    I: IntoIterator<Item = &'a TunnelState>,
{
    let mut counts = Counts::default();
    for state in states {
        match state {
            TunnelState::Failed(_) => counts.failed += 1,
            TunnelState::Reconnecting => counts.reconnecting += 1,
            TunnelState::Connected => counts.connected += 1,
            TunnelState::Connecting | TunnelState::PasswordRequired => counts.connecting += 1,
            TunnelState::Disconnected => {}
        }
    }
    let level = if counts.failed > 0 {
        TrayLevel::Failed
    } else if counts.reconnecting > 0 {
        TrayLevel::Reconnecting
    } else if counts.connected > 0 {
        TrayLevel::Healthy
    } else {
        TrayLevel::Idle
    };
    (level, counts)
}

/// Managed state for the tray mirror. It reads the live state map directly,
/// not through the async manager lock: `refresh` runs on every state broadcast,
/// including from call sites that already hold that lock.
pub struct TrayStatus {
    state_map: StateMap,
    /// Last (level, counts) applied to the tray and sent to the frontend.
    last: Mutex<Option<(TrayLevel, Counts)>>,
    /// Level whose failed icon switch was already reported in a banner, so a
    /// stream of state events cannot stack one banner per event.
    reported: Mutex<Option<TrayLevel>>,
}

impl TrayStatus {
    pub fn new(state_map: StateMap) -> Self {
        Self {
            state_map,
            last: Mutex::new(None),
            reported: Mutex::new(None),
        }
    }
}

/// Recompute the tray level from the live state map and apply what changed.
/// Called from every state broadcast, so it does nothing when nothing moved.
pub fn refresh(app: &tauri::AppHandle) {
    let Some(status) = app.try_state::<TrayStatus>() else {
        return;
    };
    // `StateMap` is a `StdRwLock`, which is not re-entrant: the guard lives
    // only inside this block and is dropped before anything else is touched.
    let (level, counts) = {
        let Ok(map) = status.state_map.read() else {
            return;
        };
        tally(map.values())
    };

    let mut last = status.last.lock().unwrap_or_else(|e| e.into_inner());
    if *last == Some((level, counts)) {
        return;
    }
    // "Disconnect all" is enabled whenever any tunnel is not Disconnected.
    // Synced here (not by the frontend) so it also holds while the window is
    // hidden; the menu may not exist yet during setup.
    sync_disconnect_all_item(app, counts.has_active());
    // The tray is built with the Idle icon, so the first refresh only has
    // work to do when the app already starts with tunnels up.
    let icon_changed = match *last {
        None => level != TrayLevel::Idle,
        Some((prev, _)) => prev != level,
    };
    if icon_changed {
        if let Err(e) = set_icon(app, level) {
            tracing::warn!("tray icon switch to {:?} failed: {}", level, e);
            let mut reported = status.reported.lock().unwrap_or_else(|e| e.into_inner());
            if *reported != Some(level) {
                *reported = Some(level);
                drop(reported);
                crate::tunnel::emit_notice(
                    app,
                    "",
                    "warn",
                    &Msg::TrayUpdateFailed {
                        detail: e.to_string(),
                    },
                );
            }
            // Leave `last` untouched so the next state event retries.
            return;
        }
        *status.reported.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
    *last = Some((level, counts));
    drop(last);
    let _ = app.emit(HEALTH_CHANGED_EVENT, counts);
}

/// Initial "Disconnect all" enable state for building/rebuilding the menu:
/// whether any tunnel in the live state map is not `Disconnected`.
pub fn any_active(app: &tauri::AppHandle) -> bool {
    let Some(status) = app.try_state::<TrayStatus>() else {
        return false;
    };
    let Ok(map) = status.state_map.read() else {
        return false;
    };
    tally(map.values()).1.has_active()
}

/// Update the "Disconnect all" item's enabled state in place. Clone the handle
/// and release the lock before `set_enabled` (see `tray_menu.rs`).
fn sync_disconnect_all_item(app: &tauri::AppHandle, enabled: bool) {
    let item = {
        let Some(state) = app.try_state::<crate::tray_menu::TrayMenuItems>() else {
            return;
        };
        let handle = match state.disconnect_all.lock() {
            Ok(slot) => slot.clone(),
            Err(_) => None,
        };
        handle
    };
    if let Some(item) = item {
        if item.is_enabled().map(|cur| cur != enabled).unwrap_or(true) {
            if let Err(e) = item.set_enabled(enabled) {
                tracing::warn!("tray: failed to sync disconnect-all item state: {}", e);
            }
        }
    }
}

/// The plain logo at native tray resolution, for building the tray. `None`
/// when composing failed; callers then use the bundled default window icon.
pub fn idle_icon() -> Option<Image<'static>> {
    icons()[TrayLevel::Idle.index()].clone()
}

fn set_icon(app: &tauri::AppHandle, level: TrayLevel) -> tauri::Result<()> {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        tracing::warn!("tray {TRAY_ID:?} not found; icon left as is");
        return Ok(());
    };
    let icon = icons()[level.index()]
        .clone()
        .or_else(|| app.default_window_icon().cloned());
    tray.set_icon(icon)
}

/// The composed set, ordered as `LEVELS`. Entries are `None` when the source
/// failed to decode or has no visible pixels; callers fall back to the
/// bundled default icon.
fn icons() -> &'static [Option<Image<'static>>; 4] {
    static ICONS: OnceLock<[Option<Image<'static>>; 4]> = OnceLock::new();
    ICONS.get_or_init(|| match decode_source() {
        Ok(src) => LEVELS.map(|level| {
            compose(&src, level, ICON_PX).map(|rgba| Image::new_owned(rgba.into_raw(), ICON_PX, ICON_PX))
        }),
        Err(e) => {
            tracing::warn!("tray icon composition failed, using the bundled icon: {e}");
            Default::default()
        }
    })
}

fn decode_source() -> image::ImageResult<RgbaImage> {
    image::load_from_memory(SRC_PNG).map(|dynamic| dynamic.to_rgba8())
}

/// Logo bounds in pixels with alpha above the threshold. `right` and `bottom`
/// are exclusive.
#[derive(Clone, Copy)]
struct Bounds {
    left: u32,
    top: u32,
    right: u32,
    bottom: u32,
}

fn visible_bounds(img: &RgbaImage) -> Option<Bounds> {
    let (w, h) = img.dimensions();
    let (mut left, mut top, mut right, mut bottom) = (w, h, 0, 0);
    for y in 0..h {
        for x in 0..w {
            if img.get_pixel(x, y).0[3] > 16 {
                left = left.min(x);
                top = top.min(y);
                right = right.max(x + 1);
                bottom = bottom.max(y + 1);
            }
        }
    }
    (right > left && bottom > top).then_some(Bounds {
        left,
        top,
        right,
        bottom,
    })
}

/// Compose one level at `size` (square, in pixels): stamp the badge onto the
/// full-size logo, then downscale the whole image once.
fn compose(src: &RgbaImage, level: TrayLevel, size: u32) -> Option<RgbaImage> {
    let bounds = visible_bounds(src)?;
    Some(shrink(&stamp(src, bounds, level), size))
}

fn badge_color(level: TrayLevel) -> Option<Rgba<u8>> {
    match level {
        TrayLevel::Idle => None,
        TrayLevel::Healthy => Some(GREEN),
        TrayLevel::Reconnecting => Some(ORANGE),
        TrayLevel::Failed => Some(RED),
    }
}

/// Draw the level's badge onto a copy of the full-size logo. The badge sits on
/// the bottom-right corner of the logo's visible bounds, on the cyan lower
/// ring and away from the yellow upper one it would otherwise blend into. A
/// white ring separates it from the ring it covers.
fn stamp(src: &RgbaImage, bounds: Bounds, level: TrayLevel) -> RgbaImage {
    let mut img = src.clone();
    let Some(color) = badge_color(level) else {
        return img;
    };
    let height = (bounds.bottom - bounds.top) as f32;
    let radius = height * 0.22;
    let ring = radius + height / 16.0;
    let cx = bounds.right as f32 - radius * 0.8;
    let cy = bounds.bottom as f32 - radius * 0.8;
    let (radius2, ring2) = (radius * radius, ring * ring);

    for y in bounds.top..img.height() {
        for x in bounds.left..img.width() {
            let dx = x as f32 + 0.5 - cx;
            let dy = y as f32 + 0.5 - cy;
            let dist2 = dx * dx + dy * dy;
            if dist2 <= ring2 {
                img.put_pixel(x, y, if dist2 <= radius2 { color } else { WHITE });
            }
        }
    }
    img
}

/// Downscale to `size` (square) with premultiplied alpha. `imageops::resize`
/// filters each channel on its own and the source's transparent pixels are
/// black, so a plain resize would leave a dark fringe around the logo, most
/// visible on a light menu bar.
fn shrink(img: &RgbaImage, size: u32) -> RgbaImage {
    let (w, h) = img.dimensions();
    let premultiplied = RgbaImage::from_fn(w, h, |x, y| {
        let p = img.get_pixel(x, y);
        let a = p.0[3] as f32 / 255.0;
        Rgba([
            (p.0[0] as f32 * a) as u8,
            (p.0[1] as f32 * a) as u8,
            (p.0[2] as f32 * a) as u8,
            p.0[3],
        ])
    });
    let small = imageops::resize(&premultiplied, size, size, FilterType::Lanczos3);
    RgbaImage::from_fn(size, size, |x, y| {
        let p = small.get_pixel(x, y);
        let a = p.0[3] as u32;
        if a == 0 {
            return Rgba([0, 0, 0, 0]);
        }
        // Lanczos can overshoot a touch; clamp on the way back.
        let unpremultiply = |c: u8| (((c as u32 * 255) + a / 2) / a).min(255) as u8;
        Rgba([
            unpremultiply(p.0[0]),
            unpremultiply(p.0[1]),
            unpremultiply(p.0[2]),
            p.0[3],
        ])
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn failed() -> TunnelState {
        TunnelState::Failed(Msg::MainWindowMissing)
    }

    #[test]
    fn tally_follows_the_level_priority() {
        let none: Vec<&TunnelState> = vec![];
        assert_eq!(tally(none), (TrayLevel::Idle, Counts::default()));

        let (level, counts) = tally([&TunnelState::Connected, &TunnelState::Disconnected]);
        assert_eq!(level, TrayLevel::Healthy);
        assert_eq!(counts, Counts {
            failed: 0,
            reconnecting: 0,
            connected: 1,
            connecting: 0,
        });

        let (level, counts) = tally([&TunnelState::Reconnecting, &TunnelState::Connected]);
        assert_eq!(level, TrayLevel::Reconnecting);
        assert_eq!((counts.reconnecting, counts.connected), (1, 1));

        let red = failed();
        let (level, counts) = tally([
            &red,
            &TunnelState::Reconnecting,
            &TunnelState::Connected,
        ]);
        assert_eq!(level, TrayLevel::Failed);
        assert_eq!((counts.failed, counts.reconnecting, counts.connected), (1, 1, 1));
    }

    #[test]
    fn tally_counts_connecting_without_moving_the_level() {
        let (level, counts) = tally([
            &TunnelState::Connecting,
            &TunnelState::PasswordRequired,
            &TunnelState::Disconnected,
        ]);
        assert_eq!(level, TrayLevel::Idle);
        assert_eq!(counts, Counts {
            failed: 0,
            reconnecting: 0,
            connected: 0,
            connecting: 2,
        });
    }

    #[test]
    fn has_active_covers_every_non_disconnected_state() {
        assert!(!Counts::default().has_active());
        assert!(Counts { connecting: 1, ..Default::default() }.has_active());
        assert!(Counts { failed: 1, ..Default::default() }.has_active());
        assert!(Counts { reconnecting: 1, ..Default::default() }.has_active());
        assert!(Counts { connected: 1, ..Default::default() }.has_active());
    }

    #[test]
    fn idle_leaves_the_logo_untouched() {
        let src = decode_source().expect("bundled logo decodes");
        let bounds = visible_bounds(&src).expect("logo has visible pixels");
        assert_eq!(stamp(&src, bounds, TrayLevel::Idle), src);
    }

    #[test]
    fn badge_is_stamped_where_the_spec_says() {
        let src = decode_source().expect("bundled logo decodes");
        let bounds = visible_bounds(&src).expect("logo has visible pixels");
        let height = (bounds.bottom - bounds.top) as f32;
        let radius = height * 0.22;
        let ring = radius + height / 16.0;
        let cx = bounds.right as f32 - radius * 0.8;
        let cy = bounds.bottom as f32 - radius * 0.8;

        for (level, color) in [
            (TrayLevel::Healthy, GREEN),
            (TrayLevel::Reconnecting, ORANGE),
            (TrayLevel::Failed, RED),
        ] {
            let stamped = stamp(&src, bounds, level);
            for y in 0..src.height() {
                for x in 0..src.width() {
                    let dx = x as f32 + 0.5 - cx;
                    let dy = y as f32 + 0.5 - cy;
                    let dist2 = dx * dx + dy * dy;
                    let expected = if dist2 <= radius * radius {
                        color
                    } else if dist2 <= ring * ring {
                        WHITE
                    } else {
                        *src.get_pixel(x, y)
                    };
                    assert_eq!(*stamped.get_pixel(x, y), expected, "{level:?} at {x},{y}");
                }
            }
        }
    }

    #[test]
    fn composed_badge_keeps_its_colours_through_the_downscale() {
        let src = decode_source().expect("bundled logo decodes");
        let bounds = visible_bounds(&src).expect("logo has visible pixels");
        let lightest = |p: [u8; 4]| u32::from(*p[..3].iter().min().unwrap());

        // Both tray sizes are exercised on every platform: which one the app
        // uses is a platform constant, and everything else is shared code.
        for size in [36, 32] {
            let height = (bounds.bottom - bounds.top) as f32;
            let radius = height * 0.22;
            // Source-scale points: the badge centre, and the middle of the
            // white ring on the ray that points straight up from the centre.
            let scale = size as f32 / src.width() as f32;
            let centre = (
                ((bounds.right as f32 - radius * 0.8) * scale) as u32,
                ((bounds.bottom as f32 - radius * 0.8) * scale) as u32,
            );
            let ring_mid_y = ((bounds.bottom as f32 - radius * 0.8 - radius - height / 32.0)
                * scale) as u32;

            for (level, color) in [
                (TrayLevel::Healthy, GREEN),
                (TrayLevel::Reconnecting, ORANGE),
                (TrayLevel::Failed, RED),
            ] {
                let icon = compose(&src, level, size).expect("composes");
                assert_eq!(*icon.get_pixel(centre.0, centre.1), color, "{level:?} centre at {size}px");
                let ring = icon.get_pixel(centre.0, ring_mid_y).0;
                // The ring is under 2px wide at tray size, so its middle is a
                // mix of white with the badge and the logo on either side. It
                // must read as whitish next to the badge colour, not as the
                // badge itself. Compared relatively, because the exact mix
                // depends on the size; the ring being truly white is already
                // covered at source scale above.
                assert!(
                    lightest(ring) >= lightest(color.0) + 60,
                    "{level:?} ring {ring:?} at {size}px is not whitish next to {color:?}"
                );
            }
        }
    }

    #[test]
    fn icons_are_square_and_share_one_logo() {
        let set = icons();
        assert!(set.iter().all(Option::is_some), "bundled logo must compose");
        for icon in set.iter().flatten() {
            assert_eq!((icon.width(), icon.height()), (ICON_PX, ICON_PX));
        }

        // The logo is a rounded mark: its corners stay transparent on every level.
        for icon in set.iter().flatten() {
            let rgba = icon.rgba();
            for corner in [
                (0, 0),
                (ICON_PX - 1, 0),
                (0, ICON_PX - 1),
            ] {
                let i = ((corner.1 * ICON_PX + corner.0) * 4) as usize;
                assert_eq!(&rgba[i..i + 4], &[0, 0, 0, 0], "{corner:?}");
            }
        }

        // The badge only touches the bottom-right. The left third of the image
        // is outside the resampling kernel's reach, so it must be identical
        // across levels: that is what keeps the logo from shifting on switch.
        let idle = set[0].as_ref().expect("idle composes");
        let columns = ICON_PX / 3;
        for icon in set.iter().skip(1).flatten() {
            let (a, b) = (idle.rgba(), icon.rgba());
            for y in 0..ICON_PX {
                for x in 0..columns {
                    let i = ((y * ICON_PX + x) * 4) as usize;
                    assert_eq!(&a[i..i + 4], &b[i..i + 4], "row {y} col {x}");
                }
            }
        }
    }
}
