import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

// Packs a preview's packages for pkg.pr.new in batches that each stay under
// its 99 MB limit per publish: above that the CLI switches to multipart
// uploads, which only whitelisted repos may use. pkg.pr.new lets one workflow
// run publish once, so fork-preview-publish.yml publishes each batch in its
// own run.
//
// pkg.pr.new uploads a tarball as it is, so every workspace dependency is
// rewritten here to its sibling's pkg.pr.new URL before packing, across
// batches too. pnpm needs `blockExoticSubdeps: false` to install them.

const BATCH_BYTES = 90 * 1024 * 1024;
const target = process.env.PREVIEW_PACKAGE;
const repo = process.env.GITHUB_REPOSITORY;
if (!target || !repo) throw new Error("PREVIEW_PACKAGE and GITHUB_REPOSITORY must be set");
// The CLI names a commit by `git rev-parse HEAD`, so the URLs use the same.
const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();

const projects = JSON.parse(
  execFileSync(process.execPath, [join(import.meta.dirname, "publish.mjs"), "--dry-run"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }),
);
const manifestPath = (project) => join(project.path, "package.json");
const originals = new Map(
  projects.map((project) => [project.name, readFileSync(manifestPath(project), "utf8")]),
);
const manifests = new Map(
  projects.map((project) => [project.name, JSON.parse(originals.get(project.name))]),
);
const urlOf = (name) => `https://pkg.pr.new/${repo}/${name}@${sha}`;
const fileOf = (name) =>
  `${name.replace(/^@/, "").replace("/", "-")}-${manifests.get(name).version}.tgz`;

const out = join(process.cwd(), ".pkg-batches");
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "packed"), { recursive: true });
try {
  for (const project of projects) {
    const manifest = manifests.get(project.name);
    for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
      for (const [dep, spec] of Object.entries(manifest[field] ?? {})) {
        if (!String(spec).startsWith("workspace:") || !manifests.has(dep)) continue;
        manifest[field][dep] =
          field === "peerDependencies" ? manifests.get(dep).version : urlOf(dep);
      }
    }
    writeFileSync(manifestPath(project), JSON.stringify(manifest, null, 2) + "\n");
  }
  // A package that stages its publish directory in prepack (Nanocode) is
  // staged once, from the rewritten manifest. Scripts are off while packing: a
  // second prepack would restage the directory.
  for (const project of projects) {
    if (manifests.get(project.name).scripts?.prepack) {
      execFileSync("pnpm", ["run", "prepack"], { cwd: project.path, stdio: "inherit" });
    }
  }
  for (const project of projects) {
    execFileSync("pnpm", ["pack", "--pack-destination", join(out, "packed")], {
      cwd: project.path,
      stdio: ["ignore", "ignore", "inherit"],
      env: { ...process.env, PNPM_CONFIG_IGNORE_SCRIPTS: "true" },
    });
  }
} finally {
  for (const project of projects) writeFileSync(manifestPath(project), originals.get(project.name));
}

// First-fit decreasing: the largest tarballs first, each into the first batch
// with room for it.
const packed = projects
  .map((project) => {
    const file = join(out, "packed", fileOf(project.name));
    return { name: project.name, file, bytes: statSync(file).size };
  })
  .sort((a, b) => b.bytes - a.bytes);
const batches = [];
for (const pkg of packed) {
  if (pkg.bytes > BATCH_BYTES) {
    throw new Error(`${pkg.name} is ${pkg.bytes} bytes, over the ${BATCH_BYTES}-byte batch limit`);
  }
  let batch = batches.find((b) => b.bytes + pkg.bytes <= BATCH_BYTES);
  if (!batch) batches.push((batch = { bytes: 0, packages: [] }));
  batch.bytes += pkg.bytes;
  batch.packages.push(pkg);
}
batches.forEach((batch, index) => {
  mkdirSync(join(out, String(index)));
  for (const pkg of batch.packages) {
    renameSync(pkg.file, join(out, String(index), fileOf(pkg.name)));
  }
});
rmSync(join(out, "packed"), { recursive: true });

const require = createRequire(join(process.cwd(), "packages/alchemy/package.json"));
const metadata = {
  sha,
  target,
  effect: JSON.parse(readFileSync(require.resolve("effect/package.json"), "utf8")).version,
  batches: batches.map((batch) => ({
    bytes: batch.bytes,
    packages: batch.packages.map((pkg) => pkg.name),
  })),
  packages: projects.map((project) => ({ name: project.name, url: urlOf(project.name) })),
};
writeFileSync(join(out, "manifest.json"), JSON.stringify(metadata, null, 2) + "\n");
for (const [index, batch] of batches.entries()) {
  console.log(
    `batch ${index}: ${(batch.bytes / 1e6).toFixed(1)} MB, ${batch.packages.map((pkg) => pkg.name).join(" ")}`,
  );
}
if (process.env.GITHUB_OUTPUT) {
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `batches=${JSON.stringify(batches.map((_, index) => index))}\nsha=${sha}\n`,
  );
}
