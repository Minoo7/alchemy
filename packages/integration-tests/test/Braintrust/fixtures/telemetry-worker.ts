import * as Braintrust from "@alchemy.run/braintrust";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { StackName } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { fixtureName } from "./bindings-worker.ts";

export const TelemetryProject = Effect.gen(function* () {
  return yield* Braintrust.Project("TelemetryProject", {
    name: fixtureName(`telemetry-${yield* StackName}`, yield* Stage),
  });
});

export default class TelemetryWorker extends Cloudflare.Worker<TelemetryWorker>()(
  "BraintrustTelemetryWorker",
  { main: import.meta.url },
  Effect.gen(function* () {
    return {
      fetch: Effect.gen(function* () {
        const span = yield* Effect.currentSpan.pipe(
          Effect.withSpan("chat", {
            attributes: { "gen_ai.operation.name": "chat", "gen_ai.request.model": "gpt-5" },
          }),
          Effect.orDie,
        );
        return yield* HttpServerResponse.json({ traceId: span.traceId, spanId: span.spanId });
      }).pipe(Effect.orDie),
    };
  }).pipe(Effect.provide(Braintrust.Telemetry({ project: TelemetryProject }))),
) {}
