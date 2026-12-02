import { defineConfig } from "vitest/config";

// No resolve.alias here: `@/` comes from tsconfig paths. Only tests/unit runs; e2e/ is
// Playwright and tests/ai needs a live model.
export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["./tests/setup.ts"],
    include: ["tests/unit/**/*.test.ts"],
    exclude: ["**/node_modules/**"],
  },
});
