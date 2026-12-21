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
  5bfbc0e87ba0d6c3ff497194c800f8f28afd32bd 1a940da0d1441d4950b1f255b8cdbb7b808f68ee
prepare nanocode-ts nanocode-ts \
  405c3b6aeb13fb8c1dd52e491658afc4cf56a8ad 8cad391dea47cf27d0abfda4f7da6d0f6c987396

cd "$work/nanocodex"
date=$(git show -s --format=%cI HEAD)
GIT_AUTHOR_DATE="$date" GIT_COMMITTER_DATE="$date" \
  git -c user.name=Plana -c user.email=build@plana.invalid commit -q --no-gpg-sign -m 'Apply Nanocode source patches'
cd "$work/nanocode-ts"
printf '{\n  "revision": "%s"\n}\n' "$(git -C ../nanocodex rev-parse HEAD)" > sdk-revision.json
cat sdk-revision.json
node scripts/wasm.mjs

npm ci --ignore-scripts --no-audit --no-fund
NANOCODE_BUILD_STD=0 NANOCODE_CC="${NANOCODE_CC:-clang-22}" node scripts/build.mjs
npm run build:ts
npm run check:types
archive=$(npm pack --silent --ignore-scripts --pack-destination "$work")
mkdir "$work/packed"
tar xzf "$work/$archive" --strip-components=1 -C "$work/packed"
node --input-type=module <<'JS'
import { current, fingerprint } from "./scripts/wasm.mjs";
if (!current("../packed/dist", fingerprint())) throw Error("Packed WASM failed verification");
JS
cp "$work/$archive" "$out"
sha256sum "$out"
