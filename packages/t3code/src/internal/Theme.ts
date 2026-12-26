/** A product's own colors, as one of the themes T3 Code publishes to its browsers. */

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { APP_GLOBAL, type PublishedTheme } from "./Protocol.ts";

/** The same for every product, so a new name keeps what people chose and leaves no file behind. */
const THEME_ID = "alchemy-brand";

/** T3 drops a color it can't read, or a whole file for a role it can't, without telling anyone. */
const Color = Schema.String.check(
  Schema.isPattern(
    /^(?:#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([^()]*\))$/i,
    { expected: "a color such as #a63f06 or oklch(0.5 0.15 44)" },
  ),
  Schema.isMaxLength(64),
);
const Role = Schema.String.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9]{0,63}$/));

/** The four roles T3 paints before its client has loaded. It fills in others that are missing. */
const Palette = Schema.StructWithRest(
  Schema.Struct({ canvas: Color, chrome: Color, text: Color, accent: Color }),
  [Schema.Record(Role, Color)],
);

const REMOTE_CSS = /@import|image-set\(|\bsrc\(|url\((?!\s*["']?(?:data:|#))/i;

const fields = {
  name: Schema.Trim.check(Schema.isNonEmpty(), Schema.isMaxLength(48)),
  colors: Palette,
  css: Schema.optionalKey(
    Schema.String.check(
      Schema.isMaxLength(100_000),
      Schema.makeFilter((css) => !REMOTE_CSS.test(css), {
        expected:
          "CSS that loads nothing: no @import or image-set(), and url() only with data: or #id",
      }),
    ),
  ),
};

/** Both palettes, because T3's Light and Dark buttons do nothing without the one they name. */
export const Theme = Schema.Union([
  Schema.Struct({
    ...fields,
    appearance: Schema.Literal("light"),
    variants: Schema.Struct({ dark: Palette }),
  }),
  Schema.Struct({
    ...fields,
    appearance: Schema.Literal("dark"),
    variants: Schema.Struct({ light: Palette }),
  }),
]);
export type Theme = typeof Theme.Type;

export const publishedTheme = (theme: Theme): PublishedTheme => ({ id: THEME_ID, ...theme });

/**
 * Selects the theme in a browser that has made no choice of its own. It runs
 * before T3's own script, which paints the first frame from these keys: the
 * themes it last got from the server, the chosen one, one per appearance, and
 * light, dark or system. Without the last, a theme ignores the system's.
 */
export const themeScript = `(() => {
  try {
    const { name: label, ...rest } = globalThis.${APP_GLOBAL}.theme;
    const theme = { ...rest, label };
    const published = "t3code:environment-themes:v1";
    let others = [];
    try {
      others = JSON.parse(localStorage.getItem(published)).filter(({ id }) => id !== theme.id);
    } catch {}
    localStorage.setItem(published, JSON.stringify([theme, ...others]));
    const chosen = (key) => localStorage.getItem("t3code:theme" + key) !== null;
    if (chosen("") || chosen("-halves:v1")) return;
    if (!chosen("-appearance-mode") && !chosen("-follow-system"))
      localStorage.setItem("t3code:theme-appearance-mode", "system");
    localStorage.setItem("t3code:theme", theme.id);
  } catch {}
})()`;

/** Writes the theme where T3 publishes themes from, or removes an earlier one. */
export const publishTheme = Effect.fn(function* (home: string, theme: Theme | undefined) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(home, "userdata", "themes");
  const file = path.join(directory, `${THEME_ID}.json`);
  if (!theme) return yield* fs.remove(file, { force: true });
  yield* fs.makeDirectory(directory, { recursive: true });
  yield* fs.writeFileString(file, JSON.stringify({ version: 1, ...theme }));
});
