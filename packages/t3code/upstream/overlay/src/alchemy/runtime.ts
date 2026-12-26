/**
 * Loads a product's UI module before T3's own modules evaluate, because T3 reads
 * its brand and its settings tables once, at module scope.
 *
 * This file must not import T3 modules: `branding.ts` and the settings tables
 * import it. With no product configured every table is empty and T3 is unchanged.
 */

import {
  APP_GLOBAL,
  BRIDGE_GLOBAL,
  PROTOCOL,
  type AppConfig,
  type Components,
  type Contributions,
  type Host,
  type UIModule,
} from "./protocol";

const app = ((globalThis as Record<string, unknown>)[APP_GLOBAL] as AppConfig | undefined) ?? null;

let contributions: Contributions = {
  settings: [],
  pages: [],
  sidebar: [],
  commands: [],
  chatHeaders: [],
  chatPanels: [],
};
let loadError: string | null = null;
let host: Host | null = null;
let components: Components | null = null;

export const settingsPath = (id: string): string => `/settings/x/${id}`;

export const alchemy = {
  app,
  /** In place of T3's desktop branding, which every name in the app derives from. */
  branding: app
    ? { baseName: app.name, stageLabel: "Latest" as const, displayName: app.name }
    : null,
  get contributions() {
    return contributions;
  },
  get loadError() {
    return loadError;
  },
  get settingsLabels(): Record<string, string> {
    return Object.fromEntries(contributions.settings.map((s) => [settingsPath(s.id), s.label]));
  },
  get settingsNavGroups(): Array<{ heading: string; paths: Array<never> }> {
    const groups = new Map<string, Array<string>>();
    for (const setting of contributions.settings) {
      const heading = setting.group ?? app?.name ?? "";
      groups.set(heading, [...(groups.get(heading) ?? []), settingsPath(setting.id)]);
    }
    return Array.from(groups, ([heading, paths]) => ({ heading, paths: paths as Array<never> }));
  },
  get settingsSearchItems() {
    return contributions.settings.map((setting) => ({
      id: `x-${setting.id}`,
      title: setting.label,
      to: settingsPath(setting.id) as never,
      searchTerms: setting.keywords,
      // The only scope that is never hidden behind an environment picker.
      scope: "connections" as const,
    }));
  },
  get settingsPaths(): Array<string> {
    return contributions.settings.map((s) => settingsPath(s.id));
  },
};

/** Called once T3's router exists. */
export const connectHost = (next: { readonly host: Host; readonly components: Components }) => {
  host = next.host;
  components = next.components;
};

const START_SECONDS = 15;
const startDeadline = () =>
  new Promise<never>((_, reject) => {
    setTimeout(
      () =>
        reject(
          new Error(
            `The UI module did not start within ${START_SECONDS} seconds. T3 starts after its layers and slots, so an Effect that builds one can't wait for what UI.Client answers. Fork it, or ask from a component or an action.`,
          ),
        ),
      START_SECONDS * 1000,
    );
  });

/** Never rejects: a broken product UI must not keep T3 from starting. */
export async function loadAlchemyHost(): Promise<void> {
  if (!app) return;
  try {
    if (app.protocol !== PROTOCOL) {
      throw new Error(`This client speaks protocol ${PROTOCOL}, not ${app.protocol}`);
    }
    if (app.ui === null) return;
    const { React, jsxRuntime, ReactDOM } = await import("./react");
    (globalThis as Record<string, unknown>)[BRIDGE_GLOBAL] = {
      protocol: PROTOCOL,
      app,
      ownOrigin: window.desktopBridge === undefined,
      react: React,
      jsxRuntime,
      reactDom: ReactDOM,
      host: () => host,
      components: () => components,
    };
    const bridge = (globalThis as Record<string, unknown>)[BRIDGE_GLOBAL] as never;
    const module = (await import(/* @vite-ignore */ app.ui)) as { readonly default?: UIModule };
    if (module.default?.protocol !== PROTOCOL) {
      throw new Error("The UI module must default-export UI.make(...) from @alchemy.run/t3code/UI");
    }
    contributions = await Promise.race([module.default.start(bridge), startDeadline()]);
  } catch (error) {
    loadError = error instanceof Error ? error.message : String(error);
    console.error(`${app.name}: its UI failed to load, so only T3's own screens are shown.`, error);
  }
}
