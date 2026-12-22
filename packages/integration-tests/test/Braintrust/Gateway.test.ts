import * as Braintrust from "@alchemy.run/braintrust";
import { describe, expect, test } from "@alchemy.run/test";
import * as Gateway from "alchemy/Gateway";
import { Host, makeHost, ProgramConfig } from "alchemy/Gateway/Host";
import * as Output from "alchemy/Output";
import { type BaseRuntimeContext, RuntimeContext } from "alchemy/RuntimeContext";
import { SandboxGrantTypeId } from "alchemy/Sandbox";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";

const KEY = "runtime-key";

/** What a host and its gateway hold after the default credential policy binds a trace writer. */
const bound = Effect.fn(function* (options: { sandbox: boolean; only?: string }) {
  const onHost = new Map<string, Output.Output>();
  const onGateway = new Map<string, Output.Output>();
  const context: BaseRuntimeContext = {
    Type: "Test",
    id: "Host",
    env: {},
    get: () => Effect.succeed(undefined),
    set: (key, value) => Effect.sync(() => (onHost.set(key, value), key)),
  };
  const host = yield* makeHost(context, options.sandbox ? {} : undefined);
  yield* Ref.update(host.state, (was) => ({
    ...was,
    scope: options.only === undefined ? undefined : new Set([options.only]),
    gateway: {
      in: "deploy" as const,
      self: { Type: "Test", LogicalId: "Gateway" } as never,
      set: (key: string, value: Output.Output) => Effect.sync(() => void onGateway.set(key, value)),
    },
  }));
  // As `Platform` does for a program's own Config at plan time.
  const config = ConfigProvider.fromUnknown({ BRAINTRUST_RUNTIME_API_KEY: KEY });
  const recorded = ConfigProvider.make(
    Effect.fnUntraced(function* (path) {
      const node = yield* config.load(path);
      if (node?.value !== undefined) {
        yield* context
          .set(path.join("_"), Output.literal(Redacted.make(node.value)))
          .pipe(Effect.provideService(ProgramConfig, true));
      }
      return node;
    }),
  );
  yield* Braintrust.Traces.Write(Braintrust.Project.external("project")).pipe(
    Effect.provide(Braintrust.Traces.WriteHttp),
    Effect.provideService(ConfigProvider.ConfigProvider, recorded),
    Effect.provideService(Host, host),
    Effect.provideService(RuntimeContext, context),
  );
  const secrets = Effect.fn(function* (values: Map<string, Output.Output>) {
    const names: string[] = [];
    for (const [name, value] of values) {
      if (Redacted.isRedacted(yield* Output.evaluate(value, {}))) names.push(name);
    }
    return names.sort();
  });
  return { host: yield* secrets(onHost), gateway: yield* secrets(onGateway) };
});

describe(
  "Braintrust bindings and a sandbox gateway",
  { tags: ["unit", "provider:braintrust"] },
  () => {
    test.effect("the default policy leaves no key in the sandbox", () =>
      Effect.gen(function* () {
        const { host, gateway } = yield* bound({ sandbox: true });
        expect(host).toEqual([]);
        expect(gateway).toContain("BRAINTRUST_API_KEY");
      }),
    );

    test.effect("a trusted host keeps the key of a binding its gateway doesn't serve", () =>
      Effect.gen(function* () {
        const { host } = yield* bound({ sandbox: false, only: "GitHub.PushRepository" });
        expect(host).toContain("BRAINTRUST_API_KEY");
      }),
    );

    test.effect("a trace writer refuses to give a sandbox its key without a gateway", () =>
      Effect.gen(function* () {
        const context: BaseRuntimeContext = {
          Type: "Test",
          id: "Host",
          env: {},
          get: () => Effect.succeed(undefined),
          set: (key) => Effect.succeed(key),
        };
        const traces = yield* Braintrust.Traces.Write(Braintrust.Project.external("project")).pipe(
          Effect.provide(Braintrust.Traces.WriteHttp),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({ BRAINTRUST_RUNTIME_API_KEY: KEY }),
          ),
          Effect.provideService(RuntimeContext, context),
        );
        const exit = yield* traces[SandboxGrantTypeId]
          .sandbox({})
          .pipe(Effect.provideService(RuntimeContext, context), Effect.exit);
        expect(String(exit)).toContain("only through a gateway");
        expect(String(exit)).not.toContain(KEY);
      }),
    );

    test.effect("a gateway holds one client per external project", () =>
      Effect.gen(function* () {
        const held: string[] = [];
        const context: BaseRuntimeContext = {
          Type: "Test",
          id: "Host",
          env: {},
          get: () => Effect.succeed(undefined),
          set: (key) => Effect.succeed(key),
        };
        const host = yield* makeHost(context, {});
        yield* Ref.update(host.state, (was) => ({
          ...was,
          gateway: {
            in: "gateway" as const,
            self: { Type: "Test", LogicalId: "Gateway" } as never,
            keep: (key: string) => Effect.sync(() => void held.push(key)),
          },
        }));
        for (const id of ["a", "b"]) {
          yield* Gateway.bind(
            "Braintrust.Traces.Write",
            [Braintrust.Project.external(id)],
            () => Effect.succeed({}),
            false,
          ).pipe(Effect.provideService(Host, host));
        }
        expect(new Set(held).size).toBe(2);
      }),
    );
  },
);
