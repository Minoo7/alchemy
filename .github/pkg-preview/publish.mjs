import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const target = process.env.PREVIEW_PACKAGE;
if (
  !target ||
  ![
    "@alchemy.run/braintrust",
    "@alchemy.run/daytona",
    "@alchemy.run/depot",
    "@alchemy.run/nanocode",
  ].includes(target)
) {
  throw new Error("PREVIEW_PACKAGE must name the Braintrust, Daytona, Depot, or Nanocode provider");
}

const workspace = new Map(
  JSON.parse(
    execFileSync("pnpm", ["--recursive", "list", "--depth", "-1", "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    }),
  ).map((project) => [project.name, project]),
);
const manifestOf = (project) =>
  JSON.parse(readFileSync(join(project.path, "package.json"), "utf8"));
const workspaceDeps = (deps) =>
  Object.entries(deps ?? {})
    .filter(([, spec]) => String(spec).startsWith("workspace:"))
    .map(([name]) => name);

if (!workspace.has(target)) {
  throw new Error(`${target} was not found in the checked-out workspace`);
}

// The target, the workspace packages it peers on, and everything those need
// at runtime. Dev dependencies and the optional peers of dependencies (every
// provider @alchemy.run/ai can drive) stay out: pkg.pr.new rejects an upload
// that large.
const selected = new Set();
const visit = (name) => {
  const project = workspace.get(name);
  if (!project || selected.has(name)) return;
  selected.add(name);
  for (const dep of workspaceDeps(manifestOf(project).dependencies)) visit(dep);
};
visit(target);
// Keep the v2 runner on the same core and Distilled revision as Nanocode.
if (target === "@alchemy.run/nanocode") visit("@alchemy.run/daytona");
for (const peer of workspaceDeps(manifestOf(workspace.get(target)).peerDependencies)) visit(peer);
const projects = [...selected]
  .map((name) => workspace.get(name))
  .filter((project) => !project.private);

const directories = projects.map((project) => `./${relative(process.cwd(), project.path)}`);
if (process.argv.includes("--dry-run")) {
  console.log(
    JSON.stringify(
      projects.map(({ name, path }) => ({ name, path })),
      null,
      2,
    ),
  );
  process.exit(0);
}

// A package that stages its publish directory in prepack (Nanocode) is staged
// once here, so pkg.pr.new can rewrite that manifest's workspace dependencies
// to preview URLs. Scripts are then off while it packs: a second prepack would
// restage the directory and drop the rewrite.
for (const project of projects) {
  if (manifestOf(project).scripts?.prepack) {
    execFileSync("pnpm", ["run", "prepack"], { cwd: project.path, stdio: "inherit" });
  }
}

const result = spawnSync(
  process.execPath,
  [
    join(import.meta.dirname, "node_modules/pkg-pr-new/bin/cli.js"),
    "publish",
    "--pnpm",
    "--no-compact",
    "--no-template",
    "--comment=off",
    "--json=.pkg-preview.json",
    ...directories,
  ],
  { stdio: "inherit", env: { ...process.env, PNPM_CONFIG_IGNORE_SCRIPTS: "true" } },
);
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    [
      "## Published package previews",
      "",
      `Commit: ${process.env.GITHUB_SHA}`,
      "",
      "```json",
      readFileSync(".pkg-preview.json", "utf8").trimEnd(),
      "```",
      "",
    ].join("\n"),
  );
}
