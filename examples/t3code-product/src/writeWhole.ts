import * as Effect from "effect/Effect";
import type { FileSystem } from "effect/FileSystem";

/** Replaces a file at once, so a full disk or a program that ends can't leave half of it. */
export const writeWhole = (fs: FileSystem, file: string, text: string) =>
  fs.writeFileString(`${file}.next`, text).pipe(Effect.andThen(fs.rename(`${file}.next`, file)));
