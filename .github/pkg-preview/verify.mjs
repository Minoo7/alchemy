import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const target = process.env.PREVIEW_PACKAGE;
const metadata = JSON.parse(readFileSync(".pkg-preview.json", "utf8"));
const dependencies = {};
for (const name of [target, "alchemy"]) {
  const published = metadata.packages.find((pkg) => pkg.name === name);
  if (!published) throw new Error(`Missing published URL for ${name}`);
  dependencies[name] = published.url;
}
dependencies.effect = JSON.parse(readFileSync("node_modules/effect/package.json", "utf8")).version;

const directory = mkdtempSync(join(tmpdir(), "alchemy-preview-consumer-"));
const { packageManager } = JSON.parse(readFileSync("package.json", "utf8"));
writeFileSync(
  join(directory, "package.json"),
  JSON.stringify({ private: true, type: "module", packageManager, dependencies }, null, 2),
);
execFileSync(
  "pnpm",
  ["install", "--ignore-workspace", "--ignore-scripts", "--no-frozen-lockfile"],
  {
    cwd: directory,
    stdio: "inherit",
  },
);
execFileSync(
  process.execPath,
  [
    "--input-type=module",
    "-e",
    `await import(${JSON.stringify(target)}); console.log("Provider import passed")`,
  ],
  { cwd: directory, stdio: "inherit" },
);
