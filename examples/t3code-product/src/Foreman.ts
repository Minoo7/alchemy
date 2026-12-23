import * as T3Code from "@alchemy.run/t3code";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { Api, defaults, Preferences, ReadOnly, TaskRefused } from "./Api.ts";
import { makeReports } from "./Reports.ts";
import { writeWhole } from "./writeWhole.ts";

const PreferencesFile = Schema.fromJsonString(Preferences);

/** T3 Code can sign in browsers that may only look, and they reach this program too. */
const mayOperate = Effect.flatMap(T3Code.session, ({ permissions }) =>
  permissions.includes("orchestration:operate")
    ? Effect.void
    : new ReadOnly({ message: "This browser may only look" }),
);

/** T3 Code with a board of what every agent does, and tasks that carry standing instructions. */
export default class Foreman extends T3Code.App<Foreman>()(
  "Foreman",
  {
    brand: { name: "Foreman", icon: "./icon.png", theme: "./theme.json" },
    ui: "./src/ui.tsx",
    main: import.meta.url,
  },
  Effect.gen(function* () {
    const t3 = yield* T3Code.Client;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.join(yield* T3Code.DataDirectory, "preferences.json");

    const read = fs.exists(file).pipe(
      Effect.flatMap((exists) =>
        exists
          ? Effect.flatMap(fs.readFileString(file), Schema.decodeEffect(PreferencesFile))
          : Effect.succeed(defaults),
      ),
      Effect.orDie,
    );

    const reports = yield* makeReports;
    const writing = yield* Semaphore.make(1);

    const handlers = HttpApiBuilder.group(Api, "foreman", (handlers) =>
      handlers
        .handle("preferences", () => read)
        .handle("changePreferences", ({ payload }) =>
          Effect.gen(function* () {
            const preferences = { ...(yield* read), ...payload };
            yield* writeWhole(fs, file, yield* Schema.encodeEffect(PreferencesFile)(preferences));
            return preferences;
          }).pipe(writing.withPermits(1), Effect.orDie, (change) =>
            Effect.andThen(mayOperate, change),
          ),
        )
        .handle("reports", () => Effect.succeed(reports))
        .handle("startTask", ({ payload: { projectId, task } }) =>
          Effect.gen(function* () {
            const { instructions } = yield* read;
            const threadId = yield* t3.startThread({
              projectId,
              prompt: instructions ? `${instructions}\n\n${task}` : task,
              title: task.slice(0, 80),
            });
            return { threadId };
          }).pipe(
            Effect.mapError(({ message }) => new TaskRefused({ message })),
            (start) => Effect.andThen(mayOperate, start),
          ),
        ),
    );

    return {
      fetch: yield* HttpRouter.toHttpEffect(
        HttpApiBuilder.layer(Api).pipe(Layer.provide(handlers)),
      ),
    };
  }).pipe(Effect.provide(Layer.merge(HttpPlatform.layer, Etag.layer))),
) {}
