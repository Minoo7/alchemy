import * as Functions from "@distilled.cloud/braintrust/functions";
import * as Binding from "alchemy/Binding";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { bindBraintrust } from "../BraintrustBindings.ts";
import type { Project } from "../Project.ts";

export class ParametersMismatch extends Data.TaggedError("ParametersMismatch") {}

export interface Parameters {
  readonly id: string;
  readonly version: string;
  readonly data: Readonly<Record<string, unknown>>;
}

/**
 * Read a Parameters object by project and slug. Only a missing record yields undefined.
 *
 * @binding
 * @product Parameters
 */
export interface Get extends Binding.Service<
  Get,
  "Braintrust.Parameters.Get",
  (
    project: Pick<Project, "id">,
  ) => Effect.Effect<
    (
      slug: string,
    ) => Effect.Effect<
      Parameters | undefined,
      Functions.GetFunctionError | ParametersMismatch,
      RuntimeContext
    >
  >
> {}
export const Get = Binding.Service<Get>("Braintrust.Parameters.Get");

export const GetHttp = Layer.effect(
  Get,
  Effect.gen(function* () {
    const auth = yield* bindBraintrust;
    return Effect.fn(function* (project: Pick<Project, "id">) {
      const projectId = yield* project.id.asEffect();
      return Effect.fnUntraced(function* (slug: string) {
        const project_id = yield* projectId;
        const { objects } = yield* auth.authorize(Functions.getFunction({ project_id, slug }));
        if (objects.length === 0) return undefined;
        const row = objects[0];
        if (
          objects.length !== 1 ||
          !row ||
          row.project_id !== project_id ||
          row.slug !== slug ||
          row.function_type !== "parameters" ||
          row.function_data.type !== "parameters"
        ) {
          return yield* new ParametersMismatch();
        }
        return { id: row.id, version: row._xact_id, data: row.function_data.data };
      });
    });
  }),
);
