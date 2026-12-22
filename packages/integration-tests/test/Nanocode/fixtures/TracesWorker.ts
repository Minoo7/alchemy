import * as AI from "@alchemy.run/ai";
import * as AICloudflare from "@alchemy.run/ai/Cloudflare";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { harness, nativeModel } from "@alchemy.run/nanocode";
import { DurableObjectStorage } from "@alchemy.run/nanocode/Cloudflare";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import type { TraceData } from "effect/observability/OtlpTracer";
import { children } from "./Children.ts";

/** Stores what the harness exports, and refuses it while offline. */
class Collector extends Cloudflare.DurableObject<Collector>()(
  "Collector",
  Effect.gen(function* () {
    const { storage } = yield* Cloudflare.DurableObjectState;
    const refused = storage.get<number>("refused").pipe(Effect.map((n) => n ?? 0));
    return Effect.succeed({
      offline: (offline: boolean) => storage.put("offline", offline),
      refused: () => refused,
      batches: () =>
        storage.list<string>({ prefix: "batch:" }).pipe(Effect.map((all) => [...all.values()])),
      add: Effect.fn(function* (batch: string) {
        if (yield* storage.get<boolean>("offline")) {
          yield* storage.put("refused", (yield* refused) + 1);
          return false;
        }
        const count = (yield* storage.get<number>("count")) ?? 0;
        yield* storage.put({
          count: count + 1,
          [`batch:${String(count).padStart(6, "0")}`]: batch,
        });
        return true;
      }),
    });
  }),
) {}

class Traced extends AI.Model<Traced>()("traced") {}
class Lead extends AI.Process<Lead>()("Lead", {}) {}

// A prompt with evict-once loses its Durable Object as the model is asked again.
const TracedLive = Layer.unwrap(
  Effect.gen(function* () {
    const state = yield* Effect.serviceOption(Cloudflare.DurableObjectState);
    return nativeModel(Traced, {
      provider: "claude",
      model: "claude-haiku-5-5",
      code_mode: true,
      claude_orchestration: "code_mode",
      subagents: true,
      subagent_budgets: true,
      dispatch: async (request, ...rest) => {
        const body = new TextDecoder().decode(request.body as Uint8Array);
        if (state._tag === "Some" && body.includes("evict-once") && body.includes("tool_result")) {
          const { storage, abort } = state.value;
          await Effect.runPromise(
            Effect.gen(function* () {
              if (yield* storage.get<boolean>("evicted")) return;
              yield* storage.put("evicted", true);
              yield* storage.sync();
              yield* abort("Evict during a turn");
              return yield* Effect.never;
            }).pipe(Effect.provide(RuntimeContext.phantom)),
          );
        }
        return children(request, ...rest);
      },
    });
  }),
);

const Traces = Layer.unwrap(
  Effect.gen(function* () {
    const collectors = yield* Collector;
    return harness({
      traces: {
        export: (data: TraceData) =>
          collectors
            .getByName("all")
            .add(JSON.stringify(data))
            .pipe(
              Effect.flatMap((stored) =>
                stored ? Effect.void : Effect.fail(new Error("The collector is offline")),
              ),
            ),
      },
    }).pipe(Layer.provide(DurableObjectStorage()));
  }),
);

const Leads = AICloudflare.DurableObjectSessions(
  Lead.toLayer({ description: "Delegate work." })`Delegate what you are asked.`.pipe(
    Layer.provide(
      Layer.mergeAll(Traces, AI.DefaultModel(Traced).pipe(Layer.provideMerge(TracedLive))),
    ),
  ),
);

export default class TracesWorker extends Cloudflare.Worker<TracesWorker>()(
  "NanocodeTraces",
  { main: import.meta.url },
  Effect.gen(function* () {
    const lead = yield* Lead;
    const collectors = yield* Collector;
    return {
      fetch: Effect.gen(function* () {
        const { pathname, searchParams } = new URL((yield* HttpServerRequest).url, "http://local");
        const collector = collectors.getByName("all");
        switch (pathname) {
          case "/send": {
            const id = searchParams.get("id")!;
            yield* lead.get(id).send(searchParams.get("text")!, { requestId: id });
            return HttpServerResponse.text("accepted");
          }
          case "/offline":
            yield* collector.offline(searchParams.get("on") === "true");
            return HttpServerResponse.text("ok");
          case "/refused":
            return yield* HttpServerResponse.json(yield* collector.refused());
          case "/history":
            return yield* HttpServerResponse.json(
              (yield* lead.get(searchParams.get("id")!).history()).items,
            );
          case "/batches":
            return yield* HttpServerResponse.json(
              (yield* collector.batches()).map((batch) => JSON.parse(batch)),
            );
        }
        return HttpServerResponse.text("ok");
      }).pipe(Effect.orDie),
    };
  }).pipe(Effect.provide(Leads)),
) {}
