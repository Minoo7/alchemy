# Build the Plana Nanocode SDK

Run `patches/nanocode/build.sh` on Linux with Git, Node 24, npm, Rust 1.97.1,
the wasm32-unknown-unknown target and clang-22. The script creates
`nanocode-ts.tgz` in the current directory. It fetches both official source
revisions, applies the numbered patches in order and checks both Git trees.
A local commit with the upstream timestamp identifies the patched Rust
checkout in the SDK fingerprint. By default the script builds WASM from source.

For a TypeScript change, set `NANOCODE_REUSE_WASM=1` to use the previous
release's generated files. The script checks the archive SHA-256, computes
the WASM fingerprint from the patched sources and checks every generated
file against the manifest. A mismatch fails the build.
Set the workflow variable to `"0"` when changing any WASM input. After a
full build, update the archive URL and digest before enabling reuse again.

## Ownership and removal

The Rust patches add native PDF input, page reads and Code Mode replay.
Patch 08 makes the WebAssembly `Read` bound images with the code the native
build uses. Upstream caps only the pixel size there, not the file size. The limits
match Claude Code 2.1.341 as measured: a longest side of 2000 pixels and about 500 KB,
keeping the source format when it already fits and JPEG otherwise.
Patch 09 keeps Claude images as references to the session's blob store, as Nanocode
does outside its gate log, and loads only the images a request sends. Without it a
conversation held about 4 MB for each image and outgrew the isolate near 30.
It also backports upstream's 2 MiB image cache for WebAssembly.
PDF pages are unchanged. Images that need over 40 MiB to decode are refused.
A workspace with `shell` set shrinks images in its Linux sandbox first, where
that limit does not apply.
The workspace keeps the originals for downloads and detail crops.
Longer histories can still grow beyond the tested workload.

The TypeScript patches apply in order. When upgrading, drop the patches covered by the new SDK,
then rebase the remaining patches and run their regression tests.

| TypeScript patches | What the SDK owns |
| --- | --- |
| 01–04 | Prompt files, per-type limits and the PDF host operation |
| 05–08 | The shared filesystem, R2, remote commands and Poppler page reads |
| 09 | SQLite session isolation and PostgreSQL GateLog storage |
| 10 | Interrupted tool calls and the boundary between parent and child events |
| 11 | Per-session MCP discovery and recovery of stale event reads |
| 12 | Workspace upload concurrency, prompt paths and shell guidance |
| 13 | Cloudflare warm session tests and the simulator's memory reading |
| 14 | Crash recovery progress and byte-bounded reads of completed reports |
| 15 | Read the saved turn report if a cached runner holds another request’s I/O |
| 16 | Persist a Stop until recovery consumes it |
| 17 | Hand an admitted turn to the session alarm at once |
| 18 | Bound a recovery slice so it yields before Cloudflare’s 15-minute limit |
| 19 | Give the model each MCP server’s `initialize` instructions after the workspace’s own |
| 20 | Settle a Stop that lands during a tool call instead of retrying it into a crash loop |
| 21 | Expose Nanocode’s `message_threads`, so Claude requests carry only new messages. Off by default |
| 22 | Move a long drive to a fresh runner between model calls from 9 minutes on, and resume at once instead of after 30 s |
| 23 | Let a host describe its own shell, and check files outside the workspace in the sandbox |
| 24 | Save every model reply, and hand a drive over when its memory passes the runtime budget |

Alchemy binds Workers and buckets, scopes access to each session, manages
sandbox lifetimes and supplies the durable journal. The application owns
the MCP gateway, approvals and credentials. It can pass the private gateway
to `Agent` as `mcpResolver`.

The build runs the warm session and recovery tests on the patched SDK source and tests
the unpacked archive with Node. Set `DATABASE_URL` to a disposable PostgreSQL
database to include the four gate storage tests. CI supplies PostgreSQL 17.

## Update the preview

1. Start a new `build/nanocode-sdk-*` branch from `preview/nanocode`.
2. Update the two upstream pins in [build.sh](build.sh). Remove patches
   included in those revisions. Keep the Plana Codex switch separate.
3. Review the patched trees before updating the expected tree IDs.
   Check the Rust version in the SDK against the workflow.
4. Push the changes to Plana. Download the `nanocode-sdk` artifact from
   [Actions](../../.github/workflows/nanocode-sdk.yml). Verify its SHA-256
   against the build log. Compare its unpacked files with the previous
   release and test the provider with the candidate.
5. Publish the verified archive on Plana-Solutions/alchemy under a new
   `nanocode-sdk-<commit>` tag. Use `--latest=false`. Never replace an asset.
6. Update the provider dependency, the file list check in `scripts/pack.ts`,
   the Python asset directory and the lockfile. Test the packed provider in
   a fresh project before pushing to `preview/nanocode`. Repeat the check
   with the published preview.

## Replay and recovery patches

- [Rust 07](nanocodex/07-code-output.patch) tracks [Nanocode #1603](https://github.com/nanocodexyz/nanocode/pull/1603). The reader reconstructs nested text from the structured result. An older reader still sees the structured value but cannot reconstruct the text. Keep reader support when rolling back a writer.
- [TypeScript 14](nanocode-ts/14-recovery-and-reports.patch) tracks [Nanocode TS #343](https://github.com/nanocodexyz/nanocode-ts/pull/343). Model output alone cannot reset the crash counter. Report reads follow the existing byte budget.
- [TypeScript 17](nanocode-ts/17-alarm-admission.patch) lets a trusted caller set `x-nanocode-drive: alarm` on a JSON turn. After durable admission, the session alarm runs the first step. This avoids interrupting a nested tool when the initial background request reaches its 24-second cap. The default path is unchanged.
- [TypeScript 18](nanocode-ts/18-runner-deadline.patch) passes the recovery deadline into the split Worker. The default 14 minutes leaves one minute of the Cloudflare alarm budget for cancellation, eviction and handoff. A tool interrupted mid-call can still return an unknown outcome.

At each repin, drop the hunks covered by upstream. Run the
[synthetic replay](replay/README.md), the SDK crash-loop simulator and
the provider consumer checks. Verify the hosted client with an attached
subscriber, reconnect, eviction, Stop and a new turn before deployment to users.
