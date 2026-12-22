import { Database } from "bun:sqlite";
import * as AI from "@alchemy.run/ai";
import { harness, Harness, nativeModel, type TraceOptions } from "@alchemy.run/nanocode";
import { SqliteStorage } from "@alchemy.run/nanocode/Bun";
import { describe, expect, test } from "@alchemy.run/test";
import * as BunServices from "@effect/platform-bun/BunServices";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type { TraceData } from "effect/observability/OtlpTracer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import { children } from "./fixtures/Children.ts";
import { Canned, cannedLive } from "./fixtures/Notes.ts";
import { spansOf } from "./fixtures/Spans.ts";

/** Collects what a harness exports, and waits for the root span that ends each trace. */
const collector = (fail: () => boolean = () => false) => {
  const batches: TraceData[] = [];
  const attempted = Deferred.makeUnsafe<void>();
  const done = Deferred.makeUnsafe<void>();
  return {
    spans: Effect.map(Deferred.await(done), () => spansOf(batches)),
    attempted: Deferred.await(attempted),
    batches,
    export: ((data) =>
      Effect.suspend(() => {
        Deferred.doneUnsafe(attempted, Effect.void);
        if (fail()) return Effect.fail(new Error("offline"));
        batches.push(data);
        if (spansOf([data]).some((span) => span.parentSpanId === undefined))
          Deferred.doneUnsafe(done, Effect.void);
        return Effect.void;
      })) satisfies TraceOptions["export"],
  };
};

const nativeWith = (dispatch: typeof children) =>
  nativeModel(Canned, {
    provider: "claude",
    model: "claude-haiku-5-5",
    code_mode: true,
    claude_orchestration: "code_mode",
    subagents: true,
    subagent_budgets: true,
    dispatch,
  });
const native = nativeWith(children);

const live = (
  traces: TraceOptions,
  model: typeof native = cannedLive(Effect.void),
  database = ":memory:",
) =>
  Layer.mergeAll(harness({ traces }), RuntimeContext.phantom, model).pipe(
    Layer.provide(SqliteStorage(database)),
  );

const open = (name: string) =>
  Effect.map(Harness({ models: [Canned] }), (sessions) => sessions.session(name));

describe("Nanocode traces", { tags: ["provider:nanocode", "unit"] }, () => {
  test.live(
    "a turn is one trace of its model calls, nested tool calls and subagents",
    () => {
      const sink = collector();
      return Effect.gen(function* () {
        const session = yield* open("nested");
        yield* session.prompt("spawn-child", { requestId: "first" });
        const spans = yield* sink.spans;
        const root = spans.find((span) => span.parentSpanId === undefined)!;
        const named = (name: string, parent: string) =>
          spans.filter((span) => span.name === name && span.parentSpanId === parent);

        expect(yield* session.trace("first")).toEqual({
          traceId: root.traceId,
          spanId: root.spanId,
        });
        expect(new Set(spans.map((span) => span.traceId)).size).toBe(1);
        expect(new Set(spans.map((span) => span.spanId)).size).toBe(spans.length);
        expect(root.attributes).toMatchObject({
          "gen_ai.operation.name": "invoke_agent",
          "nanocode.request.id": "first",
          "nanocode.status": "completed",
        });
        expect(root.attributes["gen_ai.input.messages"]).toContain("spawn-child");

        const models = named("chat claude-haiku-5-5", root.spanId);
        // The parent answers once more when its child completes.
        expect(models).toHaveLength(3);
        expect(models[0]!.attributes).toMatchObject({
          "gen_ai.operation.name": "chat",
          "gen_ai.provider.name": "anthropic",
          "gen_ai.request.model": "claude-haiku-5-5",
          "gen_ai.usage.input_tokens": 1000,
          "gen_ai.usage.output_tokens": 1000,
          "test.prompt": "v1",
        });
        expect(models[0]!.attributes["gen_ai.output.messages"]).toContain("tool_call");
        expect(models[1]!.attributes["gen_ai.output.messages"]).toContain("done");

        const [cell] = named("execute_tool exec", root.spanId);
        const [spawn] = named("execute_tool spawn_agent", cell!.spanId);
        const [child] = named("invoke_agent subagent", spawn!.spanId);
        expect(child!.attributes["nanocode.status"]).toBe("completed");
        expect(child!.attributes["gen_ai.output.messages"]).toContain("child-ok");
        const calls = named("chat claude-haiku-5-5", child!.spanId);
        expect(calls).toHaveLength(2);
        expect(calls[0]!.attributes["test.prompt"]).toBeUndefined();
        const [childCell] = named("execute_tool exec", child!.spanId);
        expect(named("execute_tool submit_result", childCell!.spanId)).toHaveLength(1);

        for (const span of spans)
          expect(BigInt(span.endTimeUnixNano)).toBeGreaterThanOrEqual(
            BigInt(span.startTimeUnixNano),
          );
      }).pipe(
        Effect.provide(
          live(
            { export: sink.export, content: true, attributes: () => ({ "test.prompt": "v1" }) },
            native,
          ),
        ),
      );
    },
    { timeout: 30_000 },
  );

  test.live("without content, a trace has names, times and counts only", () => {
    const sink = collector();
    return Effect.gen(function* () {
      const session = yield* open("private-name");
      yield* session.prompt("spawn-child");
      const spans = yield* sink.spans;
      expect(spans.length).toBeGreaterThan(5);
      const exported = JSON.stringify(sink.batches);
      for (const text of [
        "private-name",
        "spawn-child",
        "child-ok",
        "Return the child marker",
        "done",
        "messages",
        "arguments",
      ])
        expect(exported).not.toContain(text);
    }).pipe(Effect.provide(live({ export: sink.export }, native)));
  });

  test.live("a redactor decides each text, and drops it when it throws", () => {
    const sink = collector();
    return Effect.gen(function* () {
      yield* (yield* open("redacted")).prompt("my secret");
      const root = (yield* sink.spans).find((span) => span.parentSpanId === undefined)!;
      expect(root.attributes["gen_ai.input.messages"]).toContain("my [redacted]");
      expect(root.attributes["gen_ai.output.messages"]).toBeUndefined();
      const exported = JSON.stringify(sink.batches);
      expect(exported).not.toContain("secret");
      expect(exported).not.toContain("Noted.");
    }).pipe(
      Effect.provide(
        live({
          export: sink.export,
          content: ({ kind, text }) => {
            if (kind !== "prompt") throw new Error("unexpected text");
            return text.replace("secret", "[redacted]");
          },
        }),
      ),
    );
  });

  test.live("a repeated request is traced once", () => {
    const sink = collector();
    return Effect.gen(function* () {
      const session = yield* open("repeat");
      yield* session.prompt("hello", { requestId: "once" });
      const spans = yield* sink.spans;
      yield* session.prompt("hello", { requestId: "once" });
      yield* session.prompt("again", { requestId: "twice" });
      expect(spans.map((span) => span.name)).toEqual(["chat canned", "invoke_agent nanocode"]);
      const roots = spansOf(sink.batches).filter((span) => span.parentSpanId === undefined);
      expect(
        roots.filter((span) => span.attributes["nanocode.request.id"] === "once"),
      ).toHaveLength(1);
    }).pipe(Effect.provide(live({ export: sink.export })));
  });

  test.live("a failed export never fails the turn, and is sent when the session reopens", () =>
    Effect.gen(function* () {
      const database = `${yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()}/traces.db`;
      const offline = collector(() => true);
      const online = collector();
      const ids = yield* Effect.gen(function* () {
        const session = yield* open("offline");
        expect((yield* session.prompt("hello", { requestId: "one" })).text).toBe("Noted.");
        yield* offline.attempted;
        return yield* session.trace("one");
      }).pipe(Effect.provide(live({ export: offline.export }, undefined, database)));
      const spans = yield* Effect.gen(function* () {
        yield* (yield* open("offline")).prompt("again", { requestId: "two" });
        return yield* online.spans;
      }).pipe(Effect.provide(live({ export: online.export }, undefined, database)));
      expect(spans).toContainEqual(expect.objectContaining({ ...ids, parentSpanId: undefined }));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  test.live("a stricter content policy applies to a trace stored under a looser one", () =>
    Effect.gen(function* () {
      const database = `${yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()}/traces.db`;
      const offline = collector(() => true);
      const online = collector();
      yield* Effect.gen(function* () {
        yield* (yield* open("policy")).prompt("old secret", { requestId: "one" });
        yield* offline.attempted;
      }).pipe(Effect.provide(live({ export: offline.export, content: true }, undefined, database)));
      yield* Effect.gen(function* () {
        yield* (yield* open("policy")).prompt("new secret", { requestId: "two" });
        const spans = yield* online.spans;
        expect(spans.map((span) => span.attributes["nanocode.request.id"])).toContain("one");
        expect(JSON.stringify(online.batches)).not.toContain("secret");
      }).pipe(Effect.provide(live({ export: online.export }, undefined, database)));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  test.live("a backend that times out is asked once per delivery", () =>
    Effect.gen(function* () {
      const database = `${yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()}/traces.db`;
      const offline = collector(() => true);
      yield* Effect.gen(function* () {
        const session = yield* open("stalled");
        for (const requestId of ["one", "two", "three"]) yield* session.prompt("hi", { requestId });
      }).pipe(Effect.provide(live({ export: offline.export }, undefined, database)));
      let asked = 0;
      const stalled = () =>
        Effect.suspend(() => {
          asked++;
          return Effect.fail(new Cause.TimeoutError());
        });
      yield* Effect.gen(function* () {
        yield* (yield* open("stalled")).snapshot;
      }).pipe(Effect.provide(live({ export: stalled }, undefined, database)));
      expect(asked).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  test.live("attributes that throw never fail a session", () => {
    const sink = collector();
    return Effect.gen(function* () {
      expect((yield* (yield* open("attributes")).prompt("hello")).text).toBe("Noted.");
      expect(yield* sink.spans).toHaveLength(2);
    }).pipe(
      Effect.provide(
        live({
          export: sink.export,
          attributes: () => {
            throw new Error("no prompt saved");
          },
        }),
      ),
    );
  });

  test.live("a failed subagent ends its span with the error", () => {
    const sink = collector();
    const failing = nativeWith(async (request, ...rest) => {
      const body = new TextDecoder().decode(request.body as Uint8Array);
      const last = JSON.stringify(JSON.parse(body).messages.at(-1));
      return last.includes("Return the child marker.") && !last.includes("tool_result")
        ? Response.json(
            { type: "error", error: { type: "invalid_request_error", message: "child refused" } },
            { status: 400 },
          )
        : children(request, ...rest);
    });
    return Effect.gen(function* () {
      yield* (yield* open("child")).prompt("spawn-child");
      const child = (yield* sink.spans).find((span) => span.name === "invoke_agent subagent")!;
      expect(child.attributes["nanocode.status"]).toBe("failed");
      expect(child.attributes["error.type"]).toBe("subagent_error");
      expect(child.status.code).toBe(2);
      expect(child.status.message).toContain("child refused");
    }).pipe(Effect.provide(live({ export: sink.export, content: true }, failing)));
  });

  test.live("a tool name a script made up is not exported", () => {
    const sink = collector();
    return Effect.gen(function* () {
      yield* (yield* open("names")).prompt("call-missing");
      const spans = yield* sink.spans;
      expect(spans.map((span) => span.name)).toContain("execute_tool unknown");
      expect(JSON.stringify(sink.batches)).not.toContain("patient name");
    }).pipe(Effect.provide(live({ export: sink.export }, native)));
  });

  test.live("a session deleted while it is exported sends nothing more", () => {
    const started = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    let asked = 0;
    const slow = () =>
      Effect.suspend(() => {
        asked++;
        Deferred.doneUnsafe(started, Effect.void);
        return Deferred.await(release);
      });
    return Effect.gen(function* () {
      const session = yield* open("gone");
      yield* session.prompt("one", { requestId: "one" });
      yield* Deferred.await(started);
      yield* session.prompt("two", { requestId: "two" });
      yield* session.delete;
      yield* Deferred.succeed(release, undefined);
      yield* Effect.sleep("200 millis");
      expect(asked).toBe(1);
    }).pipe(Effect.provide(live({ export: slow })));
  });

  test.live("deleting a session mid-turn leaves nothing of its trace", () =>
    Effect.gen(function* () {
      const file = `${yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()}/traces.db`;
      const offline = collector(() => true);
      yield* Effect.gen(function* () {
        const session = yield* open("deleted");
        yield* session.prompt("keep-me-out", { requestId: "one" });
        yield* session.send("keep-me-out");
        yield* session.delete;
      }).pipe(Effect.provide(live({ export: offline.export, content: true }, undefined, file)));
      const tables = yield* Effect.acquireUseRelease(
        Effect.sync(() => new Database(file, { readonly: true })),
        (db) => Effect.sync(() => db.query("SELECT name FROM sqlite_master").values().flat()),
        (db) => Effect.sync(() => db.close()),
      );
      expect(tables.filter((name) => String(name).endsWith("traces"))).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  test.live("a failed model call ends its span and the turn's with the error", () => {
    const sink = collector();
    const refused = nativeModel(Canned, {
      provider: "claude",
      model: "claude-haiku-5-5",
      code_mode: false,
      egress: { type: "direct", apiKey: Redacted.make("test-key") },
      fetch: async () =>
        Response.json({ error: { code: 400, message: "bad request" } }, { status: 400 }),
    });
    return Effect.gen(function* () {
      const error = yield* (yield* open("refused")).prompt("hello").pipe(Effect.flip);
      expect(error.message).toContain("bad request");
      const spans = yield* sink.spans;
      expect(spans.map((span) => span.name)).toEqual([
        "chat claude-haiku-5-5",
        "invoke_agent nanocode",
      ]);
      for (const { status } of spans) {
        expect(status.code).toBe(2);
        expect(status.message).toContain("bad request");
      }
      expect(spans[1]!.attributes["nanocode.status"]).toBe("failed");
    }).pipe(Effect.provide(live({ export: sink.export, content: true }, refused)));
  });

  for (const [mode, tool, models] of [
    ["receipt", "charge", 3],
    ["codex", "exec", 2],
  ] as const)
    test.live(
      `a ${mode} turn resumed after a crash is one trace with every model call`,
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.makeTempDirectoryScoped();
          const file = path.join(dir, "traces");
          const script = path.join(import.meta.dir, "fixtures/Crash.ts");
          const run = Effect.promise(
            (signal) =>
              Bun.spawn([process.execPath, script, path.join(dir, "db"), mode, "tenant", file], {
                timeout: 20_000,
                signal,
              }).exited,
          );
          expect(yield* run).toBe(23);
          expect(yield* fs.exists(file)).toBe(false);
          expect(yield* run).toBe(0);
          const spans = spansOf(
            (yield* fs.readFileString(file))
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line) as TraceData),
          );
          expect(new Set(spans.map((span) => span.traceId)).size).toBe(1);
          expect(new Set(spans.map((span) => span.spanId)).size).toBe(spans.length);
          expect(spans.filter((span) => span.name.startsWith("chat "))).toHaveLength(models);
          expect(spans.filter((span) => span.parentSpanId === undefined)).toHaveLength(1);
          const calls = spans.filter((span) => span.name === `execute_tool ${tool}`);
          expect(calls.at(-1)!.status.code).toBe(2);
          expect(calls.at(-1)!.status.message).not.toBe("");
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
      { timeout: 50_000 },
    );
});
