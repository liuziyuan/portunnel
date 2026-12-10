import { describe, expect, it } from "vitest";
import {
  MAX_LABELS,
  MAX_LABEL_CHARS,
  labelColorVar,
  labelHue,
  normalizeLabels,
} from "./labels";

describe("normalizeLabels", () => {
  it("trims and drops empty entries", () => {
    expect(normalizeLabels(["  dev ", "", "   ", "prod"])).toEqual([
      "dev",
      "prod",
    ]);
  });

  it("truncates to 24 code points", () => {
    const out = normalizeLabels(["中".repeat(30)]);
    expect(out).toHaveLength(1);
    expect(Array.from(out[0])).toHaveLength(MAX_LABEL_CHARS);
    expect(out[0]).toBe("中".repeat(24));
  });

  it("dedupes case-insensitively keeping the first spelling", () => {
    expect(normalizeLabels(["Dev", "dev", "DEV", "Prod"])).toEqual([
      "Dev",
      "Prod",
    ]);
  });

  it("caps at 8 labels", () => {
    const raw = Array.from({ length: 12 }, (_, i) => `l${i}`);
    const out = normalizeLabels(raw);
    expect(out).toHaveLength(MAX_LABELS);
    expect(out[0]).toBe("l0");
    expect(out[7]).toBe("l7");
  });

  it("preserves order and is idempotent", () => {
    const first = normalizeLabels(["b", "a", "c", "a"]);
    expect(first).toEqual(["b", "a", "c"]);
    expect(normalizeLabels(first)).toEqual(first);
  });

  it("dedupes labels that only differ past the truncation point", () => {
    const a = `${"a".repeat(24)}x`;
    const b = `${"a".repeat(24)}y`;
    expect(normalizeLabels([a, b])).toEqual(["a".repeat(24)]);
  });
});

describe("labelHue", () => {
  it("returns a value in 1..8", () => {
    for (const label of ["dev", "生产", "QA", "", "a very long label name"]) {
      const hue = labelHue(label);
      expect(hue).toBeGreaterThanOrEqual(1);
      expect(hue).toBeLessThanOrEqual(8);
    }
  });

  it("is stable for the same spelling", () => {
    expect(labelHue("Deploy")).toBe(labelHue("Deploy"));
    expect(labelColorVar("Deploy")).toBe(`var(--hue-${labelHue("Deploy")})`);
  });

  it("maps case variants to the same hue", () => {
    expect(labelHue("DEV")).toBe(labelHue("dev"));
    expect(labelHue("Prod")).toBe(labelHue("prod"));
  });
});
