import * as Cloudflare from "@alchemy.run/cloudflare";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import type { TraceData } from "effect/observability/OtlpTracer";
import * as Schedule from "effect/Schedule";
import { spansOf } from "./fixtures/Spans.ts";
import Worker from "./fixtures/TracesWorker.ts";

const providers = Cloudflare.providers();
const { test, beforeAll, afterAll, deploy, destroy } = Test.make({ providers });
const stack = Alchemy.Stack(
  "NanocodeTraces",
  { providers, state: Cloudflare.state() },
  Effect.gen(function* () {
    const worker = yield* Worker;
    return { url: worker.url.as<string>() };
  }),
);
const deployed = beforeAll(Effect.andThen(destroy(stack), deploy(stack)), { timeout: 120_000 });
afterAll.skipIf(!!process.env.NO_DESTROY)(destroy(stack));

const get = Effect.fn(function* (path: string, params: Record<string, string> = {}) {
  const { url } = yield* deployed;
  const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
  return yield* client.get(new URL(path, url).href, { urlParams: params }).pipe(
    Effect.flatMap((response) => response.text),
    // A new workers.dev name can answer 404 for half a minute.
    Effect.retry({ times: 20, schedule: Schedule.spaced("3 seconds") }),
  );
});

/**
 * Waits for the root span of a request, and returns every span of its trace. An
 * export that fails, as one can just after a deploy, is retried after a minute.
 */
const traceOf = (request: string) =>
  get("/batches").pipe(
    Effect.map((body) => {
      const spans = spansOf(JSON.parse(body) as TraceData[]);
      const roots = spans.filter((span) => span.attributes["nanocode.request.id"] === request);
      return { roots, spans: spans.filter((span) => span.traceId === roots[0]?.traceId) };
    }),
    Effect.repeat({
      until: ({ roots }) => roots.length > 0,
      schedule: Schedule.spaced("2 seconds"),
      times: 45,
    }),
  );

const options = {
  timeout: 200_000,
  exclusive: "nanocode:traces",
  tags: ["provider:cloudflare", "provider:nanocode", "live"],
};

const expectNested = ({ roots, spans }: Effect.Success<ReturnType<typeof traceOf>>) => {
  expect(roots).toHaveLength(1);
  const ids = new Set(spans.map((span) => span.spanId));
  expect(ids.size).toBe(spans.length);
  for (const span of spans) if (span !== roots[0]) expect(ids.has(span.parentSpanId!)).toBe(true);
  const spawn = spans.find((span) => span.name === "execute_tool spawn_agent")!;
  const child = spans.find((span) => span.name === "invoke_agent subagent")!;
  expect(child.parentSpanId).toBe(spawn.spanId);
  expect(roots[0]!.attributes["nanocode.status"]).toBe("completed");
};

test(
  "a Durable Object exports a turn with its subagent as one trace without text",
  Effect.gen(function* () {
    yield* get("/send", { id: "nested", text: "spawn-child" });
    const trace = yield* traceOf("nested");
    expectNested(trace);
    expect(trace.spans.filter((span) => span.name === "chat claude-haiku-5-5").length).toBe(5);
    expect(JSON.stringify(trace.spans)).not.toContain("spawn-child");
    expect(JSON.stringify(trace.spans)).not.toContain("child-ok");
  }),
  options,
);

test(
  "a turn that loses its Durable Object is still one trace",
  Effect.gen(function* () {
    yield* get("/send", { id: "evicted", text: "spawn-child evict-once" });
    const trace = yield* traceOf("evicted");
    expectNested(trace);
    expect(trace.spans.filter((span) => span.name === "execute_tool exec").length).toBe(2);
  }),
  options,
);

test(
  "an alarm sends a refused trace when the backend is back, with no request to the session",
  Effect.gen(function* () {
    yield* get("/offline", { on: "true" });
    yield* get("/send", { id: "offline", text: "hello" });
    yield* get("/refused").pipe(
      Effect.repeat({
        until: (count) => Number(count) > 0,
        schedule: Schedule.spaced("1 second"),
        times: 20,
      }),
    );
    expect(JSON.parse(yield* get("/history", { id: "offline" }))).toHaveLength(2);
    yield* get("/offline", { on: "false" });
    const { roots, spans } = yield* traceOf("offline");
    expect(roots).toHaveLength(1);
    expect(spans.map((span) => span.name).sort()).toEqual([
      "chat claude-haiku-5-5",
      "invoke_agent nanocode",
    ]);
  }),
  options,
);
