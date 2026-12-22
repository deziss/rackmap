import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: [
      // Tests exercise the enterprise registration path (ENTERPRISE_ENABLED)
      // against the ee SOURCE. Two aliases, mirroring the two specifiers ee
      // uses: the package entry point, and the core-source alias ee imports
      // through (same files the test process already loads for anything core,
      // which keeps module state single-instance).
      { find: /^@inv\/ee$/, replacement: new URL("../../ee/src/index.ts", import.meta.url).pathname },
      { find: /^@inv\/api\/src\//, replacement: new URL("src/", import.meta.url).pathname },
    ],
  },
  test: {
    globals: true,
    environment: "node",
    globalSetup: ["./src/tests/global-setup.ts"],
    setupFiles: ["./src/tests/setup.ts"],
    // Spec files run one at a time because they share a real Postgres test
    // database, which global-setup.ts resets once per run. Each file still gets
    // its own fork (isolation on), so vi.mock() registrations never leak
    // between files; helpers.ts signs in once per role per file.
    pool: "forks",
    maxWorkers: 1,
    fileParallelism: false,
  },
});
