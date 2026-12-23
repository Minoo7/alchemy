/**
 * Runs an app's server program. The generated entry imports this module and
 * the program's `main`, nothing else: see `alchemy/Runtime/Bootstrap`.
 */

import * as NodeServices from "@effect/platform-node/NodeServices";
import { HttpServer, NodeHttpServer } from "alchemy/Http";
import { RuntimeConfigProviderLive } from "alchemy/Runtime";
import {
  entrypointLayer,
  resolveProgram,
  runProcess,
  stackFromEnv,
} from "alchemy/Runtime/Bootstrap";
import { McpProtocol, McpServer } from "effect/ai";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Ref from "effect/Ref";
import { ClientLive } from "./Client.ts";
import { DataDirectoryLive } from "./DataDirectory.ts";
import {
  GATEWAY_TOKEN_ENV,
  GATEWAY_TOKEN_HEADER,
  THREAD_HEADER,
  TOOLS_FILE_ENV,
  TOOLS_TOKEN_ENV,
  TOOLS_URL_ENV,
} from "./internal/AppDirectory.ts";
import { programConnection } from "./internal/Connection.ts";
import { AgentTools, Caller, makeAgentTools } from "./Tools.ts";

const LOOPBACK = "127.0.0.1";

/** Refuses every request that doesn't prove where it comes from. */
const only = <E, R>(
  header: string,
  value: string,
  handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  Effect.flatMap(HttpServerRequest, (request) =>
    request.headers[header] === value
      ? handler
      : Effect.succeed(HttpServerResponse.empty({ status: 403 })),
  );

/**
 * Listens on loopback and refuses what didn't come through the gateway, which
 * is where T3 Code checks the browser's session.
 */
const GatewayHttpServer = Layer.effect(
  HttpServer,
  Effect.gen(function* () {
    const server = yield* HttpServer;
    const token = yield* Config.String(GATEWAY_TOKEN_ENV);
    return {
      serve: (handler, options) =>
        server.serve(only(GATEWAY_TOKEN_HEADER, token, handler), options),
    };
  }),
).pipe(Layer.provide(NodeHttpServer({ hostname: LOOPBACK })));

/** Kept apart from the program's own layers, because it may serve MCP by itself. */
const toolsMemo = Layer.makeMemoMapUnsafe();

const AgentToolsLive = Layer.effect(
  AgentTools,
  Effect.gen(function* () {
    const built = yield* Layer.buildWithMemoMap(
      McpServer.McpServer.layer,
      toolsMemo,
      yield* Effect.scope,
    );
    return yield* makeAgentTools(Context.get(built, McpServer.McpServer));
  }),
);

/** Answers what agents send to the program's tools. */
const makeToolsEndpoint = Effect.fnUntraced(function* (instructions: string) {
  const { shell } = yield* programConnection;
  // Among all chats, because a subagent's isn't listed by itself.
  const projectOf = (threadId: string) =>
    shell.pipe(
      Effect.map(({ threads }) => threads.find(({ id }) => id === threadId)?.projectId),
      Effect.orElseSucceed(() => undefined),
    );
  const callers = McpServer.middleware<{ provides: Caller }>()(
    (call, { headers }) =>
      Effect.gen(function* () {
        const threadId = headers[THREAD_HEADER];
        const projectId = threadId && (yield* projectOf(threadId));
        return yield* Effect.provideService(call, Caller, { threadId, projectId });
      }),
    { global: true },
  );
  const endpoint = yield* Layer.buildWithMemoMap(
    callers.pipe(
      Layer.provideMerge(
        McpServer.layerHttp({
          name: "app",
          version: "1.0.0",
          instructions: instructions || undefined,
          path: "/",
          protocols: [
            McpProtocol.v2025_11_25,
            McpProtocol.v2025_06_18,
            McpProtocol.v2025_03_26,
            McpProtocol.v2024_11_05,
          ],
        }),
      ),
      Layer.provideMerge(HttpRouter.layer),
    ),
    // Which has the server the program added its tools to.
    toolsMemo,
    yield* Effect.scope,
  );
  return Context.get(endpoint, HttpRouter.HttpRouter).asHttpEffect();
});

/** Listens for agents if the program has started with tools, and tells the launcher. */
const serveTools = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const all = yield* Effect.flatMap(AgentTools, (tools) => Ref.get(tools.offered));
  const offered = all.length > 0;
  if (offered) {
    const { port } = new URL(yield* Config.String(TOOLS_URL_ENV));
    const token = yield* Config.String(TOOLS_TOKEN_ENV);
    const endpoint = yield* makeToolsEndpoint(all.filter(Boolean).join("\n\n"));
    yield* Effect.flatMap(HttpServer, (server) =>
      server.serve(only("authorization", `Bearer ${token}`, Effect.orDie(endpoint))),
    ).pipe(Effect.provide(NodeHttpServer({ hostname: LOOPBACK, port: Number(port) })));
  }
  const file = yield* Config.String(TOOLS_FILE_ENV);
  // Renamed into place, so the launcher never reads half of it.
  yield* fs.writeFileString(`${file}.next`, String(offered));
  yield* fs.rename(`${file}.next`, file);
  return offered;
});

export const bootstrap = (entrypoint: unknown): Promise<void> => {
  const platform = Layer.mergeAll(
    NodeServices.layer,
    FetchHttpClient.layer,
    SecureRandom.layerWebCrypto,
    Logger.layer([Logger.consolePretty()]),
  );
  const program = Effect.gen(function* () {
    const offered = yield* serveTools;
    yield* resolveProgram("program");
    // A program without a `fetch` would end here, and its tools with it.
    if (offered) return yield* Effect.never;
  }).pipe(
    Effect.provide(
      entrypointLayer(entrypoint).pipe(
        Layer.provideMerge(stackFromEnv),
        Layer.provideMerge(
          Layer.mergeAll(GatewayHttpServer, ClientLive, DataDirectoryLive, AgentToolsLive),
        ),
        Layer.provideMerge(platform),
        Layer.provideMerge(RuntimeConfigProviderLive),
      ),
    ),
    Effect.scoped,
  );
  return runProcess("T3 Code app", program);
};
