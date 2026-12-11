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
    "@alchemy.run/cloudflare",
  ].includes(target)
) {
  throw new Error(
    "PREVIEW_PACKAGE must name the Braintrust, Daytona, Depot, or Cloudflare provider",
  );
}

const filters = ["--filter", `${target}...`];
if (target === "@alchemy.run/cloudflare") {
  filters.push("--filter", "@alchemy.run/daytona...");
}

const projects = JSON.parse(
  execFileSync("pnpm", ["--recursive", ...filters, "list", "--depth", "-1", "--json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }),
).filter((project) => !project.private);

if (!projects.some((project) => project.name === target)) {
  throw new Error(`${target} was not found in the checked-out workspace`);
}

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
  { stdio: "inherit" },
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
