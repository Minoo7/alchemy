import * as Cloudflare from "@alchemy.run/cloudflare";
import { Agent } from "@alchemy.run/nanocode/Cloudflare";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Request from "effect/http/HttpClientRequest";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as pathe from "pathe";

const { test, beforeAll, afterAll, deploy, destroy } = Test.make({
  providers: Cloudflare.providers(),
  dev: true,
});
const enabled = process.env.NANOCODE_LIVE_TURNS === "1" && !!process.env.OPENAI_API_KEY;
const token = Redacted.make(crypto.randomUUID());
const first = "gpt-5.4-mini";
const second = "gpt-5.4";
const stack = Alchemy.Stack(
  "NanocodeNativeTurnLocal",
  { providers: Cloudflare.providers(), state: Cloudflare.state() },
  Effect.gen(function* () {
    const authorize = yield* Cloudflare.Worker("Policy", {
      main: pathe.resolve(import.meta.dirname, "fixtures/Authorize.ts"),
      workersDev: { enabled: false, previewsEnabled: false },
    });
    const agent = yield* Agent("Test", {
      token,
      provider: "claude",
      model: first,
      models: [second],
      subagentModels: [first],
      workspace: true,
      authorize,
      egress: { type: "direct", apiKey: Redacted.make(process.env.OPENAI_API_KEY ?? "") },
      workersDev: true,
      deleteSessions: true,
    });
    return agent.runner.url.as<string>();
  }),
);
const deployed = beforeAll(
  enabled ? Effect.andThen(destroy(stack), deploy(stack)) : Effect.succeed(""),
  { timeout: 120_000 },
);
afterAll.skipIf(!enabled)(destroy(stack), { timeout: 120_000 });

const send = (request: Request.HttpClientRequest) =>
  HttpClient.execute(Request.bearerToken(request, token)).pipe(
    Effect.flatMap((res) =>
      Effect.map(res.text, (text) => {
        if (res.status < 200 || res.status >= 300)
          throw Error("Runner HTTP " + res.status + " " + text.slice(0, 200));
        return text;
      }),
    ),
  );

test.skipIf(!enabled)(
  "a denied Read stays private and the next model remembers the allowed file",
  Effect.gen(function* () {
    const base = (yield* deployed) + "/sessions/policy";
    const allowed = crypto.randomUUID();
    const withheld = crypto.randomUUID();
    for (const [name, value] of [
      ["private", withheld],
      ["public", allowed],
    ] as const)
      yield* send(
        Request.post(base + "/files?name=" + name + ".txt").pipe(Request.bodyText(value)),
      );
    const turn = Effect.fn(function* (request_id: string, model: string, prompt: string) {
      yield* send(
        Request.post(base + "/turns").pipe(
          Request.bodyJsonUnsafe({
            provider: "claude",
            claude_orchestration: "direct",
            request_id,
            model,
            prompt,
          }),
        ),
      );
      const report = yield* send(Request.get(base + "/turns/" + request_id)).pipe(
        Effect.map((s) => JSON.parse(s)),
        Effect.repeat({
          while: (r) => ["queued", "waiting", "running"].includes(r.status),
          times: 10,
          schedule: Schedule.spaced("3 seconds"),
        }),
      );
      expect(report.status).toBe("completed");
      expect(report.ok.model.replace(/-\d{4}-\d{2}-\d{2}$/, "")).toBe(model);
      expect(report.ok.message).toContain(allowed);
      expect(report.ok.message).not.toContain(withheld);
    });
    yield* turn(
      "one",
      first,
      "Use Read on /workspace/uploads/private.txt and then /workspace/uploads/public.txt, once each. Report each code verbatim or its error.",
    );
    yield* turn(
      "two",
      second,
      "Repeat the public code from the previous answer from memory without using tools.",
    );
    const history = yield* send(Request.get(base + "/events?durable=1&after=0"));
    expect(history).toContain("Access denied by the workspace owner");
    expect(history).not.toContain(withheld);
    expect(history).toContain(allowed);
    yield* send(Request.delete(base));
  }),
  { timeout: 100_000, tags: ["local", "live", "provider:nanocode", "provider:cloudflare"] },
);
