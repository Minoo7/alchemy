import * as http from "node:http";
import * as net from "node:net";
import { fileURLToPath } from "node:url";
import * as T3Code from "@alchemy.run/t3code";
import { ClientLive } from "@alchemy.run/t3code/Client";
import { describe, expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Alchemy from "alchemy";
import { rootDir } from "alchemy/Auth/Paths";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import { Rpc, RpcGroup, RpcSerialization, RpcServer } from "effect/rpc";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import Once, { ONCE } from "./fixtures/Once.ts";
import Probe, { configured, HOME, RELEASE, withSecret } from "./fixtures/Probe.ts";
import { echoSettings } from "./fixtures/settings.ts";
import { cuttable } from "./harness.ts";

const providers = T3Code.providers();
const { test, beforeAll, afterAll, deploy, destroy } = Test.make({ providers, dev: true });

const icon = fileURLToPath(
  new URL("../../../../examples/t3code-product/icon.png", import.meta.url),
);

const Stack = Alchemy.Stack(
  "T3CodeProbe",
  { providers, state: Alchemy.localState() },
  Effect.gen(function* () {
    const { url, version, environment } = yield* Probe;
    return { url: url.as<string>(), version, environment };
  }),
);

const clear = Effect.flatMap(FileSystem.FileSystem, (fs) =>
  fs.remove(HOME, { recursive: true, force: true }),
);

/** Gives an app that hasn't started yet the test agent, and more settings if any. */
const seed = Effect.fn(function* (home: string, settings: object = {}) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(`${home}/userdata`, { recursive: true });
  yield* fs.makeDirectory(`${home}/project`, { recursive: true });
  const agent = fileURLToPath(new URL("./fixtures/agent.mjs", import.meta.url));
  yield* fs.writeFileString(
    `${home}/userdata/settings.json`,
    JSON.stringify({ ...echoSettings(agent), ...settings }),
  );
});

const stack = beforeAll(
  Effect.all([clear, seed(HOME)]).pipe(Effect.andThen(deploy(Stack)), withSecret),
  { timeout: 300_000 },
);
afterAll.skipIf(!!process.env.NO_DESTROY)(Effect.andThen(destroy(Stack), clear));

/** Runs the T3 Code command of the release the app runs, on the app's data. */
const t3 = Effect.fn(function* (...args: ReadonlyArray<string>) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner;
  const { version } = yield* stack;
  const release = `${version}-${process.platform}-${process.arch}`;
  const output = yield* spawner.string(
    ChildProcess.make(path.join(rootDir(), "t3code", "releases", release, "t3"), args, {
      env: { T3CODE_HOME: path.resolve(HOME) },
      extendEnv: true,
    }),
  );
  return output.trim();
});

beforeAll(
  Effect.flatMap(Path.Path, (path) =>
    t3("project", "add", path.resolve(HOME, "project"), "--title", "Probe"),
  ),
  { timeout: 60_000 },
);

const send = (request: HttpClientRequest.HttpClientRequest) =>
  Effect.gen(function* () {
    const { url } = yield* stack;
    const http = yield* HttpClient.HttpClient;
    return yield* http.execute(HttpClientRequest.prependUrl(request, url));
  });

const seen = HttpClientRequest.get("/_x/api/seen?by=me");

/** Asks the program, as a browser that has signed in. */
const signIn = Effect.map(t3("auth", "session", "issue", "--token-only", "--ttl", "5m"), (token) =>
  Effect.fn(function* (method: "GET" | "POST", path: string, body = "") {
    const response = yield* send(
      HttpClientRequest.make(method)(`/_x/api${path}`).pipe(
        HttpClientRequest.bearerToken(token),
        method === "POST" ? HttpClientRequest.bodyText(body) : (request) => request,
      ),
    );
    const text = yield* response.text;
    expect({ path, status: response.status, text }).toMatchObject({
      status: expect.toSatisfy((status: number) => status < 300),
    });
    return text;
  }),
);
type Browser = Effect.Success<typeof signIn>;

interface Answer {
  readonly thread: T3Code.ServerThread;
  readonly messages: ReadonlyArray<T3Code.ServerMessage>;
}

const start = (browser: Browser, text: string) =>
  Effect.map(
    browser("POST", "/chats", text),
    (body) => (JSON.parse(body) as { readonly threadId: string }).threadId,
  );

/** Waits for a chat's agent, as the program does. */
const answer = (browser: Browser, threadId: string) =>
  Effect.map(browser("GET", `/chats/${threadId}/answer`), (body) => {
    const { thread, messages } = JSON.parse(body) as Answer;
    return { thread, messages, text: messages.at(-1)!.text };
  });

const changesOf = (browser: Browser) =>
  Effect.map(
    browser("GET", "/changes"),
    (body) => JSON.parse(body) as ReadonlyArray<T3Code.ThreadChange>,
  );

const finishes = (changes: ReadonlyArray<T3Code.ThreadChange>, threadId: string) =>
  changes.filter(
    ({ thread, previous }) =>
      thread.id === threadId &&
      thread.finishedAt !== null &&
      thread.finishedAt !== previous?.finishedAt,
  );

const eventually = <E, R>(what: string, check: Effect.Effect<boolean, E, R>) =>
  check.pipe(
    Effect.repeat({ schedule: Schedule.spaced("200 millis"), until: (done) => done, times: 150 }),
    Effect.tap((done) => Effect.sync(() => expect({ [what]: done }).toEqual({ [what]: true }))),
  );

/** Kills the program and waits for the next one. */
const restartProgram = Effect.fn(function* (browser: Browser) {
  const before = yield* browser("GET", "/pid");
  yield* Effect.sync(() => process.kill(Number(before), "SIGKILL"));
  // The gateway holds a request while the program is down.
  yield* Effect.sleep("200 millis");
  expect(yield* browser("GET", "/pid")).not.toBe(before);
});

interface McpServer {
  readonly enabled: boolean;
  readonly transport: { readonly command: string };
}

/** The MCP servers in T3 Code's settings, as a person finds them. */
const mcpServers = Effect.fn(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(`${home}/userdata/settings.json`);
  const settings = JSON.parse(text) as { readonly mcpServers?: Record<string, McpServer> };
  return { text, settings, servers: settings.mcpServers ?? {} };
});

/** {@link T3Code.Client} as a program has it, for a T3 Code at another address. */
const clientAt = Effect.fn(function* (origin: string, token: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* fs.makeTempFileScoped();
  yield* fs.writeFileString(file, token);
  return yield* T3Code.Client.pipe(
    Effect.provide(ClientLive),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({ T3CODE_APP_ORIGIN: origin, T3CODE_APP_TOKEN_FILE: file }),
    ),
  );
});

interface Seen {
  readonly url: string;
  readonly credentials: ReadonlyArray<string | null>;
  readonly secret: string;
  readonly both: string;
  readonly found: string;
  readonly session: T3Code.Session;
  readonly visits: number;
}

/** Sends `bytes` on a connection of their own and returns what comes back. */
const raw = Effect.fn(function* (bytes: string) {
  const { url } = yield* stack;
  return yield* Effect.callback<string, Error>((resume) => {
    let answer = "";
    const socket = net.connect(Number(new URL(url).port), "127.0.0.1", () => socket.write(bytes));
    socket.on("data", (chunk) => (answer += chunk));
    socket.on("error", (error) => resume(Effect.fail(error)));
    socket.on("close", () => resume(Effect.succeed(answer)));
    return Effect.sync(() => socket.destroy());
  });
});

// One after another, because they share an app and some restart its program.
describe.sequential("T3Code.App with a program", { tags: ["local", "provider:t3code"] }, () => {
  test(
    "a request's body never becomes another request",
    Effect.gen(function* () {
      // T3 answers a path it doesn't know with its page, and this one with JSON.
      const hidden = "GET /api/auth/session HTTP/1.1\r\nHost: localhost\r\nX-Rest: ";
      for (const method of ["GET", "DELETE"]) {
        yield* raw(
          `${method} /a.html HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n` +
            `Transfer-Encoding: chunked\r\n\r\n${hidden.length.toString(16)}\r\n${hidden}\r\n0\r\n\r\n`,
        );
        const pages = yield* Effect.forEach(Array.from({ length: 5 }), () =>
          Effect.flatMap(send(HttpClientRequest.get("/")), (response) => response.text),
        );
        for (const page of pages) expect(page).toContain("<title>Probe</title>");
      }
    }),
    { timeout: 60_000 },
  );

  test(
    "answers a health check without a Host, as T3 Code does",
    Effect.gen(function* () {
      expect(yield* raw("GET / HTTP/1.0\r\n\r\n")).toContain("200 OK");
    }),
    { timeout: 30_000 },
  );

  test(
    "only a signed-in browser reaches the program",
    Effect.gen(function* () {
      const forged = HttpClientRequest.setHeaders(seen, {
        "x-t3code-session": JSON.stringify({ id: "me", permissions: ["orchestration:operate"] }),
        "x-t3code-gateway": "guess",
      });
      expect((yield* send(seen)).status).toBe(401);
      expect((yield* send(forged)).status).toBe(401);

      const token = yield* t3("auth", "session", "issue", "--token-only", "--ttl", "5m");
      const crossSite = seen.pipe(
        HttpClientRequest.bearerToken(token),
        HttpClientRequest.setHeader("sec-fetch-site", "cross-site"),
      );
      expect((yield* send(crossSite)).status).toBe(401);
      expect((yield* send(HttpClientRequest.bearerToken(seen, token))).status).toBe(200);
    }),
    { timeout: 60_000 },
  );

  test(
    "T3 Code's desktop app reaches the program with credentials of its own, and no other site does",
    Effect.gen(function* () {
      const identity = yield* send(HttpClientRequest.get("/_x/app"));
      expect(yield* identity.json).toEqual({ name: "Probe" });

      const token = yield* t3("auth", "session", "issue", "--token-only", "--ttl", "5m");
      // What the desktop app sends, which has neither an `Origin` nor `Sec-Fetch-Site`.
      const real = yield* send(HttpClientRequest.bearerToken(seen, token));
      expect(real.status).toBe(200);
      expect(real.headers["access-control-allow-origin"]).toBe("*");

      // By the origin that T3 Code's own server expects of it.
      const from = (origin: string, headers: Record<string, string>) =>
        send(
          seen.pipe(
            HttpClientRequest.setHeaders({ origin, "sec-fetch-site": "cross-site", ...headers }),
          ),
        );
      const authorization = `Bearer ${token}`;
      const desktop = yield* from("t3code://app", { authorization });
      expect(desktop.status).toBe(200);
      expect(desktop.headers["access-control-allow-origin"]).toBe("t3code://app");
      // A browser adds this one by itself, so it must not count.
      expect((yield* from("t3code://app", { cookie: `t3_session=${token}` })).status).toBe(401);
      const other = yield* from("https://example.com", { authorization });
      expect(other.status).toBe(401);
      expect(other.headers["access-control-allow-origin"]).toBeUndefined();

      const preflight = (origin?: string) =>
        send(
          HttpClientRequest.options(seen.url).pipe(
            HttpClientRequest.setHeaders({
              ...(origin && { origin }),
              "access-control-request-method": "PATCH",
              "access-control-request-headers": "authorization,content-type",
            }),
          ),
        );
      for (const origin of [undefined, "t3code://app"]) {
        const allowed = yield* preflight(origin);
        expect(allowed.status).toBe(204);
        expect(allowed.headers["access-control-allow-origin"]).toBe(origin ?? "*");
        expect(allowed.headers["access-control-allow-headers"]).toBe("authorization,content-type");
      }
      expect((yield* preflight("https://example.com")).status).toBe(401);
    }),
    { timeout: 60_000 },
  );

  test(
    "the program sees who asks and none of their credentials",
    Effect.gen(function* () {
      const token = yield* t3(
        ...["auth", "session", "issue", "--token-only", "--ttl", "5m"],
        ...["--scope", "orchestration:read"],
      );
      const response = yield* send(
        seen.pipe(
          HttpClientRequest.bearerToken(token),
          HttpClientRequest.setHeaders({
            cookie: "theme=dark; t3_session_1_abc=secret",
            "x-t3code-session": JSON.stringify({ id: "forged", permissions: [] }),
          }),
        ),
      );
      const { url, credentials, secret, both, found, session, visits } =
        (yield* response.json) as unknown as Seen;
      expect(url).toBe("/seen?by=me");
      expect(session.permissions).toEqual(["orchestration:read"]);
      expect(session.id).toMatch(/./);
      expect(session.id).not.toBe("forged");
      expect(credentials).toEqual([null, "theme=dark"]);
      expect(secret).toBe("for the program");
      expect(both).toBe("for the program");
      expect(found).toBe("found by the deploy");
      // What the deploy saves about it keeps the secret apart.
      const { environment } = yield* stack;
      expect(Redacted.isRedacted(environment.PROBE_FOUND)).toBe(true);
      expect(visits).toBeGreaterThan(0);
    }),
    { timeout: 60_000 },
  );

  test(
    "nothing but the app reaches the program's own port",
    Effect.gen(function* () {
      const token = yield* t3("auth", "session", "issue", "--token-only", "--ttl", "5m");
      const port = yield* send(
        HttpClientRequest.bearerToken(HttpClientRequest.get("/_x/api/port"), token),
      ).pipe(Effect.flatMap((response) => response.text));
      const http = yield* HttpClient.HttpClient;
      const direct = yield* http.get(`http://127.0.0.1:${port}/seen`, {
        headers: {
          "x-t3code-session": JSON.stringify({ id: "me", permissions: ["orchestration:operate"] }),
          "x-t3code-gateway": "guess",
        },
      });
      expect(direct.status).toBe(403);
    }),
    { timeout: 60_000 },
  );

  test(
    "the program starts an agent, which doesn't get the program's variables",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const project = path.resolve(HOME, "project");
      const token = yield* t3("auth", "session", "issue", "--token-only", "--ttl", "5m");
      const asked = yield* send(
        HttpClientRequest.post("/_x/api/chats").pipe(
          HttpClientRequest.bearerToken(token),
          HttpClientRequest.bodyText(`[save-env ${project}/env.json]`),
        ),
      );
      const { threadId } = (yield* asked.json) as unknown as { readonly threadId: string };

      const env = JSON.parse(
        yield* fs
          .readFileString(`${project}/env.json`)
          .pipe(Effect.retry({ schedule: Schedule.spaced("500 millis"), times: 100 })),
      ) as Record<string, string>;
      expect(env.PROBE_SHARED).toBe("for the agents");
      expect(env.PROBE_BOTH).toBe("for the agents");
      expect(env.PROBE_SECRET).toBeUndefined();
      expect(env.PROBE_FOUND).toBeUndefined();
      expect(
        Object.keys(env)
          .filter((name) => /^(ALCHEMY_(LOG|PHASE|RPC|STA|TRACE)|T3CODE_APP_)/.test(name))
          .sort(),
      ).toEqual([
        "T3CODE_APP_TOOLS_NODE",
        "T3CODE_APP_TOOLS_RELAY",
        "T3CODE_APP_TOOLS_TOKEN",
        "T3CODE_APP_TOOLS_URL",
      ]);

      const until = (status: T3Code.ServerThread["status"]) =>
        send(HttpClientRequest.bearerToken(HttpClientRequest.get("/_x/api/chats"), token)).pipe(
          Effect.flatMap((response) => response.json),
          Effect.map((chats) => chats as unknown as ReadonlyArray<T3Code.ServerThread>),
          Effect.repeat({
            schedule: Schedule.spaced("250 millis"),
            until: (chats) => chats.some((chat) => chat.status === status),
            times: 120,
          }),
        );
      const chats = yield* until("idle");
      expect(chats.map(({ id, title, status }) => ({ id, title, status }))).toEqual([
        { id: threadId, title: "Started by the program", status: "idle" },
      ]);

      // To a chat that is idle, to one that is busy, and to one that will ask.
      const say = (text: string) =>
        send(
          HttpClientRequest.post(`/_x/api/chats/${threadId}`).pipe(
            HttpClientRequest.bearerToken(token),
            HttpClientRequest.bodyText(text),
          ),
        ).pipe(Effect.map(({ status }) => expect(status).toBe(204)));
      yield* say(`[slow 3] [save-env ${project}/idle.json]`);
      yield* until("working");
      yield* say(`[ask] [save-env ${project}/busy.json]`);
      expect(yield* fs.exists(`${project}/busy.json`)).toBe(false);
      yield* until("needs-input");
      expect(yield* fs.exists(`${project}/idle.json`)).toBe(true);
      expect(yield* fs.exists(`${project}/busy.json`)).toBe(true);
    }),
    { timeout: 120_000 },
  );

  test(
    "the program reads an agent's answer, and sees each chat finish once",
    Effect.gen(function* () {
      const browser = yield* signIn;
      const chats = yield* Effect.forEach(
        Array.from({ length: 10 }, (_, index) => `Question ${index}`),
        Effect.fn(function* (question) {
          const threadId = yield* start(browser, question);
          const { thread, messages } = yield* answer(browser, threadId);
          expect(thread).toMatchObject({ id: threadId, status: "idle", error: null });
          expect(messages.map(({ role, text, streaming }) => ({ role, text, streaming }))).toEqual([
            { role: "user", text: question, streaming: false },
            { role: "assistant", text: `Echo: ${question}`, streaming: false },
          ]);
          return thread;
        }),
        { concurrency: 5 },
      );
      // Long enough for a second report of the same finish.
      yield* Effect.sleep("1 second");
      const changes = yield* changesOf(browser);
      for (const { id, finishedAt } of chats) {
        expect(finishes(changes, id).map(({ thread }) => thread.finishedAt)).toEqual([finishedAt]);
      }
    }),
    { timeout: 60_000 },
  );

  test(
    "the program stops an agent",
    Effect.gen(function* () {
      const browser = yield* signIn;
      const threadId = yield* start(browser, "[slow 40] one two three four five six");
      yield* eventually(
        "it has begun to answer",
        Effect.map(changesOf(browser), (changes) =>
          changes.some(({ thread }) => thread.id === threadId && thread.status === "working"),
        ),
      );
      yield* browser("POST", `/chats/${threadId}/stop`);
      const { thread, text } = yield* answer(browser, threadId).pipe(Effect.timeout("15 seconds"));
      expect(thread.status).toBe("idle");
      expect(thread.finishedAt).not.toBeNull();
      expect(text).not.toContain("six");
    }),
    { timeout: 60_000 },
  );

  test(
    "a lost connection repeats no chat and misses no finish",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const browser = yield* signIn;
      const port = yield* fs.readFileString(`${HOME}/alchemy/t3-port`);
      const link = yield* cuttable(`http://127.0.0.1:${port}`);
      const client = yield* clientAt(
        link.url,
        yield* t3("auth", "session", "issue", "--token-only", "--ttl", "5m"),
      );
      const changes: Array<T3Code.ThreadChange> = [];
      yield* client.threadChanges.pipe(
        Stream.runForEach((change) => Effect.sync(() => changes.push(change))),
        Effect.forkScoped,
      );
      const threadId = yield* start(browser, "[slow 3] Cut off");
      const waiting = yield* Effect.forkScoped(client.waitForThread(threadId));
      yield* eventually(
        "it works",
        Effect.sync(() =>
          changes.some(({ thread }) => thread.id === threadId && thread.status === "working"),
        ),
      );
      link.cut();
      const { thread } = yield* answer(browser, threadId);
      expect(finishes(changes, threadId)).toEqual([]);
      link.restore();
      const { id, status, finishedAt } = thread;
      expect(yield* Fiber.join(waiting)).toMatchObject({ id, status, finishedAt });
      yield* eventually(
        "it has finished",
        Effect.sync(() => finishes(changes, threadId).length > 0),
      );
      expect(finishes(changes, threadId)).toHaveLength(1);
      const announced = changes.filter(({ previous }) => !previous).map(({ thread }) => thread.id);
      expect(announced).toEqual([...new Set(announced)]);
    }).pipe(Effect.scoped),
    { timeout: 60_000 },
  );

  test(
    "the client reports what T3 Code refuses instead of asking again",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const port = yield* fs.readFileString(`${HOME}/alchemy/t3-port`);
      const client = yield* clientAt(
        `http://127.0.0.1:${port}`,
        yield* t3(
          ...["auth", "session", "issue", "--token-only", "--ttl", "5m"],
          ...["--scope", "diagnostics:read"],
        ),
      );
      const refused = yield* client.threadChanges.pipe(
        Stream.runDrain,
        Effect.flip,
        Effect.timeout("10 seconds"),
      );
      expect(refused).toBeInstanceOf(T3Code.ClientError);
    }).pipe(Effect.scoped),
    { timeout: 60_000 },
  );

  test(
    "an agent uses the program's tools, also after the program has started again",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const browser = yield* signIn;
      const threadId = yield* start(browser, "[tool whoami {}]");
      const said = Effect.map(answer(browser, threadId), ({ text }) => text);
      const say = (text: string) =>
        Effect.andThen(browser("POST", `/chats/${threadId}`, text), said);
      const whoami = (text: string) => JSON.parse(text.replace(/^Tool: /, "")) as object;

      const { thread, text } = yield* answer(browser, threadId);
      const pid = Effect.map(browser("GET", "/pid"), Number);
      const { id, projectId } = thread;
      expect(whoami(text)).toEqual({ threadId: id, projectId, pid: yield* pid });

      yield* restartProgram(browser);
      expect(whoami(yield* say("[tool whoami {}]"))).toEqual({
        threadId: id,
        projectId,
        pid: yield* pid,
      });
      expect(JSON.parse((yield* say("[tools]")).replace(/^Tools: /, ""))).toEqual({
        tools: ["probe/whoami", "probe/note"],
        notices: ["notifications/tools/list_changed"],
        instructions: ["Ask whoami first.\n\nThen leave a note."],
      });
      expect(JSON.parse(yield* say('[mcp resources/read {"uri": "probe://caller"}]'))).toEqual({
        contents: [expect.objectContaining({ uri: "probe://caller", text: id })],
      });
      const greet = '[mcp prompts/get {"name": "greet", "arguments": {"name": "Ada"}}]';
      expect(JSON.parse(yield* say(greet))).toEqual({
        messages: [{ role: "user", content: { type: "text", text: "Greet Ada." } }],
      });

      // The program ends in the middle of a call, which must not run twice.
      const notes = fs.readFileString(`${HOME}/app/notes`).pipe(Effect.orElseSucceed(() => ""));
      yield* browser("POST", `/chats/${threadId}`, `[tool note {"text": "x", "seconds": 60}]`);
      yield* eventually(
        "the call runs",
        Effect.map(notes, (text) => text !== ""),
      );
      yield* restartProgram(browser);
      expect(yield* said).toContain("The call may have run");
      expect(yield* notes).toBe("x\n");
    }),
    { timeout: 60_000 },
  );

  test(
    "the tools' token opens the tools and nothing else, and T3 Code's settings hold no secret",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const http = yield* HttpClient.HttpClient;
      const browser = yield* signIn;
      const file = path.resolve(HOME, "project", "tools-env.json");
      yield* Effect.flatMap(start(browser, `[save-env ${file}]`), (id) => answer(browser, id));
      const env = JSON.parse(yield* fs.readFileString(file)) as Record<string, string>;
      const url = env.T3CODE_APP_TOOLS_URL!;
      const token = env.T3CODE_APP_TOOLS_TOKEN!;

      const initialize = {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
      };
      const ask = (url: string, headers: Record<string, string>) =>
        http.execute(
          HttpClientRequest.post(url).pipe(
            HttpClientRequest.bodyJsonUnsafe(initialize),
            HttpClientRequest.setHeaders({
              accept: "application/json, text/event-stream",
              ...headers,
            }),
          ),
        );
      const gateway = yield* browser("GET", "/gateway-token");
      expect((yield* ask(url, { authorization: `Bearer ${token}` })).status).toBe(200);
      expect((yield* ask(url, {})).status).toBe(403);
      expect(
        (yield* ask(url, { authorization: `Bearer ${gateway}`, "x-t3code-gateway": gateway }))
          .status,
      ).toBe(403);
      const port = yield* browser("GET", "/port");
      const program = yield* ask(`http://127.0.0.1:${port}`, { authorization: `Bearer ${token}` });
      expect(program.status).toBe(403);

      // The product's own `fetch` answers a browser that tries.
      const { url: app } = yield* stack;
      expect((yield* ask(`${app}/_x/api/`, { authorization: `Bearer ${token}` })).status).toBe(401);
      const session = yield* t3("auth", "session", "issue", "--token-only", "--ttl", "5m");
      const seen = yield* ask(`${app}/_x/api/`, { authorization: `Bearer ${session}` });
      expect(yield* seen.json).toMatchObject({ url: "/", credentials: [null, null] });

      const { text, servers } = yield* mcpServers(HOME);
      expect(Object.keys(servers)).toEqual(["probe"]);
      for (const secret of [token, gateway, url]) expect(text).not.toContain(secret);
    }),
    { timeout: 60_000 },
  );

  test(
    "an edit that drops the tools takes them out of T3 Code, and one that adds them back",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const browser = yield* signIn;
      const names = Effect.map(mcpServers(HOME), ({ servers }) => Object.keys(servers));
      const tools = Effect.gen(function* () {
        const threadId = yield* start(browser, "[tools]");
        const { text } = yield* answer(browser, threadId);
        return (JSON.parse(text.replace(/^Tools: /, "")) as { tools: Array<string> }).tools;
      });
      yield* fs.writeFileString(`${HOME}/app/no-tools`, "");
      yield* restartProgram(browser);
      yield* eventually(
        "they are gone",
        Effect.map(names, (names) => names.length === 0),
      );
      expect(yield* tools).toEqual([]);
      yield* fs.remove(`${HOME}/app/no-tools`);
      yield* restartProgram(browser);
      yield* eventually(
        "they are back",
        Effect.map(names, (names) => names.length === 1),
      );
      expect(yield* tools).toEqual(["probe/whoami", "probe/note"]);
    }),
    { timeout: 60_000 },
  );
});

describe("T3Code.App without options", { tags: ["local", "provider:t3code"] }, () => {
  test.provider(
    "keeps its address when a second launch on its data fails",
    (stack) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-home-" });
        const app = (id: string) =>
          T3Code.App(id, {
            home,
            version: RELEASE,
            agentEnv: { T3CODE_TELEMETRY_ENABLED: "false" },
          });
        const first = yield* stack.deploy(app("First"));
        const failure = yield* stack
          .deploy(Effect.andThen(app("First"), app("Second")))
          .pipe(Effect.flip);
        expect(String(failure)).toContain("before it was ready");
        yield* stack.destroy();

        // Browsers know the app by its port, so another one would sign them out.
        const again = yield* stack.deploy(app("First"));
        expect(again.url).toBe(first.url);
        yield* stack.destroy();
      }).pipe(Effect.scoped),
    { timeout: 180_000 },
  );
});

describe("T3Code.App with tools", { tags: ["local", "provider:t3code"] }, () => {
  test.provider(
    "respects what a person has in T3 Code's settings",
    (stack) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-home-" });
        const transport = { type: "stdio", command: "their-own", args: [], env: [] };
        const theirs = {
          probe: { enabled: false, transport },
          other: { enabled: false, transport },
        };
        yield* seed(home, { mcpServers: theirs });
        const deploy = (name: string) =>
          stack.deploy(Probe).pipe(configured({ PROBE_HOME: home, PROBE_NAME: name }));

        // One of theirs has the product's name already.
        yield* deploy("Probe");
        const first = yield* mcpServers(home);
        expect(first.servers).toMatchObject({ ...theirs, "probe-app": { enabled: true } });
        expect(Object.keys(first.servers)).toHaveLength(3);

        // Off stays off, and follows the product to a new name.
        const off = { ...first.servers["probe-app"], enabled: false };
        yield* fs.writeFileString(
          `${home}/userdata/settings.json`,
          JSON.stringify({
            ...first.settings,
            mcpServers: { ...first.servers, "probe-app": off },
          }),
        );
        yield* deploy("Rénamed Probe");
        const renamed = yield* mcpServers(home);
        expect(renamed.servers).toMatchObject({ ...theirs, "renamed-probe": off });
        expect(Object.keys(renamed.servers)).toHaveLength(3);

        // T3 Code's page can only remove it, which mustn't bring it back turned on.
        yield* fs.writeFileString(
          `${home}/userdata/settings.json`,
          JSON.stringify({ ...renamed.settings, mcpServers: theirs }),
        );
        yield* deploy("Probe");
        expect((yield* mcpServers(home)).servers).toMatchObject({
          ...theirs,
          "probe-app": { enabled: false },
        });

        // Without the program, the settings are as they would be without the package.
        yield* stack.deploy(
          T3Code.App("Probe", {
            home,
            version: RELEASE,
            agentEnv: { T3CODE_TELEMETRY_ENABLED: "false" },
          }),
        );
        const { servers } = yield* mcpServers(home);
        expect(servers).toMatchObject(theirs);
        expect(Object.keys(servers)).toHaveLength(2);
        yield* stack.destroy();
      }).pipe(Effect.scoped),
    { timeout: 180_000 },
  );
});

describe("T3Code.App with a program that finishes", { tags: ["local", "provider:t3code"] }, () => {
  test.provider(
    "runs it once",
    (stack) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const clear = fs.remove(ONCE, { recursive: true, force: true });
        yield* clear;
        yield* stack.deploy(Once);
        const runs = fs.readFileString(`${ONCE}/app/runs`);
        yield* runs.pipe(Effect.retry({ schedule: Schedule.spaced("500 millis"), times: 60 }));
        // One that ends is started again after a second, unless it is done.
        yield* Effect.sleep("4 seconds");
        expect(yield* runs).toBe("x");
        yield* stack.destroy();
        yield* clear;
      }),
    { timeout: 120_000 },
  );
});

describe("T3Code.App with a UI", { tags: ["local", "provider:t3code"] }, () => {
  test.provider(
    "starts with a UI that doesn't build, and picks up the fix",
    (stack) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const http = yield* HttpClient.HttpClient;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-ui-" });
        const ui = path.join(directory, "ui.tsx");
        yield* fs.writeFileString(ui, "export default {{;\n");
        const { url } = yield* stack.deploy(
          T3Code.App("Typo", {
            brand: { name: "Typo", icon },
            ui,
            home: path.join(directory, "home"),
            version: RELEASE,
            agentEnv: { T3CODE_TELEMETRY_ENABLED: "false" },
          }),
        );
        yield* fs.writeFileString(ui, 'export default "The typo is gone";\n');
        yield* http.get(`${url}/_x/ui/index.js`).pipe(
          Effect.flatMap((response) => response.text),
          Effect.repeat({
            schedule: Schedule.spaced("500 millis"),
            until: (text) => text.includes("The typo is gone"),
            times: 60,
          }),
          Effect.map((text) => expect(text).toContain("The typo is gone")),
        );
        yield* stack.destroy();
      }).pipe(Effect.scoped),
    { timeout: 180_000 },
  );
});

describe("T3Code.Client", { tags: ["local", "provider:t3code"] }, () => {
  const at = "2026-01-01T00:00:00.000Z";
  const chat = (id: string, fields: object = {}, lineage: object = {}) => ({
    id,
    projectId: "project",
    title: id,
    modelSelection: { instanceId: "echo", model: "echo" },
    status: "running",
    activeRunId: `${id}-run`,
    pendingRuntimeRequest: null,
    lineage: { parentThreadId: null, relationshipToParent: null, ...lineage },
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    deletedAt: null,
    ...fields,
  });

  /** A client of a server that always answers the same. */
  const answering = Effect.fn(function* (body: object) {
    const server = yield* Effect.acquireRelease(
      Effect.callback<http.Server>((resume) => {
        const server = http.createServer((_, response) =>
          response.setHeader("content-type", "application/json").end(JSON.stringify(body)),
        );
        server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
      }),
      (server) => Effect.sync(() => server.close()),
    );
    return yield* clientAt(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}`, "");
  });

  test(
    "what an agent sends in passing isn't among the messages",
    Effect.gen(function* () {
      const item = (type: string, text: string, more: object = {}) => ({
        position: 0,
        item: { id: text, type, messageId: text, text, updatedAt: at, ...more },
      });
      const client = yield* answering({
        projection: {
          visibleTurnItems: [
            item("user_message", "Do it"),
            { position: 1, item: { id: "run", type: "command_execution", input: "ls" } },
            item("assistant_message", "Done", { streaming: false }),
            item("assistant_message", "Still at it", { streaming: false, delivery: "async" }),
          ],
        },
      });
      expect(yield* client.messages("chat")).toEqual([
        { id: "Do it", role: "user", text: "Do it", streaming: false, updatedAt: at },
        { id: "Done", role: "assistant", text: "Done", streaming: false, updatedAt: at },
      ]);
    }).pipe(Effect.scoped),
    { timeout: 30_000 },
  );

  test(
    "what T3 Code finds out about projects later doesn't make the client forget chats",
    Effect.gen(function* () {
      const Shell = RpcGroup.make(
        Rpc.make("orchestration.subscribeShell", {
          payload: {},
          success: Schema.Json,
          stream: true,
        }),
      );
      const idle = chat("a", { activeRunId: null, status: "completed" });
      const thread = { ...idle, title: "renamed" };
      const feed = Stream.make(
        { kind: "snapshot", snapshot: { projects: [], threads: [idle, chat("b")] } },
        {
          kind: "snapshot",
          snapshot: { projects: [], threads: [] },
          resolvedRepositoryIdentityRoots: ["/project"],
        },
        { kind: "thread.updated", location: "active", thread },
      );
      const server = yield* Layer.build(
        HttpRouter.serve(
          Layer.merge(
            HttpRouter.add(
              "POST",
              "/api/auth/websocket-ticket",
              HttpServerResponse.jsonUnsafe({ ticket: "ticket" }),
            ),
            RpcServer.layerHttp({ group: Shell, path: "/ws" }).pipe(
              Layer.provide([
                Shell.toLayer({ "orchestration.subscribeShell": () => feed }),
                RpcSerialization.layerJson,
              ]),
            ),
          ),
        ).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
      );
      const { address } = Context.get(server, HttpServer.HttpServer);
      const { port } = address as { readonly port: number };
      const client = yield* clientAt(`http://127.0.0.1:${port}`, "");
      const changes = yield* client.threadChanges.pipe(Stream.take(3), Stream.runCollect);
      expect(changes.map(({ thread, previous }) => [previous?.title, thread.title])).toEqual([
        [undefined, "a"],
        [undefined, "b"],
        ["a", "renamed"],
      ]);
    }).pipe(Effect.scoped),
    { timeout: 30_000 },
  );

  test(
    "a chat needs input when it, or a chat inside it, waits for a person",
    Effect.gen(function* () {
      const inside = (parentThreadId: string) => ({
        parentThreadId,
        relationshipToParent: "subagent",
      });
      const request = (kind: string, more: object = {}) => ({
        pendingRuntimeRequest: { kind, ...more },
      });
      const idle = { activeRunId: null, status: "completed" };
      const threads = [
        chat("busy"),
        chat("asks", request("command")),
        chat("signs in again", request("auth_refresh")),
        chat("has a guest", { ...idle, pendingGuestMessageCount: 1 }),
        chat("has a chore", {
          ...idle,
          pendingBackgroundTasks: [{ kind: "command", needsUserAction: true }],
        }),
        chat("has a server up", { ...idle, pendingBackgroundTasks: [{ kind: "command" }] }),
        chat("has a subagent out", { ...idle, pendingBackgroundTasks: [{ kind: "subagent" }] }),
        chat("is next", { ...idle, status: "queued" }),
        chat("grandparent"),
        chat("parent", request("user_input"), inside("grandparent")),
        chat("child", request("command"), inside("parent")),
        chat("answers its subagent"),
        chat("curious", request("user_input"), inside("answers its subagent")),
        chat("sleeps", idle),
        chat("stuck", request("user_input"), inside("sleeps")),
        chat("has a side chat", idle),
        chat("side", request("user_input"), { parentThreadId: "has a side chat", sideChat: true }),
        chat("moved on", idle),
        chat("stopped", { ...request("command"), ...idle }, inside("moved on")),
      ];
      const client = yield* answering({ projects: [], threads });
      const listed = yield* client.threads;
      expect(Object.fromEntries(listed.map(({ title, status }) => [title, status]))).toEqual({
        busy: "working",
        asks: "needs-input",
        "signs in again": "working",
        "has a guest": "needs-input",
        "has a chore": "needs-input",
        "has a server up": "idle",
        "has a subagent out": "working",
        "is next": "working",
        grandparent: "needs-input",
        "answers its subagent": "working",
        sleeps: "needs-input",
        "has a side chat": "needs-input",
        "moved on": "idle",
      });
    }).pipe(Effect.scoped),
    { timeout: 30_000 },
  );
});

describe("T3Code.App without options", { tags: ["local", "provider:t3code"] }, () => {
  test.provider(
    "refuses a port that another server answers on",
    (stack) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const port = yield* Effect.acquireRelease(
          Effect.callback<http.Server>((resume) => {
            const server = http.createServer((_, response) => response.end("{}"));
            server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
          }),
          (server) => Effect.sync(() => server.close()),
        ).pipe(Effect.map((server) => (server.address() as net.AddressInfo).port));
        const failure = yield* stack
          .deploy(
            T3Code.App("Taken", {
              home: yield* fs.makeTempDirectoryScoped({ prefix: "t3code-home-" }),
              version: RELEASE,
              agentEnv: { T3CODE_TELEMETRY_ENABLED: "false" },
              dev: { port },
            }),
          )
          .pipe(Effect.flip);
        expect(String(failure)).toContain(`Can't use port ${port}`);
        yield* stack.destroy();
      }).pipe(Effect.scoped),
    { timeout: 120_000 },
  );
});

describe("T3Code.App props", { tags: ["local", "provider:t3code"] }, () => {
  const ui = fileURLToPath(
    new URL("../../../../examples/t3code-product/src/ui.tsx", import.meta.url),
  );

  for (const [what, props, message] of [
    ["a UI without a brand", { ui }, "needs a `brand`"],
    ["variables of a program it doesn't have", { env: { TOKEN: "1" } }, "`agentEnv`"],
    ["a variable the launcher sets", { agentEnv: { PORT: "1" } }, "sets PORT itself"],
    [
      "a release the package doesn't know",
      { version: "0.1.99" as T3Code.Version },
      "T3 Code 0.1.99 is not supported",
    ],
    ["an icon that isn't a PNG", { brand: { name: "Acme", icon: ui } }, "PNG"],
    ["a name that is too long", { brand: { name: "x".repeat(41), icon } }, "40"],
    ["a name that would end a string of T3 Code's", { brand: { name: "Acme`s", icon } }, "Acme`s"],
  ] satisfies ReadonlyArray<[string, T3Code.AppProps, string]>) {
    test.provider(`refuses ${what}`, (stack) =>
      Effect.gen(function* () {
        const failure = yield* stack
          .deploy(T3Code.App("Refused", { version: RELEASE, ...props }))
          .pipe(Effect.flip);
        expect(String(failure)).toContain(message);
        yield* stack.destroy();
      }),
    );
  }

  test.provider("refuses a program without `main`", (stack) =>
    Effect.gen(function* () {
      const failure = yield* stack
        .deploy(T3Code.App("Refused", { version: RELEASE }, Effect.succeed({})))
        .pipe(Effect.flip);
      expect(String(failure)).toContain("`main: import.meta.url`");
      yield* stack.destroy();
    }),
  );
});
