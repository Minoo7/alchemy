import * as AI from "@alchemy.run/ai";
import { Worker, WorkerEnvironment } from "@alchemy.run/cloudflare/Workers/Worker";
import { Contracts } from "@alchemy.run/nanocode";
import { SplitSessions } from "@alchemy.run/nanocode/Cloudflare/SplitSessions";
import { describe, expect, test } from "@alchemy.run/test";
import * as Output from "alchemy/Output";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

class Notes extends AI.Process<Notes>()("child-boundary.v1", {}) {}

const logged = (seq: number, type: string, payload: unknown = {}) => ({
  seq,
  request_id: "turn/a",
  created_at: 0,
  event: { source: "agent", event: { type, payload } },
});

function client(fetch: (request: Request) => Promise<Response>) {
  const host = { workerName: Output.literal("runner"), bind: () => () => Effect.void };
  return SplitSessions(Notes, {
    runner: Worker,
    provider: "claude",
    model: "claude-haiku-5-5",
  }).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(Context.Service<Worker, typeof host>(Worker.Self.key), host),
        Layer.succeed(WorkerEnvironment, { child_boundary_v1NanocodeRunner: { fetch } }),
        RuntimeContext.phantom,
      ),
    ),
  );
}

describe("Child event boundary", { tags: ["unit", "provider:nanocode"] }, () => {
  test.effect("a session's history and status stop at the SDK's child boundary", () => {
    const reads: string[] = [];
    // The runner returns the session's own events, then its child's, in one page.
    const page = {
      events: [
        logged(100, "input.accepted", { kind: "prompt", input: "test" }),
        logged(140, "run.started"),
        logged(150, "assistant.message", { text: "ok" }),
        logged(160, "run.completed", { status: "completed" }),
        logged(Contracts.childSeqBase + 1, "run.started"),
        logged(Contracts.childSeqBase + 2, "assistant.message", { text: "child" }),
        logged(Contracts.childSeqBase + 3, "run.failed", { error: "child failed" }),
      ],
      has_more: true,
      next_cursor: Contracts.childSeqBase + 3,
    };
    return Effect.gen(function* () {
      const session = (yield* Notes).get("one");
      expect((yield* session.history()).items.map(({ item }) => item)).toEqual([
        { type: "user", text: "test" },
        { type: "assistant", text: "ok", toolCalls: [] },
      ]);
      const status = yield* session.status;
      expect(status).toMatchObject({ status: "idle", stopReason: "end_turn", queued: [] });
      expect(status.error).toBeUndefined();
      // Neither read asks for events past the boundary.
      expect(reads).toEqual(["0", "0"]);
    }).pipe(
      Effect.provide(
        client(async (request) => {
          const after = new URL(request.url).searchParams.get("after");
          if (after !== null) reads.push(after);
          return Response.json(page);
        }),
      ),
    );
  });
});
