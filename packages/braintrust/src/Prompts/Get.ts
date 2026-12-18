import * as Prompts from "@distilled.cloud/braintrust/prompts";
import * as Binding from "alchemy/Binding";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { bindBraintrust } from "../BraintrustBindings.ts";
import type { Project } from "../Project.ts";

export class PromptMismatch extends Data.TaggedError("PromptMismatch") {}

/**
 * Read a prompt by ID, optionally at a version or environment, within a project.
 *
 * @binding
 * @product Prompts
 */
export interface Get extends Binding.Service<
  Get,
  "Braintrust.Prompts.Get",
  (
    project: Pick<Project, "id">,
  ) => Effect.Effect<
    (
      request: Prompts.GetPromptByPromptIdRequest,
    ) => Effect.Effect<
      Prompts.Prompt,
      Prompts.GetPromptByPromptIdError | PromptMismatch,
      RuntimeContext
    >
  >
> {}
export const Get = Binding.Service<Get>("Braintrust.Prompts.Get");

export const GetHttp = Layer.effect(
  Get,
  Effect.gen(function* () {
    const auth = yield* bindBraintrust;
    return Effect.fn(function* (project: Pick<Project, "id">) {
      const projectId = yield* project.id.asEffect();
      return Effect.fnUntraced(function* (request: Prompts.GetPromptByPromptIdRequest) {
        const id = yield* projectId;
        const prompt = yield* auth.authorize(Prompts.getPromptByPromptId(request));
        if (prompt.project_id !== id || prompt.id !== request.prompt_id) {
          return yield* new PromptMismatch();
        }
        return prompt;
      });
    });
  }),
);
