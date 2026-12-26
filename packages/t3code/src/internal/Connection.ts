/** T3 Code's API as this package uses it, for the program and the launcher. */

import * as crypto from "node:crypto";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import { ORIGIN_ENV, TOKEN_FILE_ENV } from "./AppDirectory.ts";

const ModelSelection = Schema.Struct({ instanceId: Schema.String, model: Schema.String });
const Nullable = Schema.String.pipe(Schema.NullOr, Schema.optional);

const ShellThread = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  title: Schema.String,
  modelSelection: ModelSelection,
  status: Schema.String,
  activeRunId: Schema.NullOr(Schema.String),
  latestRunCompletedAt: Nullable,
  lastError: Nullable,
  pendingRuntimeRequest: Schema.NullOr(
    Schema.Struct({ kind: Schema.String, userOnly: Schema.optional(Schema.Boolean) }),
  ),
  pendingGuestMessageCount: Schema.optional(Schema.Number),
  pendingBackgroundTasks: Schema.Struct({
    kind: Schema.String,
    awaited: Schema.optional(Schema.Boolean),
    needsUserAction: Schema.optional(Schema.Boolean),
  }).pipe(Schema.Array, Schema.optional),
  lineage: Schema.Struct({
    parentThreadId: Schema.NullOr(Schema.String),
    relationshipToParent: Schema.NullOr(Schema.String),
    sideChat: Schema.optional(Schema.Boolean),
    workflowStep: Schema.optional(Schema.Boolean),
  }),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  archivedAt: Nullable,
  deletedAt: Nullable,
});
export type ShellThread = typeof ShellThread.Type;

/** The parts of T3's shell snapshot read here. Its other fields change between releases. */
const Shell = Schema.Struct({
  projects: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      workspaceRoot: Schema.String,
      defaultModelSelection: Schema.NullOr(ModelSelection),
      archivedAt: Nullable,
    }),
  ),
  threads: Schema.Array(ShellThread),
});

/**
 * One struct for every kind, so that a chat this package can't read is an
 * error, and only a kind it doesn't know is ignored.
 */
const ShellChange = Schema.Struct({
  kind: Schema.String,
  snapshot: Schema.optional(Shell),
  /** Marks a snapshot that only adds to the projects. It has no chats. */
  resolvedRepositoryIdentityRoots: Schema.optional(Schema.Unknown),
  location: Schema.optional(Schema.String),
  thread: Schema.optional(ShellThread),
  threadId: Schema.optional(Schema.String),
});

const McpServer = Schema.Struct({
  enabled: Schema.Boolean,
  transport: Schema.Struct({
    type: Schema.String,
    command: Schema.optional(Schema.String),
    args: Schema.String.pipe(Schema.Array, Schema.optional),
    env: Schema.Struct({
      name: Schema.String,
      value: Schema.String,
      sensitive: Schema.Boolean,
    }).pipe(Schema.Array, Schema.optional),
  }),
});
export type McpServer = typeof McpServer.Type;
const Settings = Schema.Struct({ mcpServers: Schema.Record(Schema.String, McpServer) });

const Refused = Schema.Struct({ _tag: Schema.String, message: Schema.String });
const Methods = RpcGroup.make(
  Rpc.make("server.getConfig", {
    payload: Schema.Struct({}),
    success: Schema.Struct({
      providers: Schema.Array(
        Schema.Struct({
          instanceId: Schema.String,
          displayName: Schema.optional(Schema.String),
          enabled: Schema.Boolean,
          installed: Schema.Boolean,
          status: Schema.String,
          models: Schema.Array(
            Schema.Struct({
              slug: Schema.String,
              name: Schema.String,
              isDefault: Schema.optional(Schema.Boolean),
            }),
          ),
        }),
      ),
    }),
    error: Refused,
  }),
  Rpc.make("server.getSettings", {
    payload: Schema.Struct({}),
    success: Settings,
    error: Refused,
  }),
  Rpc.make("server.updateSettings", {
    payload: Schema.Struct({
      patch: Schema.Struct({
        // Each entry replaces one server, and `null` removes it.
        mcpServers: Schema.Record(Schema.String, Schema.NullOr(McpServer)),
      }),
    }),
    success: Settings,
    error: Refused,
  }),
  Rpc.make("orchestration.subscribeShell", {
    payload: Schema.Struct({}),
    success: ShellChange,
    error: Refused,
    stream: true,
  }),
  Rpc.make("orchestration.launchThread", {
    payload: Schema.Struct({
      commandId: Schema.String,
      projectId: Schema.String,
      title: Schema.String,
      generateTitle: Schema.Boolean,
      modelSelection: ModelSelection,
      runtimeMode: Schema.String,
      interactionMode: Schema.Literal("default"),
      workspaceStrategy: Schema.Struct({ type: Schema.Literal("root") }),
      initialMessage: Schema.Struct({
        text: Schema.String,
        attachments: Schema.Array(Schema.Never),
      }),
    }),
    success: Schema.Struct({ threadId: Schema.String }),
    error: Refused,
  }),
  Rpc.make("orchestration.dispatchCommand", {
    payload: Schema.Union([
      Schema.Struct({
        type: Schema.Literal("message.dispatch"),
        createdBy: Schema.Literal("user"),
        creationSource: Schema.Literal("web"),
        commandId: Schema.String,
        threadId: Schema.String,
        messageId: Schema.String,
        text: Schema.String,
        attachments: Schema.Array(Schema.Never),
        dispatchMode: Schema.Struct({
          type: Schema.Literals(["start_immediately", "queue_after_active"]),
        }),
      }),
      Schema.Struct({
        type: Schema.Literal("thread.stop"),
        commandId: Schema.String,
        threadId: Schema.String,
      }),
    ]),
    success: Schema.Struct({ sequence: Schema.Number }),
    error: Refused,
  }),
);

/** The wire protocol both supported releases speak. */
const ORCHESTRATION_PROTOCOL = "2";

/** Reaches the T3 Code at `origin`. The token is read for each request, because it can change. */
export const connect = Effect.fnUntraced(function* <E, R>(
  origin: string,
  token: Effect.Effect<string, E, R>,
) {
  const http = yield* HttpClient.HttpClient;

  const request = (request: HttpClientRequest.HttpClientRequest) =>
    Effect.flatMap(token, (token) =>
      http
        .pipe(HttpClient.filterStatusOk)
        .execute(
          request.pipe(
            HttpClientRequest.prependUrl(origin),
            HttpClientRequest.bearerToken(token),
            HttpClientRequest.setHeader("x-t3-orchestration-protocol", ORCHESTRATION_PROTOCOL),
          ),
        ),
    );

  const shell = request(HttpClientRequest.get("/api/orchestration/shell")).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Shell)),
  );

  /** A client on a WebSocket of its own, which closes with the scope. */
  const open = Effect.gen(function* () {
    const { ticket } = yield* request(HttpClientRequest.post("/api/auth/websocket-ticket")).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ ticket: Schema.String }))),
    );
    const url = new URL("/ws", origin.replace(/^http/, "ws"));
    url.searchParams.set("wsTicket", ticket);
    url.searchParams.set("orchestrationProtocol", ORCHESTRATION_PROTOCOL);
    const protocol = yield* Layer.build(
      RpcClient.layerProtocolSocket().pipe(
        Layer.provide([
          Layer.effect(Socket.Socket, Socket.makeWebSocket(url.href)).pipe(
            Layer.provide(Socket.layerWebSocketConstructorGlobal),
          ),
          RpcSerialization.layerJson,
        ]),
      ),
    );
    return yield* RpcClient.make(Methods).pipe(Effect.provideContext(protocol));
  });

  /** Opens a connection for one request. They are too rare to keep one open. */
  const call = <A, E>(
    run: (client: RpcClient.FromGroup<typeof Methods>, commandId: string) => Effect.Effect<A, E>,
  ) =>
    open.pipe(
      Effect.flatMap((client) => run(client, crypto.randomUUID())),
      Effect.scoped,
      Effect.timeout("30 seconds"),
    );

  return { request, shell, open, call };
});

/** Reaches the T3 Code that the launcher started this program beside. */
export const programConnection = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const tokenFile = yield* Config.String(TOKEN_FILE_ENV);
  // The launcher renews it.
  return yield* connect(yield* Config.String(ORIGIN_ENV), fs.readFileString(tokenFile));
});
