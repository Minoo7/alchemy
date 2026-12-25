/**
 * Serves the product's client to T3 Code's desktop app, as the address of
 * View > Use Custom Frontend. The app takes one only from a server that signs
 * its answers, as T3 Code's own Vite plugin does. This speaks the same protocol:
 * `apps/web/vite/desktopFrontend.ts` and `packages/shared/src/devProxy.ts`.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import * as Effect from "effect/Effect";
import * as Mime from "effect/http/Mime";
import * as Option from "effect/Option";

const INSTANCE_HEADER = "x-t3code-desktop-frontend";
const KEY_HEADER = "x-t3code-frontend-key";
const PROOF_HEADER = "x-t3code-frontend-proof";
const WATCH_PATH = "/@t3code/desktop-frontend";
/** The desktop app gives up on a connection that is silent for 45 seconds. */
const HEARTBEAT_MS = 15_000;

/** Kept between runs, because the desktop app asks again about a server with another key. */
const readKey = (file: string) => {
  if (!fs.existsSync(file)) {
    const { privateKey } = crypto.generateKeyPairSync("ml-dsa-44");
    fs.writeFileSync(file, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  }
  const key = crypto.createPrivateKey(fs.readFileSync(file));
  const publicKey = crypto
    .createPublicKey(key)
    .export({ format: "der", type: "spki" })
    .toString("base64url");
  return { key, publicKey };
};

/** What people compare with the desktop app's question before they trust another machine. */
const fingerprintOf = (publicKey: string) =>
  crypto
    .createHash("sha256")
    .update(publicKey)
    .digest("hex")
    .slice(0, 24)
    .replace(/.{4}(?=.)/g, "$& ");

/** Serves `directory` until the scope closes. A new `index.html` in it reloads the desktop app. */
export const serveFrontend = (options: {
  readonly host: string;
  readonly port: number;
  readonly directory: string;
  readonly keyFile: string;
}) =>
  Effect.acquireRelease(
    Effect.callback<{ fingerprint: string; stop: () => void }, Error>((resume) => {
      const root = fs.realpathSync(options.directory);
      const index = path.join(root, "index.html");
      const { key, publicKey } = readKey(options.keyFile);
      const watchers = new Set<http.ServerResponse>();
      let instance = crypto.randomUUID();

      // Without the last four, which JSON then turns into `null`, it only proves itself.
      const sign = (
        challenge: string,
        ...answer: [] | [url: string, status: number, type: string, digest: string]
      ) => {
        const [url, status, type, digest] = answer;
        const proof = ["t3code-frontend-v1", challenge, instance, url, status, type, digest];
        return crypto.sign(null, Buffer.from(JSON.stringify(proof)), key).toString("base64url");
      };

      const read = (url: string) => {
        try {
          const { pathname } = new URL(url, "http://frontend");
          const target = path.resolve(root, `.${decodeURIComponent(pathname)}`);
          const file = target === root ? index : target;
          return file.startsWith(root + path.sep)
            ? { file, body: fs.readFileSync(file) }
            : undefined;
        } catch {
          return undefined;
        }
      };

      const server = http.createServer((request, response) => {
        const challenge = request.headers[INSTANCE_HEADER];
        const url = request.url ?? "/";
        if (
          request.method !== "GET" ||
          typeof challenge !== "string" ||
          !/^[a-f0-9]{32}$/.test(challenge)
        ) {
          return void response.writeHead(404).end("This address is for T3 Code's desktop app.\n");
        }
        response.setHeader(INSTANCE_HEADER, instance);
        if (url === WATCH_PATH) {
          response.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-store, no-transform",
            [KEY_HEADER]: publicKey,
            [PROOF_HEADER]: sign(challenge),
          });
          response.write(": connected\n\n");
          watchers.add(response);
          const heartbeat = setInterval(() => response.write(": ping\n\n"), HEARTBEAT_MS);
          response.on("close", () => {
            clearInterval(heartbeat);
            watchers.delete(response);
          });
          return;
        }
        const found = read(url);
        const status = found ? 200 : 404;
        const type = found
          ? Option.getOrElse(Mime.getType(found.file), () => "application/octet-stream")
          : "text/plain";
        const body = found?.body ?? Buffer.alloc(0);
        const digest = crypto.createHash("sha256").update(body).digest("hex");
        response.writeHead(status, {
          "Content-Type": type,
          "Cache-Control": "no-store",
          [PROOF_HEADER]: sign(challenge, url, status, type, digest),
        });
        response.end(body);
      });

      // Without its connection the desktop app looks for the server again, and
      // reloads when it finds another instance.
      const restart = () => {
        instance = crypto.randomUUID();
        for (const watcher of watchers) watcher.end();
      };
      fs.watchFile(index, { interval: 300 }, (now) => {
        if (now.mtimeMs > 0) restart();
      });

      server.once("error", (error) => resume(Effect.fail(error)));
      server.listen(options.port, options.host, () =>
        resume(
          Effect.succeed({
            fingerprint: fingerprintOf(publicKey),
            stop: () => {
              fs.unwatchFile(index);
              server.close();
              server.closeAllConnections();
            },
          }),
        ),
      );
    }),
    ({ stop }) => Effect.sync(stop),
  );
