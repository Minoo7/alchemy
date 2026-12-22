/**
 * How Braintrust bindings reach the Braintrust API from any host.
 *
 * Braintrust authenticates with a bearer credential and has no workload identity
 * federation, so `bindBraintrust`
 * captures the resolved API key (still `Redacted`) and API base URL as named
 * runtime outputs on the host (`BRAINTRUST_API_KEY` and `BRAINTRUST_API_URL`
 * unless the credential policy names its own `apiKeyBinding`).
 * Inside the deployed host they are read back from `RuntimeContext` and wired
 * into `@distilled.cloud/braintrust/Credentials`, so nothing reads
 * `process.env` at runtime.
 */
import {
  Credentials,
  validateCredentials,
  DEFAULT_API_BASE_URL,
} from "@distilled.cloud/braintrust/Credentials";
import { orDieCredentialsUnavailable } from "alchemy/Auth/Resolve";
import * as Binding from "alchemy/Binding";
import * as Namespace from "alchemy/Namespace";
import * as Output from "alchemy/Output";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import type * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { ServiceToken } from "./ServiceToken.ts";
import { Transport, withTransport, type TransportPolicy } from "./Transport.ts";

const output = <A>(value: A) => Output.asOutput(value) as Output.Output<A, never>;

export interface BraintrustAuth {
  /** The {@link TransportPolicy} provided to this group of bindings. */
  readonly transport: TransportPolicy;
  /** The bound key and API URL, for a request the host or its gateway sends itself. */
  readonly credentials: Effect.Effect<
    Effect.Success<Credentials["Service"]>,
    never,
    RuntimeContext
  >;
  /**
   * Runs a distilled Braintrust operation with the bound credentials and HTTP
   * client, under `policy` (the group's {@link TransportPolicy} by default).
   */
  readonly authorize: <A, E>(
    effect: Effect.Effect<A, E, Credentials | HttpClient.HttpClient>,
    policy?: TransportPolicy,
  ) => Effect.Effect<A, E | Cause.TimeoutError, RuntimeContext>;
}

interface Binding {
  /**
   * Host secret holding this group's key, unique on the host. The API URL is
   * bound beside it with the suffix `_URL`. Give each group of bindings with
   * its own credential its own name.
   * @default "BRAINTRUST_API_KEY" (its URL is "BRAINTRUST_API_URL")
   */
  readonly apiKeyBinding?: string;
}

type RuntimeAuth = Binding &
  (
    | {
        readonly serviceAccountId: string;
        readonly orgName?: string;
        readonly expiresInSeconds?: number;
        readonly apiKey?: never;
        readonly apiBaseUrl?: never;
      }
    | {
        readonly apiKey: Redacted.Redacted<string>;
        readonly apiBaseUrl?: string;
        readonly serviceAccountId?: never;
      }
  );

const DEFAULT_KEY_BINDING = "BRAINTRUST_API_KEY";

class HostCredentials extends Context.Service<HostCredentials, RuntimeAuth>()(
  "Braintrust/HostCredentials",
) {}

/**
 * Supply a credential policy to the bindings it is provided to. Provide one
 * per group to give writes and reads separate credentials, each with its own
 * `apiKeyBinding`. A service account must already have the required project
 * permissions. Its token is created and deleted with the host. A supplied key
 * remains externally managed.
 */
export const runtimeCredentials = (config: RuntimeAuth) => Layer.succeed(HostCredentials, config);

const names = (policy: RuntimeAuth | undefined) => {
  const key = policy?.apiKeyBinding ?? DEFAULT_KEY_BINDING;
  return !/^[A-Z_][A-Z0-9_]*$/.test(key) || key.endsWith("_URL") || key === "BRAINTRUST_API"
    ? Effect.die(
        new Error(
          `Braintrust apiKeyBinding "${key}" must be an uppercase identifier not ending in _URL, other than BRAINTRUST_API`,
        ),
      )
    : Effect.succeed({
        key,
        url: key === DEFAULT_KEY_BINDING ? "BRAINTRUST_API_URL" : `${key}_URL`,
      });
};

/**
 * The key and API URL to give this host, from the credential policy.
 *
 * Never send the deploy credential to the host. Without an explicit policy,
 * require a separate BRAINTRUST_RUNTIME_API_KEY at deployment. Braintrust
 * scopes permissions on the service account, not the individual token.
 */
export const hostCredentials = Effect.gen(function* () {
  const policy = Option.getOrUndefined(yield* Effect.serviceOption(HostCredentials));
  const deployment = yield* Effect.serviceOption(Credentials);
  const makeToken = yield* ServiceToken;

  return Effect.gen(function* () {
    const name = yield* names(policy);
    const config: RuntimeAuth = policy ?? {
      apiKey: yield* Config.Redacted("BRAINTRUST_RUNTIME_API_KEY").pipe(
        orDieCredentialsUnavailable("Braintrust"),
      ),
    };
    const apiBaseUrl =
      config.apiBaseUrl ??
      (Option.isSome(deployment)
        ? (yield* deployment.value).apiBaseUrl
        : yield* Config.String("BRAINTRUST_API_URL").pipe(
            Config.withDefault(DEFAULT_API_BASE_URL),
            orDieCredentialsUnavailable("Braintrust"),
          ));
    if (config.apiKey !== undefined) {
      const validated = yield* validateCredentials({ apiKey: config.apiKey, apiBaseUrl }).pipe(
        orDieCredentialsUnavailable("Braintrust"),
      );
      return { apiKey: output(validated.apiKey), apiBaseUrl: validated.apiBaseUrl };
    }
    const host = yield* Binding.Host;
    if (!host || !config.serviceAccountId.trim()) {
      return yield* Effect.die(
        new Error("Braintrust managed credentials require a host and a service account ID"),
      );
    }
    const managed = name.key === DEFAULT_KEY_BINDING;
    const token = yield* Namespace.push(
      host.LogicalId,
      makeToken(managed ? "BraintrustHostToken" : `BraintrustToken-${name.key}`, {
        name: managed ? host.LogicalId : `${host.LogicalId}-${name.key}`,
        service_account_id: config.serviceAccountId,
        org_name: config.orgName,
        expires_in_seconds: config.expiresInSeconds,
      }),
    );
    return {
      apiKey: token.key as Output.Output<Redacted.Redacted<string>, never>,
      apiBaseUrl,
    };
  });
});

/**
 * Reads the credential policy where the binding Layer is built, and returns
 * the Effect that binds the key. Run it inside each binding call: only what a
 * call binds is known to be that binding's, so a sandbox gateway holds it and
 * `Gateway.only` leaves it on the host.
 */
export const bindBraintrust = Effect.gen(function* () {
  const policy = Option.getOrUndefined(yield* Effect.serviceOption(HostCredentials));
  const resolve = globalThis.__ALCHEMY_RUNTIME__ ? undefined : yield* hostCredentials;
  const transport = yield* Transport;

  return Effect.gen(function* () {
    const name = yield* names(policy);
    const { apiKey, apiBaseUrl } = resolve
      ? yield* resolve
      : { apiKey: output(Redacted.make("")), apiBaseUrl: DEFAULT_API_BASE_URL };
    const boundKey = yield* Output.named(apiKey, name.key).asEffect();
    const boundBaseUrl = yield* Output.named(output(apiBaseUrl), name.url).asEffect();

    const credentials = Effect.gen(function* () {
      const resolvedBaseUrl = yield* boundBaseUrl;
      const rawKey = yield* boundKey;
      return yield* validateCredentials({
        apiKey: Redacted.isRedacted(rawKey) ? rawKey : Redacted.make(rawKey ?? ""),
        apiBaseUrl: resolvedBaseUrl || DEFAULT_API_BASE_URL,
      }).pipe(Effect.orDie);
    });

    const services = Layer.mergeAll(Layer.succeed(Credentials, credentials), FetchHttpClient.layer);

    return {
      transport,
      credentials,
      authorize: (effect, policy = transport) =>
        effect.pipe(Effect.provide(services), withTransport(policy)),
    } satisfies BraintrustAuth;
  });
});
