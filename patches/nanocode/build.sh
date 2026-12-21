#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
patches=$(cd "$(dirname "$0")" && pwd)
out=$(realpath -m "${1:-nanocode-ts.tgz}")
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

prepare() (
  local repo=$1 upstream=$2 base=$3 expected=$4
  git init -q "$work/$repo"
  cd "$work/$repo"
  git fetch -q --depth=1 "https://github.com/nanocodexyz/$upstream.git" "$base"
  git checkout -q --detach "$base"
  for patch in "$patches/$repo/"*.patch; do
    git apply --index --whitespace=nowarn "$patch"
  done
  tree=$(git write-tree)
  echo "$repo $base -> $tree"
  if [[ "$tree" != "$expected" ]]; then
    echo "Expected patched tree $expected for $repo" >&2
    exit 1
  fi
)

prepare nanocodex nanocode \
  5bfbc0e87ba0d6c3ff497194c800f8f28afd32bd 0d177a84f4a03decdfed34ca11f057466a29d283
prepare nanocode-ts nanocode-ts \
  405c3b6aeb13fb8c1dd52e491658afc4cf56a8ad f201a16237f4b531b7bac51cb17e27451a724d3d

cd "$work/nanocodex"
date=$(git show -s --format=%cI HEAD)
GIT_AUTHOR_DATE="$date" GIT_COMMITTER_DATE="$date" \
  git -c user.name=Plana -c user.email=build@plana.invalid commit -q --no-gpg-sign -m 'Apply Nanocode source patches'
cd "$work/nanocode-ts"
printf '{\n  "revision": "%s"\n}\n' "$(git -C ../nanocodex rev-parse HEAD)" > sdk-revision.json
cat sdk-revision.json
node scripts/wasm.mjs

npm ci --ignore-scripts --no-audit --no-fund
if [[ ${NANOCODE_REUSE_WASM:-0} == 1 ]]; then
  curl -fsSL --retry 3 -o ../seed.tgz \
    https://github.com/Plana-Solutions/alchemy/releases/download/nanocode-sdk-92b99920b2b4/nanocode-ts-92b99920b2b4.tgz
  echo 'd88eecabbd14282deeb4e415a2b6fe246ef0e5587fd3e5c345dd366c0227e0f3  ../seed.tgz' | sha256sum -c -
  mkdir ../seed
  tar xzf ../seed.tgz -C ../seed --strip-components=1 package/dist
  node --input-type=module <<'JS'
import { copyFileSync, mkdirSync } from 'node:fs';
import { current, fingerprint, manifestName, outputs } from './scripts/wasm.mjs';
if (!current('../seed/dist', fingerprint())) throw Error('WASM inputs changed. Run a full build.');
mkdirSync('dist', { recursive: true });
for (const name of [...outputs, manifestName]) copyFileSync('../seed/dist/' + name, 'dist/' + name);
JS
else
  NANOCODE_BUILD_STD=0 NANOCODE_CC="${NANOCODE_CC:-clang-22}" node scripts/build.mjs
fi
npm run build:ts
npm run check:types
node --test test/{event-log,cloudflare-transport,cloudflare-mcp-warm,cloudflare-turn-model,subagent-identity,attachment-references,cloudflare-crash-loop-and-deadlocks,tool-authorization,silent-failures-hooked}.test.ts
archive=$(npm pack --silent --ignore-scripts --pack-destination "$work")
mkdir "$work/packed"
tar xzf "$work/$archive" --strip-components=1 -C "$work/packed"
node --input-type=module <<'JS'
import { current, fingerprint } from "./scripts/wasm.mjs";
if (!current("../packed/dist", fingerprint())) throw Error("Packed WASM failed verification");
JS
cp -r "$patches/tests" "$work/packed/"
ln -s "$PWD/node_modules" "$work/node_modules"
node --test "$work/packed/tests/"*.ts
cp "$work/$archive" "$out"
sha256sum "$out"
