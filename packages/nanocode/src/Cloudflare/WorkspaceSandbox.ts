import { env } from "cloudflare:workers";
import type { Contracts } from "nanocode-ts";
import { serve } from "nanocode-ts/cloudflare/sandbox";
import interpreter from "nanocode-ts/interpreter.wasm";
import { makeShell, workspaceKey, workspacePrefix, type ShellOptions } from "./Workspace.ts";

type Bindings = { FILES: R2Bucket; RUNNER: Fetcher; SHELL: string };
const settings: ShellOptions & { pdf?: boolean } = JSON.parse((env as Bindings).SHELL);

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

export const SandboxRunner: typeof sandbox.SandboxRunner = sandbox.SandboxRunner;
export default { fetch: () => new Response(null, { status: 404 }) };
