import { defineConfig } from "oxlint";

// Test files are excluded from oxlint.config.ts (type-aware, source-only rules),
// so their own rules live here.
export default defineConfig({
  plugins: [],
  categories: { correctness: "off" },
  jsPlugins: ["./scripts/oxlint/test-tags.ts"],
  // Playwright runs `*.spec.ts`, from an alchemy test that carries the tags.
  ignorePatterns: ["**/fixtures/**", "**/*.spec.ts"],
  rules: {
    "alchemy-test/require-kind-tag": "error",
  },
});
