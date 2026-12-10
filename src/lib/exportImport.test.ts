import { describe, expect, it } from "vitest";
import { canExport } from "./exportImport";

describe("canExport", () => {
  it("blocks when both tunnels and jump hosts are empty", () => {
    expect(canExport(0, 0)).toBe(false);
  });

  it("allows jump-hosts-only exports", () => {
    expect(canExport(0, 3)).toBe(true);
  });

  it("allows tunnels-only exports", () => {
    expect(canExport(2, 0)).toBe(true);
  });

  it("allows exports with both kinds present", () => {
    expect(canExport(2, 3)).toBe(true);
  });
});
