/**
 * Tells whether the edits still fit another version of T3 Code's source, such
 * as its main branch, without building anything:
 *
 *   node packages/t3code/scripts/check-upstream.ts [<branch, tag or commit>]
 *
 * It reads the files from GitHub. An edit whose anchor is gone or ambiguous
 * there will stop `build:client` for the release that comes out of it.
 */

import { patches } from "../upstream/patches.ts";

const ref = process.argv[2] ?? "main";
const edits = patches.flatMap(({ id, edits }) => edits.map((edit) => ({ id, ...edit })));

const read = async (file: string) => {
  const url = `https://raw.githubusercontent.com/pingdotgg/t3code/${ref}/apps/web/src/${file}`;
  const response = await fetch(url);
  // A file that is gone breaks its edits. Anything else says nothing about them.
  if (response.status === 404) return "";
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.text();
};

const files = [...new Set(edits.map(({ file }) => file))];
const sources = new Map(
  await Promise.all(files.map(async (file) => [file, await read(file)] as const)),
);
if ([...sources.values()].every((text) => text === "")) {
  throw new Error(`T3 Code has no "${ref}"`);
}

const broken = edits.flatMap(({ id, file, find }) => {
  const count = sources.get(file)!.split(find).length - 1;
  return count === 1 ? [] : [`${id}: ${file} has the anchor ${count} times:\n${find}\n`];
});
for (const problem of broken) console.error(problem);
console.log(`${edits.length - broken.length} of ${edits.length} edits fit T3 Code's ${ref}`);
if (broken.length > 0) process.exitCode = 1;
