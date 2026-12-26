import * as T3Code from "@alchemy.run/t3code";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import Foreman from "./src/Foreman.ts";

export default Alchemy.Stack(
  "Foreman",
  { providers: T3Code.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const app = yield* Foreman;
    return { url: app.url, version: app.version };
  }),
);
