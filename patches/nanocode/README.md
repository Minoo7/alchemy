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
file against the manifest. A mismatch fails the build. CI currently reuses the verified WASM from c7f676eb4bc2.
Set the workflow variable to `"0"` when changing any WASM input. After a
full build, update the archive URL and digest before enabling reuse again.

## Ownership and removal

The Rust patches cover PDF input, page reads, Code Mode replay, the Claude media window (08), child identity and durable results (09, 12) and Claude model selection and compatible thinking levels (10–11). The TypeScript patches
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
| 14 | Crash recovery progress and byte-bounded reads of completed reports |
| 15 | Read the saved turn report if a cached runner holds another request’s I/O |
| 16 | Workspace references and an encoded media budget shared by documents and images |
| 17 | Resumable log reads and committed parent pages for turn settlement |
| 18 | Per-call Code Mode identities and child controls scoped by session ID |
| 19 | Authorization before workspace, shell, host tool and MCP operations |
| 20 | Per-turn Claude model selection within the same provider and runtime limits |
| 21 | Isolated queued settings, terminal model refusals and session-scoped child budgets |
| 22 | Authenticated session requests, admission error codes, steer receipts and child log pagination |
| 23 | Session status, cancellation, recovery and idle workspace claims through SessionControl |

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

At each repin, drop the hunks covered by upstream. Run the
[synthetic replay](replay/README.md), the SDK crash-loop simulator and
the provider consumer checks. Verify the hosted client with an attached
subscriber, reconnect, eviction, Stop and a new turn before deployment to users.

## Check child results after a restart

With Node 24 and `OPENAI_API_KEY` set, run the following from the repository root.
This opt-in test makes up to 16 paid Responses API calls with the Claude harness
and GPT-5.4 mini. Pass the unpacked SDK directory containing `dist/`.

```sh
node patches/nanocode/tests/nested-children.mjs /path/to/unpacked-sdk
```

The test dispatches only two predefined tasks and their result submissions.
It recreates the WASM runtime over the same SQLite database, compares both
child IDs and completed results, rejects controls with the wrong session ID,
and asks each child for its own answer. A model that deviates from the
requested calls can fail the test before it reaches the restart.
