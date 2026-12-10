/**
 * Theme preview swatches for the appearance settings cards.
 *
 * This is the ONLY frontend module (besides styles/tokens.css) allowed to
 * carry color literals (design §3.3). The values mirror the token sets closely
 * enough to preview the resulting palette; components read them from here so
 * no hex ever appears in a .tsx or component CSS file.
 */

export interface ThemePreviewColors {
  bg: string;
  surface: string;
  line: string;
  fg: string;
  accent: string;
}

export const LIGHT_PREVIEW: ThemePreviewColors = {
  bg: "#f1f4f9",
  surface: "#ffffff",
  line: "#dde3ed",
  fg: "#18202e",
  accent: "#2355d4",
};

export const DARK_PREVIEW: ThemePreviewColors = {
  bg: "#0c1119",
  surface: "#131b26",
  line: "#243043",
  fg: "#eef2f8",
  accent: "#7ea3ff",
};

/** The "follow system" card shows a diagonal split of both palettes. */
export const SYSTEM_PREVIEW = {
  light: LIGHT_PREVIEW,
  dark: DARK_PREVIEW,
} as const;
