import * as Artifacts from "alchemy/Artifacts";
import { isResolved, stripEffects } from "alchemy/Diff";
import * as Output from "alchemy/Output";
import { Platform, type Main, type PlatformProps } from "alchemy/Platform";
import * as Provider from "alchemy/Provider";
import type { Resource } from "alchemy/Resource";
import { createContainerRuntimeContext, type HostRuntimeContext } from "alchemy/Runtime/Process";
import type { ServerHost } from "alchemy/Runtime/ServerHost";
import { packEnvValueKeepRedacted } from "alchemy/RuntimeContext";
import { sha256Object } from "alchemy/Util/sha256";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Redacted from "effect/Redacted";
import { Client, clientStub } from "./Client.ts";
import { DataDirectory, dataDirectoryStub } from "./DataDirectory.ts";
import { URL_ENV } from "./internal/AppDirectory.ts";
import { dockerfile, PORT } from "./internal/Dockerfile.ts";
import {
  appRoot,
  buildFiles,
  environmentOf,
  resolveProduct,
  writeFiles,
} from "./internal/Product.ts";
import type { Version } from "./internal/Releases.ts";
import type { Providers } from "./Providers.ts";
import { agentToolsStub, type AgentTools } from "./Tools.ts";

export { AppError } from "./internal/Product.ts";

export interface Brand {
  /**
   * The product's name, shown wherever T3 Code shows its own: page titles, the
   * sidebar, settings, notifications and the installed app. Up to 40 characters.
   */
  name: string;
  /**
   * The product's icon: a square PNG, ideally 512 pixels wide. A path relative
   * to where the deploy runs, or a file URL.
   */
  icon: string;
  /**
   * The colors people see until they choose others in Settings > Appearance: a
   * theme file exported there, with a light and a dark palette. A path
   * relative to where the deploy runs, or a file URL.
   * @default T3 Code's own colors
   */
  theme?: string;
}

export interface AppProps extends PlatformProps {
  /**
   * The product's name and icon, in place of T3 Code's. Required with `ui`,
   * because T3 Code's trademark policy asks modified builds not to use its
   * name or logo. Without it the app is T3 Code exactly as released.
   */
  brand?: Brand;
  /**
   * The module that adds the product's settings, navigation and pages. It
   * default-exports `UI.make(...)` from `@alchemy.run/t3code/UI`. A path
   * relative to where the deploy runs, or a file URL.
   */
  ui?: string;
  /**
   * The module holding the product's server program, usually `import.meta.url`.
   * The program is the third argument of `T3Code.App`. Its `fetch` answers
   * requests to `/_x/api` from signed-in browsers.
   */
  main?: string;
  /**
   * The T3 Code release to run.
   * @default the version of the installed `t3` package
   */
  version?: Version;
  /**
   * The address people open the deployed app at, when a proxy serves it. The
   * sign-in link points there. `alchemy dev` ignores it.
   * @default `http://localhost` and the port the app listens on
   */
  url?: string;
  /**
   * Where `alchemy dev` keeps T3 Code's data: projects, chats, settings and
   * signed-in browsers. Two running apps can't share one directory.
   *
   * The default belongs to this Stack, stage, logical ID and project folder, so
   * an app starts empty when one of them changes. Choose a directory to keep it,
   * outside any Git repository: it holds sign-ins, and T3 Code turns off chats
   * without a project when its data is inside one.
   * @default a directory of its own under `~/.alchemy/t3code`
   */
  home?: string;
  /**
   * Environment variables for the server program. T3 Code and its agents don't
   * receive them. A name can have another value in `agentEnv`. An agent with
   * shell access runs as the same user, so this is not a security boundary.
   */
  env?: Record<string, any>;
  /**
   * Environment variables for T3 Code and the agents it runs, such as
   * `ANTHROPIC_API_KEY`. T3 Code reports usage data to T3 Tools unless
   * `T3CODE_TELEMETRY_ENABLED` is `"false"` here.
   */
  agentEnv?: Record<string, string | Redacted.Redacted<string>>;
  /**
   * The base image for deployments, where you install the agents T3 Code should
   * run. It needs Node.js 24.11.1 or newer, `git`, `tar`, `setpriv`, and the `node`
   * user of the official Node.js images on Debian, which the app runs as.
   * @default "node:24-bookworm"
   */
  image?: string;
  /** Settings for `alchemy dev`. */
  dev?: {
    /**
     * The port to serve on.
     * @default a free port, kept between runs
     */
    port?: number;
    /**
     * The address to listen on. `0.0.0.0` lets other devices connect.
     * @default "127.0.0.1"
     */
    host?: string;
  };
}

export interface App extends Resource<
  "T3Code.App",
  AppProps,
  {
    /** Where to open the app. After a deploy that is the `url` it was given, if any. */
    url: string | undefined;
    /** The T3 Code release the app runs. */
    version: Version;
    /**
     * The Docker build context of the app, relative to where the deploy runs.
     * Pass it to any resource that builds a container.
     */
    context: string | undefined;
    /** The Dockerfile in {@link context}, relative to where the deploy runs. */
    dockerfile: string | undefined;
    /** The port the container listens on when its `PORT` isn't set. */
    port: number;
    /** The environment variables to run the container with. */
    environment: Record<string, string | Redacted.Redacted<string>>;
    /**
     * Identifies the files in {@link context}, so it changes with the product's
     * code and the T3 Code release, but not with a variable's value.
     * `alchemy dev` has no context, and always reports `dev`.
     */
    hash: string;
  },
  never,
  Providers
> {}

/** What an app's server program can use while it starts. */
export type AppServices = Client | DataDirectory | AgentTools | ServerHost;

export interface AppRuntimeContext extends HostRuntimeContext {
  readonly Type: "T3Code.App";
}

const createRuntimeContext = (id: string): AppRuntimeContext => {
  const context = createContainerRuntimeContext("T3Code.App")(id);
  return Object.assign(context, {
    Type: "T3Code.App" as const,
    // The variables become an attribute, so a secret has to stay `Redacted`.
    set: (key: string, value: Output.Output) =>
      Effect.sync(() => {
        const name = key.replaceAll(/[^a-zA-Z0-9]/g, "_");
        (context.env as Record<string, unknown>)[name] = value.pipe(
          Output.map(packEnvValueKeepRedacted),
        );
        return name;
      }),
    planServices: Layer.mergeAll(clientStub, dataDirectoryStub, agentToolsStub),
  });
};

/**
 * A product built on [T3 Code](https://github.com/pingdotgg/t3code), the web
 * app for running coding agents.
 *
 * T3 Code's server is the official release, unmodified. With no options the
 * whole app is. Add a `brand`, a `ui` or a server program and only that part
 * changes, and removing it brings T3 Code's own back.
 *
 * `alchemy dev` runs the app on your machine and rebuilds it as you edit.
 * `alchemy deploy` prepares a Docker build context, which you hand to the
 * resource that should run it.
 *
 * ### Running T3 Code
 * **Example:** Stock T3 Code
 * ```typescript
 * const app = yield* T3Code.App("T3", {});
 * return { url: app.url };
 * ```
 *
 * **Example:** Your name and icon
 * ```typescript
 * const app = yield* T3Code.App("Studio", {
 *   brand: { name: "Acme Studio", icon: "./icon.png" },
 * });
 * ```
 *
 * **Example:** Your colors
 * ```typescript
 * const app = yield* T3Code.App("Studio", {
 *   brand: { name: "Acme Studio", icon: "./icon.png", theme: "./theme.json" },
 * });
 * ```
 *
 * ### Adding your own UI
 * **Example:** Settings, navigation and pages
 * ```typescript
 * const app = yield* T3Code.App("Studio", {
 *   brand: { name: "Acme Studio", icon: "./icon.png" },
 *   ui: "./src/ui.tsx",
 * });
 * ```
 *
 * ### Adding a server program
 * The program runs beside T3 Code. `T3Code.Client` reads projects and chats
 * and starts new ones, and `T3Code.session` is the browser that is asking.
 *
 * **Example:** An API for your UI
 * ```typescript
 * export default class Studio extends T3Code.App<Studio>()(
 *   "Studio",
 *   {
 *     brand: { name: "Acme Studio", icon: "./icon.png" },
 *     ui: "./src/ui.tsx",
 *     main: import.meta.url,
 *   },
 *   Effect.gen(function* () {
 *     const t3 = yield* T3Code.Client;
 *     return {
 *       fetch: Effect.gen(function* () {
 *         const threads = yield* t3.threads;
 *         return yield* HttpServerResponse.json({ open: threads.length });
 *       }).pipe(Effect.orDie),
 *     };
 *   }),
 * ) {}
 * ```
 *
 * ### Deploying
 * The container keeps everything in `/data`, so give it a volume there and run
 * one instance. Its log holds the link that signs the first browser in.
 * `alchemy dev` runs the app without a container, so declare the container for
 * a deploy only.
 *
 * **Example:** Run the container with Docker
 * ```typescript
 * const app = yield* T3Code.App("T3", {});
 * if ((yield* Alchemy.AlchemyContext).dev) return { url: app.url };
 *
 * const image = yield* Docker.Image("T3Image", {
 *   build: { context: app.context.as<string>() },
 * });
 * const data = yield* Docker.Volume("T3Data", {}).pipe(RemovalPolicy.retain());
 * yield* Docker.Container("T3Container", {
 *   image,
 *   environment: app.environment,
 *   ports: [{ external: 3000, internal: app.port }],
 *   volumes: [{ hostPath: data.name, containerPath: "/data" }],
 *   init: true,
 *   restart: "unless-stopped",
 *   start: true,
 * });
 * ```
 *
 * **Example:** Install the agents to run
 * ```typescript
 * const app = yield* T3Code.App("T3", {
 *   image: "ghcr.io/acme/agents:1",
 *   agentEnv: { ANTHROPIC_API_KEY: yield* Config.Redacted("ANTHROPIC_API_KEY") },
 * });
 * ```
 *
 * @resource
 * @product App
 * @category T3 Code
 */
export const App: Platform<App, AppServices, Main<AppServices>, AppRuntimeContext> = Platform<App>(
  "T3Code.App",
  { createRuntimeContext },
);

/** Prepares a container build context. Running it is another resource's job. */
export const LiveAppProvider = () =>
  Provider.effect(
    App,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      // One build per deploy: a plan with a consumer of the app compares it
      // twice at once, and both would write the same bundles.
      const build = Effect.fn(function* (fqn: string, props: AppProps) {
        const product = yield* resolveProduct(props);
        const inputs = yield* sha256Object([product, props.image ?? null]);
        return yield* Effect.gen(function* () {
          const root = yield* appRoot(fqn);
          const files = yield* buildFiles(root, product);
          files.set("Dockerfile", dockerfile(props, files));
          files.set(".dockerignore", "");
          const hash = (yield* sha256Object(
            [...files].map(([file, content]) => [file, Buffer.from(content).toString("base64")]),
          )).slice(0, 16);
          const directory = path.join(root, hash);
          return { product, root, files, hash, directory };
        }).pipe(Artifacts.cached(`app-${inputs}`));
      });
      const contextOf = (directory: string) =>
        Effect.sync(() => path.relative(process.cwd(), directory));

      return App.Provider.of({
        list: () => Effect.succeed([]),
        diff: Effect.fn(function* ({ fqn, news, output }) {
          // The program is an Effect in `exports`, which `isResolved` never accepts.
          const declared = stripEffects(news);
          if (!isResolved(declared)) return undefined;
          const { hash, directory } = yield* build(fqn, declared as AppProps);
          // Another machine's deploy leaves no context on this one.
          return hash === output?.hash &&
            output.context === (yield* contextOf(directory)) &&
            (yield* fs.exists(directory))
            ? undefined
            : ({ action: "update" } as const);
        }),
        read: ({ output }) => Effect.succeed(output),
        reconcile: Effect.fn(function* ({ fqn, news }) {
          const { product, root, files, hash, directory } = yield* build(fqn, news);
          if (!(yield* fs.exists(directory))) {
            // Renamed into place, so an interrupted deploy leaves no half a context behind.
            const next = `${directory}.next`;
            yield* fs.remove(next, { recursive: true, force: true });
            yield* writeFiles(next, files);
            yield* fs.rename(next, directory);
          }
          // Older contexts, but not the bundles or the development data.
          for (const entry of yield* fs.readDirectory(root)) {
            if (/^[0-9a-f]{16}(?:\.next)?$/.test(entry) && entry !== hash) {
              yield* fs.remove(path.join(root, entry), { recursive: true });
            }
          }
          const context = yield* contextOf(directory);
          return {
            url: news.url,
            version: product.app.version,
            context,
            dockerfile: path.join(context, "Dockerfile"),
            port: PORT,
            environment: {
              ...(yield* environmentOf(news)),
              ...(news.url && { [URL_ENV]: news.url }),
            },
            hash,
          };
        }),
        delete: Effect.fn(function* ({ fqn, output }) {
          const root = yield* appRoot(fqn);
          yield* fs.remove(path.join(root, output.hash), { recursive: true, force: true });
          yield* fs.remove(path.join(root, "bundles"), { recursive: true, force: true });
        }),
      });
    }),
  );
