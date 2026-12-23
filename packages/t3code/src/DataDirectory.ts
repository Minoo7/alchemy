import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import { DATA_ENV } from "./internal/AppDirectory.ts";

/**
 * A folder for the server program's own files, kept beside T3 Code's data so
 * one volume holds both. It exists once the app runs, so read and write it
 * from a request handler or `ServerHost.run`, not while the program starts.
 *
 * ```typescript
 * const file = path.join(yield* T3Code.DataDirectory, "notes.json");
 * ```
 */
export class DataDirectory extends Context.Service<DataDirectory, string>()(
  "T3Code.DataDirectory",
) {}

/** The folder the launcher made for this program. */
export const DataDirectoryLive = Layer.effect(DataDirectory, Config.String(DATA_ENV));

/** Where the folder will be in a container, for a deploy that evaluates the program. */
export const dataDirectoryStub = Layer.succeed(DataDirectory, "/data/app");
