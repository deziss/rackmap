import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  retries: 0,
  reporter: "list",
  use: {
    baseURL: "http://localhost:3123",
    trace: "on-first-retry",
    // Specs below assert English copy. Pin the browser locale so CI machines
    // with a non-English default (de/fr runners) cannot flip the app's locale
    // via navigator.language (T4-i18n resolution order: storage -> profile ->
    // browser; a fresh context has no storage and test users have no profile
    // locale, so en-US here deterministically resolves to en).
    locale: "en-US",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
