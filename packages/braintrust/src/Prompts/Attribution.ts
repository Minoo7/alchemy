import type { Prompt } from "@distilled.cloud/braintrust/prompts";

/**
 * Span attributes that credit a model call to the saved prompt it used, so
 * Braintrust links the span to that version of the prompt. Put them on the
 * span of the model call.
 *
 * `variables` are stored with the span. Leave them out when they carry user
 * content that shouldn't be logged.
 *
 * ```typescript
 * const prompt = yield* prompts.get({ prompt_id });
 * yield* callModel(prompt).pipe(
 *   Effect.withSpan("chat", { attributes: Braintrust.Prompts.attribution(prompt) }),
 * );
 * ```
 */
export const attribution = (
  { id, project_id, _xact_id }: Pick<Prompt, "id" | "project_id" | "_xact_id">,
  variables: Readonly<Record<string, unknown>> = {},
) => ({
  "braintrust.metadata": JSON.stringify({
    prompt: { id, project_id, version: _xact_id, variables },
  }),
  "braintrust.origin": JSON.stringify({ object_type: "prompt", object_id: project_id, id }),
});
