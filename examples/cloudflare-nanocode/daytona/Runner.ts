import * as CF from "@alchemy.run/cloudflare";
import { execution } from "@alchemy.run/nanocode/Cloudflare/Daytona";
import * as Effect from "effect/Effect";
import { resources } from "./resources.ts";

export default class Runner extends CF.Worker<Runner>()(
  "Runner",
  {
    main: import.meta.url,
    workersDev: { enabled: false, previewsEnabled: false },
    compatibility: { date: "2026-10-01", flags: ["nodejs_compat"] },
  },
  Effect.flatMap(resources, ({ image, volume }) =>
    execution({ image, volume, prefix: "nanocode-python-" }),
  ),
) {}
