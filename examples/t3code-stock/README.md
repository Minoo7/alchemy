# T3 Code, as released

Runs [T3 Code](https://github.com/pingdotgg/t3code) from an Alchemy Stack, with nothing changed: the official server and the official web client.

```ts
const app = yield* T3Code.App("T3Code", {});
```

## Run it

```sh
pnpm dev
```

Open the "Sign in within an hour" link from the log. You need `git` and an agent such as Claude Code or Codex, installed and signed in.

## Upgrade T3 Code

Change the version of `t3` in `package.json` and install. Projects, chats and sign-ins carry over.

## Deploy

`pnpm run deploy` writes a Docker build context to run anywhere. See [Deploy](https://alchemy.run/t3code/deploy).
