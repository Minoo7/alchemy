import type { RuntimeContext } from "alchemy/RuntimeContext";
import { McpServer } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";

/**
 * The chat whose agent calls a tool. Declare it as one of the tool's
 * `dependencies`. Not every agent says which chat it is in, so a tool has to
 * work when both are `undefined`. The chat can also be one that `threads` of
 * {@link Client} leaves out, such as a subagent's.
 *
 * It is what the agent's process says, which nothing proves. Use it to find the
 * right things, not to decide what the agent may do.
 */
export class Caller extends Context.Service<
  Caller,
  { readonly threadId: string | undefined; readonly projectId: string | undefined }
>()("T3Code.Caller") {}

/** Where {@link tools} adds what an app's program offers. */
export class AgentTools extends Context.Service<
  AgentTools,
  {
    readonly server: McpServer.McpServer["Service"];
    /** Lasts as long as the program. */
    readonly scope: Scope.Scope;
    /** The instructions of each call to {@link tools}, so none when the program offers nothing. */
    readonly offered: Ref.Ref<ReadonlyArray<string | undefined>>;
  }
>()("T3Code.AgentTools") {}

export const makeAgentTools = Effect.fnUntraced(function* (server: McpServer.McpServer["Service"]) {
  return {
    server,
    scope: yield* Effect.scope,
    offered: yield* Ref.make<ReadonlyArray<string | undefined>>([]),
  };
});

/** Takes the tools and does nothing with them, while a deploy evaluates the program. */
export const agentToolsStub = Layer.effect(
  AgentTools,
  Effect.gen(function* () {
    // Not the program's own, if it serves MCP by itself.
    const server = yield* Layer.buildWithMemoMap(
      McpServer.McpServer.layer,
      Layer.makeMemoMapUnsafe(),
      yield* Effect.scope,
    );
    return yield* makeAgentTools(Context.get(server, McpServer.McpServer));
  }),
);

/** What a tool can ask for with every call, beside what the program has. */
type PerCall = Caller | HttpServerRequest | Scope.Scope;

/** What {@link tools} needs from the program, for registrations that need `R`. */
export type ToolServices<R> =
  | Exclude<McpServer.McpRequest.Without<R>, McpServer.McpServer | RuntimeContext>
  | McpServer.McpRequest.From<
      "Requires",
      Exclude<McpServer.McpRequest.Only<"Requires", R>, PerCall>
    >;

export interface ToolsOptions {
  /**
   * Tells agents when to use the tools. Many agents show their model only the
   * names of tools until it asks for one, but these instructions from the start.
   */
  readonly instructions?: string;
}

/**
 * Gives the agents T3 Code runs tools of your own. Call it while the program
 * starts, as often as you like, with any of Effect's MCP registrations. T3 Code
 * lists them in its settings under Tools, as one MCP server named after the
 * product, or `app` without a brand. A person who removes it there finds it
 * turned off from the next start on.
 *
 * ```typescript
 * const ListTasks = Tool.make("list_tasks", {
 *   description: "Lists the open tasks of this project",
 *   success: Schema.Struct({ tasks: Schema.Array(Schema.String) }),
 *   dependencies: [T3Code.Caller],
 * });
 * const Tasks = Toolkit.make(ListTasks);
 *
 * // In the program:
 * yield* T3Code.tools(
 *   McpServer.toolkit(Tasks).pipe(
 *     Layer.provide(
 *       Tasks.toLayer({
 *         list_tasks: () =>
 *           Effect.map(T3Code.Caller, ({ projectId }) => ({ tasks: tasksOf(projectId) })),
 *       }),
 *     ),
 *   ),
 *   { instructions: "Look at list_tasks before you begin something new." },
 * );
 * ```
 *
 * An agent can call them with any arguments, and so can the commands it runs.
 */
export const tools = <E, R>(
  registrations: Layer.Layer<never, E, R>,
  options?: ToolsOptions,
): Effect.Effect<void, E, AgentTools | ToolServices<R>> =>
  // The rest of `R` is markers in the types, for what comes with each call.
  // oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- as Effect's own transports do
  Effect.gen(function* () {
    const { server, scope, offered } = yield* AgentTools;
    yield* Layer.buildWithScope(registrations, scope).pipe(
      Effect.provideService(McpServer.McpServer, server),
    );
    yield* Ref.update(offered, (all) => [...all, options?.instructions]);
  }) as Effect.Effect<void, E, AgentTools | ToolServices<R>>;
