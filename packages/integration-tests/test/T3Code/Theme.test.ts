import { fileURLToPath } from "node:url";
import * as T3Code from "@alchemy.run/t3code";
import { describe, expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { RELEASE } from "./fixtures/Probe.ts";

const { test } = Test.make({ providers: T3Code.providers(), dev: true });

const example = (file: string) =>
  fileURLToPath(new URL(`../../../../examples/t3code-product/${file}`, import.meta.url));

describe("T3Code.App brand.theme", { tags: ["local", "provider:t3code"] }, () => {
  for (const [what, edit, message] of [
    ["a file that isn't JSON", "body {}", "JSON"],
    ["a theme without a dark palette", { variants: undefined }, "variants"],
    ["a palette without a canvas", { colors: { chrome: "#fff" } }, '["colors"]["canvas"]'],
    [
      "a color that depends on the page",
      { variants: { dark: { canvas: "var(--background)" } } },
      '["variants"]["dark"]["canvas"]',
    ],
    ["a theme with the product's name", { name: "Acme" }, 'another "name" than Acme'],
    ["CSS that loads a file", { css: "@import 'https://example.com/a.css';" }, "loads nothing"],
  ] satisfies ReadonlyArray<[string, object | string, string]>) {
    test.provider(`refuses ${what}`, (stack) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const theme = yield* fs.makeTempFileScoped({ suffix: ".json" });
        const valid = JSON.parse(yield* fs.readFileString(example("theme.json"))) as object;
        yield* fs.writeFileString(
          theme,
          typeof edit === "string" ? edit : JSON.stringify({ ...valid, ...edit }),
        );
        const brand = { name: "Acme", icon: example("icon.png"), theme };
        const failure = yield* stack
          .deploy(T3Code.App("Refused", { version: RELEASE, brand }))
          .pipe(Effect.flip);
        expect(String(failure)).toContain(`brand.theme ${theme} `);
        expect(String(failure)).toContain(message);
        yield* stack.destroy();
      }).pipe(Effect.scoped),
    );
  }
});
