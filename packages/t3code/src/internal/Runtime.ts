/** Downloads a T3 Code release and lays a product out beside it. */

import * as crypto from "node:crypto";
import { symlink } from "node:fs/promises";
import * as zlib from "node:zlib";
import * as Config from "effect/Config";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import {
  APP_FILE,
  CLIENT_DIR,
  ICON,
  LAUNCHER,
  UI_DIR,
  UI_PATH,
  type AppFile,
} from "./AppDirectory.ts";
import { assembleClient } from "./Client.ts";
import { archiveUrl, releases, type Target, type Version } from "./Releases.ts";

export class RuntimeError extends Data.TaggedError("T3Code.RuntimeError")<{
  readonly message: string;
}> {}

const sha256 = (bytes: Uint8Array | string) =>
  crypto.createHash("sha256").update(bytes).digest("hex");

const currentTarget = (version: Version) =>
  Effect.suspend(() => {
    const target = `${process.platform}-${process.arch}`;
    return Object.hasOwn(releases[version].archives, target)
      ? Effect.succeed(target as Target)
      : Effect.fail(
          new RuntimeError({ message: `T3 Code ${version} has no release for ${target}` }),
        );
  });

const tar = Effect.fn(function* (args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner;
  const windows = yield* Effect.sync(() => process.platform === "win32");
  // Git for Windows has a tar too, often first on the path, and it can't read a zip. Git's
  // shell also puts this name in capitals.
  const command = windows
    ? `${yield* Config.String("SystemRoot").pipe(
        Config.orElse(() => Config.String("SYSTEMROOT")),
        Config.withDefault("C:\\Windows"),
      )}\\System32\\tar.exe`
    : "tar";
  const code = yield* spawner.exitCode(
    ChildProcess.make(command, args, { stdout: "ignore", stderr: "inherit" }),
  );
  if (code !== 0) return yield* new RuntimeError({ message: `tar ${args[0]} exited with ${code}` });
});

/** The extracted official release, downloaded once and checked against its pinned SHA-256. */
const ensureRelease = Effect.fn(function* (version: Version, releasesDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = yield* currentTarget(version);
  const directory = path.join(releasesDir, `${version}-${target}`);
  if (yield* fs.exists(directory)) return directory;

  const url = archiveUrl(version, target);
  yield* Effect.logInfo(`Downloading T3 Code ${version} from ${url}`);
  yield* fs.makeDirectory(releasesDir, { recursive: true });
  // Beside the final directory, so the rename below stays on one file system.
  const work = yield* fs.makeTempDirectoryScoped({ directory: releasesDir, prefix: ".download-" });
  const archive = path.join(work, "archive");
  const digest = yield* HttpClient.HttpClient.pipe(
    Effect.map(HttpClient.filterStatusOk),
    Effect.flatMap((http) => http.get(url)),
    Effect.flatMap((response) =>
      Effect.suspend(() => {
        const hash = crypto.createHash("sha256");
        return response.stream.pipe(
          Stream.tap((chunk) => Effect.sync(() => hash.update(chunk))),
          Stream.run(fs.sink(archive)),
          Effect.map(() => hash.digest("hex")),
        );
      }),
    ),
    // About a minute: GitHub answers 5xx for that long now and then.
    Effect.retry({
      schedule: Schedule.exponential("1 second"),
      times: 6,
      // Not a full disk or a refusal. An answer that is cut short is a `DecodeError`.
      while: (error) =>
        error._tag === "HttpClientError" &&
        (error.reason._tag === "DecodeError" || HttpClient.isTransientError(error)),
    }),
    Effect.mapError(
      (cause) => new RuntimeError({ message: `Could not download ${url}: ${cause.message}` }),
    ),
  );
  const expected = releases[version].archives[target];
  if (digest !== expected) {
    return yield* new RuntimeError({
      message: `${url} has SHA-256 ${digest}, not the pinned ${expected}`,
    });
  }
  const extracted = path.join(work, "release");
  yield* fs.makeDirectory(extracted);
  yield* tar(["-xf", archive, "-C", extracted, "--strip-components=1"]);
  yield* fs.rename(extracted, directory).pipe(
    // Another process finished the same download first.
    Effect.catchTag("PlatformError", (error) =>
      Effect.flatMap(fs.exists(directory), (exists) => (exists ? Effect.void : Effect.fail(error))),
    ),
  );
  return directory;
}, Effect.scoped);

/** A junction on Windows, where a symlink needs an administrator and Effect's `symlink` makes one. */
const linkDirectory = (target: string, link: string) =>
  Effect.tryPromise({
    try: () => symlink(target, link, "junction"),
    catch: (cause) => new RuntimeError({ message: `Could not link ${link}: ${String(cause)}` }),
  });

/**
 * Puts the product's UI in the client. T3 Code's desktop app serves a custom
 * frontend only from inside its folder, so it is a copy. An image is assembled
 * before the UI is there and can't change once it runs, so it gets a link.
 */
const placeUi = Effect.fn(function* (app: string, client: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const [from, to] = [path.join(app, UI_DIR), path.join(client, UI_PATH)];
  if (Option.isSome(yield* Effect.option(fs.readLink(to)))) return;
  yield* fs.makeDirectory(path.dirname(to), { recursive: true });
  if (!(yield* fs.exists(from))) return yield* linkDirectory(from, to);
  yield* fs.remove(to, { recursive: true, force: true });
  yield* fs.copy(from, to);
});

/** What `client.json` says about the patched client beside it. */
interface ClientRecord {
  readonly version: string;
  readonly officialTexts: ReadonlyArray<string>;
  readonly files: Record<string, string>;
}

/** Unpacks the files our patches changed, checking each against its record. */
const extractPatched = Effect.fn(function* (
  record: ClientRecord,
  from: string,
  to: string,
  version: Version,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (record.version !== version) {
    return yield* new RuntimeError({
      message: `The patched client is for T3 Code ${record.version}, not ${version}`,
    });
  }
  const archive = `${to}.tar`;
  const compressed = yield* fs.readFile(path.join(from, "client.tar.br"));
  const unpacked = yield* Effect.try({
    try: () => zlib.brotliDecompressSync(compressed),
    catch: () => new RuntimeError({ message: "The patched client is damaged" }),
  });
  yield* fs.writeFile(archive, unpacked);
  yield* fs.makeDirectory(to, { recursive: true });
  yield* tar(["-xf", archive, "-C", to]);
  yield* fs.remove(archive);
  for (const [file, digest] of Object.entries(record.files)) {
    if (sha256(yield* fs.readFile(path.join(to, file))) !== digest) {
      return yield* new RuntimeError({ message: `The patched client's ${file} is damaged` });
    }
  }
});

/**
 * The directory whose `t3` runs the product. Without a brand that is the
 * official release itself. With one it holds the same executable beside the
 * product's client, because T3 serves the `client` directory next to its own
 * executable and offers no setting for it.
 */
export const prepare = Effect.fn(function* (app: string, releasesDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const appFile = yield* fs.readFileString(path.join(app, APP_FILE));
  const { version, brand, ui } = JSON.parse(appFile) as AppFile;
  const release = yield* ensureRelease(version, releasesDir);
  if (brand === null) return release;

  const runtime = path.join(app, "runtime");
  const stamp = path.join(runtime, ".complete");
  const icon = yield* fs.readFile(path.join(app, ICON));
  const record = yield* fs.readFileString(path.join(app, CLIENT_DIR, "client.json"));
  // The launcher holds the code that assembles the client.
  const launcher = yield* fs.readFile(path.join(app, LAUNCHER));
  const key = sha256(JSON.stringify([release, brand, ui, sha256(icon), record, sha256(launcher)]));
  const current = yield* fs.readFileString(stamp).pipe(Effect.orElseSucceed(() => ""));
  if (current === key) {
    if (ui) yield* placeUi(app, path.join(runtime, "client"));
    return runtime;
  }

  yield* fs.remove(runtime, { recursive: true, force: true });
  yield* fs.makeDirectory(runtime, { recursive: true });
  for (const entry of yield* fs.readDirectory(release)) {
    if (entry === "client") continue;
    const [from, to] = [path.join(release, entry), path.join(runtime, entry)];
    if ((yield* fs.stat(from)).type === "Directory") {
      yield* linkDirectory(from, to);
    } else {
      // T3 finds its client through the executable's real path, so not a symlink.
      yield* fs.link(from, to).pipe(Effect.catchTag("PlatformError", () => fs.copyFile(from, to)));
    }
  }
  const patched = path.join(runtime, ".patched");
  const client = JSON.parse(record) as ClientRecord;
  yield* extractPatched(client, path.join(app, CLIENT_DIR), patched, version);
  yield* assembleClient({
    official: path.join(release, "client"),
    patched,
    out: path.join(runtime, "client"),
    key: key.slice(0, 12),
    name: brand.name,
    icon,
    ui,
    theme: brand.theme,
    officialTexts: client.officialTexts,
  });
  yield* fs.remove(patched, { recursive: true });
  if (ui) yield* placeUi(app, path.join(runtime, "client"));
  yield* fs.writeFileString(stamp, key);
  return runtime;
});
