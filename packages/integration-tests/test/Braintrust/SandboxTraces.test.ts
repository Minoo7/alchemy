import * as Braintrust from "@alchemy.run/braintrust";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Logs from "@distilled.cloud/braintrust/logs";
import * as Workers from "@distilled.cloud/cloudflare/workers";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import Worker, { AccessToken, Granted, Other } from "./fixtures/sandbox-traces-worker.ts";
import { logLevel } from "./helpers.ts";

const { test } = Test.make({
  providers: Layer.mergeAll(Braintrust.providers(), Cloudflare.providers()),
});

const TRACE_ID = "5b8efff798038103d269b633813fc60c";

const batch = (spanId: string, name: string, now: number) => ({
  resourceSpans: [
    {
      resource: { attributes: [] },
      scopeSpans: [
        {
          scope: { name: "sandbox-cli" },
          spans: [
            {
              traceId: TRACE_ID,
              spanId,
              name,
              kind: 1,
              startTimeUnixNano: `${now}000000`,
              endTimeUnixNano: `${now + 5}000000`,
              attributes: [],
              status: { code: 1 },
            },
          ],
        },
      ],
    },
  ],
});

test.provider(
  "a sandbox exports OpenTelemetry traces through the gateway without a Braintrust key",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      yield* Effect.gen(function* () {
        const { worker, granted, other, token } = yield* stack.deploy(
          Effect.gen(function* () {
            return {
              worker: yield* Worker,
              granted: yield* Granted,
              other: yield* Other,
              token: (yield* AccessToken).text,
            };
          }),
        );

        const { env, mention } = yield* HttpClient.execute(
          HttpClientRequest.get(worker.url!).pipe(
            HttpClientRequest.bearerToken(Redacted.value(token)),
          ),
        ).pipe(
          Effect.flatMap((response) =>
            response.status === 200
              ? response.json
              : Effect.flatMap(response.text, (body) =>
                  Effect.fail(new Error(`${response.status}: ${body}`)),
                ),
          ),
          Effect.map((body) => body as { env: Record<string, string>; mention: string }),
          // A fresh workers.dev script takes a few seconds to serve.
          Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 20 }),
        );
        expect(mention).toContain("Braintrust");
        expect(env).toMatchObject({
          OTEL_TRACES_EXPORTER: "otlp",
          OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "http/json",
        });
        const endpoint = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT!;
        expect(endpoint).toMatch(/workers\.dev\/.*\/otel\/v1\/traces$/);

        // The key is a secret of the gateway, and of nothing the sandbox reads.
        const headerLine = env.OTEL_EXPORTER_OTLP_TRACES_HEADERS!;
        expect(headerLine).not.toMatch(/authorization|x-bt-parent/i);
        const secrets = yield* Workers.listSecrets({
          accountId: worker.accountId,
          scriptName: worker.workerName,
        });
        expect(secrets.result.map((secret) => secret.name)).not.toContain("BRAINTRUST_API_KEY");

        // From here on, what an OpenTelemetry exporter in the sandbox does.
        const headers = Object.fromEntries(
          headerLine.split(",").map((pair) => {
            const at = pair.indexOf("=");
            return [pair.slice(0, at), decodeURIComponent(pair.slice(at + 1))];
          }),
        );
        const now = yield* Clock.currentTimeMillis;
        const send = (url: string, body: unknown, extra: Record<string, string> = {}) =>
          HttpClient.execute(
            HttpClientRequest.post(url).pipe(
              HttpClientRequest.setHeaders({ ...headers, ...extra }),
              HttpClientRequest.bodyJsonUnsafe(body),
            ),
          ).pipe(Effect.map((response) => response.status));

        expect(yield* send(endpoint, batch("00f067aa0ba902b7", "plain", now))).toBe(200);
        // Naming another project, or another key, changes nothing.
        expect(
          yield* send(endpoint, batch("00f067aa0ba902b8", "redirected", now), {
            "x-bt-parent": `project_id:${other.id}`,
            authorization: "Bearer not-a-key",
          }),
        ).toBe(200);

        // Only trace exports are forwarded, and only with the grant's token.
        const base = endpoint.slice(0, -"/otel/v1/traces".length);
        const insert = { events: [{ id: "forged", input: "x" }] };
        expect(yield* send(`${base}/v1/project_logs/${granted.id}/insert`, insert)).toBe(403);
        expect(
          yield* HttpClient.execute(
            HttpClientRequest.get(`${base}/v1/project`).pipe(HttpClientRequest.setHeaders(headers)),
          ).pipe(Effect.map((response) => response.status)),
        ).toBe(403);
        expect(
          yield* HttpClient.execute(
            HttpClientRequest.post(endpoint).pipe(
              HttpClientRequest.bodyJsonUnsafe(batch("00f067aa0ba902b9", "unauthorized", now)),
            ),
          ).pipe(Effect.map((response) => response.status)),
        ).toBeGreaterThanOrEqual(400);

        const names = (events: ReadonlyArray<{ readonly span_attributes?: unknown }>) =>
          events
            .map((event) => (event.span_attributes as { name?: string } | undefined)?.name)
            .sort();
        const logged = yield* Logs.createProjectLogFetch({
          project_id: granted.id,
          limit: 50,
        }).pipe(
          Effect.repeat({
            until: ({ events }) => events.length >= 2,
            schedule: Schedule.spaced("1 second"),
            times: 20,
          }),
        );
        expect(names(logged.events)).toEqual(["plain", "redirected"]);
        const elsewhere = yield* Logs.createProjectLogFetch({ project_id: other.id, limit: 50 });
        expect(elsewhere.events).toEqual([]);
      }).pipe(Effect.ensuring(stack.destroy().pipe(Effect.orDie)));
    }).pipe(logLevel),
  {
    tags: [
      "provider:braintrust",
      "provider:braintrust:traces",
      "provider:cloudflare:worker",
      "live",
    ],
    timeout: 180_000,
  },
);
