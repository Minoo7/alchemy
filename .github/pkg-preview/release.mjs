import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

// Publishes a preview's packages as assets of a GitHub Release on this repo,
// tagged by commit. pkg.pr.new refuses uploads this large (Nanocode bundles its
// SDK's WASM and Python runtime) unless the repo is on its whitelist.
//
// Each package's workspace dependencies are rewritten to their siblings'
// release URLs before packing, so a consumer lists only the packages it
// imports. pnpm needs `blockExoticSubdeps: false` to install them.

const target = process.env.PREVIEW_PACKAGE;
const repo = process.env.GITHUB_REPOSITORY;
const sha = process.env.GITHUB_SHA;
const dryRun = process.argv.includes("--dry-run");
if (!target || !repo || !sha) {
  throw new Error("PREVIEW_PACKAGE, GITHUB_REPOSITORY and GITHUB_SHA must be set");
}

const projects = JSON.parse(
  execFileSync(process.execPath, [join(import.meta.dirname, "publish.mjs"), "--dry-run"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }),
);
const tag = `preview-${target.split("/").pop()}-${sha.slice(0, 10)}`;
const manifestPath = (project) => join(project.path, "package.json");
const manifests = new Map(
  projects.map((project) => [
    project.name,
    JSON.parse(readFileSync(manifestPath(project), "utf8")),
  ]),
);
const fileOf = (name) =>
  `${name.replace(/^@/, "").replace("/", "-")}-${manifests.get(name).version}.tgz`;
const urlOf = (name) => `https://github.com/${repo}/releases/download/${tag}/${fileOf(name)}`;

for (const project of projects) {
  const manifest = manifests.get(project.name);
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    for (const [dep, spec] of Object.entries(manifest[field] ?? {})) {
      if (!String(spec).startsWith("workspace:")) continue;
      if (field !== "peerDependencies" && manifests.has(dep)) manifest[field][dep] = urlOf(dep);
      else if (manifests.has(dep)) manifest[field][dep] = manifests.get(dep).version;
    }
  }
  writeFileSync(manifestPath(project), JSON.stringify(manifest, null, 2) + "\n");
}

// A package that stages its publish directory in prepack (Nanocode) is staged
// once, from the rewritten manifest. Scripts are off while packing: a second
// prepack would restage the directory.
for (const project of projects) {
  if (manifests.get(project.name).scripts?.prepack) {
    execFileSync("pnpm", ["run", "prepack"], { cwd: project.path, stdio: "inherit" });
  }
}
const out = join(process.cwd(), ".pkg-release");
rmSync(out, { recursive: true, force: true });
mkdirSync(out);
for (const project of projects) {
  execFileSync("pnpm", ["pack", "--pack-destination", out], {
    cwd: project.path,
    stdio: ["ignore", "ignore", "inherit"],
    env: { ...process.env, PNPM_CONFIG_IGNORE_SCRIPTS: "true" },
  });
}
const files = projects.map((project) => join(out, fileOf(project.name)));
for (const file of files) if (!existsSync(file)) throw new Error(`pnpm pack did not write ${file}`);

const packages = projects.map((project) => ({ name: project.name, url: urlOf(project.name) }));
writeFileSync(".pkg-preview.json", JSON.stringify({ tag, packages }, null, 2) + "\n");
if (dryRun) {
  console.log(`Packed ${files.length} packages for ${tag} into ${out}`);
  process.exit(0);
}

execFileSync(
  "gh",
  [
    "release",
    "create",
    tag,
    "--repo",
    repo,
    "--target",
    sha,
    "--prerelease",
    "--latest=false",
    "--title",
    `${target} preview ${sha.slice(0, 10)}`,
    "--notes",
    `Commit-pinned preview of ${target} and the workspace packages it needs, built from ${sha}.`,
    ...files,
  ],
  { stdio: "inherit" },
);

if (process.env.GITHUB_STEP_SUMMARY) {
  const direct = packages.filter(({ name }) => name === target || name === "alchemy");
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    [
      "## Published package previews",
      "",
      `Release: https://github.com/${repo}/releases/tag/${tag}`,
      "",
      "Add `blockExoticSubdeps: false` to the project's `pnpm-workspace.yaml`, then:",
      "",
      "```sh",
      `pnpm add ${direct.map(({ url }) => url).join(" ")}`,
      "```",
      "",
      "```json",
      readFileSync(".pkg-preview.json", "utf8").trimEnd(),
      "```",
      "",
    ].join("\n"),
  );
}
