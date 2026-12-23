import * as T3Code from "@alchemy.run/t3code";
import { ServerHost } from "alchemy/Runtime/ServerHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { RELEASE } from "./Probe.ts";

export const ONCE = ".alchemy/t3code-once";

/** A program without a `fetch`, which does one thing and ends. */
export default class Once extends T3Code.App<Once>()(
  "Once",
  {
    main: import.meta.url,
    home: ONCE,
    version: RELEASE,
    agentEnv: { T3CODE_TELEMETRY_ENABLED: "false" },
  },
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const host = yield* ServerHost;
    const runs = path.join(yield* T3Code.DataDirectory, "runs");
    yield* host.run(fs.writeFileString(runs, "x", { flag: "a" }).pipe(Effect.orDie));
  }),
) {}
