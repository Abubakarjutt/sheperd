import { defineConfig } from "vitest/config";

export default defineConfig({
  // `setup.ts` turns the checkpoint card's key grace off; its own tests turn it back on.
  test: { testTimeout: 20000, hookTimeout: 20000, setupFiles: ["test/setup.ts"] },
});
