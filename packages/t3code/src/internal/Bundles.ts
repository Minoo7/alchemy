/** Bundler settings for the programs an app directory holds. */

import { fileURLToPath } from "node:url";
import * as Bundle from "alchemy/Bundle/Bundle";
import { findCwdForBundle } from "alchemy/Bundle/TempRoot";
import { moduleExtension } from "alchemy/Util/Node";
import * as Effect from "effect/Effect";
import type * as rolldown from "rolldown";
import { PROGRAM_ENTRY, UI_ENTRY } from "./AppDirectory.ts";
import { BRIDGE_GLOBAL } from "./Protocol.ts";

export interface BundleOptions {
  readonly input: rolldown.InputOptions;
  readonly output: rolldown.OutputOptions;
}

const node = (entry: string, cwd: string, name: string): BundleOptions => ({
  input: {
    input: { index: entry },
    cwd,
    platform: "node",
    // Alchemy imports its Bun server only when it runs on Bun.
    external: [/^@effect\/platform-bun\//],
    resolve: { conditionNames: [...Bundle.NODE_CONDITION_NAMES] },
  },
  output: {
    format: "esm",
    minify: false,
    sourcemap: false,
    entryFileNames: name,
    chunkFileNames: "[name]-[hash].mjs",
  },
});

/** A program of this package's own. One file, so it can go anywhere without its chunks. */
const own = Effect.fnUntraced(function* (module: string, name: string) {
  const entry = fileURLToPath(
    new URL(`./${module}${moduleExtension(import.meta.url)}`, import.meta.url),
  );
  const { input, output } = node(entry, yield* findCwdForBundle(entry), name);
  const single: BundleOptions = { input, output: { ...output, codeSplitting: false } };
  return single;
});

export const launcherBundle = own("Launch", "launch.mjs");
export const relayBundle = own("Relay", "relay.mjs");

/** The product's server program behind the bootstrap that serves it. */
export const programBundle = Effect.fn(function* (entry: string) {
  const { input, output } = node(entry, yield* findCwdForBundle(entry), PROGRAM_ENTRY);
  const virtualEntry = yield* Bundle.virtualEntryPlugin;
  return {
    input: {
      ...input,
      plugins: [
        virtualEntry(
          (path) =>
            `import { bootstrap } from "@alchemy.run/t3code/Bootstrap";
import entrypoint from ${JSON.stringify(path)};

await bootstrap(entrypoint);
`,
        ),
      ],
    },
    output,
  } satisfies BundleOptions;
});

/** The modules a UI shares with T3's page, and the bridge field each is on. */
const SHARED: Readonly<Record<string, string>> = {
  react: "react",
  "react/jsx-runtime": "jsxRuntime",
  "react/jsx-dev-runtime": "jsxRuntime",
  "react-dom": "reactDom",
};
const SHARED_PREFIX = "\0t3code-shared:";

/** Hooks fail with two copies of React, so a UI bundle takes T3's. */
const sharedModules: rolldown.Plugin = {
  name: "t3code:shared-modules",
  resolveId: {
    filter: { id: /^react(?:-dom)?(?:$|\/)/ },
    handler: (id) => (Object.hasOwn(SHARED, id) ? { id: SHARED_PREFIX + id } : null),
  },
  load: {
    filter: { id: /^\0t3code-shared:/ },
    handler: (id) => ({
      code: `module.exports = globalThis.${BRIDGE_GLOBAL}.${SHARED[id.slice(SHARED_PREFIX.length)]};`,
      moduleType: "js",
    }),
  },
};

/** T3 loads one script and no stylesheet, so imported CSS adds itself to the page. */
const styles: rolldown.Plugin = {
  name: "t3code:styles",
  transform: {
    filter: { id: /\.css$/ },
    handler: (code) => ({
      code: `const style = document.createElement("style");
style.textContent = ${JSON.stringify(code)};
document.head.append(style);`,
      map: { mappings: "" },
      moduleType: "js",
      moduleSideEffects: true,
    }),
  },
};

/** The product's browser module, which T3's patched client imports. */
export const uiBundle = Effect.fn(function* (entry: string) {
  return {
    input: {
      input: { index: entry },
      cwd: yield* findCwdForBundle(entry),
      platform: "browser",
      transform: { jsx: { runtime: "automatic", development: false } },
      moduleTypes: { ".svg": "dataurl", ".png": "dataurl", ".css": "js" },
      plugins: [sharedModules, styles],
    },
    output: {
      format: "esm",
      minify: true,
      sourcemap: true,
      entryFileNames: UI_ENTRY,
      chunkFileNames: "[name]-[hash].js",
    },
  } satisfies BundleOptions;
});
