import * as T3Code from "@alchemy.run/t3code";
import { ServerHost } from "alchemy/Runtime/ServerHost";
import { McpServer, Tool, Toolkit } from "effect/ai";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

/** The T3 Code these tests run. They have no `t3` dependency of their own. */
export const RELEASE = "0.1.17";

/** Relative to the package, so every run of a checkout uses and clears the same one. */
export const HOME = ".alchemy/t3code-probe";

/**
 * Deploys {@link Probe} with a secret it reads and doesn't list, and with
 * another `PROBE_HOME`, `PROBE_NAME` or `PROBE_VERSION` if given.
 */
export const configured = (config: Readonly<Record<string, string>> = {}) =>
  Effect.provide(
    ConfigProvider.layerAdd(
      ConfigProvider.fromUnknown({ PROBE_FOUND: "found by the deploy", ...config }),
    ),
  );
export const withSecret = configured();

const example = (file: string) =>
  new URL(`../../../../../examples/t3code-product/${file}`, import.meta.url).href;

const WhoAmI = Tool.make("whoami", {
  description: "Says which chat the caller is in",
  success: Schema.Struct({
    threadId: Schema.optional(Schema.String),
    projectId: Schema.optional(Schema.String),
    pid: Schema.Number,
  }),
  dependencies: [T3Code.Caller],
});
const Note = Tool.make("note", {
  description: "Writes a line to the notes, then takes some time",
  parameters: Schema.Struct({ text: Schema.String, seconds: Schema.optional(Schema.Number) }),
  success: Schema.Struct({ chats: Schema.Number }),
});
const Identity = Toolkit.make(WhoAmI);
const Notes = Toolkit.make(Note);

/** A program that reports what reaches it, and starts chats on request. */
export default class Probe extends T3Code.App<Probe>()(
  "Probe",
  Effect.gen(function* () {
    return {
      brand: {
        name: yield* Config.String("PROBE_NAME").pipe(Config.withDefault("Probe")),
        icon: example("icon.png"),
        theme: example("theme.json"),
      },
      ui: example("src/ui.tsx"),
      main: import.meta.url,
      home: yield* Config.String("PROBE_HOME").pipe(Config.withDefault(HOME)),
      version: yield* Config.Literals(["0.1.16", RELEASE], "PROBE_VERSION").pipe(
        Config.withDefault(RELEASE),
      ),
      // Only for the container.
      url: "https://probe.example.com",
      env: { PROBE_SECRET: "for the program", PROBE_BOTH: "for the program" },
      agentEnv: {
        PROBE_BOTH: "for the agents",
        PROBE_SHARED: "for the agents",
        T3CODE_TELEMETRY_ENABLED: "false",
      },
    } as const;
  }),
  Effect.gen(function* () {
    const t3 = yield* T3Code.Client;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Not in `env`: the deploy finds it here and passes it on.
    const found = yield* Config.Redacted("PROBE_FOUND");
    // T3 Code needs this one too.
    yield* Config.String("HOME");
    const data = yield* T3Code.DataDirectory;
    const visits = path.join(data, "visits");

    // What every change said, in order.
    const changes: Array<T3Code.ThreadChange> = [];
    const host = yield* ServerHost;
    yield* host.run(
      t3.threadChanges.pipe(
        Stream.runForEach((change) => Effect.sync(() => changes.push(change))),
        Effect.orDie,
      ),
    );

    // A test drops the tools the way an edit would, with a new start.
    if (!(yield* fs.exists(path.join(data, "no-tools")).pipe(Effect.orDie))) {
      yield* T3Code.tools(
        McpServer.toolkit(Identity).pipe(
          Layer.provide(
            Identity.toLayer({
              whoami: () =>
                Effect.map(T3Code.Caller, (caller) => ({ ...caller, pid: process.pid })),
            }),
          ),
        ),
        { instructions: "Ask whoami first." },
      );
      yield* T3Code.tools(
        McpServer.toolkit(Notes).pipe(
          Layer.provide(
            Notes.toLayer({
              note: ({ text, seconds = 0 }) =>
                fs.writeFileString(path.join(data, "notes"), `${text}\n`, { flag: "a" }).pipe(
                  Effect.andThen(Effect.sleep(`${seconds} seconds`)),
                  Effect.andThen(t3.threads),
                  Effect.map((threads) => ({ chats: threads.length })),
                  Effect.orDie,
                ),
            }),
          ),
        ),
        { instructions: "Then leave a note." },
      );
      yield* T3Code.tools(
        Layer.mergeAll(
          McpServer.resource({
            uri: "probe://caller",
            name: "The chat that reads it",
            content: Effect.map(T3Code.Caller, ({ threadId }) => String(threadId)),
          }),
          McpServer.prompt({
            name: "greet",
            parameters: { name: Schema.String },
            content: ({ name }) => Effect.succeed(`Greet ${name}.`),
          }),
        ),
      );
    }

    return {
      fetch: Effect.gen(function* () {
        const { method, url, headers, text } = yield* HttpServerRequest;
        if (url === "/chats" && method === "POST") {
          const [project] = yield* t3.projects;
          const threadId = yield* t3.startThread({
            projectId: project!.id,
            prompt: yield* text,
            title: "Started by the program",
          });
          return yield* HttpServerResponse.json({ threadId });
        }
        const [, chat, action] = /^\/chats\/([^/]+)\/(answer|stop)$/.exec(url) ?? [];
        if (chat && action === "stop") {
          yield* t3.stopThread(chat);
          return HttpServerResponse.empty({ status: 204 });
        }
        if (chat) {
          const thread = yield* t3.waitForThread(chat);
          return yield* HttpServerResponse.json({ thread, messages: yield* t3.messages(chat) });
        }
        if (url === "/changes") return yield* HttpServerResponse.json(changes);
        if (url.startsWith("/chats/") && method === "POST") {
          yield* t3.sendMessage(url.slice("/chats/".length), yield* text);
          return HttpServerResponse.empty({ status: 204 });
        }
        if (url === "/chats") return yield* HttpServerResponse.json(yield* t3.threads);
        if (url === "/pid") return HttpServerResponse.text(String(process.pid));
        if (url === "/gateway-token") {
          return HttpServerResponse.text(yield* Config.String("T3CODE_APP_GATEWAY_TOKEN"));
        }
        if (url === "/port") return HttpServerResponse.text(yield* Config.String("PORT"));
        yield* fs.writeFileString(visits, "x", { flag: "a" });
        return yield* HttpServerResponse.json({
          url,
          // One by one, because Effect redacts them in a dump of all headers.
          credentials: [headers.authorization, headers.cookie],
          secret: yield* Config.String("PROBE_SECRET"),
          both: yield* Config.String("PROBE_BOTH"),
          found: Redacted.value(found),
          root: process.getuid?.() === 0,
          session: yield* T3Code.session,
          visits: (yield* fs.readFileString(visits)).length,
        });
      }).pipe(Effect.orDie),
    };
  }),
) {}
