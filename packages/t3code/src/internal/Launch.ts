/**
 * Runs a product from its app directory. The package bundles this file into
 * `launch.mjs`, beside `app.json`:
 *
 * - `node launch.mjs prepare` downloads T3 Code and assembles the client.
 * - `node launch.mjs serve` also starts T3 Code and the product's program.
 */

import * as crypto from "node:crypto";
import * as net from "node:net";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner, type ExitStatus } from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import {
  AGENT_ENV_PREFIX,
  APP_FILE,
  DATA_ENV,
  GATEWAY_TOKEN_ENV,
  LIFELINE_ENV,
  ORIGIN_ENV,
  PERMISSIONS,
  PROGRAM_DIR,
  PROGRAM_ENTRY,
  READY,
  RELAY,
  RELEASES_ENV,
  RELOAD,
  TOKEN_FILE_ENV,
  TOOLS_FILE_ENV,
  TOOLS_NODE_ENV,
  TOOLS_RELAY_ENV,
  TOOLS_TOKEN_ENV,
  TOOLS_URL_ENV,
  URL_ENV,
  type AppFile,
  type Ready,
} from "./AppDirectory.ts";
import { connect, type McpServer } from "./Connection.ts";
import { serveFrontend } from "./Frontend.ts";
import { serveGateway } from "./Gateway.ts";
import { prepare, RuntimeError } from "./Runtime.ts";
import { publishTheme } from "./Theme.ts";

const LOOPBACK = "127.0.0.1";
/** Half of what the program's token lasts. */
const TOKEN_RENEWAL_MS = 12 * 60 * 60 * 1000;
type Env = Record<string, string | undefined>;

interface HeldPort {
  readonly port: number;
  /** Right before its server starts. */
  readonly release: Effect.Effect<void>;
}

/** Holds a free port, because another process could take it in the seconds T3 needs to start. */
const holdPort = (host: string, preferred: number) =>
  Effect.callback<HeldPort, Error>((resume) => {
    const server = net.createServer((socket) => socket.destroy());
    server.once("error", (error) => resume(Effect.fail(error)));
    server.listen(preferred, host, () => {
      server.unref();
      const { port } = server.address() as net.AddressInfo;
      const release = Effect.callback<void>((done) => {
        server.close(() => done(Effect.void));
      });
      resume(Effect.succeed({ port, release }));
    });
  });

/**
 * T3's session cookie carries its port in its name, so a port that moved
 * between runs would sign every browser out. Each is kept in the home
 * directory, and moves only when something else has taken it. `keep` it once
 * the app is up: a second launch on the same home gets here, but no further.
 */
const stablePort = Effect.fn(function* (home: string, name: string, host: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(home, "alchemy", `${name}-port`);
  const saved = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => "0"));
  const held = yield* holdPort(host, Number(saved)).pipe(Effect.catch(() => holdPort(host, 0)));
  return { ...held, keep: fs.writeFileString(file, String(held.port)) };
});

const urlOf = (host: string, port: number) =>
  `http://${host.includes(":") ? `[${host}]` : host}:${port}`;

/** Fails when the port is taken, because another server there would pass for this app. */
const chosenPort = (host: string, port: number) =>
  holdPort(host, port).pipe(
    Effect.map((held) => ({ ...held, keep: Effect.void })),
    Effect.mapError(
      ({ message }) => new RuntimeError({ message: `Can't use port ${port}: ${message}` }),
    ),
  );

/**
 * Drops the sign-in link T3 prints, a second one beside the launcher's. Its
 * address is wrong behind the gateway and in a container.
 */
const isPairingOutput = (line: string, t3Port: number) =>
  /^(?:T3 Code server is ready\.$|Connection string: |Token: |Pairing URL: |App link: )/.test(
    line,
  ) ||
  line.includes(`${LOOPBACK}:${t3Port}`) ||
  /^[\s█▀▄]*$/u.test(line);

const ended = (status: ExitStatus) =>
  status._tag === "Exited" ? `exited with ${status.code}` : `was stopped by ${status.signal}`;

const listening = (host: string, port: number) =>
  Effect.callback<void, Error>((resume) => {
    const socket = net.connect(port, host, () => {
      socket.destroy();
      resume(Effect.void);
    });
    socket.on("error", (error) => resume(Effect.fail(error)));
  });

/**
 * Waits for T3 to answer. It listens at once, but updates its database before
 * it serves, which can take many minutes after an upgrade.
 */
const untilServing = Effect.fn(function* (host: string, port: number) {
  const http = yield* HttpClient.HttpClient;
  yield* listening(host, port).pipe(
    Effect.retry(Schedule.spaced("200 millis")),
    Effect.timeoutOrElse({
      duration: "60 seconds",
      orElse: () => new RuntimeError({ message: "T3 Code did not start within 60 seconds" }),
    }),
  );
  const answers = http
    .pipe(HttpClient.filterStatusOk)
    .get(`${urlOf(host, port)}/api/auth/session`)
    .pipe(Effect.retry(Schedule.spaced("200 millis")));
  const notice = Console.log(
    "Still waiting for T3 Code. After an upgrade it first updates its database, which can take a while.",
  ).pipe(Effect.delay("10 seconds"), Effect.andThen(Effect.never));
  yield* Effect.raceFirst(answers, notice);
});

/**
 * How agents reach the program's tools. T3 fills in the references from its own
 * environment, so its settings hold no secret and stay the same from run to run.
 * Without this launcher they are unset, and T3 leaves the server out.
 */
const TOOLS_TRANSPORT = {
  type: "stdio",
  command: `\${${TOOLS_NODE_ENV}}`,
  args: [`\${${TOOLS_RELAY_ENV}}`],
  // By name, because many agents don't pass their environment on.
  env: [TOOLS_URL_ENV, TOOLS_TOKEN_ENV].map((name) => ({
    name,
    value: `\${${name}}`,
    sensitive: false,
  })),
} satisfies McpServer["transport"];

/** Not by its name, which a person can take for a server of their own. */
const isOurs = ({ transport }: McpServer) =>
  transport.command === TOOLS_TRANSPORT.command && transport.args?.[0] === TOOLS_TRANSPORT.args[0];

/** The product's name as T3 allows it for a server, and as agents see it before each tool's. */
const serverName = (product: string | undefined) => {
  const name = (product ?? "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z]+|-+$/g, "");
  // T3 has servers of its own with these names.
  return name === "" || /^t3-code(?:-direct)?$/.test(name) ? "app" : name;
};

/** What to change in T3's servers so that exactly one of ours is there, or none. */
const toolsPatch = Effect.fnUntraced(function* (
  servers: Readonly<Record<string, McpServer>>,
  product: string | undefined,
  offered: boolean,
  removed: boolean,
) {
  const ours = Object.keys(servers).filter((name) => isOurs(servers[name]!));
  const wanted = serverName(product);
  const name = [wanted, `${wanted}-app`].find(
    (name) => !Object.hasOwn(servers, name) || ours.includes(name),
  );
  if (offered && !name) {
    return yield* new RuntimeError({ message: `T3 Code has other servers named ${wanted}` });
  }
  const patch: Record<string, McpServer | null> = {};
  for (const old of ours) if (!offered || old !== name) patch[old] = null;
  if (offered && name) {
    // A person may have turned it off, perhaps under an earlier name. T3's page can only
    // remove it, so then it comes back turned off, where the same page can turn it on.
    const current = servers[ours.includes(name) ? name : (ours[0] ?? name)];
    const next = { enabled: current?.enabled ?? !removed, transport: TOOLS_TRANSPORT };
    if (!ours.includes(name) || !Equal.equals(current, next)) patch[name] = next;
  }
  return patch;
});

const serve = Effect.fn(function* (app: string, releases: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner;
  const { version, brand, program, programEnv } = JSON.parse(
    yield* fs.readFileString(path.join(app, APP_FILE)),
  ) as AppFile;
  const home = path.resolve(yield* Config.String("T3CODE_HOME"));
  const host = yield* Config.String("HOST").pipe(Config.withDefault(LOOPBACK));
  const state = path.join(home, "alchemy");
  yield* fs.makeDirectory(state, { recursive: true });

  const runtime = yield* prepare(app, releases);
  const t3 = path.join(runtime, process.platform === "win32" ? "t3.exe" : "t3");
  const publicPort = yield* Effect.flatMap(
    Config.option(Config.Port("PORT")),
    Option.match({
      onNone: () => stablePort(home, "public", host),
      onSome: (port) => chosenPort(host, port),
    }),
  );
  const port = publicPort.port;
  // Without a program there is nothing to route, so T3 listens for itself.
  const t3Host = program ? LOOPBACK : host;
  const innerPort = program ? yield* stablePort(home, "t3", LOOPBACK) : publicPort;
  const t3Port = innerPort.port;
  const url = yield* Config.String(URL_ENV).pipe(
    Config.withDefault(`http://localhost:${port}`),
    Config.map((value) => value.replace(/\/+$/, "")),
  );

  const inherited = yield* Effect.sync(() => Object.entries(process.env));
  const env: Env = Object.fromEntries(
    inherited.filter(([name]) => !name.startsWith(AGENT_ENV_PREFIX)),
  );
  const agentEnv: Env = Object.fromEntries(
    inherited.flatMap(([name, value]) =>
      name.startsWith(AGENT_ENV_PREFIX) ? [[name.slice(AGENT_ENV_PREFIX.length), value]] : [],
    ),
  );
  // An agent that runs `alchemy` itself must not inherit the program's phase and stage.
  const hidden = new Set([
    ...programEnv,
    "ALCHEMY_PHASE",
    "ALCHEMY_STACK_NAME",
    "ALCHEMY_STAGE",
    "HOST",
    "PORT",
    LIFELINE_ENV,
    RELEASES_ENV,
    URL_ENV,
    // A chat this launcher was started from. Not every agent gets one of its own.
    "T3CODE_THREAD_ID",
  ]);
  const toolsPort = yield* holdPort(LOOPBACK, 0);
  if (!program) yield* toolsPort.release;
  // Not the gateway's token, because agents and what they run can read this one.
  const toolsEnv = {
    [TOOLS_URL_ENV]: urlOf(LOOPBACK, toolsPort.port),
    [TOOLS_TOKEN_ENV]: crypto.randomBytes(32).toString("base64url"),
  };
  const t3Env = {
    ...Object.fromEntries(Object.entries(env).filter(([name]) => !hidden.has(name))),
    ...agentEnv,
    T3CODE_HOME: home,
    // Fixed before T3 starts, though the program may offer tools only later.
    ...(program && {
      ...toolsEnv,
      [TOOLS_NODE_ENV]: process.execPath,
      [TOOLS_RELAY_ENV]: path.join(app, RELAY),
    }),
  };
  const runT3 = Effect.fn(function* (args: ReadonlyArray<string>) {
    const command = yield* spawner.spawn(
      ChildProcess.make(t3, args, { env: t3Env, extendEnv: false, stdin: "ignore" }),
    );
    const [output, errors, status] = yield* Effect.all(
      [
        command.stdout.pipe(Stream.decodeText, Stream.mkString),
        command.stderr.pipe(Stream.decodeText, Stream.mkString),
        command.exitStatus,
      ],
      { concurrency: "unbounded" },
    );
    if (status._tag === "Exited" && status.code === 0) return output;
    return yield* new RuntimeError({
      message: `t3 ${args.slice(0, 3).join(" ")} ${ended(status)}: ${errors.trim()}`,
    });
  }, Effect.scoped);
  const issueToken = (ttl: string, scopes: ReadonlyArray<string>) =>
    runT3([
      "auth",
      "session",
      "issue",
      "--token-only",
      "--ttl",
      ttl,
      "--label",
      "alchemy",
      ...scopes.flatMap((scope) => ["--scope", scope]),
    ]).pipe(Effect.map((token) => token.trim()));

  yield* innerPort.release;
  const server = yield* spawner.spawn(
    ChildProcess.make(t3, ["serve", "--host", t3Host, "--port", String(t3Port)], {
      env: t3Env,
      extendEnv: false,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
      forceKillAfter: "10 seconds",
    }),
  );
  yield* server.stdout.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.filter((line) => !isPairingOutput(line, t3Port)),
    Stream.runForEach((line) => Console.log(line)),
    Effect.forkScoped,
  );
  const stopped = server.exitStatus.pipe(
    Effect.flatMap((status) => new RuntimeError({ message: `T3 Code ${ended(status)}` })),
  );
  const t3Address = t3Host === "0.0.0.0" || t3Host === "::" ? LOOPBACK : t3Host;
  yield* untilServing(t3Address, t3Port).pipe(Effect.raceFirst(stopped));
  yield* publicPort.keep;
  yield* innerPort.keep;
  // Not before, because a second launch on the same home would change the first one's.
  yield* publishTheme(home, brand?.theme);

  const toolsEntry = path.join(state, "tools");
  let toolsOffered: boolean | undefined;
  /**
   * Adds the program's tools to T3's settings, or removes them. A failure costs
   * the agents their tools, but never the app.
   */
  const syncTools = Effect.fnUntraced(
    function* (offered: boolean) {
      if (offered === toolsOffered) return;
      // The file tells whether there can be an entry, and once it says "added", that there
      // was one. Without the file, T3 is left alone.
      const marker = yield* fs
        .readFileString(toolsEntry)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (offered || marker !== undefined) {
        // Stopping halfway mustn't look as if a person had removed the entry.
        toolsOffered = undefined;
        if (!offered || marker === undefined) yield* fs.writeFileString(toolsEntry, "");
        // It can change what T3 runs, so it is short and the program never sees it.
        const token = yield* issueToken("5m", ["orchestration:read", "providers:manage"]);
        const { call } = yield* connect(urlOf(t3Address, t3Port), Effect.succeed(token));
        const { mcpServers } = yield* call((client) => client["server.getSettings"]({}));
        const removed = marker === "added" && !Object.values(mcpServers).some(isOurs);
        const patch = yield* toolsPatch(mcpServers, brand?.name, offered, removed);
        if (Object.keys(patch).length > 0) {
          yield* call((client) =>
            client["server.updateSettings"]({ patch: { mcpServers: patch } }),
          );
        }
        if (offered) yield* fs.writeFileString(toolsEntry, "added");
        else yield* fs.remove(toolsEntry);
      }
      toolsOffered = offered;
    },
    Effect.catchCause((cause) =>
      Effect.logError("Could not update the program's tools in T3 Code", Cause.squash(cause)),
    ),
  );

  const reload = yield* Queue.sliding<void>(1);
  if (program) {
    const data = path.join(home, "app");
    yield* fs.makeDirectory(data, { recursive: true });
    const tokenFile = path.join(state, "token");
    const issue = Effect.gen(function* () {
      const token = yield* issueToken("24h", ["orchestration:read", "orchestration:operate"]);
      // Renamed into place, so the program never reads half a token.
      yield* fs.writeFileString(`${tokenFile}.next`, token, { mode: 0o600 });
      yield* fs.rename(`${tokenFile}.next`, tokenFile);
    });
    yield* issue;
    let issued = yield* Clock.currentTimeMillis;
    // Looks at the clock every minute, because one long timer stands still
    // while a laptop sleeps.
    yield* Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (now - issued < TOKEN_RENEWAL_MS) return;
      yield* issue;
      issued = now;
    }).pipe(
      Effect.catch(({ message }) => Effect.logError(`Could not renew the token: ${message}`)),
      Effect.repeat(Schedule.spaced("1 minute")),
      Effect.forkScoped,
    );

    const programPort = yield* holdPort(LOOPBACK, 0);
    // The gateway takes a port that answers for a program that runs.
    yield* programPort.release;
    const token = crypto.randomBytes(32).toString("base64url");
    const entry = path.join(app, PROGRAM_DIR, PROGRAM_ENTRY);
    const toolsFile = path.join(state, "program-tools");
    const synced = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      // Under `alchemy dev` it is missing until it builds without an error.
      if (!(yield* fs.exists(entry))) {
        yield* Deferred.succeed(synced, undefined);
        yield* Queue.take(reload);
      }
      yield* fs.remove(toolsFile, { force: true });
      yield* toolsPort.release;
      const child = yield* spawner.spawn(
        ChildProcess.make(process.execPath, [entry], {
          env: {
            ...env,
            PORT: String(programPort.port),
            [ORIGIN_ENV]: `http://${LOOPBACK}:${t3Port}`,
            [TOKEN_FILE_ENV]: tokenFile,
            [DATA_ENV]: data,
            [GATEWAY_TOKEN_ENV]: token,
            [TOOLS_FILE_ENV]: toolsFile,
            ...toolsEnv,
          },
          extendEnv: false,
          stdin: "ignore",
          stdout: "inherit",
          stderr: "inherit",
          forceKillAfter: "5 seconds",
        }),
      );
      const crashed = Effect.flatMap(child.exitStatus, (status) =>
        status._tag === "Exited" && status.code === 0
          ? // One without a `fetch` can finish. Again would do its work twice.
            Effect.andThen(Console.log("The server program has finished."), Effect.never)
          : new RuntimeError({ message: `It ${ended(status)}` }),
      );
      // The program writes the file once it has started. One that crashes before
      // that has said nothing, so T3's settings stay as they are.
      const started = fs.readFileString(toolsFile).pipe(
        Effect.retry(Schedule.spaced("100 millis")),
        Effect.flatMap((offered) => syncTools(offered === "true")),
        Effect.andThen(Deferred.succeed(synced, undefined)),
        Effect.andThen(Effect.never),
      );
      yield* Effect.raceAllFirst([crashed, started, Queue.take(reload)]);
    }).pipe(
      Effect.scoped,
      Effect.catch(({ message }) =>
        Effect.andThen(
          Effect.logError(`The server program stopped, so it starts again. ${message}`),
          Effect.sleep("1 second"),
        ),
      ),
      Effect.ensuring(Deferred.succeed(synced, undefined)),
      Effect.forever,
      Effect.forkScoped,
    );

    // An agent gets its tools when its session starts, so the first one waits for them.
    yield* Deferred.await(synced).pipe(Effect.timeoutOption("10 seconds"));
    yield* publicPort.release;
    yield* serveGateway({
      name: brand?.name,
      host,
      port,
      t3Port,
      programPort: programPort.port,
      token,
    });
  } else {
    yield* syncTools(false);
  }

  const pairing = yield* runT3([
    "auth",
    "pairing",
    "create",
    "--ttl",
    "1h",
    "--label",
    "alchemy",
    "--json",
    "--base-url",
    url,
    ...PERMISSIONS.flatMap((scope) => ["--scope", scope]),
  ]);
  const { pairUrl } = JSON.parse(pairing) as { readonly pairUrl: string };
  yield* Console.log(`Projects, chats and sign-ins are in ${home}`);
  yield* Console.log(`Sign in within an hour: ${pairUrl}`);
  // Only for development, where the client is on the machine of whoever changes it.
  const attached = yield* Config.Boolean(LIFELINE_ENV).pipe(Config.withDefault(false));
  if (attached && brand) {
    const directory = path.join(runtime, "client");
    const frontend = yield* stablePort(home, "frontend", host);
    yield* frontend.release;
    const { fingerprint } = yield* serveFrontend({
      host,
      port: frontend.port,
      directory,
      keyFile: path.join(state, "frontend-key.pem"),
    });
    yield* frontend.keep;
    yield* Console.log(
      `For View > Use Custom Frontend in T3 Code's desktop app: ${urlOf(host, frontend.port)} (fingerprint ${fingerprint}) or ${directory}`,
    );
  }
  yield* Console.log(`${READY}${JSON.stringify({ url, version } satisfies Ready)}`);
  const detached = (yield* Stdio.Stdio).stdin.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.filter((line) => line === RELOAD),
    Stream.runForEach(() => Queue.offer(reload, undefined)),
  );
  yield* Effect.raceFirst(stopped, attached ? detached : Effect.never);
}, Effect.scoped);

const main = Effect.gen(function* () {
  const path = yield* Path.Path;
  const app = path.dirname(yield* path.fromFileUrl(new URL(import.meta.url)));
  const releases = yield* Config.String(RELEASES_ENV).pipe(
    Config.withDefault(path.join(app, "releases")),
  );
  const [command] = yield* (yield* Stdio.Stdio).args;
  if (command === "prepare") return yield* prepare(app, releases);
  if (command === "serve") return yield* serve(app, releases);
  return yield* new RuntimeError({ message: "Usage: node launch.mjs prepare|serve" });
});

main.pipe(
  Effect.tapCause((cause) => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.void;
    const error = Cause.squash(cause);
    return Console.error(Cause.hasFails(cause) ? (error as Error).message : error);
  }),
  Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer)),
  NodeRuntime.runMain({ disableErrorReporting: true }),
);
