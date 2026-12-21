# Build the Plana Nanocode SDK

Run `patches/nanocode/build.sh` on Linux with Git, Node 24, npm, Rust 1.97.1,
the wasm32-unknown-unknown target and clang-22. The script creates
`nanocode-ts.tgz` in the current directory. It fetches both official source
revisions, applies the numbered patches in order and checks both Git trees.
A local commit with the upstream timestamp identifies the patched Rust
checkout in the SDK fingerprint. Each run compiles WASM from source.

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
