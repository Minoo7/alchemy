import { fileURLToPath } from "node:url";
import type { Version } from "@alchemy.run/t3code";
import { expect, test, type Page } from "@playwright/test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import {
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
  signIn,
  visible,
} from "./harness.ts";

const EXAMPLE = fileURLToPath(new URL("../../../../examples/t3code-product/", import.meta.url));
const PUBLISHED = "userdata/themes/alchemy-brand.json";

/** What a browser shows, with colors as pixels, because T3 Code writes them in its own notation. */
const look = (page: Page) =>
  play(() =>
    page.evaluate(() => {
      const canvas = document.createElement("canvas").getContext("2d")!;
      const pixel = (color: string) => {
        canvas.fillStyle = color;
        canvas.fillRect(0, 0, 1, 1);
        const [r, g, b] = canvas.getImageData(0, 0, 1, 1).data;
        return `#${[r, g, b].map((value) => value!.toString(16).padStart(2, "0")).join("")}`;
      };
      const background = document.querySelector("#boot-shell") ?? document.body;
      return {
        theme: document.documentElement.dataset.themeId ?? null,
        page: pixel(getComputedStyle(background).backgroundColor),
        bar: pixel(document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!.content),
        button: pixel(getComputedStyle(document.documentElement).getPropertyValue("--primary")),
      };
    }),
  );

/** The look before any of T3 Code's modules has run. */
const firstFrame = Effect.fn(function* (page: Page, url: string) {
  const main = /\/main-[^/]+\.js$/;
  const seen = yield* Deferred.make<void>();
  const held = Effect.runPromise(Deferred.await(seen));
  yield* play(() => page.route(main, (route) => held.then(() => route.continue())));
  yield* play(() => page.goto(url, { waitUntil: "commit" }));
  yield* play(() => page.locator("#boot-shell").waitFor());
  const { button: _, ...frame } = yield* look(page);
  yield* Deferred.succeed(seen, undefined);
  yield* play(() => page.unrouteAll({ behavior: "wait" }));
  return frame;
});

/** Waits for the sign-in page. */
const openSignedOut = Effect.fn(function* (page: Page, url: string) {
  yield* play(() => page.goto(url));
  yield* visible(page, "Pair with this environment");
});

/** Opens the board of the first project, where a task starts. */
const openBoard = Effect.fn(function* (page: Page, url: string) {
  yield* play(() => page.goto(`${url}/x/board`));
  // Its name ends with how many of its chats wait. T3 Code's own project comes after it.
  const board = page.getByRole("button", { name: new RegExp(`^${PROJECTS[0]}`) }).first();
  yield* play(() => board.click());
});

const choose = Effect.fn(function* (page: Page, url: string, theme: string) {
  yield* play(() => page.goto(`${url}/settings/appearance`));
  yield* play(() => page.getByRole("button", { name: `Use ${theme} theme` }).click());
});

/** Waits until T3 Code has sent a page its themes, over a connection made from now on. */
const themesFromServer = Effect.fn(function* (page: Page) {
  const sent = yield* Deferred.make<void>();
  page.on("websocket", (socket) =>
    socket.on("framereceived", ({ payload }) => {
      if (payload.includes("alchemy-brand")) Effect.runSync(Deferred.succeed(sent, undefined));
    }),
  );
  return Deferred.await(sent).pipe(Effect.timeout("15 seconds"));
});

/** What the example's theme file makes of the look. */
const themeOf = Effect.fn(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { colors, variants } = JSON.parse(
    yield* fs.readFileString(path.join(directory, "theme.json")),
  ) as Record<"colors", Record<string, string>> & {
    variants: { dark: Record<string, string> };
  };
  const lookOf = ({ canvas, chrome, messageAction }: Record<string, string>) => ({
    theme: "alchemy-brand",
    page: canvas,
    bar: chrome,
    button: messageAction,
  });
  return { light: lookOf(colors), dark: lookOf(variants.dark) };
});

for (const version of ["0.1.16", "0.1.17"] as const satisfies ReadonlyArray<Version>) {
  test(`a product on ${version} has its colors from the first frame until people choose others`, ({
    browser,
  }) =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const machine = yield* makeMachine;
        const product = yield* install(machine, "t3code-product", version);
        const stack = path.join(product.directory, "alchemy.run.ts");
        const theme = yield* themeOf(product.directory);
        const context = yield* openBrowser(browser);

        const { page, home } = yield* during(
          context,
          Effect.gen(function* () {
            const app = yield* product.dev;
            yield* seed(machine, app.home, version);
            const page = yield* play(() => context.newPage());
            for (const colorScheme of ["light", "dark"] as const) {
              yield* play(() => page.emulateMedia({ colorScheme }));
              const { button: _, ...frame } = theme[colorScheme];
              expect(yield* firstFrame(page, app.url)).toEqual(frame);
              yield* openSignedOut(page, app.url);
              expect(yield* look(page)).toEqual(theme[colorScheme]);
            }
            yield* play(() => page.close());

            const signedIn = yield* signIn(context, app.signIn);
            for (const task of [
              "Pour the foundation",
              "[slow 60] Raise the walls",
              "[ask] Order steel",
            ]) {
              yield* openBoard(signedIn, app.url);
              yield* play(() => signedIn.getByRole("textbox", { name: "New task" }).fill(task));
              yield* play(() => signedIn.getByRole("button", { name: "Start task" }).click());
              yield* play(() => signedIn.waitForURL((url) => !url.pathname.startsWith("/x/")));
            }
            for (const colorScheme of ["light", "dark"] as const) {
              yield* play(() => signedIn.emulateMedia({ colorScheme }));
              const themed = yield* themesFromServer(signedIn);
              yield* openBoard(signedIn, app.url);
              yield* themed;
              for (const column of ["Needs you", "Working", "Done"]) {
                const cards = signedIn.getByRole("region", { name: column }).getByRole("listitem");
                yield* play(() => cards.first().waitFor());
              }
              yield* play(() =>
                signedIn.getByRole("textbox", { name: "New task" }).fill("Paint the fence"),
              );
              expect(yield* look(signedIn)).toEqual(theme[colorScheme]);
              yield* screenshot(signedIn, `${version}/theme-${colorScheme}`);
            }
            yield* play(() => signedIn.emulateMedia({ colorScheme: "light" }));

            // The next load after an edit has the new colors at once.
            const file = path.join(product.directory, "theme.json");
            const text = yield* fs.readFileString(file);
            yield* fs.writeFileString(file, text.replaceAll(theme.light.page!, "#e8f6ec"));
            yield* fs.writeFileString(stack, `${yield* fs.readFileString(stack)}\n// Edited.\n`);
            yield* eventually(
              "the edited colors",
              play(() => fetch(app.url).then((response) => response.text())).pipe(
                Effect.map((html) => html.includes("#e8f6ec") || undefined),
              ),
            );
            expect(yield* firstFrame(signedIn, app.url)).toEqual({
              theme: "alchemy-brand",
              page: "#e8f6ec",
              bar: "#e8f6ec",
            });

            yield* choose(signedIn, app.url, "Ocean");
            yield* openHome(signedIn, app.url);
            expect((yield* look(signedIn)).theme).toBe("ocean");
            return { page: signedIn, home: app.home };
          }),
        );

        yield* during(
          context,
          Effect.gen(function* () {
            const app = yield* product.dev;
            yield* openHome(page, app.url);
            expect((yield* look(page)).theme).toBe("ocean");
            // T3 Code's own colors, which carry the product's name.
            yield* choose(page, app.url, "Foreman");
            yield* openHome(page, app.url);
            expect((yield* look(page)).theme).toBe(null);
            yield* choose(page, app.url, "Job site");
            yield* openHome(page, app.url);
            expect((yield* look(page)).theme).toBe("alchemy-brand");
          }),
        );
        expect(yield* fs.exists(path.join(home, PUBLISHED))).toBe(true);
        expect(
          yield* fs.readFileString(path.join(home, "userdata", "settings.json")),
        ).not.toContain("defaultTheme");

        yield* fs.writeFileString(
          stack,
          (yield* fs.readFileString(stack))
            .replace(/^import Foreman .*\n/m, "")
            .replace("yield* Foreman", 'yield* T3Code.App("Foreman", {})'),
        );
        yield* during(
          context,
          Effect.gen(function* () {
            const app = yield* product.dev;
            expect(yield* fs.exists(path.join(home, PUBLISHED))).toBe(false);
            const official = path.join(machine.upstream(version).client, "index.html");
            expect(yield* play(() => fetch(app.url).then((response) => response.text()))).toBe(
              yield* fs.readFileString(official),
            );

            const page = yield* signIn(context, app.signIn);
            yield* openHome(page, app.url);
            yield* eventually(
              "the stock colors",
              Effect.map(look(page), ({ theme }) => theme === null || undefined),
            );
            const { button } = yield* look(page);
            const fresh = yield* openBrowser(browser);
            const other = yield* play(() => fresh.newPage());
            yield* openSignedOut(other, app.url);
            expect(button).toBe((yield* look(other)).button);
            expect(yield* firstFrame(page, app.url)).toEqual(yield* firstFrame(other, app.url));
          }),
        );
      }),
    ));

  test(`stock ${version} that becomes a product keeps the colors people chose`, ({ browser }) =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const machine = yield* makeMachine;
        const stock = yield* install(machine, "t3code-stock", version);
        const context = yield* openBrowser(browser);
        const undecided = yield* openBrowser(browser);
        const visitor = yield* play(() => undecided.newPage());
        const page = yield* during(
          context,
          Effect.gen(function* () {
            const app = yield* stock.dev;
            yield* openSignedOut(visitor, app.url);
            expect((yield* look(visitor)).theme).toBe(null);
            const page = yield* signIn(context, app.signIn);
            yield* choose(page, app.url, "Ocean");
            return page;
          }),
        );

        for (const file of ["icon.png", "theme.json"]) {
          yield* fs.copyFile(path.join(EXAMPLE, file), path.join(stock.directory, file));
        }
        const stack = path.join(stock.directory, "alchemy.run.ts");
        const text = yield* fs.readFileString(stack);
        expect(text).toContain("{});");
        yield* fs.writeFileString(
          stack,
          text.replace(
            "{});",
            '{ brand: { name: "Added", icon: "./icon.png", theme: "./theme.json" } });',
          ),
        );
        yield* during(
          context,
          Effect.gen(function* () {
            const app = yield* stock.dev;
            const theme = yield* themeOf(EXAMPLE);
            yield* openSignedOut(visitor, app.url);
            expect(yield* look(visitor)).toEqual(theme.light);

            expect((yield* firstFrame(page, app.url)).theme).toBe("ocean");
            yield* choose(page, app.url, "Job site");
            expect(yield* look(page)).toEqual(theme.light);
          }),
        );
      }),
    ));
}
