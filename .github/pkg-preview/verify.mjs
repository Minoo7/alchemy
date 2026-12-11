import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const target = process.env.PREVIEW_PACKAGE;
const metadata = JSON.parse(readFileSync(".pkg-preview.json", "utf8"));
const dependencies = {};
const consumerPackages = [target, "alchemy"];
if (target === "@alchemy.run/cloudflare") {
  consumerPackages.push("@alchemy.run/daytona", "@distilled.cloud/cloudflare");
}
for (const name of consumerPackages) {
  const published = metadata.packages.find((pkg) => pkg.name === name);
  if (!published) throw new Error(`Missing published URL for ${name}`);
  dependencies[name] = published.url;
}
const require = createRequire(join(process.cwd(), "packages/alchemy/package.json"));
dependencies.effect = JSON.parse(
  readFileSync(require.resolve("effect/package.json"), "utf8"),
).version;

const directory = mkdtempSync(join(tmpdir(), "alchemy-preview-consumer-"));
const { packageManager } = JSON.parse(readFileSync("package.json", "utf8"));
writeFileSync(
  join(directory, "package.json"),
  JSON.stringify({ private: true, type: "module", packageManager, dependencies }, null, 2),
);
writeFileSync(
  join(directory, "pnpm-workspace.yaml"),
  JSON.stringify({
    // Published preview siblings intentionally depend on commit-pinned tarball URLs.
    blockExoticSubdeps: false,
    overrides: Object.fromEntries(metadata.packages.map(({ name, url }) => [name, url])),
  }),
);
const expectedExports = { [target]: [] };
if (target === "@alchemy.run/cloudflare") {
  Object.assign(expectedExports, {
    "@alchemy.run/cloudflare/R2": [
      "TempCredentials",
      "TempCredentialsHttp",
      "MountBucket",
      "MountBucketLive",
    ],
    "@alchemy.run/cloudflare/Artifacts": [
      "CloneRepo",
      "PushRepo",
      "GitTokens",
      "CloneRepoHttp",
      "PushRepoHttp",
      "GitTokensHttp",
    ],
    "@alchemy.run/daytona": ["Image", "Sandbox", "CreateSandboxHttp"],
    "@distilled.cloud/cloudflare/artifacts": [
      "createRepo",
      "getRepo",
      "listRepos",
      "deleteRepo",
      "createToken",
      "revokeToken",
    ],
  });
}
const check = `
for (const [specifier, names] of Object.entries(${JSON.stringify(expectedExports)})) {
  const module = await import(specifier);
  for (const name of names) {
    if (!(name in module)) throw new Error(specifier + " is missing " + name);
  }
  console.log("Package imports passed: " + specifier);
}
`;
execFileSync("pnpm", ["install", "--ignore-scripts", "--no-frozen-lockfile"], {
  cwd: directory,
  stdio: "inherit",
});
execFileSync(process.execPath, ["--input-type=module", "-e", check], {
  cwd: directory,
  stdio: "inherit",
});
execFileSync("bun", ["--eval", check], { cwd: directory, stdio: "inherit" });
