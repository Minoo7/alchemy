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
file against the manifest. A mismatch fails the build. CI uses this mode.
Set the workflow variable to `"0"` when changing any WASM input. After a
full build, update the archive URL and digest before enabling reuse again.

## Ownership and removal

The Rust patches add native PDF input and page reads. The TypeScript patches
apply in order. When upgrading, drop the patches covered by the new SDK,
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

Alchemy binds Workers and buckets, scopes access to each session, manages
sandbox lifetimes and supplies the durable journal. The application owns
the MCP gateway, approvals and credentials. It can pass the private gateway
to `Agent` as `mcpResolver`.

The build runs the warm session tests on the patched SDK source and tests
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
