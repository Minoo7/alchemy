#!/usr/bin/env bash
set -euo pipefail
bench=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
echo "Results and builds in $work"
cd "$work"
checkout() {
  git init -q "$1"
  git -C "$1" fetch -q --depth=1 "https://github.com/nanocodexyz/$2.git" "$3"
  git -C "$1" checkout -q --detach FETCH_HEAD
}
checkout nanocodex nanocode 5bfbc0e87ba0d6c3ff497194c800f8f28afd32bd
checkout sdk nanocode-ts 405c3b6aeb13fb8c1dd52e491658afc4cf56a8ad
mkdir synthetic unbounded
python3 "$bench/images.py"
cd sdk
npm ci --ignore-scripts --no-audit --no-fund
git apply "$bench/profile.patch"
cp -R src ../unbounded/
ln -s ../sdk/node_modules ../unbounded/node_modules
mkdir dist
curl -fsSL https://github.com/Plana-Solutions/nanocode-ts/releases/download/build-f9afb13/nanocode-ts-f9afb13.tgz -o ../components.tgz
tar xf ../components.tgz --strip-components=1 package/dist/{interpreter,nanocode_board,nanocode_resume,nanocode_wasm_claude,nanocode_wasm_codex}.wasm
sha256sum -c "$bench/components.sha256"
export RUSTFLAGS="-C target-feature=+simd128,+bulk-memory,+nontrapping-fptoint,+sign-ext,+mutable-globals,+multivalue,+reference-types,+extended-const,+relaxed-simd -C link-arg=--merge-data-segments --cfg nanocode_claude_codex_only -C link-arg=-zstack-size=524288"
build() {
  cargo rustc --locked --lib --crate-type cdylib --target wasm32-unknown-unknown --profile front --no-default-features --features front,heap-count
  cp target/wasm32-unknown-unknown/front/nanocode_wasm.wasm "$1.wasm"
  ln -s "../sdk/$1.wasm" "../unbounded/$1.wasm"
}
build base
git -C ../nanocodex apply "$bench/../nanocodex/07-code-output.patch"
build replay
git apply "$bench/report.patch"
node bench/memory/run.ts --scenarios tool --tool 1,2,3,4 --budgets 64 --repeat 5 \
  --builds 'stock=../unbounded@base.wasm,rust=../unbounded@replay.wasm,bounded=.@base.wasm,both=.@replay.wasm' | tee ../results.log
python3 "$bench/check.py" ../results.log
