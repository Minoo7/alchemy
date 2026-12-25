import { env } from "cloudflare:workers";
import type { Contracts } from "nanocode-ts";
import { serve } from "nanocode-ts/cloudflare/sandbox";
import interpreter from "nanocode-ts/interpreter.wasm";
import {
  makeShell,
  root,
  workspaceKey,
  workspacePrefix,
  type RunnerResult,
  type ShellOptions,
} from "./Workspace.ts";
import { shrinkImage } from "./WorkspaceSync.ts";

type Bindings = { FILES: R2Bucket; RUNNER: Fetcher; SHELL: string };
const settings: ShellOptions & { pdf?: boolean; shell?: "runner" } = JSON.parse((env as Bindings).SHELL);

const sandbox = serve<Bindings>(async (bindings, call, run) => {
  const session = await workspacePrefix(call.account, call.object, call.scope);
  const shell = await makeShell(bindings.FILES, session, bindings.RUNNER, {
    ...settings,
    cwd: call.cwd ?? settings.cwd,
    env: call.env,
    maxFileBytes: call.maxFileBytes ?? settings.maxFileBytes,
    wasm: { interpreter },
  });
  const host = shell.workspace();
  if (settings.shell === "runner") runnerShell(host, bindings.RUNNER, session, call.env);
  if (settings.pdf)
    host.readPdf = async (path, range) => {
      workspaceKey(session, path);
      const response = await bindings.RUNNER.fetch("https://runner/pdf", {
        method: "POST",
        body: JSON.stringify({ session, path, range }),
      });
      if (!response.ok) throw new Error(path + ": " + (await response.text()));
      return response.json<Contracts.PdfPages>();
    };
  return run(host);
});

/**
 * Run whole commands in the runner's sandbox, and read and write files outside
 * the workspace there too, so both see one file system.
 */
function runnerShell(
  host: Contracts.WorkspaceHost,
  runner: Fetcher,
  session: string,
  env: Record<string, string> = {},
) {
  const run = async (
    command: string,
    cwd = settings.cwd ?? root,
    timeoutMs = 120_000,
    stdin?: string,
    signal?: AbortSignal,
  ) => {
    const response = await runner.fetch("https://runner/run", {
      method: "POST",
      signal,
      body: JSON.stringify({
        session,
        shell: true,
        args: [command],
        cwd,
        env,
        timeoutMs,
        network: settings.network ?? false,
        ...(stdin ? { stdin } : {}),
      }),
    });
    if (!response.ok) throw new Error(await response.text());
    return response.json<RunnerResult>();
  };
  host.run = async (request, signal) => {
    const timeout = request.timeout_ms ?? 120_000;
    const { stdout, stderr, exitCode } = await run(
      request.command,
      request.cwd,
      timeout,
      request.stdin,
      signal,
    );
    const timedOut = exitCode === 124 || exitCode === 137;
    return {
      stdout,
      stderr: timedOut ? stderr + "Command timed out after " + timeout + " ms\n" : stderr,
      exit_code: exitCode,
      truncated: false,
    };
  };
  const outside = (path: string) => path.startsWith("/") && !(path + "/").startsWith(root + "/");
  const quote = (path: string) => "'" + path.replaceAll("'", "'\\''") + "'";
  const image = /\.(png|jpe?g|gif|webp|bmp)$/i;
  // Opening a large image takes more memory than a Worker has.
  const bytes = async (path: string) => {
    const { stdout, stderr, exitCode } = await run(
      image.test(path)
        ? "python3 -c " + quote(shrinkImage) + " " + quote(path)
        : "base64 -w0 " + quote(path),
    );
    if (exitCode !== 0) throw new Error(stderr.trim());
    return Uint8Array.from(atob(stdout), (c) => c.charCodeAt(0));
  };
  const { exists, read, readBytes, write } = host;
  const found = async (path: string) => (await run("test -e " + quote(path))).exitCode === 0;
  host.exists = (path) => (outside(path) || !exists ? found(path) : exists(path));
  host.read = async (path) => {
    if (!outside(path)) return read(path);
    return (await found(path)) ? new TextDecoder().decode(await bytes(path)) : null;
  };
  host.readBytes = (path) => 
    outside(path) || image.test(path) || !readBytes ? bytes(path) : readBytes(path);
  host.write = async (path, contents) => {
    if (!outside(path)) return write(path, contents);
    const { stderr, exitCode } = await run(
      'mkdir -p "$(dirname ' + quote(path) + ')" && cat > ' + quote(path),
      undefined,
      undefined,
      contents,
    );
    if (exitCode !== 0) throw new Error(stderr.trim());
  };
}

export const SandboxRunner: typeof sandbox.SandboxRunner = sandbox.SandboxRunner;
export default { fetch: () => new Response(null, { status: 404 }) };
