/**
 * Detect the current OS from the WebView user agent (zero dependency).
 * Tauri uses the system webview — WebView2 on Windows, WKWebView on macOS,
 * WebKitGTK on Linux — so the UA reliably identifies the platform. Only used
 * to pick which install-bypass guide to show (InstallGuide).
 */
export type Platform = "macos" | "windows" | "linux" | "unknown";

export function detectPlatform(): Platform {
  const ua = navigator.userAgent;
  if (/Windows NT/.test(ua)) return "windows";
  if (/Macintosh/.test(ua)) return "macos";
  if (/Linux|X11/.test(ua)) return "linux";
  return "unknown";
}

/** Modifier shown in shortcut hints: ⌘ on macOS, Ctrl elsewhere. */
export function shortcutModifier(): string {
  return detectPlatform() === "macos" ? "⌘" : "Ctrl";
}
