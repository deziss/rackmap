import { defineConfig } from "vitest/config";

process.env.TZ = process.env.TZ || "UTC";

/**
 * Web unit tests (T4-i18n). Plain `node` environment on purpose: there is no
 * jsdom in the workspace and none is being added — the i18n layer is
 * deliberately factored so its engine lives in `@inv/shared` (tested by the
 * API suite) and the web-side pieces that need a browser (localStorage,
 * location, React rendering) are thin enough to test as pure functions and
 * small injectable seams. See src/i18n/__tests__.
 *
 * The JSON resource parity test (every key in en has de/fr/hi, placeholders
 * match) also runs here, since the resources live in this package.
 */
export default defineConfig({
  resolve: {
    alias: { "@": new URL("./src", import.meta.url).pathname },
  },
  test: {
    include: ["src/**/*.test.{ts,tsx}"],
    environment: "node",
  },
});
