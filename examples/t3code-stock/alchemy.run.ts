import * as T3Code from "@alchemy.run/t3code";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "T3CodeStock",
  { providers: T3Code.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const app = yield* T3Code.App("T3Code", {});
    return { url: app.url, version: app.version };
  }),
);
