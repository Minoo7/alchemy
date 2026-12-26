/**
 * The files a product is made of, laid out the same way for `alchemy dev` and
 * inside a container image. The deploy writes the directory; the launcher in it
 * reads `app.json` and runs from there.
 */

import type { Version } from "./Releases.ts";
import type { Theme } from "./Theme.ts";

export interface AppFile {
  readonly version: Version;
  /** `null` runs T3 Code's own client, untouched. */
  readonly brand: { readonly name: string; readonly theme?: Theme | undefined } | null;
  readonly ui: boolean;
  readonly program: boolean;
  /** The program's variables. T3 Code runs agents, so it gets the rest. */
  readonly programEnv: ReadonlyArray<string>;
}

export const APP_FILE = "app.json";
export const LAUNCHER = "launch.mjs";
export const ICON = "icon.png";
export const CLIENT_DIR = "client";
export const UI_DIR = "ui";
export const PROGRAM_DIR = "program";
/** The entry of both the program and the UI bundle, inside their directories. */
export const PROGRAM_ENTRY = "index.mjs";
/** What agents start to reach the program's tools, so only an app with a program has it. */
export const RELAY = `${PROGRAM_DIR}/relay.mjs`;
export const UI_ENTRY = "index.js";

/** Where the browser finds the product's own files and API. T3 uses neither path. */
export const API_PATH = "/_x/api";
export const UI_PATH = "/_x/ui";

/** The line the launcher prints once the product answers, followed by JSON. */
export const READY = "@t3code-ready ";
export interface Ready {
  readonly url: string;
  readonly version: Version;
}

/** Written to the launcher's stdin to restart the program after a rebuild. */
export const RELOAD = "reload";

/** Environment the launcher reads, beside `PORT`, `HOST` and `T3CODE_HOME`. */
export const URL_ENV = "T3CODE_APP_URL";
export const RELEASES_ENV = "T3CODE_APP_RELEASES";
/** Before a variable of T3 Code and its agents that the program has too. */
export const AGENT_ENV_PREFIX = "T3CODE_APP_AGENT_";
/** Set when stdin carries {@link RELOAD}, and its end means the parent is gone. */
export const LIFELINE_ENV = "T3CODE_APP_LIFELINE";

/** Environment the launcher passes to the product's program. */
export const ORIGIN_ENV = "T3CODE_APP_ORIGIN";
export const TOKEN_FILE_ENV = "T3CODE_APP_TOKEN_FILE";
export const DATA_ENV = "T3CODE_APP_DATA";
export const GATEWAY_TOKEN_ENV = "T3CODE_APP_GATEWAY_TOKEN";

/**
 * Environment of T3 Code, whose agents inherit it: how they start the relay, and
 * how that reaches the program's tools. The program gets the last two as well.
 */
export const TOOLS_NODE_ENV = "T3CODE_APP_TOOLS_NODE";
export const TOOLS_RELAY_ENV = "T3CODE_APP_TOOLS_RELAY";
export const TOOLS_URL_ENV = "T3CODE_APP_TOOLS_URL";
export const TOOLS_TOKEN_ENV = "T3CODE_APP_TOOLS_TOKEN";
/** The file in which the program says whether it offers tools, `true` or `false`. */
export const TOOLS_FILE_ENV = "T3CODE_APP_TOOLS_FILE";

/**
 * What the browser that follows T3's own first link may do. A link made with
 * `t3 auth pairing create` lacks the last one unless it is asked for.
 */
export const PERMISSIONS = [
  "orchestration:read",
  "orchestration:operate",
  "settings:write",
  "providers:manage",
  "environment:maintain",
  "preview:operate",
  "diagnostics:read",
  "terminal:read",
  "terminal:operate",
  "source-control:write",
  "filesystem:read",
  "filesystem:write",
  "relay:read",
  "access:read",
  "access:write",
  "relay:write",
  "relay:configure",
] as const;

/** Headers the gateway sets on a request it has authorized. */
export const GATEWAY_TOKEN_HEADER = "x-t3code-gateway";
export const SESSION_HEADER = "x-t3code-session";
/** The chat whose agent calls a tool, as its relay tells the program. */
export const THREAD_HEADER = "x-t3code-thread";
