import { Credentials } from "@distilled.cloud/braintrust/Credentials";
import * as Binding from "alchemy/Binding";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import type { HttpClientError } from "effect/http/HttpClientError";
import * as Request from "effect/http/HttpClientRequest";
import * as Response from "effect/http/HttpClientResponse";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as Layer from "effect/Layer";
import * as OtlpSerialization from "effect/observability/OtlpSerialization";
import type { TraceData } from "effect/observability/OtlpTracer";
import * as Redacted from "effect/Redacted";
import { bindBraintrust } from "../BraintrustBindings.ts";
import type { Project } from "../Project.ts";

export type ExportResult = "accepted" | "partial";

/**
 * Forward an existing OTLP batch with its original span IDs and timestamps.
 * Only a full acknowledgement confirms acceptance of every span.
 *
 * @binding
 * @product Traces
 */
export interface Export extends Binding.Service<
  Export,
  "Braintrust.Traces.Export",
  (
    project: Pick<Project, "id">,
  ) => Effect.Effect<
    (data: TraceData) => Effect.Effect<ExportResult, HttpClientError, RuntimeContext>
  >
> {}
export const Export = Binding.Service<Export>("Braintrust.Traces.Export");

// OTLP uses a binary endpoint outside the generated Braintrust REST API.
const send = Effect.fnUntraced(function* (projectId: string, data: TraceData) {
  const { apiKey, apiBaseUrl } = yield* yield* Credentials;
  const encoder = yield* OtlpSerialization.OtlpSerialization;
  const response = yield* Request.post(apiBaseUrl + "/otel/v1/traces").pipe(
    Request.bearerToken(Redacted.value(apiKey)),
    Request.setHeader("x-bt-parent", "project_id:" + projectId),
    Request.setBody(encoder.traces(data)),
    HttpClient.execute,
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
  );
  const body = yield* response.arrayBuffer.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kilobytes(16)),
  );
  yield* Response.filterStatusOk(response);
  // A full protobuf response is empty. Treat unknown or partial responses
  // conservatively, since OTLP does not identify individual rejected spans.
  return body.byteLength === 0 || new TextDecoder().decode(body).trim() === "{}"
    ? ("accepted" as const)
    : ("partial" as const);
}, Effect.provide(OtlpSerialization.layerProtobuf));

export const ExportHttp = Layer.effect(
  Export,
  Effect.gen(function* () {
    const auth = yield* bindBraintrust;
    return Effect.fn(function* (project: Pick<Project, "id">) {
      const projectId = yield* project.id.asEffect();
      return Effect.fnUntraced(function* (data: TraceData) {
        return yield* auth.authorize(send(yield* projectId, data));
      });
    });
  }),
);
