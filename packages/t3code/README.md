# @alchemy.run/t3code

Build your own product on [T3 Code](https://github.com/pingdotgg/t3code), the web app for running coding agents, with [Alchemy](https://alchemy.run). Your name, colors, settings, pages, commands, chat panels and agent tools live in your repository, so there is no fork to maintain.

T3 Code's server is always the official release. Its web client is too, until you give your product a name and icon: then the app uses one this package builds from T3 Code's source with [a small set of patches](https://github.com/alchemy-run/alchemy/blob/main/packages/t3code/PATCHES.md).

Unofficial: T3 Tools does not make, endorse or support this package.

```sh
npm install alchemy @alchemy.run/t3code effect @effect/platform-bun @effect/platform-node
npm install -E t3@0.1.17
```

T3 Code as released:

```typescript
// alchemy.run.ts
import * as T3Code from "@alchemy.run/t3code";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "MyApp",
  { providers: T3Code.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const app = yield* T3Code.App("T3", {});
    return { url: app.url };
  }),
);
```

`alchemy dev` runs it and prints a link to sign in with. Then make it yours:

```typescript
const app = yield* T3Code.App("Studio", {
  brand: { name: "Acme Studio", icon: "./icon.png" },
  ui: "./src/ui.tsx",
});
```

```tsx
// src/ui.tsx
import * as UI from "@alchemy.run/t3code/UI";

function Waiting() {
  const { threads } = UI.useSnapshot();
  const waiting = threads.filter((thread) => thread.status === "needs-input");
  return <UI.Page title="Waiting">{waiting.length} chats need you</UI.Page>;
}

export default UI.make({ pages: [UI.page("waiting", Waiting)] });
```

Remove an option, and T3 Code's own behavior is back.

## Upgrade

The `t3` dependency is the T3 Code release your app runs. Bump it to one that is supported here, and your code stays as it is.

| `@alchemy.run/t3code` supports | |
| --- | --- |
| T3 Code | 0.1.16, 0.1.17 |
| Node.js | 24.11.1 or newer |
| Systems | Tested on Linux with glibc and on Windows, both on x64. T3 Code also has releases for macOS on Apple silicon and for Linux and Windows on arm64, which this package downloads but is untested on. T3 Code has no release for Intel Macs. |

## Learn more

- [T3 Code on alchemy.run](https://alchemy.run/t3code)
- [Setup](https://alchemy.run/t3code/setup), [your own UI](https://alchemy.run/t3code/ui), [a server program](https://alchemy.run/t3code/server-program)
- [Deploy](https://alchemy.run/t3code/deploy) and [upgrade](https://alchemy.run/t3code/upgrade)
- Examples: [stock](https://github.com/alchemy-run/alchemy/tree/main/examples/t3code-stock) and [a product](https://github.com/alchemy-run/alchemy/tree/main/examples/t3code-product)
- [How to add a T3 Code release](https://github.com/alchemy-run/alchemy/blob/main/packages/t3code/CONTRIBUTING.md)
