import * as UI from "@alchemy.run/t3code/UI";
import * as Effect from "effect/Effect";

/** Waits for what T3 Code answers only after it has started, which waits for this. */
const Stuck = Effect.gen(function* () {
  const { snapshot } = yield* UI.Client;
  yield* snapshot;
  return () => null;
});

export default UI.make({ pages: [UI.page("stuck", Stuck)] });
