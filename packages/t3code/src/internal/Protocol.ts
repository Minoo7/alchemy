/**
 * The contract between a T3 Code web client patched by this package and the UI
 * module a product ships. The client build copies this file into T3's source
 * tree, so both sides compile against the same types and it must import nothing
 * but React's types.
 */

import type { ComponentType, ReactNode } from "react";

/** Bumped when a change here breaks a UI module built against the old shape. */
export const PROTOCOL = 1;

/** What the assembled `index.html` tells the client about the product. */
export interface AppConfig {
  readonly protocol: typeof PROTOCOL;
  /** The product's name, shown wherever T3 Code shows its own. */
  readonly name: string;
  /** URL of the product's icon, or `null` when it has none. */
  readonly icon: string | null;
  /** The unofficial-derivative statement T3 Code's trademark policy asks for. */
  readonly notice: string;
  /** URL of the product's UI module, or `null` when it only changes the brand. */
  readonly ui: string | null;
  /** The product's colors, or `null` when it keeps T3 Code's. */
  readonly theme: PublishedTheme | null;
}

/** A theme as T3 Code's server sends it to a client. */
export interface PublishedTheme {
  readonly id: string;
  readonly name: string;
  readonly appearance: "light" | "dark";
  readonly colors: Readonly<Record<string, string>>;
  readonly variants: Partial<Readonly<Record<"light" | "dark", Readonly<Record<string, string>>>>>;
  readonly css?: string;
}

export interface ProjectRef {
  readonly environmentId: string;
  readonly projectId: string;
}

export interface ThreadRef {
  readonly environmentId: string;
  readonly threadId: string;
}

/** The chat a product's component is drawn in. */
export interface ChatProps {
  readonly thread: ThreadRef;
  /** `null` until T3 Code has loaded the project. */
  readonly project: ProjectRef | null;
  /** The first message isn't sent yet, so the server doesn't know the chat. */
  readonly draft: boolean;
}

export type ThreadStatus =
  /** Nothing is running. The next message is the person's. */
  | "idle"
  /** The agent is starting or working. */
  | "working"
  /** The agent's turn stands still until something it started is done, such as another chat. */
  | "waiting"
  /** The agent asks for an approval or an answer. */
  | "needs-input"
  /** The last turn failed and nobody has opened the chat since. */
  | "failed"
  /** The agent's account has reached its usage limit. */
  | "limited"
  /**
   * The agent was at work when T3 Code lost the machine the chat is on. Other
   * chats keep their status then: see `connections`.
   */
  | "offline"
  /** The same, while T3 Code tries to reach that machine again. */
  | "reconnecting";

export type ConnectionPhase =
  | "available"
  | "offline"
  | "connecting"
  | "reconnecting"
  | "connected"
  | "error"
  | "unsupported";

export interface Project extends ProjectRef {
  /** Unique across environments. */
  readonly key: string;
  readonly title: string;
  readonly path: string;
  readonly archived: boolean;
  readonly pinned: boolean;
  readonly updatedAt: string;
}

export interface Thread extends ThreadRef {
  /** Unique across environments. */
  readonly key: string;
  readonly projectId: string;
  /** The {@link Project.key} this thread belongs to. */
  readonly projectKey: string;
  readonly title: string;
  readonly status: ThreadStatus;
  /** A finished run nobody has opened yet. */
  readonly unread: boolean;
  /** The part of T3's own sidebar the thread is listed in. */
  readonly section: "pinned" | "active" | "snoozed" | "settled";
  readonly createdAt: string;
  /** Held still while a run streams, so a list doesn't reorder on every token. */
  readonly updatedAt: string;
}

export interface Connection {
  readonly environmentId: string;
  readonly label: string;
  /** The environment this page was served from. */
  readonly primary: boolean;
  readonly phase: ConnectionPhase;
  readonly error: string | null;
}

/** Everything T3's sidebar knows, as plain data. */
export interface Snapshot {
  /** `false` until every connected environment has sent its first list. */
  readonly ready: boolean;
  readonly projects: ReadonlyArray<Project>;
  /** In sidebar order. Leaves out archived threads and subagent threads. */
  readonly threads: ReadonlyArray<Thread>;
  /** The open thread, also while Settings or Usage covers it. */
  readonly activeThread: ThreadRef | null;
  readonly pathname: string;
  readonly connections: ReadonlyArray<Connection>;
}

export type HostErrorReason = "unauthorized" | "interrupted" | "not-found" | "failed";

export type HostResult<A = void> =
  | { readonly ok: true; readonly value: A }
  | {
      readonly ok: false;
      readonly reason: HostErrorReason;
      readonly message: string;
    };

/** T3's state and actions, available once T3's router has started. */
export interface Host {
  readonly t3Version: string;
  /** Returns the same reference until something visible changes. */
  readonly getSnapshot: () => Snapshot;
  readonly subscribe: (onChange: () => void) => () => void;
  readonly openThread: (ref: ThreadRef) => Promise<HostResult>;
  /** Opens a draft in the project. T3 creates the thread on the first send. */
  readonly newThread: (
    project: ProjectRef,
    options: { readonly prompt: string | undefined },
  ) => Promise<HostResult<ThreadRef>>;
  readonly sendMessage: (ref: ThreadRef, text: string) => Promise<HostResult>;
  readonly navigate: (href: string) => Promise<HostResult>;
  readonly reconnect: (environmentId: string | undefined) => Promise<HostResult>;
  readonly openPanel: (ref: ThreadRef, id: string) => Promise<HostResult>;
  /** The product's server that the page is connected to, once there is one. */
  readonly program: () => Promise<HostResult<Program>>;
}

/** What reaches the product's server program from a page that another server gave. */
export interface Program {
  readonly origin: string;
  /** Good for one request, because T3 Code may sign each. */
  readonly headers: Readonly<Record<string, string>>;
}

/** Where the product's server says its name, so a page can tell it from another T3 Code. */
export const IDENTITY_PATH = "/_x/app";
export interface Identity {
  readonly name: string;
}

/** T3's own controls, so a product matches the release it runs on. */
export interface Components {
  readonly Button: ComponentType<{
    readonly children: ReactNode;
    readonly onClick?: () => void;
    readonly variant?: "default" | "outline" | "ghost" | "destructive";
    readonly size?: "default" | "sm";
    readonly type?: "button" | "submit";
    readonly disabled?: boolean;
    readonly "aria-label"?: string;
  }>;
  readonly Input: ComponentType<{
    readonly value: string;
    readonly onValueChange: (value: string) => void;
    readonly placeholder?: string;
    readonly disabled?: boolean;
    readonly "aria-label"?: string;
  }>;
  readonly Switch: ComponentType<{
    readonly checked: boolean;
    readonly onCheckedChange: (checked: boolean) => void;
    readonly disabled?: boolean;
    readonly "aria-label"?: string;
  }>;
  readonly Page: ComponentType<{
    readonly title: string;
    readonly actions?: ReactNode;
    readonly children: ReactNode;
  }>;
  readonly SettingsSection: ComponentType<{
    readonly title: string;
    readonly description?: ReactNode;
    readonly children: ReactNode;
  }>;
  readonly SettingsRow: ComponentType<{
    readonly title: string;
    readonly description?: ReactNode;
    readonly control?: ReactNode;
  }>;
  readonly SidebarSection: ComponentType<{
    readonly title?: string;
    readonly children: ReactNode;
  }>;
  readonly SidebarItem: ComponentType<{
    readonly children: ReactNode;
    readonly icon?: ReactNode;
    /** Shown at the end of the row, such as a count. */
    readonly badge?: ReactNode;
    readonly active?: boolean;
    readonly onClick: () => void;
  }>;
}

export type ComponentName = keyof Components;

/** What the client hands a UI module before it starts. */
export interface Bridge {
  readonly protocol: typeof PROTOCOL;
  readonly app: AppConfig;
  /** Whether the page came from the app itself, and not from T3 Code's desktop app. */
  readonly ownOrigin: boolean;
  /** T3's copy of React. A second copy would break hooks. */
  readonly react: typeof import("react");
  readonly jsxRuntime: typeof import("react/jsx-runtime");
  readonly reactDom: typeof import("react-dom");
  /** `null` until T3's router has started. */
  readonly host: () => Host | null;
  readonly components: () => Components | null;
}

export interface SettingsPageContribution {
  readonly id: string;
  readonly label: string;
  /** The heading it is listed under. Defaults to the product's name. */
  readonly group: string | undefined;
  readonly icon: ComponentType<{ readonly className?: string }> | undefined;
  readonly keywords: ReadonlyArray<string>;
  readonly component: ComponentType;
}

export interface PageContribution {
  readonly id: string;
  readonly component: ComponentType<{ readonly path: string }>;
}

export interface SidebarContribution {
  readonly id: string;
  readonly placement: "top" | "bottom";
  readonly component: ComponentType;
}

export interface CommandContribution {
  readonly id: string;
  readonly label: string;
  readonly keywords: ReadonlyArray<string>;
  readonly icon: ComponentType<{ readonly className?: string }> | undefined;
  /** Rejects with an `Error` whose message T3 shows. */
  readonly run: () => Promise<void>;
}

export interface ChatHeaderContribution {
  readonly id: string;
  readonly component: ComponentType<ChatProps>;
}

export interface ChatPanelContribution {
  readonly id: string;
  readonly label: string;
  readonly component: ComponentType<ChatProps>;
}

export interface Contributions {
  readonly settings: ReadonlyArray<SettingsPageContribution>;
  readonly pages: ReadonlyArray<PageContribution>;
  readonly sidebar: ReadonlyArray<SidebarContribution>;
  readonly commands: ReadonlyArray<CommandContribution>;
  readonly chatHeaders: ReadonlyArray<ChatHeaderContribution>;
  readonly chatPanels: ReadonlyArray<ChatPanelContribution>;
}

/** The default export of a product's bundled UI module. */
export interface UIModule {
  readonly protocol: typeof PROTOCOL;
  readonly start: (bridge: Bridge) => Promise<Contributions>;
}

/** Where a bundled UI module finds the bridge while its imports evaluate. */
export const BRIDGE_GLOBAL = "__T3CODE_ALCHEMY_BRIDGE__";
/** Where the assembled `index.html` puts the {@link AppConfig}. */
export const APP_GLOBAL = "__T3CODE_ALCHEMY_APP__";
