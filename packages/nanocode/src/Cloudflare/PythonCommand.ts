import type { Files, SandboxExec } from "alchemy/Sandbox";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as Response from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { Pdf } from "nanocode-ts/bash";
import { syncedShell } from "./WorkspaceSync.ts";

export { mountPath } from "./WorkspaceSync.ts";

const PdfRange = Schema.Struct({ first: Schema.Int, last: Schema.Int });

const Session = Schema.String.check(Schema.isPattern(/^[a-z0-9-]{1,64}$/));
const pdf = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      session: Session,
      path: Schema.String,
      range: Schema.optional(PdfRange),
    }),
  ),
);

const command = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      session: Session,
      network: Schema.Boolean,
      args: Schema.Array(Schema.String),
      shell: Schema.optional(Schema.Boolean),
      cwd: Schema.String,
      env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
      stdin: Schema.optional(Schema.String),
      timeoutMs: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
    }),
  ),
);

type PythonSandbox<E> = SandboxExec<E> & {
  readonly files: Pick<Files<E>, "write"> & Partial<Pick<Files<E>, "read">>;
};

/**
 * Serve the R2 workspace's python and python3 commands on a private Worker, and
 * its whole shell when the workspace sets `shell`. Mount the session at
 * `mountPath` for that shell, and at /workspace otherwise. PDF rendering requires a fresh offline sandbox.
 * Register cleanup with Effect.acquireRelease. The scope closes on failure too.
 * Bind only to a trusted sandbox Worker. Code in the sandbox controls its own
 * arguments and environment and must not inherit application credentials.
 */
export const PythonCommand = <E, R, CommandError>(
  open: (
    session: string,
    network: boolean,
  ) => Effect.Effect<PythonSandbox<CommandError>, E, R | Scope.Scope>,
) =>
  Effect.gen(function* () {
    const req = yield* HttpServerRequest;
    if (req.url === "/pdf") {
      const input = pdf(yield* req.text);
      if (Option.isNone(input)) return Response.text("Invalid PDF request", { status: 400 });
      const { session, path, range } = input.value;
      const box = yield* open(session, false);
      if (!box.files.read)
        return Response.text("PDF rendering requires sandbox file reads", { status: 501 });
      const { argv, output } = Pdf.poppler(path, range);
      const result = yield* box.exec(argv, { cwd: "/tmp", timeout: "60 seconds" });
      if (result.exitCode !== 0)
        return Response.text(result.stderr.trim().slice(-512) || "Unable to render PDF", {
          status: 422,
        });
      return Response.uint8Array(yield* box.files.read(output), {
        contentType: "application/json",
      });
    }
    const input = command(yield* req.text);
    if (Option.isNone(input)) return Response.text("Invalid Python command", { status: 400 });
    const { session, args, cwd, stdin, env, timeoutMs } = input.value;
    const box = yield* open(session, input.value.network);
    // Daytona v2 exec has no stdin option. Keep the script out of argv and R2.
    const argv: [string, ...string[]] = input.value.shell
      ? [...syncedShell(args[0] ?? "", cwd, timeoutMs ?? 120_000)]
      : ["python3", ...args];
    if (stdin !== undefined) {
      const file = "/tmp/nanocode-stdin-" + crypto.randomUUID();
      yield* box.files.write(file, stdin);
      argv.unshift("sh", "-c", 'exec 0<"$0" && /bin/rm -- "$0" && exec "$@"', file);
    }
    const { exitCode, stdout, stderr } = yield* box.exec(argv, {
      cwd: input.value.shell ? "/" : cwd,
      env,
      // The script ends a slow command itself, which keeps the output so far and saves its files.
      timeout: input.value.shell ? (timeoutMs ?? 120_000) + 60_000 : timeoutMs,
    });
    return yield* Response.json({ exitCode, stdout, stderr });
  }).pipe(
    Effect.scoped,
    Effect.catchCause(() =>
      Effect.succeed(Response.text("Python sandbox failed", { status: 502 })),
    ),
  );
