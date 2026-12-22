import * as Logs from "@distilled.cloud/braintrust/logs";
import * as Binding from "alchemy/Binding";
import * as Gateway from "alchemy/Gateway";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import { type SandboxGrantable, SandboxGrantTypeId } from "alchemy/Sandbox";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { TraceData } from "effect/observability/OtlpTracer";
import * as Redacted from "effect/Redacted";
import { bindBraintrust } from "../BraintrustBindings.ts";
import type { FeedbackProjectLogsRequest } from "../Logs/Feedback.ts";
import type { InsertProjectLogsRequest } from "../Logs/Insert.ts";
import type { ProjectReference } from "../Project.ts";
import { feedbackTransport, writeTransport } from "../Transport.ts";

/**
 * Braintrust's answer to an OTLP export.
 *
 * - `Accepted`: every span was stored. `warning` carries a message the server
 *   attached to a full acceptance.
 * - `Partial`: the server rejected `rejectedSpans` of the batch. OTLP does not
 *   say which, so treat the whole batch as unconfirmed.
 */
export type ExportAcknowledgement =
  | { readonly _tag: "Accepted"; readonly warning?: string }
  | { readonly _tag: "Partial"; readonly rejectedSpans: number; readonly errorMessage?: string };

/**
 * The trace writes of one project. As a sandbox grant, it lets a program in
 * the sandbox export its own OpenTelemetry traces to the project.
 */
export interface TraceWriter extends SandboxGrantable {
  /**
   * Export OTLP spans, with their own trace and span IDs and timestamps, to
   * the project's logs. `data` is what Effect's OTLP exporter batches.
   *
   * A span's row ID is its span ID. Exporting the span again replaces that
   * row: it is never duplicated, but feedback already on it is lost.
   */
  readonly export: (
    data: TraceData,
  ) => Effect.Effect<
    ExportAcknowledgement,
    Logs.ExportOtelTracesError | Cause.TimeoutError,
    RuntimeContext
  >;
  /** Insert log events into the project. */
  readonly insert: (
    request: InsertProjectLogsRequest,
  ) => Effect.Effect<
    Logs.InsertEventsResponse,
    Logs.CreateProjectLogInsertError | Cause.TimeoutError,
    RuntimeContext
  >;
  /**
   * Attach feedback to logged events, or to an exported span by its span ID.
   * Sent once: never retried, never redirected.
   */
  readonly feedback: (
    request: FeedbackProjectLogsRequest,
  ) => Effect.Effect<
    Logs.FeedbackResponseSchema,
    Logs.CreateProjectLogFeedbackError | Cause.TimeoutError,
    RuntimeContext
  >;
}

/**
 * Write traces, log events and feedback to a Braintrust project from a
 * deployed Worker or Function, with one credential.
 *
 * Writes reject redirects by default, so a span batch is never sent to a
 * second origin. Feedback is also never retried, so a score is never recorded
 * twice. Set the retry and timeout of the group with
 * `Braintrust.transport`.
 *
 * ### Exporting Effect traces
 * **Example:** Forward a batch to an existing project
 * ```typescript
 * const project = Braintrust.Project.external(projectId);
 * const traces = yield* Braintrust.Traces.Write(project);
 * const ack = yield* traces.export(batch);
 * if (ack._tag === "Partial") {
 *   yield* Effect.logWarning(`${ack.rejectedSpans} spans rejected`);
 * }
 * ```
 *
 * ### Scoping the writer
 * **Example:** A writer key and a bounded transport for this group
 * ```typescript
 * Braintrust.Traces.WriteHttp.pipe(
 *   Layer.provide(
 *     Braintrust.runtimeCredentials({
 *       apiKey: writerKey,
 *       apiKeyBinding: "BRAINTRUST_TRACE_WRITER",
 *     }),
 *   ),
 *   Layer.provide(Braintrust.transport({ retry: false, timeout: "2 seconds" })),
 * );
 * ```
 *
 * ### Tracing a program in a sandbox
 * An agent or CLI that exports OpenTelemetry traces itself can send them to the
 * project without holding a Braintrust key. Behind a sandbox gateway, the
 * binding's grant adds the standard `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`,
 * `OTEL_EXPORTER_OTLP_TRACES_HEADERS` and `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL`
 * variables to a command. They point at the gateway, which adds the key and the
 * project and forwards trace exports only.
 *
 * The protocol is `http/protobuf` unless the command already sets `http/json`.
 * The variables hold one endpoint, so a command given two projects exports to
 * the last one only.
 *
 * The headers carry a gateway token that expires 15 minutes after the grant is
 * read. A command that runs longer loses the spans it exports after that.
 *
 * The gateway does not read the spans it forwards, so:
 *
 * - The program decides what they contain. Claude Code leaves prompts and tool
 *   input out by default, but puts the signed-in user's email and account IDs
 *   on every span.
 * - A span can name another project. Braintrust files a span with a
 *   `braintrust.parent` attribute under the project it names, whatever project
 *   the binding is for, if the key can write there. For a sandbox you don't
 *   trust, bind a key whose permissions cover only this project.
 *
 * **Example:** Trace Claude Code
 * ```typescript
 * const traces = yield* Braintrust.Traces.Write(project);
 *
 * // For each command. A harness that runs an `AI.Process` does this for you.
 * const { env } = yield* traces[SandboxGrantTypeId].sandbox({
 *   CLAUDE_CODE_ENABLE_TELEMETRY: "1",
 *   CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: "1",
 *   OTEL_TRACES_EXPORTER: "otlp",
 * });
 * yield* sandbox.exec(["claude", "-p", "Fix the failing test"], { env });
 * ```
 *
 * **Example:** Keep the key in a Worker's gateway
 * ```typescript
 * Braintrust.Traces.WriteHttp.pipe(
 *   Layer.provide(
 *     Gateway.only(Braintrust.Traces.Write).pipe(
 *       Layer.provide(Cloudflare.Workers.SandboxGateway),
 *     ),
 *   ),
 * );
 * ```
 *
 * @binding
 * @product Traces
 */
export interface Write extends Binding.Service<
  Write,
  "Braintrust.Traces.Write",
  (project: ProjectReference) => Effect.Effect<TraceWriter>
> {}
export const Write = Binding.Service<Write>("Braintrust.Traces.Write");

const acknowledge = ({ partialSuccess }: Logs.ExportOtelTracesResponse): ExportAcknowledgement => {
  const rejectedSpans = partialSuccess?.rejectedSpans ?? 0;
  const message = partialSuccess?.errorMessage || undefined;
  if (rejectedSpans > 0) return { _tag: "Partial", rejectedSpans, errorMessage: message };
  return message === undefined ? { _tag: "Accepted" } : { _tag: "Accepted", warning: message };
};

const OTLP_TRACES = "otel/v1/traces";

const mention = Effect.succeed("export OpenTelemetry traces to Braintrust");

export const WriteHttp = Layer.effect(
  Write,
  Effect.gen(function* () {
    const bind = yield* bindBraintrust;
    return Effect.fn(function* (project: ProjectReference) {
      const auth = yield* bind;
      const writes = writeTransport(auth.transport);
      const feedback = feedbackTransport(auth.transport);
      const projectId = yield* project.id.asEffect();
      const writer = {
        export: Effect.fnUntraced(function* (data: TraceData) {
          const parent = `project_id:${yield* projectId}`;
          const response = yield* auth.authorize(
            Logs.exportOtelTraces({ parent, resourceSpans: data.resourceSpans }),
            writes,
          );
          return acknowledge(response);
        }),
        insert: Effect.fnUntraced(function* (request: InsertProjectLogsRequest) {
          const project_id = yield* projectId;
          return yield* auth.authorize(
            Logs.createProjectLogInsert({ ...request, project_id }),
            writes,
          );
        }),
        feedback: Effect.fnUntraced(function* (request: FeedbackProjectLogsRequest) {
          const project_id = yield* projectId;
          return yield* auth.authorize(
            Logs.createProjectLogFeedback({ ...request, project_id }),
            feedback,
          );
        }),
      } satisfies Omit<TraceWriter, typeof SandboxGrantTypeId>;
      if (globalThis.__ALCHEMY_GATEWAY__) {
        const origin = yield* Gateway.proxy(
          `Braintrust.Traces.Write(${project.LogicalId})`,
          Effect.map(Effect.all([auth.credentials, projectId]), ([{ apiKey, apiBaseUrl }, id]) => ({
            url: apiBaseUrl.replace(/\/+$/, ""),
            headers: {
              authorization: `Bearer ${Redacted.value(apiKey)}`,
              "x-bt-parent": `project_id:${id}`,
            },
            allow: ({ method, path }) => method === "POST" && path === OTLP_TRACES,
          })),
        );
        return {
          ...writer,
          [SandboxGrantTypeId]: {
            mention,
            sandbox: (env: Readonly<Record<string, string>>) =>
              Effect.map(origin, ({ url, headers }) => ({
                env: {
                  ...env,
                  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${url}/${OTLP_TRACES}`,
                  OTEL_EXPORTER_OTLP_TRACES_HEADERS: Object.entries(headers)
                    .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
                    .join(","),
                  OTEL_EXPORTER_OTLP_TRACES_PROTOCOL:
                    env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL ?? "http/protobuf",
                },
              })),
          },
        };
      }
      return {
        ...writer,
        [SandboxGrantTypeId]: {
          mention,
          // Here the exporter's credential is the Braintrust key itself.
          sandbox: () =>
            Effect.die(
              new Error(
                "Braintrust.Traces.Write gives a sandbox its trace endpoint only through a gateway: provide a SandboxGateway Layer beneath Braintrust.Traces.WriteHttp.",
              ),
            ),
        },
      };
    });
  }),
);
