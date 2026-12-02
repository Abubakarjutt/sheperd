import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["../sandbox/test/global-setup.ts"],
    // Real tsc/vitest/semgrep runs per test, plus the per-base-commit baseline (#56): one file at
    // a time (in parallel they contend and time out at random, as in the pipeline suite), and a
    // budget that holds on a loaded macOS machine, where each sandboxed git call costs seconds.
    testTimeout: 90000,
    fileParallelism: false,
    // The fixture project holds its own tests; they only run inside gate tests.
    exclude: ["**/node_modules/**", "test/fixtures/**"],
  },
});
