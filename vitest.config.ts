import { defineConfig } from "vitest/config";

// Pure-function tests only (R11.2): no jsdom, no component rendering.
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/lib/**/*.test.ts"],
  },
});
