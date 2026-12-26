# Maintaining @alchemy.run/t3code

## What is kept from upstream

- `src/internal/Releases.ts` pins every supported release: the tag's commit and the SHA-256 of each server archive.
- `upstream/patches.ts` holds the edits to T3 Code's web client, and `upstream/overlay/` the files added to it. One set of patches serves every release.
- `clients/<version>/` is the result: the client files that differ from the official ones. An app downloads the official release and lays these over it. `clients/LICENSE` is T3 Code's license, which goes along into the app.
- `PATCHES.md` is generated from all of the above.

Nothing else depends on T3 Code's internals, except the parts of its API that `src/Client.ts`, `src/internal/Connection.ts`, `src/internal/Gateway.ts` and `src/internal/Launch.ts` name, the theme file and browser storage in `src/internal/Theme.ts`, and the layout of a release, with the names of its icons, in `src/internal/Client.ts` and `src/internal/Runtime.ts`.

## See a release coming

T3 Code's main branch is far ahead of its latest release. This tells in a few seconds whether the edits still fit it, or any other branch, tag or commit, without building anything:

```sh
node packages/t3code/scripts/check-upstream.ts main
```

It names each edit whose anchor is gone or ambiguous there. It says nothing about the T3 Code API the package uses, which step 4 below covers.

## Add a T3 Code release

1. Pin it in `src/internal/Releases.ts`. The commit and the checksums come from GitHub:

   ```sh
   git ls-remote https://github.com/pingdotgg/t3code 'refs/tags/v0.1.18^{}' refs/tags/v0.1.18
   gh api repos/pingdotgg/t3code/releases/tags/v0.1.18 --jq '.assets[] | .name + " " + .digest'
   ```

2. Add it to the `t3` range in `peerDependencies`, and set `devDependencies` and both examples to it.

3. Build its client. This takes GNU tar, about 9 GB of memory and a few minutes:

   ```sh
   pnpm --filter @alchemy.run/t3code build:client 0.1.18
   ```

   The build also type-checks T3 Code's client with the overlay in it. An edit whose anchor is gone or ambiguous stops the build and names the edit. Change its anchor to text that is unique in every supported release, then build the others again.

4. Read what changed upstream in the API the package uses:

   ```sh
   git diff v0.1.17 v0.1.18 -- packages/contracts/src apps/server/src/auth apps/server/src/cli
   ```

   A field that `src/internal/Connection.ts` reads as optional can go missing without an error. Check these:

   - The fields of `Shell` against `OrchestrationV2ThreadShell`, `latestRunCompletedAt` and `lastError` among them, and the statuses against `threadStatus.ts` and `threadShell.ts` in `packages/client-runtime/src/state`.
   - The kinds of `orchestration.subscribeShell`, and `resolvedRepositoryIdentityRoots`, which marks a snapshot without chats.
   - The history at `/api/orchestration/threads/:id/bounded`.
   - `mcpServers` in the settings, how T3 Code fills in `${NAME}` there, the scopes that `server.getSettings` and `server.updateSettings` ask for, and `T3CODE_THREAD_ID`, which names the chat to a tool.
   - The theme file and what the page reads of it before it loads:

     ```sh
     git diff v0.1.17 v0.1.18 -- apps/web/index.html apps/web/src/hooks/useTheme.ts \
       apps/web/src/hooks/useDefaultTheme.ts apps/server/src/environmentTheme.ts
     ```

   - The page's address in the desktop app and how T3 Code signs a request, which `src/internal/Gateway.ts` and `upstream/overlay/src/alchemy/program.ts` rely on. In 0.1.17 the desktop app sends no `Origin`, so look at a real one:

     ```sh
     git diff v0.1.17 v0.1.18 -- apps/server/src/httpCors.ts apps/desktop/src/electron \
       packages/client-runtime/src/state/environmentHttpAuth.ts packages/shared/src/devProxy.ts
     ```

   - The icons, because a product's replaces them by name:

     ```sh
     git diff --stat v0.1.17 v0.1.18 -- apps/web/public
     ```

   Read the new messages that name T3 Code too. A product's name takes its place, so add the ID of each one that would be false then, such as one about T3 Code's phone app, to `officialMessages` in `upstream/patches.ts`. Build the clients again if you did. The build prints the IDs a release doesn't have. One that no release has is a message T3 Code reworded.

   ```sh
   git diff v0.1.17 v0.1.18 -- apps/web/src/i18n/translations/en.json | grep '^+.*T3 Code'
   ```

5. Add a `t3-0.1.18` alias to `packages/integration-tests/package.json`, point `OLD` and `NEW` in `test/T3Code/Products.spec.ts` and the lists of releases in `Chat.spec.ts`, `Theme.spec.ts`, `Container.test.ts` and `fixtures/Probe.ts` at the two latest, and set `RELEASE` in `fixtures/Probe.ts` and `VERSION` in `Desktop.spec.ts` to the latest. Then run the suite and look at its screenshots in `packages/integration-tests/.alchemy/t3code-evidence`:

   ```sh
   pnpm --filter @alchemy.run/integration-tests exec playwright install chromium
   pnpm test:integration test/T3Code
   ```

   The suite compares an app without options to `npx t3`, file by file and picture by picture, and takes the product example through an upgrade, a lost connection and its removal.

   One test runs the example in T3 Code's desktop app, and skips without it. Point the download in `.depot/workflows/check.yml` at the release, which takes the tag, the Mac file's name and the three digests from step 1. To run it yourself, unpack the app and name the program inside. On Linux this takes a display and an unlocked keyring, as that workflow sets up. On a Mac it takes an account that hasn't used T3 Code's desktop app, because the app keeps its profile in the real home:

   ```sh
   cd packages/integration-tests/test/T3Code
   T3CODE_DESKTOP_APP="$HOME/Downloads/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)" \
     pnpm exec playwright test Desktop.spec.ts
   ```

6. Write the record again. Name the release in `README.md`, `THIRD_PARTY_LICENSES.md` and `website/src/content/docs/t3code/`, whose install commands pin the newest one:

   ```sh
   node packages/t3code/scripts/patch-record.ts
   ```

7. Pack the package and install it outside the repository, with the `alchemy` it belongs to. The script runs the product example on every release, and changes nothing but `t3` between them:

   ```sh
   pnpm --filter @alchemy.run/t3code build
   pnpm --filter @alchemy.run/t3code pack --out /tmp/t3code.tgz
   node scripts/test-t3code-consumer.ts /tmp/t3code.tgz \
     alchemy@$(node -p 'require("./packages/alchemy/package.json").version')
   ```

## Change a patch

Prefer a file in `upstream/overlay/` over an edit, and an edit that adds a line over one that replaces it. Give each patch a `why`. Rebuild every client and write the record again afterwards. `node packages/t3code/scripts/patch-record.ts --check` fails until you have, or when an archive isn't what its `client.json` says, and `build:client <version> --check` tells whether a committed client is what its sources give.

## Drop a release

Remove it from `Releases.ts`, `clients/`, the peer range, the tests, and the pages step 6 names. An app that still has it installed gets an error that names the supported releases.

## Publish the package for the first time

The release workflow publishes with npm's trusted publishing, which npm only lets you set up for a package that exists. Before the first release with this package in it, an owner of the `@alchemy.run` organization has to publish one version by hand:

```sh
pnpm install
pnpm build:pkg
pnpm --filter @alchemy.run/t3code publish --access public --no-git-checks
```

`pnpm publish` swaps in `publishConfig` and the versions behind `workspace:` and `catalog:`. `npm publish` does not. Then add the release workflow as the package's trusted publisher on npm, and remove this section.
