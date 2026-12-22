import * as Braintrust from "@alchemy.run/braintrust";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Gateway from "alchemy/Gateway";
import * as Output from "alchemy/Output";
import { Random } from "alchemy/Random";
import { SandboxGrantTypeId } from "alchemy/Sandbox";
import { StackName } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { sha256 } from "alchemy/Util/sha256";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { fixtureName } from "./bindings-worker.ts";

export const AccessToken = Random("BraintrustSandboxAccessToken");

const project = (id: string) =>
  Effect.gen(function* () {
    const name = `${id.toLowerCase()}-${yield* StackName}`;
    return yield* Braintrust.Project(id, { name: fixtureName(name, yield* Stage) });
  });

/** The project the sandbox may export to. */
export const Granted = project("SandboxTraces");
/** A project the same key can write to, which the sandbox was not given. */
export const Other = project("SandboxOther");

/** The trace writer's key is in the Worker's gateway; the Worker holds none. */
const Live = Braintrust.Traces.WriteHttp.pipe(
  Layer.provide(
    Gateway.only(Braintrust.Traces.Write).pipe(Layer.provide(Cloudflare.Workers.SandboxGateway)),
  ),
);

/** Answers with the environment a harness would give one command in a sandbox. */
export default class SandboxTracesWorker extends Cloudflare.Worker<SandboxTracesWorker>()(
  "SandboxTracesWorker",
  { main: import.meta.url, workersDev: true },
  Effect.gen(function* () {
    const token = yield* AccessToken;
    // `Gateway.only` withholds a secret the Worker's own code reads, so bind its digest.
    const digest = yield* Output.named(
      token.text.pipe(Output.mapEffect((text) => sha256(Redacted.value(text)))),
      "ACCESS_TOKEN_DIGEST",
    ).asEffect();
    const traces = yield* Braintrust.Traces.Write(yield* Granted);

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const sent = (request.headers.authorization ?? "").replace(/^Bearer /, "");
        if ((yield* sha256(sent)) !== (yield* digest)) {
          return HttpServerResponse.empty({ status: 401 });
        }
        const grant = traces[SandboxGrantTypeId];
        const { env } = yield* grant.sandbox({ OTEL_TRACES_EXPORTER: "otlp" });
        return yield* HttpServerResponse.json({ mention: yield* grant.mention, env });
      }).pipe(Effect.orDie),
    };
  }).pipe(Effect.provide(Live)),
) {}
