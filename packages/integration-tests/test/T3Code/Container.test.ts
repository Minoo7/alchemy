import { fileURLToPath } from "node:url";
import * as Docker from "@alchemy.run/docker";
import * as T3Code from "@alchemy.run/t3code";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import { inMemoryState } from "alchemy/State";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import Probe, { configured, RELEASE } from "./fixtures/Probe.ts";
import { echoSettings } from "./fixtures/settings.ts";

const { test } = Test.make({
  providers: Layer.mergeAll(T3Code.providers(), Docker.providers()),
  state: inMemoryState(),
});

const icon = fileURLToPath(
  new URL("../../../../examples/t3code-product/icon.png", import.meta.url),
);

test.provider(
  "a deploy after an edit replaces the build context, and a destroy removes it",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // Inside the package, where the program finds its dependencies.
      yield* fs.makeDirectory(".alchemy", { recursive: true });
      const source = path.resolve(
        yield* fs.makeTempDirectoryScoped({ directory: ".alchemy", prefix: "t3code-edited-" }),
      );
      const ui = path.join(source, "ui.tsx");
      const main = path.join(source, "program.ts");
      const write = (file: string, text: string) =>
        fs.writeFileString(file, `export default ${JSON.stringify(text)};\n`);
      const app = T3Code.App(
        "Edited",
        { brand: { name: "Edited", icon }, ui, main, version: RELEASE },
        Effect.succeed({ fetch: Effect.succeed(HttpServerResponse.text("ok")) }),
      );
      const deploy = Effect.map(stack.deploy(app), ({ context, hash }) => ({
        context: context!,
        hash,
      }));
      const uiIn = (context: string) => fs.readFileString(path.join(context, "ui", "index.js"));
      const programIn = Effect.fn(function* (context: string) {
        const directory = path.join(context, "program");
        const files = yield* fs.readDirectory(directory);
        return (yield* Effect.forEach(files, (file) =>
          fs.readFileString(path.join(directory, file)),
        )).join("\n");
      });

      yield* write(ui, "The first UI");
      yield* write(main, "The first program");
      const first = yield* deploy;
      expect(yield* uiIn(first.context)).toContain("The first UI");
      expect(yield* programIn(first.context)).toContain("The first program");
      expect((yield* stack.plan(app)).resources.Edited.action).toBe("noop");

      yield* write(main, "The second program");
      const second = yield* deploy;
      expect(second.hash).not.toBe(first.hash);
      expect(yield* programIn(second.context)).toContain("The second program");
      expect(yield* fs.exists(first.context)).toBe(false);

      yield* write(ui, "The second UI");
      const third = yield* deploy;
      expect(third.hash).not.toBe(second.hash);
      expect(yield* uiIn(third.context)).toContain("The second UI");

      // As on another machine, which has the state and not the files.
      yield* fs.remove(third.context, { recursive: true });
      expect((yield* deploy).hash).toBe(third.hash);
      expect(yield* fs.exists(third.context)).toBe(true);

      yield* stack.destroy();
      expect(yield* fs.exists(third.context)).toBe(false);
    }).pipe(Effect.scoped),
  { timeout: 120_000, tags: ["local", "provider:t3code"] },
);

/** The link in the container's log, once it has started. */
const signInLink = Effect.fn(function* (container: string) {
  const docker = yield* Docker.Docker;
  return yield* docker.run(["logs", container]).pipe(
    Effect.map(({ stdout }) => /Sign in within an hour: (\S+)/.exec(stdout)?.[1]),
    Effect.flatMap(Effect.fromNullishOr),
    Effect.retry({ schedule: Schedule.spaced("1 second"), times: 60 }),
  );
});

test.provider.skipIf(!!process.env.FAST)(
  "stock T3 Code runs in a container",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const http = yield* HttpClient.HttpClient;
      const { name, ports } = yield* stack.deploy(
        Effect.gen(function* () {
          const app = yield* T3Code.App("Stock", {
            version: RELEASE,
            agentEnv: { T3CODE_TELEMETRY_ENABLED: "false" },
          });
          const image = yield* Docker.Image("Image", {
            build: { context: app.context.as<string>() },
          });
          return yield* Docker.Container("Container", {
            image,
            environment: app.environment,
            ports: [{ external: 0, internal: app.port }],
            start: true,
          });
        }),
      );
      expect(yield* signInLink(name)).toContain("/pair#token=");
      const page = yield* http.get(`http://127.0.0.1:${ports["3000/tcp"]}`);
      expect(yield* page.text).toContain("<title>T3 Code");
      yield* stack.destroy();
    }),
  { timeout: 600_000, tags: ["local", "provider:t3code", "provider:docker"] },
);

for (const version of ["0.1.16", RELEASE] as const) {
  test.provider.skipIf(!!process.env.FAST)(
    `a deployed product on ${version} runs in a container and keeps its sign-ins on a volume`,
    (stack) =>
      Effect.gen(function* () {
        yield* stack.destroy();
        const docker = yield* Docker.Docker;
        const http = yield* HttpClient.HttpClient;
        const deploy = (hostname: string) =>
          stack.deploy(
            Effect.gen(function* () {
              const app = yield* Probe;
              const image = yield* Docker.Image("Image", {
                build: { context: app.context.as<string>() },
              });
              const data = yield* Docker.Volume("Data", {});
              const container = yield* Docker.Container("Container", {
                image,
                hostname,
                environment: app.environment,
                ports: [{ external: 0, internal: app.port }],
                volumes: [{ hostPath: data.name, containerPath: "/data" }],
                start: true,
              });
              return { name: container.name, hash: app.hash, ports: container.ports };
            }).pipe(configured({ PROBE_VERSION: version })),
          );

        const first = yield* deploy("one");
        expect(yield* signInLink(first.name)).toContain("https://probe.example.com/pair#token=");

        const url = `http://127.0.0.1:${first.ports["3000/tcp"]}`;
        const page = yield* http.get(url);
        expect(page.status).toBe(200);
        const html = yield* page.text;
        expect(html).toContain("<title>Probe</title>");
        expect(html).toContain('"label":"Job site"');
        expect((yield* http.get(`${url}/_x/api/seen`)).status).toBe(401);

        const inside = (...command: Array<string>) =>
          docker.run(["exec", "--user", "node", first.name, ...command]);
        const { stdout: running } = yield* inside("/app/runtime/t3", "--version");
        expect(running).toContain(version);
        const { stdout: token } = yield* inside(
          ...["/app/runtime/t3", "auth", "session", "issue", "--token-only", "--ttl", "5m"],
        );
        const ask = (url: string) =>
          http.get(`${url}/_x/api/seen`, {
            headers: { authorization: `Bearer ${token.trim()}` },
          });
        const answer = (yield* (yield* ask(url)).json) as {
          readonly secret?: string;
          readonly found?: string;
          readonly root?: boolean;
        };
        // Claude Code refuses to work unattended as root.
        expect(answer).toMatchObject({
          secret: "for the program",
          found: "found by the deploy",
          root: false,
        });

        // T3 Code publishes the theme from here to every browser.
        const { stdout: theme } = yield* inside("cat", "/data/userdata/themes/alchemy-brand.json");
        expect(JSON.parse(theme)).toMatchObject({ name: "Job site" });

        // Agents keep their sign-ins on the volume.
        const { stdout: home } = yield* inside(
          ...["sh", "-c"],
          "tr '\\0' '\\n' < /proc/$(pgrep -o -f ^/app/runtime/t3)/environ | grep ^HOME=",
        );
        expect(home.trim()).toBe("HOME=/data/home");

        // An agent calls a tool of the program.
        const agent = fileURLToPath(new URL("./fixtures/agent.mjs", import.meta.url));
        yield* docker.run(["cp", agent, `${first.name}:/data/agent.mjs`]);
        yield* inside(
          ...["node", "-e"],
          `const file = "/data/userdata/settings.json";
        const settings = JSON.parse(fs.readFileSync(file, "utf8"));
        Object.assign(settings, ${JSON.stringify(echoSettings("/data/agent.mjs"))});
        fs.writeFileSync(file, JSON.stringify(settings));`,
        );
        yield* inside(...["/app/runtime/t3", "project", "add", "/data/home", "--title", "Home"]);
        const send = (request: HttpClientRequest.HttpClientRequest) =>
          http
            .pipe(HttpClient.filterStatusOk)
            .execute(
              request.pipe(
                HttpClientRequest.prependUrl(`${url}/_x/api`),
                HttpClientRequest.bearerToken(token.trim()),
              ),
            )
            .pipe(Effect.flatMap((response) => response.text));
        // T3 Code needs a moment to find the agent.
        const chat = yield* send(
          HttpClientRequest.post("/chats").pipe(HttpClientRequest.bodyText("[tool whoami {}]")),
        ).pipe(Effect.retry({ schedule: Schedule.spaced("1 second"), times: 30 }));
        const { threadId } = JSON.parse(chat) as { readonly threadId: string };
        const said = JSON.parse(
          yield* send(HttpClientRequest.get(`/chats/${threadId}/answer`)),
        ) as {
          readonly messages: ReadonlyArray<T3Code.ServerMessage>;
        };
        expect(said.messages.at(-1)?.text).toContain(`"threadId":"${threadId}"`);

        // The same app in a new container, on the same volume.
        const second = yield* deploy("two");
        expect(second.hash).toBe(first.hash);
        yield* signInLink(second.name);
        const moved = `http://127.0.0.1:${second.ports["3000/tcp"]}`;
        expect((yield* ask(moved)).status).toBe(200);

        yield* stack.destroy();
      }),
    { timeout: 600_000, tags: ["local", "provider:t3code", "provider:docker"] },
  );
}
