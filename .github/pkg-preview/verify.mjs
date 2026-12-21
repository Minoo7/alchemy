import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Installs a published preview in a new project the way a consumer does: only
// the target and alchemy by URL, no overrides, so every sibling must resolve
// through the URLs pack.mjs wrote into the tarballs. Each batch is published
// by its own run, and the runs start together, so every run waits up to five
// minutes for the other batches and then checks the install.

const metadata = JSON.parse(readFileSync(process.argv[2] ?? ".pkg-batches/manifest.json", "utf8"));
const missingPackages = async () => {
  const missing = [];
  for (const { name, url } of metadata.packages) {
    // pkg.pr.new's CLI checks a package with GET too; the body is not needed.
    const response = await fetch(url);
    await response.body?.cancel();
    if (!response.ok) missing.push(`${name} (${response.status})`);
  }
  return missing;
};
for (let attempt = 1; ; attempt++) {
  const missing = await missingPackages();
  if (missing.length === 0) break;
  if (attempt === 20) {
    console.log(
      `Not every batch was published within five minutes, so the install was not checked. Missing: ${missing.join(", ")}`,
    );
    process.exit(1);
  }
  console.log(`Waiting for the other batches: ${missing.join(", ")}`);
  await new Promise((resolve) => setTimeout(resolve, 15_000));
}

const urlOf = (name) => {
  const published = metadata.packages.find((pkg) => pkg.name === name);
  if (!published) throw new Error(`Missing published URL for ${name}`);
  return published.url;
};
const directory = mkdtempSync(join(tmpdir(), "alchemy-preview-consumer-"));
writeFileSync(
  join(directory, "package.json"),
  JSON.stringify(
    {
      private: true,
      type: "module",
      dependencies: {
        [metadata.target]: urlOf(metadata.target),
        alchemy: urlOf("alchemy"),
        ...(metadata.target === "@alchemy.run/nanocode"
          ? {
              "@alchemy.run/cloudflare": urlOf("@alchemy.run/cloudflare"),
              "@alchemy.run/daytona": urlOf("@alchemy.run/daytona"),
              "@alchemy.run/docker": urlOf("@alchemy.run/docker"),
            }
          : {}),
        effect: metadata.effect,
      },
    },
    null,
    2,
  ),
);
// Block style: pnpm edits this file during install and refuses inline YAML.
writeFileSync(join(directory, "pnpm-workspace.yaml"), "blockExoticSubdeps: false\n");
execFileSync("pnpm", ["install", "--ignore-scripts"], { cwd: directory, stdio: "inherit" });

// A lockfile key `name@<version>` instead of `name@https://pkg.pr.new/…` is a
// copy from npm: some package still names a sibling by version.
const names = new Set(metadata.packages.map(({ name }) => name));
const fromNpm = new Set();
for (const line of readFileSync(join(directory, "pnpm-lock.yaml"), "utf8").split("\n")) {
  const key = /^ {2}'?((?:@[^/@\s']+\/)?[^@\s']+)@([^'\s]+?)'?:$/.exec(line);
  if (key && names.has(key[1]) && !key[2].startsWith("https://pkg.pr.new/")) fromNpm.add(key[1]);
}
if (fromNpm.size > 0) {
  throw new Error(`Installed from npm instead of the preview: ${[...fromNpm].join(", ")}`);
}

const check = `
  await import(${JSON.stringify(metadata.target)});
  if (${JSON.stringify(metadata.target)} === "@alchemy.run/nanocode") {
    const { Agent } = await import("@alchemy.run/nanocode/Cloudflare");
    const { PythonCommand } = await import("@alchemy.run/nanocode/Cloudflare/PythonCommand");
    const { makeShell } = await import("@alchemy.run/nanocode/Cloudflare/Workspace");
    const { Image, CreateSandbox, MountVolume } = await import("@alchemy.run/daytona");
    if (!Agent || !PythonCommand || !makeShell || !Image || !CreateSandbox || !MountVolume) {
      throw new Error("Missing Nanocode or Daytona v2 exports");
    }
  }
  console.log("Provider import passed");
`;
execFileSync(process.execPath, ["--input-type=module", "-e", check], {
  cwd: directory,
  stdio: "inherit",
});
if (spawnSync("bun", ["--version"]).status === 0) {
  execFileSync("bun", ["--eval", check], { cwd: directory, stdio: "inherit" });
}
