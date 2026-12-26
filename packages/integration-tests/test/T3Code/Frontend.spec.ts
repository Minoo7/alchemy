import * as crypto from "node:crypto";
import { expect, test } from "@playwright/test";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { eventually, install, makeMachine, play, run } from "./harness.ts";

const INSTANCE = "x-t3code-desktop-frontend";
const WATCH = "/@t3code/desktop-frontend";

/** Asks as T3 Code's desktop app does, and checks the signature by its rules. */
const ask = Effect.fn(function* (origin: string, url: string, publicKey?: string) {
  const challenge = crypto.randomBytes(16).toString("hex");
  const response = yield* play(() =>
    fetch(origin + url, { headers: { [INSTANCE]: challenge }, redirect: "error" }),
  );
  const instance = response.headers.get(INSTANCE)!;
  const type = response.headers.get("content-type")!;
  const key = publicKey ?? response.headers.get("x-t3code-frontend-key")!;
  const bytes = url === WATCH ? undefined : Buffer.from(yield* play(() => response.arrayBuffer()));
  const digest = bytes && crypto.createHash("sha256").update(bytes).digest("hex");
  const proof = bytes
    ? ["t3code-frontend-v1", challenge, instance, url, response.status, type, digest]
    : ["t3code-frontend-v1", challenge, instance, null, null, null, null];
  const signed = crypto.verify(
    null,
    Buffer.from(JSON.stringify(proof)),
    crypto.createPublicKey({
      key: Buffer.from(key, "base64url"),
      format: "der",
      type: "spki",
    }),
    Buffer.from(response.headers.get("x-t3code-frontend-proof")!, "base64url"),
  );
  expect(signed).toBe(true);
  return { response, instance, key, text: bytes?.toString("utf8") ?? "" };
});

test("the client is a custom frontend for T3 Code's desktop app", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const machine = yield* makeMachine;
      const project = yield* install(machine, "t3code-product", "0.1.17");
      const app = yield* project.dev;
      const origin = yield* app.printed(/desktop app: (http\S+)/);
      const folder = yield* app.printed(/desktop app: .* or (\S+)/);
      const ui = path.join(folder, "_x", "ui", "index.js");

      // The desktop app serves nothing that a link leads out of the folder for.
      expect(yield* fs.realPath(ui)).toBe(path.join(yield* fs.realPath(folder), "_x/ui/index.js"));

      const watch = yield* ask(origin, WATCH);
      const page = yield* ask(origin, "/", watch.key);
      expect(page.text).toContain("<title>Foreman</title>");
      expect((yield* ask(origin, "/_x/ui/index.js", watch.key)).text).toContain("All work");
      for (const url of ["/..%2f..%2fapp.json", "/%", "/missing.js"]) {
        expect((yield* ask(origin, url, watch.key)).response.status).toBe(404);
      }
      expect((yield* play(() => fetch(origin))).status).toBe(404);

      // An edit ends the connection, after which the desktop app finds another instance.
      const before = yield* fs.stat(path.join(folder, "index.html"));
      const board = path.join(project.directory, "src", "Board.tsx");
      const text = yield* fs.readFileString(board);
      yield* fs.writeFileString(board, text.replaceAll("All work", "Everything"));
      yield* play(() => watch.response.text());
      const next = yield* ask(origin, WATCH);
      expect(next.key).toBe(watch.key);
      expect(next.instance).not.toBe(watch.instance);
      yield* eventually(
        "the edited UI",
        ask(origin, "/_x/ui/index.js", watch.key).pipe(
          Effect.map(({ text }) => (text.includes("Everything") ? true : undefined)),
        ),
      );
      const after = yield* fs.stat(path.join(folder, "index.html"));
      expect(after.mtime).not.toEqual(before.mtime);
    }),
  ));
