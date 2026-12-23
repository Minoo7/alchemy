# Foreman: a product on T3 Code

A product of its own, on the official T3 Code release. Foreman sorts every agent's chat by what it needs from you, and starts tasks that carry your standing instructions.

- `src/Foreman.ts` is the app: its name, icon, colors, UI and server program.
- `theme.json` has its colors, for light and dark.
- `src/ui.tsx` adds a settings page, a sidebar section with a board per project, the board itself, a report beside each chat and two commands.
- `src/Reports.ts` gives every agent a tool to report how its work is going, and keeps its answer when it finishes.
- `src/Api.ts` types the requests between the two.
- `src/Desk.ts` is the state the board and the settings share.

```ts
export default class Foreman extends T3Code.App<Foreman>()(
  "Foreman",
  {
    brand: { name: "Foreman", icon: "./icon.png", theme: "./theme.json" },
    ui: "./src/ui.tsx",
    main: import.meta.url,
  },
  // the server program
) {}
```

## Run it

```sh
pnpm dev
```

Open the "Sign in within an hour" link from the log, add a project, and open its board in the sidebar. Edit a file under `src/`: the UI is rebuilt for the next reload, and the server program restarts by itself.

## Upgrade T3 Code

Change the version of `t3` in `package.json` and install. Nothing in `src/` changes.

## Go back to stock

In `alchemy.run.ts`, put T3 Code in Foreman's place. The projects and chats are still there, and your browser signs in again once, because Foreman's server program is gone:

```diff
-const app = yield* Foreman;
+const app = yield* T3Code.App("Foreman", {});
```
