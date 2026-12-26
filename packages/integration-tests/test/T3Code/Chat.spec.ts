import { fileURLToPath } from "node:url";
import type { Version } from "@alchemy.run/t3code";
import { expect, test, type Page } from "@playwright/test";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import {
  answered,
  during,
  eventually,
  install,
  makeMachine,
  openBrowser,
  openHome,
  play,
  run,
  screenshot,
  seed,
  sendMessage,
  signIn,
  visible,
} from "./harness.ts";

const local = (name: string) => fileURLToPath(new URL(name, import.meta.url));

const palette = (page: Page) => page.getByTestId("command-palette");
const row = (page: Page, label: string) =>
  palette(page).locator('[data-slot="command-item"]').filter({ hasText: label });

const search = Effect.fn(function* (page: Page, text: string) {
  yield* play(() => page.keyboard.press("ControlOrMeta+k"));
  // The palette is on screen a moment before its search box takes the keys.
  yield* play(() => palette(page).locator("input:focus").waitFor());
  yield* play(() => page.keyboard.type(text));
});

const command = Effect.fn(function* (page: Page, label: string) {
  yield* search(page, label);
  yield* play(() => row(page, label).click());
  yield* play(() => palette(page).waitFor({ state: "detached" }));
});

/** The product's button in the title bar, which names the chat it was given. */
const header = (page: Page, where: string | RegExp) =>
  play(() => page.locator("[data-chat-header]").getByRole("button", { name: where }).waitFor());

const panel = (page: Page) => page.locator("[data-alchemy-chat-panel]");
const tab = (page: Page, title: string) =>
  page.locator("[data-active-tab]").filter({ hasText: title });
const selected = (page: Page, title: string) =>
  play(() => page.locator('[data-active-tab="true"]').filter({ hasText: title }).waitFor());

/** What T3 Code keeps about its panels, where stock would find it later. */
const stored = (page: Page) =>
  play(() =>
    page.evaluate(() =>
      Object.entries(localStorage)
        .filter(([key]) => key.startsWith("t3code:"))
        .map(([key, value]) => `${key} ${value}`)
        .join("\n"),
    ),
  );

const idOf = (page: Page) => new URL(page.url()).pathname.split("/").at(-1)!;

/** T3 Code ignores a click on a row that its list moved in the last half second. */
const openChat = (page: Page, title: string, id: string) =>
  eventually(
    `the chat "${title}"`,
    Effect.gen(function* () {
      yield* play(() => page.getByText(title, { exact: true }).first().click());
      return idOf(page) === id || undefined;
    }),
  );

for (const version of ["0.1.16", "0.1.17"] as const satisfies ReadonlyArray<Version>) {
  test(`a product has its place in the chats and the command palette of ${version}`, ({
    browser,
  }) =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const machine = yield* makeMachine;
        const app = yield* install(machine, "t3code-stock", version);
        const file = path.join(app.directory, "alchemy.run.ts");
        const ui = path.join(app.directory, "ui.tsx");
        const stock = yield* fs.readFileString(file);
        yield* fs.copyFile(local("./fixtures/Chat.tsx"), ui);
        yield* fs.copyFile(
          local("../../../../examples/t3code-product/icon.png"),
          path.join(app.directory, "icon.png"),
        );
        yield* fs.writeFileString(
          file,
          stock.replace(
            "{});",
            '{ brand: { name: "Desk", icon: "./icon.png" }, ui: "./ui.tsx" });',
          ),
        );
        const context = yield* openBrowser(browser);

        const { page, chat } = yield* during(
          context,
          Effect.gen(function* () {
            const { url, home, signIn: link, printed } = yield* app.dev;
            yield* seed(machine, home, version);
            const page = yield* signIn(context, link);
            yield* openHome(page, url);

            // A draft becomes a chat under the product's components, which keep their state.
            yield* command(page, "Draft in Storefront");
            yield* header(page, /^Draft \S+ in Storefront, opened 0$/);
            const button = page.getByRole("button", { name: /in Storefront, opened/ });
            yield* play(() => button.click());
            yield* play(() =>
              panel(page)
                .getByText(/^Draft \S+ in Storefront$/)
                .waitFor(),
            );
            yield* play(() => panel(page).getByRole("button", { name: "Counted 0" }).click());
            yield* sendMessage(page, "First in Storefront");
            yield* answered(page, "Echo: First in Storefront");
            const chat = page.url();
            const first = idOf(page);
            const storefront = `Chat ${first} in Storefront`;
            yield* header(page, `${storefront}, opened 1`);
            yield* play(() => panel(page).getByText(storefront, { exact: true }).waitFor());
            yield* play(() => panel(page).getByRole("button", { name: "Counted 1" }).waitFor());

            // T3 Code's own tabs stay, and what it stores doesn't mention the product's.
            yield* play(() => page.getByRole("button", { name: "Add panel surface" }).click());
            yield* play(() => page.getByRole("menuitem", { name: "Files" }).click());
            yield* selected(page, "Files");
            yield* play(() => button.click());
            yield* selected(page, "Whereabouts");
            yield* screenshot(page, `${version}/chat-panel`);
            expect(yield* stored(page)).not.toMatch(/alchemy|Whereabouts/);
            yield* play(() => page.getByRole("button", { name: "Close Whereabouts" }).click());
            yield* selected(page, "Files");
            expect(yield* stored(page)).not.toMatch(/alchemy|Whereabouts/);
            yield* play(() => button.click());
            yield* selected(page, "Whereabouts");
            yield* play(() => page.reload());
            yield* selected(page, "Files");
            expect(yield* play(() => tab(page, "Whereabouts").count())).toBe(0);
            yield* play(() => button.click());
            yield* selected(page, "Whereabouts");

            // Another chat, in which a part of the product breaks.
            yield* command(page, "Draft in Billing");
            yield* header(page, /^Draft \S+ in Billing, opened 0$/);
            expect(yield* play(() => tab(page, "Whereabouts").count())).toBe(0);
            const alert = page.locator("[data-chat-header]").getByRole("alert");
            yield* play(() => alert.filter({ hasText: '"fragile" stopped working' }).waitFor());
            yield* sendMessage(page, "First in Billing");
            yield* answered(page, "Echo: First in Billing");
            const second = idOf(page);
            const billing = `Chat ${second} in Billing`;
            yield* header(page, `${billing}, opened 0`);
            yield* command(page, "Show the broken panel");
            yield* play(() => panel(page).getByText('"Broken panel" stopped working').waitFor());
            yield* screenshot(page, `${version}/chat-broken`);

            // T3 Code stays on screen while a part of the product waits.
            yield* command(page, "Show the loading panel");
            yield* selected(page, "Loading panel");
            yield* visible(page, "Echo: First in Billing");
            yield* command(page, "Greet the agent");
            yield* answered(page, "Echo: Greetings from the palette");

            yield* openChat(page, "First in Storefront", first);
            yield* header(page, `${storefront}, opened 0`);
            yield* play(() => panel(page).getByText(storefront, { exact: true }).waitFor());
            // T3 Code switches between chats it didn't just start without a new view.
            yield* play(() => page.reload());
            yield* play(() => button.click());
            yield* header(page, `${storefront}, opened 1`);
            yield* openChat(page, "First in Billing", second);
            yield* header(page, `${billing}, opened 0`);
            yield* play(() => alert.waitFor());
            yield* openChat(page, "First in Storefront", first);
            yield* header(page, `${storefront}, opened 0`);
            yield* play(() => panel(page).getByText(storefront, { exact: true }).waitFor());
            expect(yield* play(() => alert.count())).toBe(0);
            yield* play(() => page.getByRole("button", { name: "Close Whereabouts" }).click());

            // The palette opens on T3 Code's first command, not on one of the product's.
            yield* search(page, "");
            yield* play(() => row(page, "Show whereabouts").waitFor());
            const top = palette(page).locator('[data-slot="command-item"]').first();
            expect(yield* play(() => top.getAttribute("data-active"))).toBe("true");
            expect(yield* play(() => top.innerText())).toContain("New thread");
            yield* play(() => page.keyboard.type(">whereabouts"));
            yield* play(() => top.filter({ hasText: "Show whereabouts" }).waitFor());
            yield* screenshot(page, `${version}/palette`);
            yield* play(() => page.keyboard.press("ControlOrMeta+a"));
            yield* play(() => page.keyboard.type("zebra"));
            yield* play(() => row(page, "Show whereabouts").waitFor());
            yield* play(() => page.keyboard.press("Enter"));
            yield* play(() => panel(page).getByText(storefront, { exact: true }).waitFor());
            yield* play(() => page.getByRole("button", { name: "Close Whereabouts" }).click());

            yield* command(page, "Call the desk");
            yield* visible(page, "The desk is closed until Monday");
            yield* screenshot(page, `${version}/command-failed`);
            yield* command(page, "Knock on the desk");
            yield* visible(page, "DeskClosed");

            // A phone, where the panel is a sheet over the chat.
            yield* play(() => page.setViewportSize({ width: 390, height: 844 }));
            yield* play(() => page.reload());
            // Files was open, so its sheet covers the chat.
            yield* selected(page, "Files");
            yield* play(() => page.keyboard.press("Escape"));
            yield* header(page, `${storefront}, opened 0`);
            yield* play(() => page.getByRole("heading", { name: "First in Storefront" }).waitFor());
            yield* screenshot(page, `${version}/phone-chat`);
            // T3 Code's own button, which floats over the end of the title bar.
            yield* play(() => page.getByRole("button", { name: "Toggle right panel" }).click());
            yield* selected(page, "Files");
            yield* play(() => page.keyboard.press("Escape"));
            yield* play(() => button.click());
            yield* play(() => panel(page).getByText(storefront, { exact: true }).waitFor());
            yield* screenshot(page, `${version}/phone-panel`);
            yield* play(() => page.keyboard.press("Escape"));
            yield* play(() => panel(page).waitFor({ state: "hidden" }));
            yield* play(() => page.setViewportSize({ width: 1280, height: 800 }));

            const logged: Array<string> = [];
            page.on("console", (message) => logged.push(message.text()));
            yield* fs.writeFileString(
              ui,
              `import * as UI from "@alchemy.run/t3code/UI";
               const twice = UI.page("twice", () => null);
               export default UI.make({ pages: [twice, twice] });`,
            );
            yield* printed(/(Rebuilt the UI)/);
            yield* play(() => page.goto(chat));
            yield* visible(page, "Desk's own screens failed to load");
            expect(logged.join("\n")).toContain('two of the kind "page" with the id "twice"');

            yield* fs.copyFile(local("./fixtures/Chat.tsx"), ui);
            // Another change can print a rebuild too, so their number doesn't say which file is served.
            yield* eventually(
              "the repaired screens",
              Effect.gen(function* () {
                yield* play(() => page.goto(chat));
                yield* play(() => button.waitFor({ timeout: 5000 }));
                return true;
              }),
            );
            yield* play(() => button.click());
            yield* selected(page, "Whereabouts");
            return { page, chat };
          }),
        );

        yield* fs.writeFileString(file, stock);
        yield* during(
          context,
          Effect.gen(function* () {
            const errors: Array<string> = [];
            page.on("pageerror", ({ message }) => errors.push(message));
            const { url } = yield* app.dev;
            yield* play(() => page.goto(`${url}${new URL(chat).pathname}`));
            yield* answered(page, "Echo: First in Storefront");
            yield* eventually(
              "T3 Code's own tab",
              Effect.map(
                play(() => tab(page, "Files").count()),
                (count) => count || undefined,
              ),
            );
            expect(yield* play(() => page.locator("[data-active-tab]").count())).toBe(1);
            expect(yield* play(() => page.getByRole("button", { name: /opened/ }).count())).toBe(0);
            yield* search(page, "whereabouts");
            yield* play(() => page.waitForTimeout(500));
            expect(yield* play(() => row(page, "Show whereabouts").count())).toBe(0);
            expect(yield* stored(page)).not.toMatch(/alchemy|Whereabouts/);
            expect(errors).toEqual([]);
            yield* screenshot(page, `${version}/chat-removed`);
          }),
        );
      }),
    ));
}
