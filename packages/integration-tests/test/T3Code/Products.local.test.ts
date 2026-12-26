import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@alchemy.run/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Stream from "effect/Stream";

const PLAYWRIGHT = fileURLToPath(import.meta.resolve("@playwright/test/cli"));

describe.skipIf(!!process.env.FAST)("T3Code.App", { tags: ["local", "provider:t3code"] }, () => {
  // Needs `pnpm exec playwright install chromium` once.
  it.live(
    "the examples pass in a browser",
    () =>
      Effect.gen(function* () {
        const child = yield* ChildProcess.make("node", [PLAYWRIGHT, "test"], {
          cwd: fileURLToPath(new URL(".", import.meta.url)),
          extendEnv: true,
          stdin: "ignore",
        });
        yield* child.all.pipe(
          Stream.decodeText,
          Stream.splitLines,
          Stream.runForEach((line) => Effect.log(line)),
        );
        expect(yield* child.exitCode).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 900_000, retry: 0 },
  );
});
