import * as crypto from "node:crypto";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import { isHttpClientError } from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { programConnection, type ShellThread } from "./internal/Connection.ts";

/** Which agent and model a chat uses, by T3 Code's own ids. */
export interface Model {
  /** The provider's id in T3 Code's settings, such as `claudeAgent` or `codex`. */
  readonly instanceId: string;
  readonly model: string;
}

/** A model one of T3 Code's agents can run now. */
export interface AvailableModel extends Model {
  /** The model's name for people. */
  readonly name: string;
  /** The agent that runs it, as T3 Code's settings name it. */
  readonly provider: string;
  /** Whether it is the one its agent starts with. */
  readonly isDefault: boolean;
}

/**
 * How much an agent may do without asking. T3 Code's own default is
 * `full-access`.
 */
export type RuntimeMode = "approval-required" | "auto-accept-edits" | "auto" | "full-access";

export interface ServerProject {
  readonly id: string;
  readonly title: string;
  /** The project's folder on the machine T3 Code runs on. */
  readonly path: string;
  readonly defaultModel: Model | null;
}

export interface ServerThread {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly model: Model;
  /**
   * - `working` while its agent works or is about to, or waits for subagents or
   *   commands it started.
   * - `needs-input` while it waits for a person: to allow something, to answer
   *   a question or to do something the agent can't. What its subagents wait for
   *   counts too.
   */
  readonly status: "idle" | "working" | "needs-input" | "failed";
  /** When its agent finished, also after a stop or a failure. `null` while it is `working`. */
  readonly finishedAt: string | null;
  /** What went wrong, when the status is `failed`. */
  readonly error: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ServerMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  /** Whether the agent is still writing it. */
  readonly streaming: boolean;
  readonly updatedAt: string;
}

export interface ThreadChange {
  readonly thread: ServerThread;
  /**
   * The chat as this stream last reported it, or `undefined` the first time. That
   * includes every existing chat when the stream starts, and one back from the archive.
   */
  readonly previous: ServerThread | undefined;
}

export interface StartThread {
  readonly projectId: string;
  /** The first message to the agent. */
  readonly prompt: string;
  /** @default the start of the prompt, until T3 Code writes a better one */
  readonly title?: string;
  /**
   * @default the project's own, or that of its most recent chat, or the first
   * default among the {@link Client} `models`
   */
  readonly model?: Model;
  /** @default "approval-required" */
  readonly runtimeMode?: RuntimeMode;
}

/** T3 Code refused a request, or couldn't be reached. */
export class ClientError extends Schema.TaggedError<ClientError>()("T3Code.ClientError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * The projects and chats of the T3 Code an app's server program runs beside.
 * Take it while the program starts, but call it from a request handler or
 * `ServerHost.run`. A deploy also evaluates the program, with no T3 Code running.
 *
 * ```typescript
 * const t3 = yield* T3Code.Client;
 * const [project] = yield* t3.projects;
 * const threadId = yield* t3.startThread({
 *   projectId: project.id,
 *   prompt: "Summarize yesterday's commits",
 * });
 * ```
 */
export class Client extends Context.Service<
  Client,
  {
    /** The projects, without archived ones. */
    readonly projects: Effect.Effect<ReadonlyArray<ServerProject>, ClientError>;
    /** The chats, without archived ones and those agents started for themselves. */
    readonly threads: Effect.Effect<ReadonlyArray<ServerThread>, ClientError>;
    /** The models of every agent that is installed and turned on. */
    readonly models: Effect.Effect<ReadonlyArray<AvailableModel>, ClientError>;
    /** Starts a chat in the project's folder and returns its id. */
    readonly startThread: (options: StartThread) => Effect.Effect<string, ClientError>;
    /** Sends a message to a chat. While its agent works, the message waits its turn. */
    readonly sendMessage: (threadId: string, text: string) => Effect.Effect<void, ClientError>;
    /**
     * The end of a chat, oldest message first: about its last ten turns. What an
     * agent sends in passing while it works is left out, so once a chat is idle
     * the last `assistant` message is the answer.
     */
    readonly messages: (
      threadId: string,
    ) => Effect.Effect<ReadonlyArray<ServerMessage>, ClientError>;
    /**
     * Every chat in `threads` as it is now, then each change to one. A new
     * `updatedAt` alone doesn't count, because it moves all the time while an
     * agent works. Lost connections are made again, and a change that happened
     * meanwhile follows. A chat that is archived or deleted is not reported.
     */
    readonly threadChanges: Stream.Stream<ThreadChange, ClientError>;
    /**
     * Waits until a chat is no longer `working` and returns it. It has no time
     * limit of its own, so add an `Effect.timeout` if the agent may take too long.
     */
    readonly waitForThread: (threadId: string) => Effect.Effect<ServerThread, ClientError>;
    /**
     * Asks the agent of a chat to stop, which can take a moment. Messages that
     * wait their turn stay in the chat and are not sent.
     */
    readonly stopThread: (threadId: string) => Effect.Effect<void, ClientError>;
  }
>()("T3Code.Client") {}

/** Whether T3 lists the chat itself, not only inside the one it belongs to. */
const isListed = ({ archivedAt, deletedAt, lineage }: ShellThread) =>
  !archivedAt &&
  !deletedAt &&
  !lineage.sideChat &&
  !lineage.workflowStep &&
  lineage.relationshipToParent !== "subagent";

/**
 * Whether the chat goes on by itself. A command left running, such as a
 * development server, counts only while the agent waits for it.
 */
const isWorking = ({ activeRunId, status, pendingBackgroundTasks = [] }: ShellThread) =>
  activeRunId !== null ||
  status === "queued" ||
  status === "waiting" ||
  (status !== "failed" &&
    pendingBackgroundTasks.some(
      ({ kind, awaited }) => awaited === true || (kind !== "command" && kind !== "monitor"),
    ));

/**
 * The chats that wait for a person, by the rules of T3's own sidebar. What a
 * chat inside another one waits for shows on the listed chat above it.
 */
const waitingChats = (threads: ReadonlyArray<ShellThread>): ReadonlySet<string> => {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const waiting = new Set<string>();
  for (const thread of threads) {
    const { lineage, pendingRuntimeRequest: request } = thread;
    const isSubagent = lineage.relationshipToParent === "subagent";
    const acts = thread.pendingBackgroundTasks?.some((task) => task.needsUserAction) ?? false;
    const asks =
      request !== null &&
      request.kind !== "auth_refresh" &&
      // A subagent that has stopped no longer waits for its answer.
      (!isSubagent || thread.activeRunId !== null || request.userOnly === true);
    if (!asks && !acts && !thread.pendingGuestMessageCount) continue;
    // The agent that started a subagent answers its questions while it works.
    const forAgent = isSubagent && !acts && request?.kind === "user_input" && !request.userOnly;
    const seen = new Set<string>();
    let next: ShellThread | undefined = thread;
    while (next && !seen.has(next.id)) {
      seen.add(next.id);
      waiting.add(next.id);
      if (isListed(next)) break;
      next = byId.get(next.lineage.parentThreadId ?? "");
      if (forAgent && next?.activeRunId) break;
    }
  }
  return waiting;
};

const toServerThreads = (threads: ReadonlyArray<ShellThread>): ReadonlyArray<ServerThread> => {
  const waiting = waitingChats(threads);
  return threads.filter(isListed).map((thread) => {
    const status = waiting.has(thread.id)
      ? "needs-input"
      : isWorking(thread)
        ? "working"
        : thread.status === "failed"
          ? "failed"
          : "idle";
    return {
      id: thread.id,
      projectId: thread.projectId,
      title: thread.title,
      model: thread.modelSelection,
      status,
      // T3 sets it when the turn ends, but the agent may still wait for a subagent.
      finishedAt: status === "working" ? null : (thread.latestRunCompletedAt ?? null),
      error: status === "failed" ? (thread.lastError ?? null) : null,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
    };
  });
};

const isSame = (a: ServerThread, b: ServerThread) =>
  Equal.equals({ ...a, updatedAt: null }, { ...b, updatedAt: null });

const isMessage = Schema.Literals(["user_message", "assistant_message"]);

/** T3 has some thirty kinds of items in a chat, and new releases add more. */
const History = Schema.Struct({
  projection: Schema.Struct({
    visibleTurnItems: Schema.Array(
      Schema.Struct({
        item: Schema.Union([
          Schema.Struct({
            type: isMessage,
            messageId: Schema.String,
            text: Schema.String,
            streaming: Schema.optional(Schema.Boolean),
            /** `async` when the agent sent it in passing, apart from its answer. */
            delivery: Schema.optional(Schema.String),
            updatedAt: Schema.String,
          }),
          Schema.Struct({
            type: Schema.String.check(Schema.makeFilter((type) => !Schema.is(isMessage)(type))),
          }),
        ]),
      }),
    ),
  }),
});

const toError = (cause: { readonly message: string }) =>
  ClientError.make({ message: cause.message, cause });

const noChat = (threadId: string) =>
  ClientError.make({ message: `No chat has the id ${threadId}` });

/** Connects to the T3 Code the launcher started this program beside. */
export const ClientLive = Layer.effect(
  Client,
  Effect.gen(function* () {
    const connection = yield* programConnection;
    const shell = Effect.mapError(connection.shell, toError);
    const call = <A, E extends { readonly message: string }>(
      run: Parameters<typeof connection.call<A, E>>[0],
    ) => Effect.mapError(connection.call(run), toError);

    /** The chats now and after each change, for as long as the connection holds. */
    const connected = Stream.unwrap(
      Effect.map(connection.open, (client) => client["orchestration.subscribeShell"]({})),
    ).pipe(
      Stream.mapAccum(
        (): ReadonlyMap<string, ShellThread> => new Map(),
        (threads, { kind, snapshot, resolvedRepositoryIdentityRoots, location, ...change }) => {
          if (kind === "snapshot" && snapshot && resolvedRepositoryIdentityRoots === undefined) {
            const all = new Map(snapshot.threads.map((thread) => [thread.id, thread]));
            return [all, [all]];
          }
          const id = change.thread?.id ?? change.threadId;
          if (!kind.startsWith("thread.") || id === undefined) return [threads, []];
          const next = new Map(threads);
          if (change.thread && location === "active") next.set(id, change.thread);
          else next.delete(id);
          return [next, [next]];
        },
      ),
      Stream.map((threads) => toServerThreads([...threads.values()])),
      Stream.concat(
        Stream.fail({ _tag: "Closed" as const, message: "T3 Code closed the connection" }),
      ),
    );

    /**
     * T3 closes a connection when its token runs out, so losing one is normal.
     * The next one starts with every chat again. What T3 refuses, it would
     * refuse again, except an old token that the launcher is about to renew.
     */
    const listed = connected.pipe(
      Stream.retry(($) =>
        $(Schedule.min([Schedule.exponential("500 millis"), Schedule.spaced("5 seconds")])).pipe(
          Schedule.while(({ input: error }) => {
            if (!isHttpClientError(error)) {
              return error._tag === "Closed" || error._tag === "RpcClientError";
            }
            const status = error.response?.status ?? 503;
            return status === 401 || status >= 500;
          }),
        ),
      ),
      Stream.mapError(toError),
    );

    const models = Effect.map(
      call((client) => client["server.getConfig"]({})),
      ({ providers }) =>
        providers
          .filter(({ enabled, installed, status }) => enabled && installed && status === "ready")
          .flatMap(({ instanceId, displayName, models }) =>
            models.map(({ slug, name, isDefault }, index) => ({
              instanceId,
              model: slug,
              name,
              provider: displayName ?? instanceId,
              isDefault: isDefault ?? (index === 0 && !models.some((model) => model.isDefault)),
            })),
          ),
    );

    return {
      models,
      projects: Effect.map(shell, ({ projects }) =>
        projects
          .filter(({ archivedAt }) => !archivedAt)
          .map(({ id, title, workspaceRoot, defaultModelSelection }) => ({
            id,
            title,
            path: workspaceRoot,
            defaultModel: defaultModelSelection,
          })),
      ),
      threads: Effect.map(shell, ({ threads }) => toServerThreads(threads)),
      startThread: Effect.fnUntraced(function* ({ projectId, prompt, title, model, runtimeMode }) {
        const { projects, threads } = yield* shell;
        const recent = threads
          .filter((thread) => isListed(thread) && thread.projectId === projectId)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
        const modelSelection =
          model ??
          projects.find(({ id }) => id === projectId)?.defaultModelSelection ??
          recent?.modelSelection ??
          (yield* models).find(({ isDefault }) => isDefault);
        if (!modelSelection) {
          return yield* ClientError.make({
            message:
              "T3 Code has no agent that is ready to work. Set one up in Settings, under Providers.",
          });
        }
        const { threadId } = yield* call((client, commandId) =>
          client["orchestration.launchThread"]({
            commandId,
            projectId,
            title: title ?? prompt.trim().slice(0, 80),
            generateTitle: title === undefined,
            modelSelection: { instanceId: modelSelection.instanceId, model: modelSelection.model },
            runtimeMode: runtimeMode ?? "approval-required",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            initialMessage: { text: prompt, attachments: [] },
          }),
        );
        return threadId;
      }),
      sendMessage: Effect.fnUntraced(function* (threadId, text) {
        const thread = (yield* shell).threads.find(({ id }) => id === threadId);
        if (!thread) return yield* noChat(threadId);
        yield* call((client, commandId) =>
          client["orchestration.dispatchCommand"]({
            type: "message.dispatch",
            // What T3 assumes for the first message of `startThread`.
            createdBy: "user",
            creationSource: "web",
            commandId,
            threadId,
            messageId: crypto.randomUUID(),
            text,
            attachments: [],
            dispatchMode: {
              type: thread.activeRunId ? "queue_after_active" : "start_immediately",
            },
          }),
        );
      }),
      messages: (threadId) =>
        connection
          .request(
            HttpClientRequest.get(
              `/api/orchestration/threads/${encodeURIComponent(threadId)}/bounded`,
            ),
          )
          .pipe(
            Effect.flatMap(HttpClientResponse.schemaBodyJson(History)),
            Effect.mapError(toError),
            Effect.map(({ projection }) =>
              projection.visibleTurnItems.flatMap(({ item }) =>
                "messageId" in item && item.delivery !== "async"
                  ? [
                      {
                        id: item.messageId,
                        role: item.type === "user_message" ? "user" : "assistant",
                        text: item.text,
                        streaming: item.streaming ?? false,
                        updatedAt: item.updatedAt,
                      } as const,
                    ]
                  : [],
              ),
            ),
          ),
      threadChanges: listed.pipe(
        // Outside what is retried, or every new connection would announce every chat.
        Stream.mapAccum(
          (): ReadonlyMap<string, ServerThread> => new Map(),
          (known, threads) => [
            new Map(threads.map((thread) => [thread.id, thread])),
            threads.flatMap((thread): ReadonlyArray<ThreadChange> => {
              const previous = known.get(thread.id);
              return previous && isSame(previous, thread) ? [] : [{ thread, previous }];
            }),
          ],
        ),
      ),
      // On a connection of its own, whose first chats are never older than this call.
      waitForThread: (threadId) =>
        listed.pipe(
          Stream.mapEffect((threads) => {
            const thread = threads.find(({ id }) => id === threadId);
            return thread ? Effect.succeed(thread) : Effect.fail(noChat(threadId));
          }),
          Stream.filter(({ status }) => status !== "working"),
          Stream.runHead,
          // It has no end but an error.
          Effect.map(Option.getOrThrow),
        ),
      stopThread: (threadId) =>
        call((client, commandId) =>
          client["orchestration.dispatchCommand"]({ type: "thread.stop", commandId, threadId }),
        ),
    };
  }),
);

const planned = ClientError.make({ message: "T3Code.Client only works while the app runs" });

/** The client while a deploy evaluates the program, when no T3 Code is running. */
export const clientStub = Layer.succeed(Client, {
  projects: Effect.fail(planned),
  threads: Effect.fail(planned),
  models: Effect.fail(planned),
  startThread: () => Effect.fail(planned),
  sendMessage: () => Effect.fail(planned),
  messages: () => Effect.fail(planned),
  threadChanges: Stream.fail(planned),
  waitForThread: () => Effect.fail(planned),
  stopThread: () => Effect.fail(planned),
});
