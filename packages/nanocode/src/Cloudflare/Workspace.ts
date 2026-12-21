import { Bash, Command } from "nanocode-ts/bash";
import { root, storage, defaultFileBytes } from "nanocode-ts/cloudflare/workspace";
import { denyNetwork } from "../internal/denyNetwork.ts";

export type { Service as SandboxService } from "nanocode-ts/cloudflare/sandbox";
export {
  root,
  workspacePrefix,
  workspaceKey,
  sessionWorkspacePrefix,
  deleteWorkspace,
} from "nanocode-ts/cloudflare/workspace";
/** JSON sent to the private runner for python and python3. */
export type RunnerRequest = Command.RunnerRequest;
/** The runner returns stdout, stderr and the process exit code. */
export type RunnerResult = Command.RunnerResult;

export interface ShellOptions extends Pick<Bash.create.Options, "cwd" | "env" | "limits" | "wasm"> {
  /**
   * Let `curl` and the runner's commands reach the internet.
   * @default false
   */
  network?: boolean;
  /**
   * Largest file the shell reads or writes in the bucket. Larger files stay
   * readable by the runner's commands.
   * @default 33554432 (32 MiB)
   */
  maxFileBytes?: number;
}

/**
 * A Nanocode Bash whose `/workspace` is the bucket's `${session}/` prefix.
 * `python` and `python3` run through `runner`, which sees the same files;
 * every other command runs in WebAssembly. Paths outside `/workspace` last
 * for this shell only.
 *
 * **Example:** A shell for one session in a Durable Object
 * ```ts
 * const prefix = await workspacePrefix(account, sessionName);
 * const shell = await makeShell(env.FILES, prefix, env.RUNNER);
 * const { stdout } = await shell.exec("python3 -c 'print(6 * 7)'");
 * ```
 */
export async function makeShell(
  bucket: R2Bucket,
  session: string,
  runner: Fetcher,
  { network = false, maxFileBytes = defaultFileBytes, ...options }: ShellOptions = {},
): Promise<Bash.Bash> {
  const python = Command.remote(runner, session, network);
  return Bash.create({
    ...options,
    cwd: options.cwd ?? root,
    limits: { maxMemoryBytes: 64 * 1024 * 1024, timeoutMs: 90_000, ...options.limits },
    fs: storage(bucket, session, maxFileBytes),
    psh: async () => (await import("nanocode-ts/psh.wasm")).default,
    fetch: network ? fetch : denyNetwork(),
    commands: { python, python3: python },
  });
}
