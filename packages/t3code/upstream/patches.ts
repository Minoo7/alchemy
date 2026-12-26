/**
 * Every change this package makes to T3 Code's source, as exact-text edits.
 *
 * Each `find` must occur exactly once in the file, or the client build stops. A
 * unified diff would not do: its context lines changed between 0.1.16 and
 * 0.1.17, while these anchors did not. `overlay/` holds the files we add.
 */
export interface Patch {
  readonly id: string;
  /** Why T3 needs changing here, for the patch record. */
  readonly why: string;
  readonly edits: ReadonlyArray<{
    /** Relative to `apps/web/src`. */
    readonly file: string;
    readonly find: string;
    readonly replace: string;
  }>;
}

/**
 * The ids of messages in `apps/web/src/i18n/translations` that keep T3 Code's
 * name in a product, because they would be false with another. A release may
 * lack some of them.
 */
export const officialMessages = [
  // Who collects usage data.
  "3f03f3e80b3c8c28",
  "b089e0792d542bed",
  // The phone app.
  "0070a15f6b693068",
  "3260726e13a6882b",
  "a561dea696a57dbd",
  "f50e3d0a2b067ba7",
  // The desktop app.
  "08f60905277199d4",
  "1b9a7ec8537ef018",
  "5212684812814585",
  "5941315e5a7107f4",
  "770d6036de8dbcb7",
  "bd64f274f3a7c225",
  // Problem reports to the T3 team, and stars for its repository.
  "0cb5a221e9e13a4e",
  "a5660eb857f3a3e2",
  "db949852ac5b4c41",
  "dd3a8796f47ecdb8",
  "e11e974339bb75ad",
  "f3bab99c3035d8e4",
  // The label the official server gives a linked device.
  "17acf807aa38a29a",
];

/**
 * Kept on purpose: `components/T3AppIcon.tsx` shows the icon of the T3 Code
 * app on GitHub, beside the name GitHub gives that app. It isn't the product's.
 */

const before = (file: string, find: string, insert: string) => ({
  file,
  find,
  replace: insert + find,
});
const after = (file: string, find: string, insert: string) => ({
  file,
  find,
  replace: find + insert,
});

export const patches: ReadonlyArray<Patch> = [
  {
    id: "load-ui",
    why: "Load the product's UI module before T3's modules evaluate: they read the brand and the settings tables once.",
    edits: [
      before(
        "bootstrap.ts",
        `import { showBootError } from "./lib/bootError";`,
        `import { loadAlchemyHost } from "./alchemy/runtime";\n`,
      ),
      {
        file: "bootstrap.ts",
        find: `export const boot = import("./main")`,
        replace: `export const boot = loadAlchemyHost()\n  .then(() => import("./main"))`,
      },
    ],
  },
  {
    id: "boot-report",
    why: "The page of an app that fails to start asks for a report to the T3 team, which can't help with a modified build.",
    edits: [
      before(
        "lib/bootError.ts",
        `import type { DesktopBridge, DesktopUpdateState } from "@t3tools/contracts`,
        `import { alchemy } from "../alchemy/runtime";\n`,
      ),
      {
        file: "lib/bootError.ts",
        find: `    element("div", {}, [
      element("p", {
        textContent:
          "Run this on`,
        replace: `    ...(alchemy.app ? [] : [element("div", {}, [
      element("p", {
        textContent:
          "Run this on`,
      },
      after(
        "lib/bootError.ts",
        `      element("div", { id: "boot-error-command" }, [command, copyCommand]),
    ])`,
        `])`,
      ),
      {
        file: "lib/bootError.ts",
        find: `link(issue.href, "File a bug report on GitHub"),`,
        replace: `...(alchemy.app ? [] : [link(issue.href, "File a bug report on GitHub")]),`,
      },
    ],
  },
  {
    id: "connect-host",
    why: "Give the product's UI T3's projects, threads, connection and actions once the router exists.",
    edits: [
      before(
        "main.tsx",
        `import { AppRoot } from "./AppRoot";`,
        `import { connectAlchemyHost } from "./alchemy/host";\n`,
      ),
      after("main.tsx", `const router = startAppServices();`, `\nconnectAlchemyHost(router);`),
    ],
  },
  {
    id: "brand-name",
    why: "Every name T3 shows derives from the branding its desktop shell can inject. The web has no such hook.",
    edits: [
      before(
        "branding.ts",
        `import type { DesktopAppBranding } from "@t3tools/contracts`,
        `import { alchemy } from "./alchemy/runtime";\n`,
      ),
      {
        file: "branding.ts",
        find: `function readInjectedDesktopAppBranding(): DesktopAppBranding | null {`,
        replace: `function readInjectedDesktopAppBranding(): DesktopAppBranding | typeof alchemy.branding {`,
      },
      {
        file: "branding.ts",
        find: `return window.desktopBridge?.getAppBranding() ?? null;`,
        replace: `return alchemy.branding ?? window.desktopBridge?.getAppBranding() ?? null;`,
      },
    ],
  },
  {
    id: "brand-mark",
    why: "T3 Code's trademark policy has derivatives replace the wordmark and say they are unofficial.",
    edits: [
      before(
        "components/T3Wordmark.tsx",
        `import type { SVGProps } from "react";`,
        `import { AlchemyIcon } from "../alchemy/brand";\nimport { alchemy } from "../alchemy/runtime";\n`,
      ),
      after(
        "components/T3Wordmark.tsx",
        `export function T3Wordmark(props: SVGProps<SVGSVGElement>) {`,
        `\n  if (alchemy.app) return <AlchemyIcon className={props.className} />;`,
      ),
      before(
        "components/sidebar/SidebarChrome.tsx",
        `import { T3Wordmark } from "../T3Wordmark";`,
        `import { alchemyMark } from "../../alchemy/brand";\nimport { AlchemySidebarBottom } from "../../alchemy/slots";\n`,
      ),
      after(
        "components/sidebar/SidebarChrome.tsx",
        `function SidebarBrandMark({ onBackdrop }: { onBackdrop: boolean }) {`,
        `\n  if (alchemyMark) return alchemyMark;`,
      ),
      before(
        "components/ui/standalone-page.tsx",
        `import { T3Wordmark } from "../T3Wordmark";`,
        `import { alchemyMark, alchemyNotice } from "../../alchemy/brand";\n`,
      ),
      {
        file: "components/ui/standalone-page.tsx",
        find: `<span className="flex items-baseline gap-1.5" role="img" aria-label="T3 Code">`,
        replace: `{alchemyMark ?? <span className="flex items-baseline gap-1.5" role="img" aria-label="T3 Code">`,
      },
      {
        file: "components/ui/standalone-page.tsx",
        find: `<span className="text-lg font-medium tracking-tight">Code</span>\n        </span>`,
        replace: `<span className="text-lg font-medium tracking-tight">Code</span>\n        </span>}`,
      },
      after(
        "components/ui/standalone-page.tsx",
        `<p className="mt-2 text-sm text-muted-foreground">{description}</p>`,
        `\n      {alchemyNotice}`,
      ),
      before(
        "components/settings/SettingsPanels.tsx",
        `import { AboutVersionTitle } from "./AboutVersionTitle";`,
        `import { AlchemyAbout } from "../../alchemy/about";\n`,
      ),
      after(
        "components/settings/SettingsPanels.tsx",
        '<SettingsSection id="about" title={gt`App`}>',
        `\n        <AlchemyAbout />`,
      ),
    ],
  },
  {
    id: "settings-pages",
    why: "T3 builds its settings navigation, breadcrumb, search and command palette from these tables.",
    edits: [
      before(
        "components/settings/settingsSearch.ts",
        `import { HOSTED_APP_CHANNEL } from "~/branding";`,
        `import { alchemy } from "~/alchemy/runtime";\n`,
      ),
      after(
        "components/settings/settingsSearch.ts",
        `  "/settings/archived": msg("Archive"),`,
        `\n  ...alchemy.settingsLabels,`,
      ),
      after(
        "components/settings/settingsSearch.ts",
        `    paths: ["/settings/maintenance", "/settings/labs", "/settings/about", "/settings/archived"],\n  },`,
        `\n  ...alchemy.settingsNavGroups,`,
      ),
      before(
        "components/settings/settingsSearch.ts",
        `] as const satisfies ReadonlyArray<SettingsSearchItem>;`,
        `  ...alchemy.settingsSearchItems,\n`,
      ),
      before(
        "components/settings/SettingsSidebarNav.tsx",
        `import { useMediaQuery } from "../../hooks/useMediaQuery";`,
        `import { settingsIcons } from "../../alchemy/icons";\n`,
      ),
      after(
        "components/settings/SettingsSidebarNav.tsx",
        `  "/settings/archived": ArchiveIcon,`,
        `\n  ...settingsIcons(Settings2Icon),`,
      ),
      before(
        "components/settings/SettingsScopeSentence.tsx",
        `import { resolveSettingsScope, type SettingsScopeSearch } from "./settingsScope";`,
        `import { alchemy } from "../../alchemy/runtime";\n`,
      ),
      after(
        "components/settings/SettingsScopeSentence.tsx",
        `  "/settings/open-source-licenses",`,
        `\n  ...alchemy.settingsPaths,`,
      ),
    ],
  },
  {
    id: "sidebar-slots",
    why: "Draw the product's navigation beside T3's thread list without replacing the list, which owns T3's thread shortcuts.",
    edits: [
      before(
        "components/Sidebar.tsx",
        `import { SidebarChromeFooter, SidebarChromeHeader } from "./sidebar/SidebarChrome";`,
        `import { AlchemySidebarTop } from "../alchemy/slots";\n`,
      ),
      after(
        "components/Sidebar.tsx",
        `      <SidebarChromeHeader isElectron={isElectron} />`,
        `\n      <AlchemySidebarTop />`,
      ),
      before(
        "components/sidebar/SidebarChrome.tsx",
        `        <SidebarProviderUpdatePill />`,
        `        <AlchemySidebarBottom />\n`,
      ),
    ],
  },
  {
    id: "commands",
    why: "T3 builds its command palette in one component, from an array that nothing else can add to.",
    edits: [
      before(
        "components/CommandPalette.tsx",
        `import { useCommandPaletteThemeItems } from "./CommandPaletteThemeItems";`,
        `import { alchemyCommands } from "../alchemy/commands";\n`,
      ),
      // Not at the top: Enter runs the first one as the palette opens.
      after(
        "components/CommandPalette.tsx",
        `  actionItems.push(...currentThreadActionItems);`,
        `\n  actionItems.push(...alchemyCommands);`,
      ),
    ],
  },
  {
    id: "chat-header",
    why: "A chat's title bar has no place for anything else. T3 ends it with a status of its own, so the product's follows that.",
    edits: [
      before(
        "components/chat/ChatHeader.tsx",
        `import { GuestShareIndicator } from "./GuestShareControls";`,
        `import { AlchemyChatHeader } from "../../alchemy/chat";\n`,
      ),
      after(
        "components/chat/ChatHeader.tsx",
        `      {isServerThread ? <GuestShareIndicator threadRef={activeThreadRef} /> : null}`,
        `
      <AlchemyChatHeader
        thread={activeThreadRef}
        projectId={activeProject?.id ?? null}
        draft={!isServerThread}
      />`,
      ),
    ],
  },
  {
    id: "chat-panel",
    why: "T3 draws the panel beside a chat with a switch over its own kinds of tabs. Opening, naming and closing a tab need no edit.",
    edits: [
      before(
        "components/chat/RightPanelSurfaceContent.tsx",
        `import SideThreadPane from "./SideThreadPane";`,
        `import { AlchemyChatPanel, isAlchemyPanel } from "../../alchemy/chat";\n`,
      ),
      after(
        "components/chat/RightPanelSurfaceContent.tsx",
        `  if (surface === null) return null;`,
        `
  if (isAlchemyPanel(surface)) {
    return (
      <AlchemyChatPanel
        surface={surface}
        thread={threadRef}
        projectId={props.files.projectId ?? null}
        draft={props.serverThreadRef === null}
      />
    );
  }`,
      ),
    ],
  },
  {
    id: "desktop-theme",
    why: "In the desktop app, T3 takes its themes from the app's own server, which would replace the product's colors with T3's.",
    edits: [
      before(
        "state/server.ts",
        `import { isConnectedWithConfig } from "../components/settings/scopedSettings";`,
        `import { withAlchemyTheme } from "../alchemy/theme";\n`,
      ),
      {
        file: "state/server.ts",
        find: `    if (config.environmentThemes !== undefined) return config.environmentThemes;`,
        replace: `    if (config.environmentThemes !== undefined) return withAlchemyTheme(config.environmentThemes);`,
      },
    ],
  },
];
