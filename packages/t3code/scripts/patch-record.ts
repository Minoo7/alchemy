/** Writes `PATCHES.md`. With `--check`, fails if the committed one or a client is out of date. */
import * as fs from "node:fs";
import * as path from "node:path";
import { damagedClients, patchRecord, staleClients } from "../upstream/record.ts";

const root = path.resolve(import.meta.dirname, "..");
const file = path.join(root, "PATCHES.md");
const record = patchRecord(root);
if (!process.argv.includes("--check")) {
  fs.writeFileSync(file, record);
} else {
  const problems = staleClients(root).map(
    (version) => `clients/${version} is out of date. Run build:client ${version}`,
  );
  problems.push(...damagedClients(root));
  if (fs.readFileSync(file, "utf8") !== record) {
    problems.push("PATCHES.md is out of date. Run node packages/t3code/scripts/patch-record.ts");
  }
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exitCode = 1;
}
