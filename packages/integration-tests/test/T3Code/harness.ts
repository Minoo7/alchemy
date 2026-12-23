/**
 * Runs the T3 Code examples the way a developer does, on a machine of their
 * own: a copy of the example outside the repository, the real `alchemy dev`,
 * and a real browser. Every directory and process belongs to the test's scope.
 */
import * as net from "node:net";
import { fileURLToPath } from "node:url";
import type { Version } from "@alchemy.run/t3code";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, type Browser, type BrowserContext, type Page } from "@playwright/test";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { echoSettings } from "./fixtures/settings.ts";

const local = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const ALCHEMY_BIN = local("../../../alchemy/bin/alchemy.js");
const AGENT = local("./fixtures/agent.mjs");
const RELEASES = local("../../.alchemy/t3code-releases");
const EVIDENCE = local("../../.alchemy/t3code-evidence");

/** `alchemy dev` prints this and stays up. */
const FAILED = "alchemy dev: apply failed";
let failures = 0;

export const PROJECTS = ["Storefront", "Billing"] as const;

/** Runs a test's body and stops everything it started. */
export const run = <A, E>(
  body: Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>,
): Promise<A> =>
  Effect.runPromise(
    // Before Playwright's own limit, which would leave the processes running.
    body.pipe(Effect.scoped, Effect.timeout("220 seconds"), Effect.provide(NodeServices.layer)),
  );

/** Repeats until `effect` returns something other than `undefined`. */
export const eventually = <A, E, R>(what: string, effect: Effect.Effect<A | undefined, E, R>) =>
  effect.pipe(
    Effect.flatMap(Effect.fromNullishOr),
    Effect.retry({ schedule: Schedule.spaced("250 millis"), times: 360 }),
    Effect.mapError(() => new Error(`Gave up waiting for ${what}`)),
  );

export type Machine = Effect.Success<typeof makeMachine>;

/** An empty home, two Git projects and an agent that needs no account. */
export const makeMachine = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner;
  // Resolved, because a symlinked temp directory would hash to another home.
  const root = yield* Effect.flatMap(
    fs.makeTempDirectoryScoped({ prefix: "t3code-" }),
    fs.realPath,
  );
  const env = {
    ALCHEMY_HOME: path.join(root, "alchemy"),
    CI: "1",
    GIT_CONFIG_GLOBAL: path.join(root, "home", ".gitconfig"),
    HOME: path.join(root, "home"),
    T3CODE_TELEMETRY_ENABLED: "false",
  };
  yield* fs.makeDirectory(env.HOME, { recursive: true });
  // The releases are kept between tests, because they are large.
  yield* fs.makeDirectory(RELEASES, { recursive: true });
  yield* fs.makeDirectory(path.join(env.ALCHEMY_HOME, "t3code"), { recursive: true });
  yield* fs.symlink(RELEASES, path.join(env.ALCHEMY_HOME, "t3code", "releases"));
  yield* fs.writeFileString(env.GIT_CONFIG_GLOBAL, "[user]\nname = Test\nemail = t@example.com\n");

  const run = (command: string, args: ReadonlyArray<string>, cwd = root, extra = {}) =>
    spawner
      .string(ChildProcess.make(command, args, { cwd, env: { ...env, ...extra }, extendEnv: true }))
      .pipe(Effect.orDie);

  for (const project of PROJECTS) {
    const directory = path.join(root, "projects", project.toLowerCase());
    yield* fs.makeDirectory(directory, { recursive: true });
    yield* fs.writeFileString(path.join(directory, "README.md"), `# ${project}\n`);
    yield* run("git", ["init", "--quiet"], directory);
    yield* run("git", ["add", "."], directory);
    yield* run("git", ["commit", "--quiet", "--message", "init"], directory);
  }

  return {
    root,
    env,
    run,
    /** What `npx t3@<version>` runs, with downloads and data of its own. */
    upstream: (version: Version) => ({
      bin: fileURLToPath(import.meta.resolve(`t3-${version}/bin/t3.mjs`)),
      env: { ...env, T3CODE_HOME: path.join(root, "upstream") },
      client: path.join(root, "upstream", "runtime", "versions", version, "client"),
    }),
  };
});

/** Starts a command in the test's scope and collects its output. */
export const spawn = Effect.fn(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd: string; readonly env: Record<string, string> },
) {
  let output = "";
  const child = yield* ChildProcess.make(command, args, {
    ...options,
    extendEnv: true,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    killSignal: "SIGINT",
    forceKillAfter: "20 seconds",
  });
  for (const stream of [child.stdout, child.stderr]) {
    yield* stream.pipe(
      Stream.decodeText,
      Stream.runForEach((chunk) =>
        Effect.gen(function* () {
          output += chunk;
          yield* Effect.log(chunk.trimEnd());
        }),
      ),
      Effect.ignore,
      Effect.forkScoped,
    );
  }
  return {
    output: () => output,
    /** Waits for the first group of `pattern` in what the command prints. */
    printed: (pattern: RegExp) =>
      eventually(
        `${pattern} in the output of ${command}`,
        Effect.gen(function* () {
          const match = pattern.exec(output)?.[1];
          if (match === undefined && (output.includes(FAILED) || !(yield* child.isRunning))) {
            return yield* Effect.die(new Error(`${command} failed:\n${output.slice(-4000)}`));
          }
          return match;
        }),
      ).pipe(Effect.mapError(({ message }) => new Error(`${message}:\n${output.slice(-4000)}`))),
  };
});

/** Copies an example out of the repository, with `t3` at the given release. */
export const install = Effect.fn(function* (
  machine: Machine,
  example: "t3code-stock" | "t3code-product",
  version: Version,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const source = local(`../../../../examples/${example}`);
  const directory = path.join(machine.root, `${example}-${version}`);
  const modules = path.join(directory, "node_modules");
  yield* fs.makeDirectory(modules, { recursive: true });
  for (const entry of yield* fs.readDirectory(source)) {
    // The example's tsconfig extends the repository's.
    if (["node_modules", ".alchemy", "tsconfig.json"].includes(entry)) continue;
    yield* fs.copy(path.join(source, entry), path.join(directory, entry));
  }
  for (const entry of yield* fs.readDirectory(path.join(source, "node_modules"))) {
    if (entry.startsWith(".") || entry === "t3") continue;
    yield* fs.symlink(path.join(source, "node_modules", entry), path.join(modules, entry));
  }

  /** `npm install t3@<version>`, and nothing else. */
  const upgrade = Effect.fn(function* (version: Version) {
    const manifest = path.join(directory, "package.json");
    const text = yield* fs.readFileString(manifest);
    yield* fs.writeFileString(manifest, text.replace(/"t3": "[^"]+"/, `"t3": "${version}"`));
    const link = path.join(modules, "t3");
    yield* fs.remove(link, { force: true });
    yield* fs.symlink(path.resolve(machine.upstream(version).bin, "../.."), link);
  });
  yield* upgrade(version);

  /** Runs `alchemy dev` until the scope closes. */
  const dev = Effect.gen(function* () {
    const cli = yield* spawn("bun", [ALCHEMY_BIN, "dev", "--stage", "test"], {
      cwd: directory,
      env: machine.env,
    });
    const signIn = yield* cli.printed(/Sign in within an hour: (\S+)/);
    const url = yield* cli.printed(/\burl\s*:\s*['"]?(http[^\s'",]+)/);
    const homes = path.join(machine.env.ALCHEMY_HOME, "t3code");
    const entries = yield* fs.readDirectory(homes);
    const home = entries.find((entry) => entry !== "releases" && !entry.startsWith("."));
    return { ...cli, url, signIn, home: path.join(homes, home!) };
  });
  return { directory, upgrade, dev };
});

/** Gives a running T3 Code the test agent and the two projects. */
export const seed = Effect.fn(function* (machine: Machine, home: string, version: Version) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = path.join(home, "userdata", "settings.json");
  // The launcher may have added the program's tools already.
  const saved = (yield* fs.exists(settings)) ? yield* fs.readFileString(settings) : "{}";
  yield* fs.writeFileString(
    settings,
    JSON.stringify({ ...JSON.parse(saved), ...echoSettings(AGENT) }),
  );
  const { bin, env } = machine.upstream(version);
  for (const project of PROJECTS) {
    const directory = path.join(machine.root, "projects", project.toLowerCase());
    const args = ["project", "add", "--base-dir", home, directory, "--title", project];
    yield* machine.run("node", [bin, ...args], machine.root, env);
  }
});

/** Playwright's promise as an effect whose failure keeps its message. */
export const play = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (error) => error as Error });

/**
 * Stops what `effect` started once it ends. When it fails, it first leaves a
 * picture of each open page.
 */
export const during = <A, E, R>(context: BrowserContext, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.tapCause(() =>
      Effect.forEach(context.pages(), (page) => screenshot(page, `failed/${++failures}`)).pipe(
        Effect.ignore,
      ),
    ),
    Effect.scoped,
  );

/** A fresh browser profile. */
export const openBrowser = Effect.fn(function* (browser: Browser) {
  const context = yield* play(() =>
    browser.newContext({
      viewport: { width: 1280, height: 800 },
      reducedMotion: "reduce",
      colorScheme: "light",
    }),
  );
  context.setDefaultTimeout(15_000);
  // Playwright Test turns this one off.
  context.setDefaultNavigationTimeout(15_000);
  return context;
});

export const visible = (page: Page, text: string | RegExp) =>
  play(() => page.getByText(text).first().waitFor());

/** Follows the link the app printed and waits for the projects. */
export const signIn = Effect.fn(function* (context: BrowserContext, link: string) {
  const page = yield* play(() => context.newPage());
  yield* Effect.log(`Signing in at ${link}`);
  yield* play(() => page.goto(link));
  yield* play(() => page.waitForURL((url) => !url.pathname.startsWith("/pair")));
  return page;
});

const messageBox = (page: Page) => page.locator('[contenteditable="true"]').last();

/** Opens T3 Code's start page, which offers a new chat in the newest project. */
export const openHome = Effect.fn(function* (page: Page, url: string) {
  yield* play(() => page.goto(url));
  yield* play(() => messageBox(page).waitFor());
});

/** Types a message in the open chat and sends it. */
export const sendMessage = Effect.fn(function* (page: Page, text: string) {
  yield* Effect.log(`Sending ${text}`);
  const composer = messageBox(page);
  yield* play(() => composer.click());
  yield* play(() => page.keyboard.type(text));
  yield* play(() => page.keyboard.press("Enter"));
});

export const answers = (page: Page) => page.locator('[data-message-role="assistant"]');

/** Waits for an answer to hold `text`, then checks that only one does. */
export const answered = Effect.fn(function* (page: Page, text: string) {
  yield* Effect.log(`Waiting for ${text}`);
  const answer = answers(page).filter({ hasText: text });
  yield* play(() => answer.first().waitFor({ timeout: 60_000 }));
  expect(yield* play(() => answer.count())).toBe(1);
});

/** Saves a screenshot under `.alchemy/t3code-evidence` and returns its bytes. */
export const screenshot = Effect.fn(function* (page: Page, name: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(EVIDENCE, `${name}.png`);
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  return yield* play(() => page.screenshot({ path: file, animations: "disabled", caret: "hide" }));
});

/** A network path to `target` that a test can cut and restore. */
export const cuttable = (target: string) =>
  Effect.acquireRelease(
    Effect.callback<{ url: string; cut: () => void; restore: () => void; stop: () => void }>(
      (resume) => {
        const sockets = new Set<net.Socket>();
        let connected = true;
        const server = net.createServer((client) => {
          if (!connected) return void client.destroy();
          const upstream = net.connect(Number(new URL(target).port), "127.0.0.1");
          for (const [from, to] of [
            [client, upstream],
            [upstream, client],
          ] as const) {
            sockets.add(from);
            from.on("error", () => to.destroy());
            from.on("close", () => {
              sockets.delete(from);
              to.destroy();
            });
            from.pipe(to);
          }
        });
        const cut = () => {
          connected = false;
          for (const socket of sockets) socket.destroy();
        };
        server.listen(0, "127.0.0.1", () => {
          const { port } = server.address() as net.AddressInfo;
          resume(
            Effect.succeed({
              url: `http://localhost:${port}`,
              cut,
              restore: () => void (connected = true),
              stop: () => {
                cut();
                server.close();
              },
            }),
          );
        });
      },
    ),
    ({ stop }) => Effect.sync(stop),
  );
