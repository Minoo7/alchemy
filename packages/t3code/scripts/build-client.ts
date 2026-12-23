/**
 * Builds the patched T3 Code web client for one release and keeps the files that
 * differ from the client in that release's official archive.
 *
 *   node packages/t3code/scripts/build-client.ts 0.1.17 [--check] [--work <dir>]
 *
 * `--check` builds again and fails if the result is not the committed one. The
 * build needs GNU tar and about 9 GB of memory, and writes `clients/<version>/`.
 */

import * as crypto from "node:crypto";
import * as zlib from "node:zlib";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess } from "effect/process";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { archiveUrl, isVersion, releases, versions } from "../src/internal/Releases.ts";
import { officialMessages, patches } from "../upstream/patches.ts";
import { clientInputs } from "../upstream/record.ts";

class BuildError extends Data.TaggedError("BuildError")<{ readonly message: string }> {}
const fail = (message: string) => Effect.fail(new BuildError({ message }));

const sha256 = (bytes: Uint8Array | string) =>
  crypto.createHash("sha256").update(bytes).digest("hex");

/** The public values in T3's `.env.example`, which its official client is built with. */
const PUBLIC_ENV = /^(T3CODE_CLERK_[A-Z_]+|T3CODE_RELAY_URL)=(.+)$/gm;

const run = Effect.fn(function* (
  cwd: string,
  command: string,
  args: ReadonlyArray<string>,
  env: Record<string, string> = {},
) {
  yield* Console.log(`$ ${command} ${args.join(" ")}`);
  const spawner = yield* ChildProcessSpawner;
  const code = yield* spawner.exitCode(
    ChildProcess.make(command, args, {
      cwd,
      env,
      extendEnv: true,
      stdout: "inherit",
      stderr: "inherit",
    }),
  );
  if (code !== 0) return yield* fail(`${command} ${args[0]} exited with ${code}`);
});

const listFiles = Effect.fn(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files: Array<string> = [];
  for (const entry of yield* fs.readDirectory(dir, { recursive: true })) {
    if ((yield* fs.stat(path.join(dir, entry))).type === "File") {
      files.push(entry.replaceAll("\\", "/"));
    }
  }
  return files.sort();
});

const LICENSES = "third-party-licenses.json";
const HASHED = /[\w.~+-]+-[\w-]{8}\.[a-z0-9]+(?:\.zst)?/g;
const HASH = /-[\w-]{8}(\.[a-z0-9]+(?:\.zst)?)$/;
const TEXT = /\.(?:m?js|css|html|json|webmanifest)$/;

/**
 * Renames the chunks of `built` to the names their counterparts have in
 * `official`, so a chunk that only differs in the names it imports becomes the
 * official file again. Returns what is left: the files our patches changed.
 */
const difference = (
  built: ReadonlyMap<string, Buffer>,
  official: ReadonlyMap<string, Buffer>,
): Map<string, Buffer> => {
  const family = (file: string) => file.replace(HASH, "-*$1");
  const normal = (file: string, bytes: Buffer) =>
    TEXT.test(file)
      ? sha256(bytes.toString("utf8").replace(HASHED, (name) => name.replace(HASH, "-*$1")))
      : sha256(bytes);

  const candidates = Map.groupBy(official.keys(), family);
  const rename = new Map<string, string>();
  for (const [name, files] of Map.groupBy(built.keys(), family)) {
    const free = new Set(candidates.get(name));
    const open: Array<string> = [];
    for (const file of files) {
      const digest = normal(file, built.get(file)!);
      const twin = [...free].find((other) => normal(other, official.get(other)!) === digest);
      if (twin === undefined) {
        open.push(file);
      } else {
        free.delete(twin);
        rename.set(file, twin);
      }
    }
    // One of a kind on each side is the same chunk with changed content.
    const [only] = free;
    if (open.length === 1 && free.size === 1) rename.set(open[0]!, only!);
  }

  const basenames = new Map(
    Array.from(rename, ([from, to]) => [from.split("/").at(-1)!, to.split("/").at(-1)!]),
  );
  const changed = new Map<string, Buffer>();
  for (const [file, bytes] of built) {
    const name = rename.get(file) ?? file;
    const content = TEXT.test(file)
      ? Buffer.from(
          bytes.toString("utf8").replace(HASHED, (match) => basenames.get(match) ?? match),
        )
      : bytes;
    if (!official.get(name)?.equals(content)) changed.set(name, content);
  }
  return changed;
};

/** The strings of `officialMessages` that name T3 Code, in every language. */
const readOfficialTexts = Effect.fn(function* (translations: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const texts = new Set<string>();
  const absent = new Set<string>();
  for (const file of (yield* fs.readDirectory(translations)).sort()) {
    const messages = JSON.parse(yield* fs.readFileString(path.join(translations, file))) as Record<
      string,
      unknown
    >;
    for (const id of officialMessages) {
      if (messages[id] === undefined) {
        absent.add(id);
        continue;
      }
      const parts = [messages[id]].flat().filter((part) => typeof part === "string");
      const named = parts.filter((part) => /T3[ -]Code/.test(part));
      if (named.length === 0) return yield* fail(`${file} has no message ${id} with T3 Code in it`);
      for (const text of named) texts.add(text);
    }
  }
  if (absent.size > 0) {
    yield* Console.log(`This release has no message ${[...absent].join(", ")}`);
  }
  return [...texts];
});

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const [version = "", ...flags] = process.argv.slice(2);
  if (!isVersion(version)) {
    return yield* fail(`Pass one of ${versions.join(", ")}, not "${version}"`);
  }
  const check = flags.includes("--check");
  const root = path.resolve(import.meta.dirname, "..");
  const work = flags.includes("--work")
    ? path.resolve(flags[flags.indexOf("--work") + 1]!)
    : yield* fs.makeTempDirectoryScoped({ prefix: "t3code-client-" });
  yield* fs.makeDirectory(work, { recursive: true });

  const spawner = yield* ChildProcessSpawner;
  const tarVersion = yield* spawner.string(ChildProcess.make("tar", ["--version"]));
  if (!tarVersion.includes("GNU tar")) return yield* fail("The archive needs GNU tar");

  const release = releases[version];
  const source = path.join(work, `source-${version}`);
  yield* fs.remove(source, { recursive: true, force: true });
  yield* run(work, "git", [
    "clone",
    "--quiet",
    "--depth",
    "1",
    "--branch",
    `v${version}`,
    "https://github.com/pingdotgg/t3code",
    source,
  ]);
  const head = yield* fs
    .readFileString(path.join(source, ".git", "HEAD"))
    .pipe(Effect.map((text) => text.trim()));
  if (head !== release.commit) return yield* fail(`v${version} is ${head}, not ${release.commit}`);

  const web = path.join(source, "apps", "web");
  for (const patch of patches) {
    for (const edit of patch.edits) {
      const file = path.join(web, "src", edit.file);
      const text = yield* fs.readFileString(file);
      const count = text.split(edit.find).length - 1;
      if (count !== 1) {
        return yield* fail(
          `${patch.id}: ${edit.file} has the anchor ${count} times:\n${edit.find}`,
        );
      }
      yield* fs.writeFileString(
        file,
        text.replace(edit.find, () => edit.replace),
      );
    }
  }
  yield* fs.copy(path.join(root, "upstream", "overlay"), web, { overwrite: true });
  yield* fs.copyFile(
    path.join(root, "src", "internal", "Protocol.ts"),
    path.join(web, "src", "alchemy", "protocol.ts"),
  );

  const manifest = JSON.parse(yield* fs.readFileString(path.join(source, "package.json"))) as {
    readonly packageManager: string;
  };
  const example = yield* fs.readFileString(path.join(source, ".env.example"));
  const env = {
    ...Object.fromEntries(Array.from(example.matchAll(PUBLIC_ENV), ([, k, v]) => [k!, v!])),
    // The manifests at a release tag still carry the version before it.
    APP_VERSION: version,
    GITHUB_REPOSITORY: "pingdotgg/t3code",
    npm_config_manage_package_manager_versions: "false",
    CI: "1",
  };
  yield* run(
    source,
    "npx",
    [
      "--yes",
      manifest.packageManager,
      "install",
      "--frozen-lockfile",
      "--filter",
      "@t3tools/web...",
      "--filter",
      "@t3tools/monorepo",
      "--filter",
      "@t3tools/scripts...",
    ],
    env,
  );
  yield* run(web, path.join(source, "node_modules", ".bin", "vp"), ["build"], env);
  // After the build, which writes the route types the overlay's routes need.
  yield* run(
    web,
    path.join(source, "node_modules", ".bin", "effect-tsgo"),
    ["tsc", "--noEmit"],
    env,
  );
  yield* run(
    source,
    "node",
    ["scripts/apply-web-brand-assets.ts", "production", "apps/web/dist"],
    env,
  );

  const archive = path.join(work, `t3-${version}.tar.gz`);
  if (!(yield* fs.exists(archive))) {
    yield* run(work, "curl", ["-fsSL", "-o", archive, archiveUrl(version, "linux-x64")]);
  }
  if (sha256(yield* fs.readFile(archive)) !== release.archives["linux-x64"]) {
    return yield* fail(`${archive} does not have the pinned SHA-256`);
  }
  const extracted = path.join(work, `official-${version}`);
  yield* fs.makeDirectory(extracted, { recursive: true });
  yield* run(work, "tar", ["-xzf", archive, "-C", extracted, "--strip-components=1"]);

  const load = Effect.fn(function* (dir: string) {
    const files = new Map<string, Buffer>();
    for (const file of yield* listFiles(dir)) {
      // The build manifest is derived again when a product is assembled. The
      // app-association files are upstream's own, the licence list is taken from
      // the release below, and releases leave the source maps out.
      if (/^(\.vite|\.well-known)\/|^third-party-licenses\.json$|\.map$/.test(file)) continue;
      files.set(file, Buffer.from(yield* fs.readFile(path.join(dir, file))));
    }
    return files;
  });
  const built = yield* load(path.join(web, "dist"));
  const changed = difference(built, yield* load(path.join(extracted, "client")));
  if (![...changed.values()].some((bytes) => bytes.includes("/_chat/x/$"))) {
    return yield* fail(
      "The build has no /x/$ route: T3's route generator did not pick up the overlay",
    );
  }

  const officialTexts = yield* readOfficialTexts(path.join(web, "src", "i18n", "translations"));
  const scripts = Array.from(built.values(), (bytes) => bytes.toString("utf8"));
  const missing = officialTexts.find((text) => !scripts.some((script) => script.includes(text)));
  if (missing !== undefined)
    return yield* fail(`The built client spells this another way: ${missing}`);
  // The changed files are minified code of T3's dependencies too, and have to
  // travel with its licences.
  changed.set(LICENSES, Buffer.from(yield* fs.readFile(path.join(extracted, "client", LICENSES))));
  const files = Object.fromEntries(
    Array.from(changed.keys())
      .sort()
      .map((file) => [file, changed.get(file)!]),
  );
  const index = Object.fromEntries(
    Object.entries(files).map(([file, bytes]) => [file, sha256(bytes)]),
  );
  const target = path.join(root, "clients", version);
  const record = `${JSON.stringify({ version, commit: release.commit, inputs: clientInputs(root, version), officialTexts, files: index }, null, 2)}\n`;
  if (check) {
    const committed = yield* fs.readFileString(path.join(target, "client.json"));
    if (committed !== record) return yield* fail(`clients/${version} is out of date`);
    return yield* Console.log(`clients/${version} matches a fresh build`);
  }

  const stage = path.join(work, `stage-${version}`);
  yield* fs.remove(stage, { recursive: true, force: true });
  for (const [file, bytes] of Object.entries(files)) {
    yield* fs.makeDirectory(path.dirname(path.join(stage, file)), { recursive: true });
    yield* fs.writeFile(path.join(stage, file), bytes);
  }
  const tar = path.join(work, `client-${version}.tar`);
  yield* run(work, "tar", [
    "--sort=name",
    "--mtime=@0",
    "--owner=0",
    "--group=0",
    "--numeric-owner",
    "--mode=u=rwX,go=rX",
    "-cf",
    tar,
    "-C",
    stage,
    ".",
  ]);
  const compressed = zlib.brotliCompressSync(yield* fs.readFile(tar), {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
      [zlib.constants.BROTLI_PARAM_LGWIN]: 24,
    },
  });
  yield* fs.remove(target, { recursive: true, force: true });
  yield* fs.makeDirectory(target, { recursive: true });
  yield* fs.writeFile(path.join(target, "client.tar.br"), compressed);
  yield* fs.writeFileString(path.join(target, "client.json"), record);
  yield* Console.log(
    `clients/${version}: ${Object.keys(files).length} files, ${(compressed.length / 1e6).toFixed(1)} MB`,
  );
}).pipe(Effect.scoped);

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)));
