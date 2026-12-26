import { chromium, expect, test, type Page } from "@playwright/test";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import {
  answered,
  during,
  eventually,
  install,
  type Machine,
  makeMachine,
  PROJECTS,
  play,
  run,
  screenshot,
  seed,
  sendMessage,
  spawn,
  visible,
} from "./harness.ts";

const VERSION = "0.1.17";

/** The program inside a release of T3 Code's desktop app, which is too large to download for every run. */
const APP = Config.String("T3CODE_DESKTOP_APP");

/**
 * On a Mac the app's profile is in the real home, because the keychain is too.
 * This keeps the test from the profile of a T3 Code that someone uses there.
 */
const ownProfile = Effect.gen(function* () {
  if ((yield* Effect.sync(() => process.platform)) !== "darwin") return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* Config.String("HOME");
  const profile = path.join(home, "Library", "Application Support", "t3code-v2");
  if (yield* fs.exists(profile)) {
    return yield* Effect.fail(new Error(`T3 Code is in use here: ${profile} exists`));
  }
  yield* Effect.addFinalizer(() =>
    fs.remove(profile, { recursive: true, force: true }).pipe(Effect.ignore),
  );
});

/** Starts the desktop app as a person has it, released and with a server and data of its own. */
const openDesktop = Effect.fn(function* (machine: Machine) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = path.join(machine.root, "desktop");
  // Says that the app has offered to put its `t3` command in the person's home.
  const userdata = path.join(home, "t3", "userdata");
  yield* fs.makeDirectory(userdata, { recursive: true });
  yield* fs.writeFileString(path.join(userdata, "cli-command-first-launch"), "");
  const app = yield* spawn(
    yield* APP,
    // A release refuses Playwright's own way in, and a CI runner refuses Chromium's sandbox.
    ["--no-sandbox", "--remote-debugging-port=0"],
    {
      cwd: machine.root,
      env: {
        GIT_CONFIG_GLOBAL: machine.env.GIT_CONFIG_GLOBAL,
        T3CODE_DISABLE_AUTO_UPDATE: "true",
        T3CODE_HOME: path.join(home, "t3"),
        T3CODE_TELEMETRY_ENABLED: "false",
        XDG_CONFIG_HOME: path.join(home, "config"),
        XDG_DATA_HOME: path.join(home, "data"),
      },
    },
  );
  const endpoint = yield* app.printed(/DevTools listening on (ws:\/\/\S+)/);
  const browser = yield* Effect.acquireRelease(
    play(() => chromium.connectOverCDP(endpoint)),
    (browser) => Effect.ignore(play(() => browser.close())),
  );
  const context = browser.contexts()[0]!;
  context.setDefaultTimeout(30_000);
  const page = yield* eventually(
    "the desktop app's window",
    Effect.sync(() => context.pages().find((page) => page.url().startsWith("t3code://"))),
  );
  return { context, page };
});

/** Uses the desktop app, then quits it. */
const desktop = <A, E, R>(
  machine: Machine,
  use: (app: Effect.Success<ReturnType<typeof openDesktop>>) => Effect.Effect<A, E, R>,
) => Effect.scoped(Effect.flatMap(openDesktop(machine), (app) => during(app.context, use(app))));

/** The chat on the product's board. */
const card = (page: Page) =>
  page.getByRole("region", { name: "Done" }).getByRole("listitem").filter({ hasText: MESSAGE });

/** The desktop app keeps its place after the `#`. */
const goTo = (page: Page, route: string) =>
  play(() => page.evaluate((route) => void (location.hash = route), route));

/**
 * What View > Use Custom Frontend… and Restore Bundled Frontend do. Those are
 * in the system's menu, which a test can't reach.
 */
const frontend = (page: Page, action: "chooseCustomFrontend" | "restoreBundledFrontend") =>
  play(() =>
    page.evaluate((action) => {
      const { desktopBridge } = window as unknown as {
        desktopBridge: Record<typeof action, () => Promise<void>>;
      };
      void desktopBridge[action]();
    }, action),
  );

const themeOf = (page: Page) =>
  play(() => page.evaluate(() => document.documentElement.dataset.themeId ?? null));

const MESSAGE = "Hello from the desktop app";

test("T3 Code's desktop app runs a product's client, with its server and through a restart", () => {
  test.skip(!process.env.T3CODE_DESKTOP_APP, "T3CODE_DESKTOP_APP names no desktop app");
  return run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* ownProfile;
      const machine = yield* makeMachine;
      const product = yield* install(machine, "t3code-product", VERSION);
      const { home, printed, signIn } = yield* product.dev;
      yield* seed(machine, home, VERSION);
      const origin = yield* printed(/desktop app: (http\S+)/);

      yield* desktop(machine, ({ context, page }) =>
        Effect.gen(function* () {
          yield* visible(page, "Welcome to T3 Code");
          expect(yield* themeOf(page)).toBe(null);
          yield* screenshot(page, "desktop/stock");

          const opened = play(() => context.waitForEvent("page"));
          yield* frontend(page, "chooseCustomFrontend");
          const picker = yield* opened;
          yield* play(() => picker.locator("#source").fill(origin));
          yield* play(() => picker.keyboard.press("Enter"));
          yield* visible(page, "Welcome to Foreman");
          expect(yield* play(() => page.title())).toContain("Foreman");
          yield* screenshot(page, "desktop/product");
          yield* play(() => page.getByRole("button", { name: "Skip for now" }).click());
          yield* play(() => page.getByRole("button", { name: "Start without an agent" }).click());
          yield* visible(page, "All work");

          yield* goTo(page, "/settings/connections");
          yield* play(() => page.getByRole("button", { name: "Add environment" }).click());
          const dialog = page.getByRole("dialog", { name: "Add Environment" });
          yield* play(() => dialog.getByPlaceholder("backend.example.com").fill(signIn));
          yield* play(() => dialog.getByRole("button", { name: "Add environment" }).click());
          yield* play(() => dialog.waitFor({ state: "detached" }));
          // The app's own server has none of the product's colors.
          expect(yield* themeOf(page)).toBe("alchemy-brand");
          yield* screenshot(page, "desktop/environment");

          // These settings are in the product's program, which only its server leads to.
          yield* goTo(page, "/settings/x/tasks");
          const instructions = page.getByRole("textbox", { name: "Standing instructions" });
          yield* play(() => instructions.fill("Written in the desktop app."));
          yield* play(() => page.getByRole("button", { name: "Save" }).click());
          yield* eventually(
            "the settings on disk",
            Effect.map(fs.readFileString(path.join(home, "app", "preferences.json")), (text) =>
              text.includes("Written in the desktop app.") ? true : undefined,
            ),
          );

          yield* goTo(page, "/");
          yield* visible(page, /^Echo$/);
          yield* sendMessage(page, MESSAGE);
          yield* answered(page, `Echo: ${MESSAGE}`);
          yield* screenshot(page, "desktop/chat");
          yield* goTo(page, "/x/board");
          yield* visible(page, PROJECTS[0]);
          yield* play(() => card(page).waitFor());
          yield* screenshot(page, "desktop/board");

          // The window follows an edit by itself.
          const board = path.join(product.directory, "src", "Board.tsx");
          const text = yield* fs.readFileString(board);
          yield* fs.writeFileString(board, text.replaceAll("All work", "Everything"));
          yield* visible(page, "Everything");
        }),
      );

      yield* desktop(machine, ({ page }) =>
        Effect.gen(function* () {
          yield* visible(page, "Everything");
          yield* goTo(page, "/x/board");
          yield* play(() => card(page).waitFor());
          expect(yield* themeOf(page)).toBe("alchemy-brand");
          yield* screenshot(page, "desktop/restarted");

          yield* frontend(page, "restoreBundledFrontend");
          yield* play(() => page.waitForFunction(() => document.title.includes("T3 Code")));
          yield* goTo(page, "/");
          yield* play(() => page.getByText(MESSAGE).first().click());
          yield* answered(page, `Echo: ${MESSAGE}`);
          expect(yield* play(() => page.getByText("Everything").count())).toBe(0);
          expect(yield* themeOf(page)).toBe(null);
          yield* screenshot(page, "desktop/restored");
        }),
      );
    }),
  );
});
