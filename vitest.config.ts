import { defineConfig } from "vitest/config";

// Pure-function tests only (R11.2): no jsdom, no component rendering.
// `src/components/tunnelEditorForm.test.ts` covers the editor's extracted
// pure helpers; it still runs in the node environment.
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/lib/**/*.test.ts", "src/components/**/*.test.ts"],
  },
});
