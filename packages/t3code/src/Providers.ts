import * as ProviderLayer from "alchemy/Local/ProviderLayer";
import * as Provider from "alchemy/Provider";
import * as Layer from "effect/Layer";
import { App, LiveAppProvider } from "./App.ts";
import { LocalAppProvider } from "./internal/LocalAppProvider.ts";

export class Providers extends Provider.ProviderCollection<Providers>()("T3Code") {}

/**
 * The provider for `T3Code.App`. It needs no account or credentials.
 *
 * ```typescript
 * export default Alchemy.Stack(
 *   "Studio",
 *   { providers: T3Code.providers(), state: Alchemy.localState() },
 *   Effect.gen(function* () {
 *     const app = yield* T3Code.App("Studio", {});
 *     return { url: app.url };
 *   }),
 * );
 * ```
 */
export const providers = () =>
  Layer.effect(Providers, Provider.collection([App])).pipe(
    Layer.provide(
      ProviderLayer.dual(App, { live: () => LiveAppProvider(), local: () => LocalAppProvider() }),
    ),
  );
