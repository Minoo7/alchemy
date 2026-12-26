import { fileURLToPath } from "node:url";
import type { Version } from "@alchemy.run/t3code";
import { expect, test, type Page } from "@playwright/test";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import {
  answered,
  answers,
  cuttable,
  during,
  eventually,
  install,
  makeMachine,
  openBrowser,
  openHome,
  play,
  PROJECTS,
  run,
  screenshot,
  seed,
  sendMessage,
  signIn,
  spawn,
  visible,
} from "./harness.ts";

/** Both change files that the product's UI extends. */
const [OLD, NEW] = ["0.1.16", "0.1.17"] as const satisfies ReadonlyArray<Version>;

/** Every file under `directory` that T3 Code serves: it answers a path without an extension with its app page. */
const filesIn = Effect.fn(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files: Array<string> = [];
  for (const entry of yield* fs.readDirectory(directory, { recursive: true })) {
    if (path.extname(entry) === "") continue;
    if ((yield* fs.stat(path.join(directory, entry))).type === "File") files.push(entry);
  }
  return files.sort();
});

/** The files whose response differs from the one in `directory`. */
const changedFiles = Effect.fn(function* (url: string, directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = yield* filesIn(directory);
  expect(files.length).toBeGreaterThan(500);
  const changed = yield* Effect.forEach(
    files,
    (file) =>
      Effect.gen(function* () {
        const served = yield* play(async () => {
          const response = await fetch(
            `${url}/${file.split("/").map(encodeURIComponent).join("/")}`,
          );
          return Buffer.from(await response.arrayBuffer());
        });
        return served.equals(yield* fs.readFile(path.join(directory, file))) ? [] : [file];
      }),
    { concurrency: 8 },
  );
  return changed.flat();
});

const GREETING = "Hello from the stock app";

const startChat = Effect.fn(function* (page: Page, url: string, message: string) {
  yield* openHome(page, url);
  yield* sendMessage(page, message);
  yield* answered(page, `Echo: ${message}`);
});

/** What the browser that `page` runs in may do. */
const permissionsOf = (page: Page) =>
  play(async () => {
    const response = await page.request.get(new URL("/api/auth/session", page.url()).href);
    const { permissions } = (await response.json()) as { permissions: Array<string> };
    return permissions.sort();
  });

for (const version of [OLD, NEW]) {
  test(`without options is T3 Code ${version} as released`, ({ browser }) =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const machine = yield* makeMachine;
        const stock = yield* install(machine, "t3code-stock", version);
        const upstream = machine.upstream(version);
        const context = yield* openBrowser(browser);

        // One time for both servers, because the list of chats says how old each is. A
        // chat from now reads "5h" then, with half an hour to spare on either side.
        const now = Date.now() + 5.5 * 60 * 60_000;

        /** Pictures three views. Given another server's, waits until these are the same, else until each holds still. */
        const look = Effect.fn(function* (
          url: string,
          name: string,
          expected?: Record<string, Buffer>,
        ) {
          const page = yield* play(() => context.newPage());
          yield* play(() => page.clock.setFixedTime(now));
          const shots: Record<string, Buffer> = {};
          const shoot = Effect.fn(function* (view: string) {
            const picture = `${version}-${view}.png`;
            if (expected) {
              const file = test.info().snapshotPath(picture);
              yield* fs.makeDirectory(path.dirname(file), { recursive: true });
              yield* fs.writeFile(file, expected[view]!);
            }
            yield* eventually(
              `${name}-${view} to look right`,
              Effect.gen(function* () {
                const shot = yield* screenshot(page, `${version}/${name}-${view}`);
                const still = shots[view]?.equals(shot);
                shots[view] = shot;
                if (!still) return undefined;
                // Under load, Chromium shades the edge of an icon a little differently.
                if (expected) {
                  yield* Effect.try(() =>
                    expect(shot).toMatchSnapshot(picture, { threshold: 0.1 }),
                  );
                }
                return shot;
              }),
            );
          });
          // Both are looked at with the chat read, because an unread one is marked in the list.
          yield* openHome(page, url);
          yield* play(() => page.getByText(GREETING).first().click());
          yield* answered(page, `Echo: ${GREETING}`);
          yield* play(() => page.waitForLoadState("networkidle"));
          // Away from the chat, which is drawn darker under the pointer.
          yield* play(() => page.mouse.move(0, 0));
          yield* openHome(page, url);
          // The model picker, which a server fills once it has started its agents.
          yield* visible(page, /^Echo$/);
          yield* play(() => page.waitForLoadState("networkidle"));
          yield* shoot("home");
          for (const [view, path, text] of [
            ["settings", "/settings/general", "General"],
            ["about", "/settings/about", version],
          ] as const) {
            yield* play(() => page.goto(`${url}${path}`));
            yield* visible(page, text);
            yield* play(() => page.waitForLoadState("networkidle"));
            yield* shoot(view);
          }
          const title = yield* play(() => page.title());
          yield* play(() => page.close());
          return { shots, title };
        });

        const { url, home, ours, permissions } = yield* during(
          context,
          Effect.gen(function* () {
            const app = yield* stock.dev;
            yield* seed(machine, app.home, version);
            const page = yield* signIn(context, app.signIn);
            yield* startChat(page, app.url, GREETING);
            const permissions = yield* permissionsOf(page);
            yield* play(() => page.close());
            expect(yield* changedFiles(app.url, upstream.client)).toEqual([]);
            return { ...app, permissions, ours: yield* look(app.url, "stock") };
          }),
        );

        // The same data, browser and address, now served by `npx t3`.
        const theirs = yield* during(
          context,
          Effect.gen(function* () {
            const { port } = new URL(url);
            const server = yield* spawn(
              "node",
              [upstream.bin, "serve", "--base-dir", home, "--host", "127.0.0.1", "--port", port],
              { cwd: machine.root, env: upstream.env },
            );
            const link = yield* server.printed(/Pairing URL: (\S+)/);
            const other = yield* signIn(yield* openBrowser(browser), link);
            expect(permissions).toEqual(yield* permissionsOf(other));
            return yield* look(url, "upstream", ours.shots);
          }),
        );
        expect(ours.title).toBe(theirs.title);
      }),
    ));
}

test("an app that is open to the network prints one sign-in link", ({ browser }) =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const machine = yield* makeMachine;
      const stock = yield* install(machine, "t3code-stock", NEW);
      const file = path.join(stock.directory, "alchemy.run.ts");
      const text = yield* fs.readFileString(file);
      expect(text).toContain("{});");
      yield* fs.writeFileString(file, text.replace("{});", '{ dev: { host: "0.0.0.0" } });'));
      const app = yield* stock.dev;
      yield* signIn(yield* openBrowser(browser), app.signIn);
      expect(app.output().match(/token(?:=|%3D)|Token: /g)).toEqual(["token="]);
    }),
  ));

test("stock keeps its chats and sign-in across an upgrade, and becomes a product in the same browser", ({
  browser,
}) =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const machine = yield* makeMachine;
      const stock = yield* install(machine, "t3code-stock", OLD);
      const context = yield* openBrowser(browser);
      const page = yield* during(
        context,
        Effect.gen(function* () {
          const app = yield* stock.dev;
          yield* seed(machine, app.home, OLD);
          const page = yield* signIn(context, app.signIn);
          yield* startChat(page, app.url, GREETING);
          return page;
        }),
      );

      yield* stock.upgrade(NEW);
      const chat = yield* during(
        context,
        Effect.gen(function* () {
          const app = yield* stock.dev;
          yield* play(() => page.goto(`${app.url}/settings/about`));
          yield* visible(page, NEW);
          yield* openHome(page, app.url);
          yield* play(() => page.getByText(GREETING).first().click());
          yield* sendMessage(page, "After the upgrade");
          yield* answered(page, "Echo: After the upgrade");
          return page.url();
        }),
      );

      // The browser has the official files in its cache, to keep for a year.
      const file = path.join(stock.directory, "alchemy.run.ts");
      const local = (name: string) => fileURLToPath(new URL(name, import.meta.url));
      const ui = path.join(stock.directory, "ui.tsx");
      yield* fs.copyFile(local("./fixtures/Added.tsx"), ui);
      yield* fs.copyFile(
        local("../../../../examples/t3code-product/icon.png"),
        path.join(stock.directory, "icon.png"),
      );
      yield* fs.writeFileString(
        file,
        (yield* fs.readFileString(file)).replace(
          'T3Code.App("T3Code", {})',
          `T3Code.App("T3Code", {
            brand: { name: "Added", icon: "./icon.png" },
            ui: "./ui.tsx",
          })`,
        ),
      );
      yield* during(
        context,
        Effect.gen(function* () {
          const app = yield* stock.dev;
          yield* play(() => page.goto(`${app.url}/x/added`));
          yield* visible(page, "Added later");
          expect(yield* play(() => page.title())).toContain("Added");
          yield* visible(page, GREETING);

          yield* play(() => page.getByRole("button", { name: "Reconnect" }).click());
          yield* visible(page, "Asked to reconnect");
          yield* visible(page, "Connection: connected");
          yield* play(() => page.getByRole("button", { name: `Draft in ${PROJECTS[1]}` }).click());
          yield* play(() => page.waitForURL((url) => !url.pathname.startsWith("/x/")));
          yield* visible(page, "Drafted by the product");

          // What breaks in the product stays in the product.
          yield* play(() => page.goto(`${app.url}/x/broken`));
          yield* visible(page, '"broken" stopped working');
          yield* play(() => page.goto(`${app.url}/settings/x/added`));
          yield* visible(page, '"Added settings" stopped working');
          yield* play(() => page.goto(`${app.url}/x/added`));
          yield* visible(page, GREETING);
          const notice = page.getByText("Added's own screens failed to load");
          yield* fs.copyFile(local("./fixtures/Stuck.tsx"), ui);
          yield* app.printed(/(Rebuilt the UI)/);
          yield* play(() => page.goto(app.url));
          yield* play(() => notice.waitFor({ timeout: 30_000 }));
          yield* fs.writeFileString(ui, 'throw new Error("Broken on purpose");\n');
          yield* app.printed(/Rebuilt the UI[^]*(Rebuilt the UI)/);
          yield* openHome(page, app.url);
          yield* play(() => notice.waitFor());
          yield* play(() => page.goto(chat));
          yield* answered(page, `Echo: ${GREETING}`);
        }),
      );
    }),
  ));

test("a product keeps its UI, chats and sign-in across a T3 Code upgrade, and leaves stock behind", ({
  browser,
}) =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const machine = yield* makeMachine;
      const product = yield* install(machine, "t3code-product", OLD);
      const context = yield* openBrowser(browser);

      /** What the product adds, used the same way on every release. */
      const useProduct = Effect.fn(function* (page: Page, url: string, version: Version) {
        yield* play(() => page.goto(url));
        yield* visible(page, "Boards");
        expect(yield* play(() => page.title())).toContain("Foreman");
        expect(yield* play(() => page.title())).not.toContain("T3 Code");
        yield* screenshot(page, `${version}/product-home`);

        // T3 Code collects this data, so its name stays in that sentence alone.
        yield* play(() => page.goto(`${url}/settings/about`));
        yield* visible(page, "the pseudonymous product usage data T3 Code collects");
        yield* visible(page, "optional tools used by Foreman");
        yield* visible(page, /not affiliated/);
        const served = yield* play(() => page.request.get(`${url}/apple-touch-icon.png`));
        expect(yield* play(() => served.body())).toEqual(
          Buffer.from(yield* fs.readFile(path.join(product.directory, "icon.png"))),
        );

        const manifest = yield* play(() => page.request.get(`${url}/manifest.webmanifest`));
        expect(yield* play(() => manifest.json())).toMatchObject({ name: "Foreman" });

        yield* play(() =>
          page.getByRole("combobox", { name: "Search settings" }).fill("instructions"),
        );
        yield* play(() => page.getByRole("option", { name: "Tasks" }).click());
        yield* play(() => page.waitForURL("**/settings/x/tasks#x-tasks"));
        const instructions = page.getByRole("textbox", { name: "Standing instructions" });
        yield* play(() => instructions.fill(`Standing instructions on ${version}.`));
        yield* play(() => page.getByRole("button", { name: "Save" }).click());
        yield* eventually(
          "the settings on disk",
          Effect.map(fs.readFileString(path.join(home, "app", "preferences.json")), (text) =>
            text.includes(version) ? true : undefined,
          ),
        );
        yield* screenshot(page, `${version}/product-settings`);

        // An app that can't start doesn't send its people to the T3 team.
        const main = /\/main-[^/]+\.js$/;
        const broken = { contentType: "text/javascript", body: 'throw new Error("On purpose")' };
        yield* play(() => page.route(main, (route) => route.fulfill(broken)));
        yield* play(() => page.goto(url));
        yield* visible(page, "Foreman failed to start");
        expect(yield* play(() => page.getByText("Copy error details").count())).toBe(1);
        expect(yield* play(() => page.getByText(/bug report/).count())).toBe(0);
        yield* play(() => page.unroute(main));

        yield* play(() => page.goto(url));
        yield* play(() => page.getByRole("button", { name: "All work", exact: true }).click());
        yield* play(() => page.waitForURL("**/x/board"));

        // T3's own project comes after the product's section.
        const board = page.getByRole("button", { name: PROJECTS[0], exact: true }).first();
        yield* play(() => board.click());
        yield* play(() => page.waitForURL("**/x/board/**"));
        const boardUrl = page.url();
        yield* play(() =>
          page.getByRole("textbox", { name: "New task" }).fill(`Task on ${version}`),
        );
        yield* play(() => page.getByRole("button", { name: "Start task" }).click());
        yield* answered(page, `Echo: Task on ${version}`);
        const asked = page.locator('[data-message-role="user"]').first();
        expect(yield* play(() => asked.innerText())).toContain(
          `Standing instructions on ${version}.`,
        );
        yield* screenshot(page, `${version}/product-chat`);

        yield* play(() => page.goto(`${url}/x/board`));
        const done = page.getByRole("region", { name: "Done" });
        const card = done.getByRole("listitem").filter({ hasText: `Task on ${version}` });
        yield* play(() => card.waitFor());
        yield* screenshot(page, `${version}/product-board`);
        yield* play(() => card.getByRole("button", { name: "Ask for an update" }).click());
        yield* play(() => card.getByRole("button", { name: `Task on ${version}` }).click());
        yield* answered(page, "Echo: Where are you with this?");

        // The answer is the report beside the chat.
        yield* play(() => page.getByRole("button", { name: "Report", exact: true }).click());
        const report = page.locator("[data-alchemy-chat-panel]");
        yield* play(() => report.getByText("Echo: Where are you with this?").waitFor());
        yield* screenshot(page, `${version}/product-report`);
        yield* play(() => page.keyboard.press("ControlOrMeta+k"));
        yield* play(() => page.getByTestId("command-palette").locator("input:focus").waitFor());
        yield* play(() => page.keyboard.type("all work"));
        yield* play(() => page.getByRole("option", { name: "Open the board" }).click());
        yield* play(() => page.waitForURL("**/x/board"));

        // What an agent reports by itself is on the board while it works.
        yield* play(() => page.goto(boardUrl));
        const said = `Framing is up on ${version}`;
        yield* play(() =>
          page
            .getByRole("textbox", { name: "New task" })
            .fill(`[slow 8] [tool report_progress {"text":"${said}"}]`),
        );
        yield* play(() => page.getByRole("button", { name: "Start task" }).click());
        yield* play(() => page.waitForURL((url) => !url.pathname.startsWith("/x/")));
        yield* play(() => page.goto(`${url}/x/board`));
        const working = page.getByRole("region", { name: "Working" });
        yield* play(() => working.getByText(said, { exact: true }).waitFor());
        yield* screenshot(page, `${version}/product-reported`);
        yield* play(() => done.getByText("Tool: The report is saved").first().waitFor());

        yield* play(() => page.goto(boardUrl));
        yield* play(() =>
          page.getByRole("textbox", { name: "New task" }).fill(`[ask] on ${version}`),
        );
        yield* play(() => page.getByRole("button", { name: "Start task" }).click());
        yield* play(() => page.waitForURL((url) => !url.pathname.startsWith("/x/")));
        yield* play(() => page.goto(`${url}/x/board`));
        const waiting = page.getByRole("region", { name: "Needs you" });
        yield* play(() => waiting.getByText(`[ask] on ${version}`).click());
        yield* screenshot(page, `${version}/product-asked`);
      });

      let home = "";
      const page = yield* during(
        context,
        Effect.gen(function* () {
          const app = yield* product.dev;
          home = app.home;
          yield* seed(machine, home, OLD);
          const page = yield* signIn(context, app.signIn);
          yield* useProduct(page, app.url, OLD);

          // The menu of this release leaves the page out.
          yield* play(() => page.goto(`${app.url}/settings/tools`));
          yield* play(() => page.getByRole("button", { name: "More for foreman" }).click());
          yield* play(() => page.getByRole("menuitem", { name: "Remove" }).click());
          const sure = page.getByRole("alertdialog");
          yield* play(() => sure.getByRole("button", { name: "Remove" }).click());
          yield* play(() => sure.waitFor({ state: "detached" }));
          return page;
        }),
      );

      yield* product.upgrade(NEW);
      yield* during(
        context,
        Effect.gen(function* () {
          const app = yield* product.dev;
          // Still signed in, with the chat and settings of the old release.
          yield* play(() => page.goto(`${app.url}/x/board`));
          yield* visible(page, `Task on ${OLD}`);
          yield* play(() => page.goto(`${app.url}/settings/x/tasks`));
          const instructions = page.getByRole("textbox", { name: "Standing instructions" });
          expect(yield* play(() => instructions.inputValue())).toContain(OLD);
          yield* play(() => page.goto(`${app.url}/settings/about`));
          yield* visible(page, NEW);

          // The tools a person removed stay off until they want them back.
          yield* play(() => page.goto(`${app.url}/settings/tools`));
          const turnOn = page.getByRole("button", { name: /^Turn foreman back on/ });
          yield* play(() => turnOn.waitFor());
          yield* screenshot(page, `${NEW}/product-tools-off`);
          yield* play(() => turnOn.click());
          yield* play(() => turnOn.waitFor({ state: "detached" }));
          yield* useProduct(page, app.url, NEW);

          const { bin, env } = machine.upstream(NEW);
          const token = yield* machine.run(
            "node",
            [
              ...[bin, "auth", "session", "issue", "--token-only", "--base-dir", home],
              ...["--scope", "orchestration:read"],
            ],
            machine.root,
            env,
          );
          const onlyLooks = (method: string, path: string, body: object) =>
            play(() =>
              fetch(`${app.url}/_x/api${path}`, {
                method,
                headers: {
                  authorization: `Bearer ${token.trim()}`,
                  "content-type": "application/json",
                },
                body: JSON.stringify(body),
              }),
            );
          const start = yield* onlyLooks("POST", "/tasks", { projectId: "any", task: "Sneak in" });
          const change = yield* onlyLooks("PATCH", "/preferences", { instructions: "Sneak in" });
          expect([start.status, change.status]).toEqual([403, 403]);
        }),
      );

      // The stack without its customization.
      yield* fs.writeFileString(
        path.join(product.directory, "alchemy.run.ts"),
        (yield* fs.readFileString(path.join(product.directory, "alchemy.run.ts")))
          .replace(/^import Foreman .*\n/m, "")
          .replace("yield* Foreman", 'yield* T3Code.App("Foreman", {})'),
      );
      yield* during(
        context,
        Effect.gen(function* () {
          const app = yield* product.dev;
          const page = yield* signIn(context, app.signIn);
          yield* visible(page, `Task on ${OLD}`);
          yield* visible(page, `Task on ${NEW}`);
          expect(yield* play(() => page.getByText("Boards").count())).toBe(0);
          expect(yield* play(() => page.title())).not.toContain("Foreman");
          yield* machine.run(
            "node",
            [machine.upstream(NEW).bin, "--version"],
            machine.root,
            machine.upstream(NEW).env,
          );
          expect(yield* changedFiles(app.url, machine.upstream(NEW).client)).toEqual([]);
          const settings = path.join(home, "userdata", "settings.json");
          expect(yield* fs.readFileString(settings)).not.toContain("T3CODE_APP_");
          yield* screenshot(page, `${NEW}/product-removed`);
        }),
      );
    }),
  ));

for (const version of [OLD, NEW]) {
  test(`a chat on ${version} catches up after the connection drops`, ({ browser }) =>
    run(
      Effect.gen(function* () {
        const machine = yield* makeMachine;
        const product = yield* install(machine, "t3code-product", version);
        const context = yield* openBrowser(browser);
        yield* during(
          context,
          Effect.gen(function* () {
            const app = yield* product.dev;
            yield* seed(machine, app.home, version);
            const network = yield* cuttable(app.url);
            const page = yield* signIn(context, app.signIn.replace(app.url, network.url));
            yield* startChat(page, network.url, "Before the drop");

            yield* sendMessage(page, "[slow 6] one two three four five six");
            yield* play(() => page.getByRole("button", { name: "Stop generation" }).waitFor());
            network.cut();
            // The answer arrives while the browser is away.
            yield* Effect.sleep("8 seconds");
            expect(yield* play(() => answers(page).filter({ hasText: "five six" }).count())).toBe(
              0,
            );
            yield* screenshot(page, `${version}/product-disconnected`);
            network.restore();

            yield* answered(page, "one two three four five six");
            yield* sendMessage(page, "After the drop");
            yield* answered(page, "Echo: After the drop");
            expect(yield* play(() => answers(page).count())).toBe(3);
            yield* screenshot(page, `${version}/product-reconnected`);
          }),
        );
      }),
    ));
}

test("an edit to the product shows up while its agents keep working", ({ browser }) =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const machine = yield* makeMachine;
      const product = yield* install(machine, "t3code-product", NEW);
      const context = yield* openBrowser(browser);
      const edit = Effect.fn(function* (name: string, before: string, after: string) {
        const file = path.join(product.directory, "src", name);
        const text = yield* fs.readFileString(file);
        expect(text).toContain(before);
        yield* fs.writeFileString(file, text.replace(before, after));
      });
      yield* during(
        context,
        Effect.gen(function* () {
          const app = yield* product.dev;
          yield* seed(machine, app.home, NEW);
          const page = yield* signIn(context, app.signIn);
          yield* startChat(page, app.url, "Before the edits");
          yield* sendMessage(page, "[slow 40] still here after both edits");
          const working = page.getByRole("button", { name: "Stop generation" });
          yield* play(() => working.waitFor());

          yield* edit("Board.tsx", 'title="Boards"', 'title="Job boards"');
          yield* eventually(
            "the edited sidebar",
            Effect.gen(function* () {
              yield* play(() => page.reload());
              yield* visible(page, /^(Job boards|Boards)$/);
              return (yield* play(() => page.getByText("Job boards").count())) || undefined;
            }),
          );
          yield* edit("Foreman.ts", ": task,", ": `Edited: ${task}`,");
          yield* app.printed(/(Rebuilt the server program)/);
          expect(yield* play(() => working.isVisible())).toBe(true);
          yield* answered(page, "still here after both edits");

          yield* play(() =>
            page.getByRole("button", { name: PROJECTS[0], exact: true }).first().click(),
          );
          yield* play(() => page.getByRole("textbox", { name: "New task" }).fill("Paint it"));
          yield* play(() => page.getByRole("button", { name: "Start task" }).click());
          yield* answered(page, "Echo: Edited: Paint it");
        }),
      );
    }),
  ));
