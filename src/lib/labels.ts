/**
 * Label normalization and color derivation (R5.2/R5.6).
 *
 * normalizeLabels must stay behavior-identical to `normalize_labels` in
 * src-tauri/src/model.rs: trim → drop empty → truncate to 24 code points →
 * case-insensitive dedupe (first spelling wins) → cap at 8 → keep order.
 * Truncation happens before dedupe on purpose (see 裁决记录 R5.2 顺序).
 */

export const MAX_LABELS = 8;
export const MAX_LABEL_CHARS = 24;

export function normalizeLabels(raw: readonly string[]): string[] {
  const out: string[] = [];
  for (const item of raw) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const truncated = Array.from(trimmed).slice(0, MAX_LABEL_CHARS).join("");
    const lower = truncated.toLowerCase();
    if (out.some((e) => e.toLowerCase() === lower)) continue;
    out.push(truncated);
    if (out.length === MAX_LABELS) break;
  }
  return out;
}

/**
 * Stable djb2 variant over Unicode code points. Lowercasing first keeps
 * labels that differ only by case on the same hue (matching the dedupe rule)
 * and makes the color identical across views and themes.
 */
export function labelHue(label: string): number {
  let h = 5381;
  for (const ch of label.toLowerCase()) {
    h = ((h * 33) ^ (ch.codePointAt(0) ?? 0)) >>> 0;
  }
  return (h % 8) + 1;
}

export function labelColorVar(label: string): string {
  return `var(--hue-${labelHue(label)})`;
}
