import { defineConfig } from "@playwright/test";

/** `Products.local.test.ts` runs this. Playwright needs Node, not Bun. */
export default defineConfig({
  testMatch: "*.spec.ts",
  outputDir: "../../.alchemy/playwright",
  snapshotPathTemplate: "../../.alchemy/t3code-stock/{arg}{ext}",
  fullyParallel: true,
  workers: 2,
  timeout: 240_000,
  reporter: "list",
});
