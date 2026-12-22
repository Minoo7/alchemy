import { Building } from "alchemy/Gateway/Host";
import type { Input } from "alchemy/Input";
import * as Output from "alchemy/Output";
import { layerOtlp } from "alchemy/Telemetry";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { hostCredentials } from "./BraintrustBindings.ts";
import type { ProjectReference } from "./Project.ts";

export interface BraintrustTelemetryProps {
  /** The project to send spans to: a `Braintrust.Project`, its declaration, or `Project.external(id)`. */
  project: ProjectReference | Effect.Effect<ProjectReference, never, any>;
  /**
   * The `service.name` resource attribute, shared by every exporter on the host.
   * @default the host's logical name
   */
  serviceName?: Input<string> | undefined;
}

/**
 * Export a Function or Worker's Effect spans to a Braintrust project.
 *
 * It binds Braintrust's OTLP endpoint and a key to the host, and composes
 * with other exporters such as `Axiom.Telemetry`. The key comes from the same
 * credential policy as the bindings: `Braintrust.runtimeCredentials`, or
 * `BRAINTRUST_RUNTIME_API_KEY` at deploy.
 *
 * Every span of the host is sent, HTTP requests and their URLs included, and
 * delivery is best effort. For spans that must arrive once a run has
 * finished, keep them yourself and send them with `Braintrust.Traces.Write`.
 *
 * ### Exporting Effect spans
 * **Example:** Send a Worker's spans to an existing project
 * ```typescript
 * export default Cloudflare.Worker(
 *   "Worker",
 *   { main: import.meta.url },
 *   Effect.gen(function* () {
 *     // ...
 *   }).pipe(
 *     Effect.provide(
 *       Braintrust.Telemetry({ project: Braintrust.Project.external(projectId) }),
 *     ),
 *   ),
 * );
 * ```
 *
 * ### Choosing the credential
 * **Example:** A key minted for a service account
 * ```typescript
 * Braintrust.Telemetry({ project }).pipe(
 *   Layer.provide(Braintrust.runtimeCredentials({ serviceAccountId })),
 * );
 * ```
 *
 * @layer
 * @product Telemetry
 */
export const Telemetry = (props: BraintrustTelemetryProps): Layer.Layer<never> =>
  Layer.unwrap(
    Effect.gen(function* () {
      // At runtime the exporter reads back what the deploy bound.
      if (globalThis.__ALCHEMY_RUNTIME__) return layerOtlp({});
      const project = yield* Effect.isEffect(props.project)
        ? // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- a declaration's requirements are met by the deploying host; Telemetry stays Layer<never>
          (props.project as Effect.Effect<ProjectReference>)
        : Effect.succeed(props.project);
      // The key this reads is the exporter's, not the host program's `Config`.
      const { apiKey, apiBaseUrl } = yield* Effect.flatten(hostCredentials).pipe(
        Effect.provideService(Building, {
          id: "Braintrust.Telemetry",
          onHost: false,
          trusted: false,
        }),
      );
      return layerOtlp({
        serviceName: props.serviceName,
        traces: {
          url: `${apiBaseUrl.replace(/\/+$/, "")}/otel/v1/traces`,
          headers: {
            Authorization: Output.map(apiKey, (key) =>
              Redacted.make(`Bearer ${Redacted.value(key)}`),
            ),
            "x-bt-parent": Output.map(project.id, (id) => `project_id:${id}`),
          },
        },
      });
    }),
  ) as Layer.Layer<never>;
