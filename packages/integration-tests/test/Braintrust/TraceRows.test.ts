import * as Braintrust from "@alchemy.run/braintrust";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Logs from "@distilled.cloud/braintrust/logs";
import { StackName } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { TraceData } from "effect/observability/OtlpTracer";
import * as Schedule from "effect/Schedule";
import { fixtureName } from "./fixtures/bindings-worker.ts";
import { logLevel } from "./helpers.ts";

const { test } = Test.make({ providers: Braintrust.providers() });

type Span = TraceData["resourceSpans"][number]["scopeSpans"][number]["spans"][number];

const hex = (bytes: number) =>
  Effect.sync(() =>
    Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join(""),
  );

const text = (attributes: Record<string, string>) =>
  Object.entries(attributes).map(([key, stringValue]) => ({ key, value: { stringValue } }));

const count = (attributes: Record<string, number>) =>
  Object.entries(attributes).map(([key, intValue]) => ({ key, value: { intValue } }));

// What durable trace delivery relies on, none of which Braintrust documents.
test.provider(
  "an exported span is one row, replaced when it is exported again",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      yield* Effect.gen(function* () {
        const { projectId, prompt } = yield* stack.deploy(
          Effect.gen(function* () {
            const project = yield* Braintrust.Project("TraceRowsProject", {
              name: fixtureName(`trace-rows-${yield* StackName}`, yield* Stage),
            });
            const prompt = yield* Braintrust.Prompt("TraceRowsPrompt", {
              project_id: project.id,
              name: "Trace rows prompt",
              slug: "trace-rows-prompt",
              prompt_data: {
                prompt: { type: "chat", messages: [{ role: "system", content: "Be brief." }] },
              },
            });
            return { projectId: project.id, prompt };
          }),
        );

        const now = BigInt(yield* Clock.currentTimeMillis) * 1_000_000n;
        const [traceId, rootId, modelId] = yield* Effect.all([hex(16), hex(8), hex(8)]);
        const span = (
          spanId: string,
          parentSpanId: string | undefined,
          name: string,
          attributes: Span["attributes"],
        ): Span => ({
          traceId,
          spanId,
          parentSpanId,
          name,
          kind: 1,
          startTimeUnixNano: String(now),
          endTimeUnixNano: String(now + 2_000_000_000n),
          attributes,
          droppedAttributesCount: 0,
          events: [],
          droppedEventsCount: 0,
          status: { code: 1 },
          links: [],
          droppedLinksCount: 0,
        });
        const send = (value: Span) =>
          Logs.exportOtelTraces({
            parent: `project_id:${projectId}`,
            resourceSpans: [
              {
                resource: { attributes: [], droppedAttributesCount: 0 },
                scopeSpans: [{ scope: { name: "alchemy-test" }, spans: [value] }],
              },
            ],
          });
        const rows = (until: (events: Logs.FetchProjectLogsEventsResponse["events"]) => boolean) =>
          Logs.createProjectLogFetch({ project_id: projectId, limit: 50 }).pipe(
            Effect.map(({ events }) => events),
            Effect.repeat({ until, schedule: Schedule.spaced("2 seconds"), times: 20 }),
          );
        const turn = (output: string) =>
          span(
            rootId,
            undefined,
            "turn",
            text({ "braintrust.span_attributes": '{"type":"task"}', "braintrust.output": output }),
          );

        // The child arrives before its root.
        yield* send(
          span(modelId, rootId, "chat", [
            ...text({
              "gen_ai.operation.name": "chat",
              "gen_ai.request.model": "claude-sonnet-4-5",
              "braintrust.input_json": '[{"role":"user","content":"ping"}]',
              "braintrust.metrics": '{"time_to_first_token":0.4,"estimated_cost":0.0123}',
              ...Braintrust.Prompts.attribution(prompt),
            }),
            ...count({
              "gen_ai.usage.input_tokens": 100,
              "gen_ai.usage.output_tokens": 10,
              "gen_ai.usage.cache_read.input_tokens": 40,
              "gen_ai.usage.cache_write.input_tokens": 5,
            }),
          ]),
        );
        yield* send(turn("first"));

        const stored = yield* rows((events) => events.length >= 2);
        expect(stored.find(({ id }) => id === rootId)).toMatchObject({
          span_id: rootId,
          root_span_id: traceId,
          is_root: true,
          output: "first",
          span_attributes: { type: "task" },
        });
        expect(stored.find(({ id }) => id === modelId)).toMatchObject({
          span_parents: [rootId],
          root_span_id: traceId,
          input: [{ role: "user", content: "ping" }],
          span_attributes: { type: "llm" },
          metadata: {
            model: "claude-sonnet-4-5",
            prompt: { id: prompt.id, project_id: projectId, version: prompt._xact_id },
          },
          origin: { object_type: "prompt", object_id: projectId, id: prompt.id },
          metrics: {
            prompt_tokens: 100,
            completion_tokens: 10,
            prompt_cached_tokens: 40,
            prompt_cache_creation_tokens: 5,
            time_to_first_token: 0.4,
            estimated_cost: 0.0123,
          },
        });

        yield* Logs.createProjectLogFeedback({
          project_id: projectId,
          feedback: [{ id: rootId, scores: { quality: 1 }, source: "external" }],
        });
        yield* rows((events) => events.some((event) => event.scores?.quality === 1));

        yield* send(turn("second"));
        const replaced = yield* rows((events) => events.some(({ output }) => output === "second"));
        expect(replaced.length).toBe(2);
        expect(replaced.find(({ id }) => id === rootId)?.scores).toBeNull();
      }).pipe(Effect.ensuring(stack.destroy().pipe(Effect.orDie)));
    }).pipe(logLevel),
  { tags: ["provider:braintrust", "provider:braintrust:traces", "live"], timeout: 120_000 },
);
