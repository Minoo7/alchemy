import { rootDir } from "alchemy/Auth/Paths";
import * as Bundle from "alchemy/Bundle/Bundle";
import * as LocalProvider from "alchemy/Local/LocalProvider";
import { RPC_SERVER_ENVIRONMENT_KEY } from "alchemy/Local/RpcServerEnvironment";
import { envStrings } from "alchemy/RuntimeContext";
import { LOG_FORMAT_ENV } from "alchemy/Util/LogRecord";
import { moduleExtension } from "alchemy/Util/Node";
import { logResourceLine } from "alchemy/Util/ResourceOutput";
import { sha256 } from "alchemy/Util/sha256";
import { TRACE_PARENT_ENV } from "alchemy/Util/TraceParent";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import type * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import { App, type AppProps } from "../App.ts";
import {
  LAUNCHER,
  LIFELINE_ENV,
  PROGRAM_DIR,
  READY,
  RELEASES_ENV,
  RELOAD,
  UI_DIR,
  UI_PATH,
  type Ready,
} from "./AppDirectory.ts";
import { programBundle, uiBundle, type BundleOptions } from "./Bundles.ts";
import {
  AppError,
  appRoot,
  baseFiles,
  environmentOf,
  inDirectory,
  outputTo,
  resolveProduct,
  writeFiles,
  type Product,
} from "./Product.ts";

/**
 * The developer's environment, which T3 Code and its agents run in as they
 * would from a terminal. `alchemy dev` may itself run inside a T3 Code
 * terminal, whose own settings must not reach this one. Only an opt-out of its
 * telemetry carries over. What `alchemy dev` tells its own processes is left out
 * too, because an agent may run `alchemy` itself.
 */
const DEV_ENV = [
  LOG_FORMAT_ENV,
  RPC_SERVER_ENVIRONMENT_KEY,
  TRACE_PARENT_ENV,
  "VITE_DEV_SERVER_URL",
  // The app's own port comes from `dev.port`.
  "PORT",
];
const developerEnv = Effect.sync(() =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        name === "T3CODE_TELEMETRY_ENABLED" ||
        !(name.startsWith("T3CODE_") || DEV_ENV.includes(name)),
    ),
  ),
);

/**
 * T3 Code turns off chats without a project when its data is inside a Git
 * repository, so the data can't go under `.alchemy`. The hash keeps two
 * checkouts of one stack apart.
 */
const homeName = Effect.fn(function* (fqn: string) {
  const path = yield* Path.Path;
  const root = yield* appRoot(fqn);
  return `${path.basename(root)}-${(yield* sha256(root)).slice(0, 8)}`;
});

/** What restarts the app when it changes. */
interface LocalConfig {
  readonly root: string;
  readonly product: Product;
  readonly iconHash: string | undefined;
  readonly env: Record<string, string | Redacted.Redacted<string>>;
  readonly home: string;
  readonly dev: AppProps["dev"];
}

/** Runs the app on this machine and rebuilds the product's code as it changes. */
export const LocalAppProvider = () =>
  LocalProvider.make(
    App,
    import.meta.resolve(`./LocalApp${moduleExtension(import.meta.url)}`),
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner;

      return {
        resolveConfig: Effect.fn(function* ({ fqn, news }: LocalProvider.LocalProviderInput<App>) {
          const product = yield* resolveProduct(news);
          return {
            root: yield* appRoot(fqn),
            product,
            iconHash: product.icon && (yield* sha256(yield* fs.readFile(product.icon))),
            env: yield* environmentOf(news),
            home:
              news.home === undefined
                ? path.join(rootDir(), "t3code", yield* homeName(fqn))
                : path.resolve(news.home),
            dev: news.dev,
          };
        }),
        start: Effect.fn(function* ({
          fqn,
          config,
          invalidate,
        }: LocalProvider.StartContext<App, LocalConfig>) {
          const { root, product, env, home, dev } = config;
          const app = path.join(root, "app");
          // Not `runtime`: the launcher reuses it while its inputs are the same.
          for (const directory of [UI_DIR, PROGRAM_DIR]) {
            yield* fs.remove(path.join(app, directory), { recursive: true, force: true });
          }
          yield* writeFiles(app, yield* baseFiles(root, product));

          const reload = yield* Queue.unbounded<string>();
          /**
           * Returns after the first build, then keeps the directory up to date. A
           * failure is only logged, because the next edit may be what fixes it.
           */
          const watch = Effect.fnUntraced(function* (
            directory: string,
            bundle: BundleOptions,
            onChange: Effect.Effect<unknown, PlatformError>,
          ) {
            const first = yield* Deferred.make<void>();
            yield* Bundle.watch(...outputTo(root, directory, bundle)).pipe(
              Stream.runForEach((event) =>
                Effect.gen(function* () {
                  if (event._tag === "Start") return;
                  if (event._tag === "Error") return yield* event.error;
                  yield* writeFiles(app, inDirectory(directory, event.output));
                  if (!(yield* Deferred.succeed(first, undefined))) yield* onChange;
                }).pipe(
                  Effect.catchCause((cause) =>
                    Effect.andThen(
                      Effect.logError(`Could not build the ${directory}`, Cause.squash(cause)),
                      Deferred.succeed(first, undefined),
                    ),
                  ),
                ),
              ),
              Effect.ensuring(Deferred.succeed(first, undefined)),
              Effect.forkScoped,
            );
            yield* Deferred.await(first);
          });
          if (product.ui) {
            yield* watch(
              UI_DIR,
              yield* uiBundle(product.ui),
              Effect.gen(function* () {
                const client = path.join(app, "runtime", "client");
                yield* fs.copy(path.join(app, UI_DIR), path.join(client, UI_PATH), {
                  overwrite: true,
                });
                // T3 Code's desktop app reloads a custom frontend when this file is written.
                const index = path.join(client, "index.html");
                yield* fs.writeFile(`${index}.next`, yield* fs.readFile(index));
                yield* fs.rename(`${index}.next`, index);
                yield* Effect.logInfo("Rebuilt the UI. Reload the page to see it.");
              }),
            );
          }
          if (product.main) {
            yield* watch(
              PROGRAM_DIR,
              yield* programBundle(product.main),
              Effect.andThen(
                Queue.offer(reload, `${RELOAD}\n`),
                Effect.logInfo("Rebuilt the server program, which starts again."),
              ),
            );
          }

          const child = yield* spawner.spawn(
            ChildProcess.make("node", [path.join(app, LAUNCHER), "serve"], {
              env: {
                ...(yield* developerEnv),
                ...envStrings(env),
                T3CODE_HOME: home,
                HOST: dev?.host ?? "127.0.0.1",
                ...(dev?.port === undefined ? {} : { PORT: String(dev.port) }),
                [RELEASES_ENV]: path.join(rootDir(), "t3code", "releases"),
                [LIFELINE_ENV]: "true",
              },
              extendEnv: false,
              stdin: Stream.fromQueue(reload).pipe(Stream.encodeText),
              stdout: "pipe",
              stderr: "pipe",
              // Longer than the launcher gives T3 Code to stop its agents.
              forceKillAfter: "15 seconds",
            }),
          );
          const ready = yield* Deferred.make<Ready>();
          yield* child.stdout.pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.runForEach((line) =>
              line.startsWith(READY)
                ? Deferred.succeed(ready, JSON.parse(line.slice(READY.length)) as Ready)
                : logResourceLine(fqn, "stdout", line),
            ),
            Effect.forkScoped,
          );
          let reason = "";
          const errors = yield* child.stderr.pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.runForEach((line) => {
              reason = line;
              return logResourceLine(fqn, "stderr", line);
            }),
            Effect.forkScoped,
          );
          const { url, version } = yield* Effect.raceFirst(
            Deferred.await(ready),
            child.exitCode.pipe(
              Effect.tap(Fiber.await(errors).pipe(Effect.timeoutOption("1 second"))),
              Effect.flatMap(
                (code) =>
                  new AppError({
                    message: `The app stopped with exit code ${code} before it was ready. ${reason}`,
                  }),
              ),
            ),
          );
          yield* child.exitCode.pipe(Effect.exit, Effect.andThen(invalidate), Effect.forkScoped);
          return {
            url,
            version,
            context: undefined,
            dockerfile: undefined,
            port: Number(new URL(url).port),
            environment: env,
            hash: "dev",
          };
        }),
      } satisfies LocalProvider.LocalProviderSpec<
        App,
        LocalConfig,
        FileSystem.FileSystem | Path.Path
      >;
    }),
  );
