# Replay four generated previews

Run `bash reproduce.sh` on Linux with Node 24, Python 3.11+, Git, curl,
Rust 1.97.1 and the wasm32-unknown-unknown target. The script creates
a temporary directory and prints its path. It downloads the two pinned
source trees, the SDK dependencies and the five fixed companion modules.
The local run used clang 14 and llvm-ar 14 for the WASM target.

The SDK's memory benchmark runs Claude Code Mode against a local scripted
Messages endpoint in workerd. Each preview returns a seeded PNG, then
the script emits its image and prints the metadata. The benchmark sends
another turn, restarts workerd on the same storage and sends a final turn.
It reads the archive through the events endpoint.

The four builds use upstream sources, Rust deduplication alone, bounded
SDK report pages alone, and both changes. Five rounds alternate build
order. The probe checks the original base64 data and text in all eight
parent and child results. It compares ordered image hashes across all
model requests and requires four distinct images to survive the restart.

`check.py` reports median and range in MiB for peak live Rust allocations
from the heap counter. The separate `wasm` field includes retained linear
memory. The summary row named `heap` in the SDK measures JavaScript.
These figures do not predict hosted isolate memory, model latency or cost.
