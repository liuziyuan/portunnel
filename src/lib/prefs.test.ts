import { afterEach, describe, expect, it } from "vitest";
import {
  THEME_KEY,
  VIEW_KEY,
  readTheme,
  readView,
  writeTheme,
  writeView,
} from "./prefs";

// The node test environment has no DOM; prefs only touches window.localStorage,
// so a tiny stub exercises the read/write/fallback contract (R9.5).
const g = globalThis as unknown as { window?: unknown };

function stubStorage(impl: {
  getItem?: (key: string) => string | null;
  setItem?: (key: string, value: string) => void;
}): void {
  g.window = { localStorage: impl };
}

afterEach(() => {
  delete g.window;
});

describe("prefs", () => {
  it("falls back to defaults when storage throws", () => {
    stubStorage({
      getItem: () => {
        throw new Error("storage blocked");
      },
      setItem: () => {
        throw new Error("storage blocked");
      },
    });

    expect(readTheme()).toBe("system");
    expect(readView()).toBe("cards");
    // Writes are silently ignored, never thrown.
    expect(() => writeTheme("dark")).not.toThrow();
    expect(() => writeView("list")).not.toThrow();
  });

  it("falls back to defaults when window/storage is unavailable", () => {
    delete g.window;
    expect(readTheme()).toBe("system");
    expect(readView()).toBe("cards");
    expect(() => writeTheme("light")).not.toThrow();
    expect(() => writeView("list")).not.toThrow();
  });

  it("reads valid stored choices", () => {
    stubStorage({
      getItem: (key) =>
        key === THEME_KEY ? "dark" : key === VIEW_KEY ? "list" : null,
    });
    expect(readTheme()).toBe("dark");
    expect(readView()).toBe("list");
  });

  it("ignores unknown stored values", () => {
    stubStorage({ getItem: () => "purple" });
    expect(readTheme()).toBe("system");
    expect(readView()).toBe("cards");
  });

  it("writes under the documented keys", () => {
    const writes: Array<[string, string]> = [];
    stubStorage({ getItem: () => null, setItem: (k, v) => writes.push([k, v]) });
    writeTheme("light");
    writeView("list");
    expect(writes).toEqual([
      [THEME_KEY, "light"],
      [VIEW_KEY, "list"],
    ]);
  });
});
