# @alchemy.run/braintrust

Manage Braintrust projects, datasets, experiments, prompts, functions, scores, tags, automations, views, environments, AI secrets, MCP servers, roles, groups, ACLs, service tokens, and ingest keys with [Alchemy](https://alchemy.run).

## Install

```bash
pnpm add @alchemy.run/braintrust alchemy effect
```

## Quick start

```ts
import * as Braintrust from "@alchemy.run/braintrust";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "BraintrustApp",
  {
    providers: Braintrust.providers(),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const project = yield* Braintrust.Project("AppProject", {
      name: "my-ai-app",
    });

    const dataset = yield* Braintrust.Dataset("EvalDataset", {
      project_id: project.id,
      name: "golden-examples",
      description: "Golden evaluation cases",
    });

    return { projectId: project.id, datasetId: dataset.id };
  }),
);
```

See the [Braintrust provider documentation](https://alchemy.run/docs/braintrust) for setup, resources, and runtime bindings.

## Runtime access to an existing project

Pass a project or an object with its `id` output to `Traces.Export`, `Logs.Insert`, `Logs.Feedback`, `Prompts.Get` and `Parameters.Get`. No project lookup is required. The exporter forwards Effect OTLP trace data as protobuf and returns `"accepted"` or `"partial"`. Only a full acknowledgement confirms every span.

Give each group of HTTP bindings its own `runtimeCredentials` layer. For example, use `{ apiKey: writer, apiKeyBinding: "TRACE_WRITER", apiBaseUrl }` for traces and logs and `{ apiKey: reader, apiKeyBinding: "PROMPT_READER", apiBaseUrl }` for reads. Use distinct uppercase binding names. Each custom name reserves a companion endpoint binding ending in `_URL`. Omitting the name keeps `BRAINTRUST_API_KEY` and `BRAINTRUST_API_URL`.
