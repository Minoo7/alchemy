import * as AI from "@alchemy.run/ai";
import { Harness, HarnessLive, nativeModel } from "@alchemy.run/nanocode";
import { SqliteStorage } from "@alchemy.run/nanocode/Bun";
import { describe, expect, test } from "@alchemy.run/test";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

class Fast extends AI.Model<Fast>()("fast") {}
class Deep extends AI.Model<Deep>()("deep") {}

describe("Standalone turn model", { tags: ["provider:nanocode", "live"] }, () => {
  const key = process.env.OPENAI_API_KEY;
  test.effect.skipIf(!key || process.env.NANOCODE_LIVE_TURNS !== "1")(
    "the selected model and its own dispatch see the same conversation",
    () => {
      const pairs: string[][] = [];
      const config = (model: string) => ({
        provider: "claude" as const,
        model,
        code_mode: false,
        claude_orchestration: "direct" as const,
        egress: { type: "direct" as const, apiKey: Redacted.make(key!) },
        fetch: async (request: Request) => {
          const body = (await request.clone().json()) as { model: string };
          pairs.push([model, body.model]);
          return fetch(request);
        },
      });
      const first = "gpt-5.4-mini";
      const second = "gpt-5.4";
      const live = Layer.mergeAll(
        HarnessLive,
        RuntimeContext.phantom,
        nativeModel(Fast, config(first)),
        nativeModel(Deep, config(second)),
      ).pipe(Layer.provide(SqliteStorage(":memory:")));
      return Effect.gen(function* () {
        const session = (yield* Harness({ models: [Fast, Deep] })).session("selection");
        const marker = crypto.randomUUID();
        yield* session.prompt("Remember this code and say OK. " + marker);
        const answer = yield* session.prompt("Give me the exact code from earlier.", {
          model: Deep,
        });
        expect(answer.text).toContain(marker);
        yield* session.prompt("Say done.");
        expect(pairs).toEqual([
          [first, first],
          [second, second],
          [second, second],
        ]);
      }).pipe(Effect.provide(live));
    },
    { timeout: 90_000 },
  );
});
