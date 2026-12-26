// Runs the T3 Code product example the way a user of the published packages
// does: in a new project outside the workspace, with `@alchemy.run/t3code` and
// `alchemy` installed by npm. It then upgrades T3 Code through every supported
// release by installing the next `t3`, and nothing else.
//
// Inside the workspace the package runs from source with everything pnpm
// installed for it. Only an install outside sees a file, an export or a
// dependency that is missing from the package.
//
// Usage: node scripts/test-t3code-consumer.ts [<package to install>...]
//
//   node scripts/test-t3code-consumer.ts ./alchemy.run-t3code.tgz alchemy@2.0.0-beta.88
//
// Without arguments it installs the tarballs `pkg pack` just wrote a manifest
// for (`.pkg/pkg-manifest.json`), and does nothing when that pack left
// `@alchemy.run/t3code` out.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Argument, Command } from "effect/cli";
import * as Console from "effect/Console";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Path from "effect/Path";
import { ChildProcess } from "effect/process";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

class ConsumerFailed extends Data.TaggedError("ConsumerFailed")<{ readonly message: string }> {}

const PACKAGES = ["@alchemy.run/t3code", "alchemy"] as const;

const Packed = Schema.Struct({
  registry: Schema.String,
  packages: Schema.Array(Schema.Struct({ name: Schema.String, sha256: Schema.String })),
});
const Versioned = Schema.Struct({ version: Schema.String });
const Example = Schema.StructWithRest(
  Schema.Struct({ dependencies: Schema.Record(Schema.String, Schema.String) }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
const Supports = Schema.Struct({ peerDependencies: Schema.Struct({ t3: Schema.String }) });
const Environment = Schema.Struct({ serverVersion: Schema.String });

const readJson = Effect.fn(function* <A>(schema: Schema.Codec<A>, file: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(yield* fs.readFileString(file));
});

const npmInstall = Effect.fn(function* (cwd: string, packages: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner;
  const args = ["install", "--no-audit", "--no-fund", "--save-exact", ...packages];
  yield* Console.log(`npm ${args.join(" ")}`);
  const code = yield* spawner.exitCode(
    ChildProcess.make("npm", args, { cwd, stdout: "inherit", stderr: "inherit" }),
  );
  if (code !== 0) return yield* new ConsumerFailed({ message: `npm install exited ${code}` });
});

/** The tarballs of the last pack. */
const packed = Effect.fn(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(root, ".pkg", "pkg-manifest.json");
  if (!(yield* fs.exists(file))) return [];
  const manifest = yield* readJson(Packed, file);
  const urls = PACKAGES.flatMap((name) =>
    manifest.packages
      .filter((entry) => entry.name === name)
      .map(({ sha256 }) => `${manifest.registry}/${name}/-/${sha256}.tgz`),
  );
  return urls.length === PACKAGES.length ? urls : [];
});

/** Runs `alchemy dev` until the app is up, checks what it serves and stops it. */
const check = Effect.fn(function* (project: string, version: string) {
  const path = yield* Path.Path;
  const child = yield* ChildProcess.make("npx", ["alchemy", "dev", "--stage", "consumer"], {
    cwd: project,
    env: {
      ALCHEMY_HOME: path.join(project, "home"),
      CI: "1",
      T3CODE_TELEMETRY_ENABLED: "false",
    },
    extendEnv: true,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
    killSignal: "SIGINT",
    forceKillAfter: "20 seconds",
  });
  let output = "";
  const url = yield* child.stdout.pipe(
    Stream.decodeText,
    Stream.tap((text) => Console.log(text.trimEnd())),
    Stream.map((text) => /\burl\s*:\s*['"]?(http[^\s'",]+)/.exec((output += text))?.[1]),
    Stream.filter((found) => found !== undefined),
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
    Effect.timeout("3 minutes"),
    Effect.mapError(() => new ConsumerFailed({ message: "alchemy dev did not start the app" })),
  );

  const client = yield* HttpClient.HttpClient;
  const page = yield* Effect.flatMap(client.get(url), (response) => response.text);
  const environment = yield* Effect.flatMap(
    client.get(`${url}/.well-known/t3/environment`),
    (response) => response.json,
  ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Environment)));
  const api = yield* client.get(`${url}/_x/api/tasks`);
  const seen = {
    branded: page.includes("<title>Foreman</title>"),
    release: environment.serverVersion,
    // Its server program answers, and asks for a sign-in.
    api: api.status,
  };
  const expected = { branded: true, release: version, api: 401 };
  if (JSON.stringify(seen) !== JSON.stringify(expected))
    return yield* new ConsumerFailed({
      message: `Expected ${JSON.stringify(expected)} at ${url}, got ${JSON.stringify(seen)}`,
    });
  yield* Console.log(`T3 Code ${version} serves the product at ${url}`);
}, Effect.scoped);

const command = Command.make(
  "test-t3code-consumer",
  {
    packages: Argument.String("package").pipe(
      Argument.withDescription("What npm installs for @alchemy.run/t3code and alchemy"),
      Argument.variadic(),
    ),
  },
  Effect.fn(function* ({ packages }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = path.resolve(import.meta.dirname, "..");
    const example = path.join(root, "examples", "t3code-product");

    const install = packages.length
      ? packages.map((spec) => (spec.endsWith(".tgz") ? path.resolve(spec) : spec))
      : yield* packed(root);
    if (!install.length)
      return yield* Console.log(
        "No packed @alchemy.run/t3code to install: name the packages, or run `pkg pack` first.",
      );

    // Nothing above a temporary directory has a `node_modules`, so only what
    // is installed here resolves.
    const project = yield* fs.makeTempDirectoryScoped({ prefix: "alchemy-t3code-consumer-" });
    for (const entry of ["alchemy.run.ts", "icon.png", "src", "theme.json"])
      yield* fs.copy(path.join(example, entry), path.join(project, entry));

    // The example's dependencies, with the versions the workspace has for `catalog:`.
    const manifest = yield* readJson(Example, path.join(example, "package.json"));
    const dependencies: Record<string, string> = {};
    for (const [name, spec] of Object.entries(manifest.dependencies))
      if (spec.startsWith("catalog:"))
        dependencies[name] = (yield* readJson(
          Versioned,
          path.join(example, "node_modules", name, "package.json"),
        )).version;
    yield* fs.writeFileString(
      path.join(project, "package.json"),
      JSON.stringify({ name: "t3code-consumer", private: true, type: "module", dependencies }),
    );

    // The range names each release, oldest first: "0.1.16 || 0.1.17".
    const { peerDependencies } = yield* readJson(
      Supports,
      path.join(root, "packages", "t3code", "package.json"),
    );
    for (const [index, version] of peerDependencies.t3.split(" || ").entries()) {
      yield* npmInstall(project, [...(index === 0 ? install : []), `t3@${version}`]);
      yield* check(project, version);
    }
  }, Effect.scoped),
);

Command.run(command, { version: "0.0.0" }).pipe(
  Effect.provide([NodeServices.layer, FetchHttpClient.layer]),
  NodeRuntime.runMain,
);
