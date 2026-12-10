import { describe, expect, it } from "vitest";
import type { ForwardSpec } from "../types";
import { summarizeForwards } from "./forwards";

const spec = (local: number): ForwardSpec => ({
  local_port: local,
  remote_host: "h",
  remote_port: 80,
  kind: "local",
});

describe("summarizeForwards", () => {
  it("shows at most max lines and folds the rest into hidden", () => {
    const summary = summarizeForwards(
      [1, 2, 3, 4].map(spec),
      2,
      (f) => `:${f.local_port}`,
    );
    expect(summary.shown).toEqual([":1", ":2"]);
    expect(summary.hidden).toBe(2);
    expect(summary.all).toEqual([":1", ":2", ":3", ":4"]);
  });

  it("reports nothing hidden when the list fits", () => {
    const summary = summarizeForwards([1, 2].map(spec), 2, (f) => `:${f.local_port}`);
    expect(summary.shown).toEqual([":1", ":2"]);
    expect(summary.hidden).toBe(0);
  });

  it("handles an empty rule list", () => {
    const summary = summarizeForwards([], 2, () => "x");
    expect(summary.shown).toEqual([]);
    expect(summary.hidden).toBe(0);
    expect(summary.all).toEqual([]);
  });
});
