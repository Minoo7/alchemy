import * as Braintrust from "@alchemy.run/braintrust";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Logs from "@distilled.cloud/braintrust/logs";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import Worker, { TelemetryProject } from "./fixtures/telemetry-worker.ts";
import { logLevel } from "./helpers.ts";

const { test } = Test.make({
  providers: Layer.mergeAll(Braintrust.providers(), Cloudflare.providers()),
});

test.provider(
  "Telemetry sends a Worker's Effect spans to a project",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      yield* Effect.gen(function* () {
        const { url, projectId } = yield* stack.deploy(
          Effect.gen(function* () {
            const worker = yield* Worker;
            const project = yield* TelemetryProject;
            return { url: worker.url, projectId: project.id };
          }),
        );
        const { traceId, spanId } = yield* HttpClient.get(url!).pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap((response) => response.json),
          Effect.map((body) => body as { traceId: string; spanId: string }),
          Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 10 }),
        );
        const { events } = yield* Logs.createProjectLogFetch({
          project_id: projectId,
          limit: 50,
        }).pipe(
          Effect.repeat({
            until: ({ events }) => events.some(({ id }) => id === spanId),
            schedule: Schedule.spaced("2 seconds"),
            times: 15,
          }),
        );
        expect(events.find(({ id }) => id === spanId)).toMatchObject({
          root_span_id: traceId,
          span_attributes: { name: "chat", type: "llm" },
          metadata: { model: "gpt-5" },
        });
      }).pipe(Effect.ensuring(stack.destroy().pipe(Effect.orDie)));
    }).pipe(logLevel),
  {
    tags: [
      "provider:braintrust",
      "provider:braintrust:traces",
      "provider:cloudflare:worker",
      "live",
    ],
    timeout: 150_000,
  },
);
