#!/usr/bin/env bash
# Build Vector (pinned commit) with the program id of ~/qv/keys/program.json.
set -eo pipefail
. "$(dirname "$0")/env.sh"
COMMIT=4b31a5dab4fe52555e84c19fc89f53c31f3a1c5a
cd "$QV/vector"
git checkout -q "$COMMIT"
PID=$(solana-keygen pubkey "${QV_PROGRAM_KEY:-$QV/keys/program.json}")
# program id only; nothing else in the program changes
sed -i "s/declare_id!(\"[1-9A-HJ-NP-Za-km-z]*\")/declare_id!(\"$PID\")/" programs/vector/src/lib.rs
grep -n declare_id programs/vector/src/lib.rs
cargo build-sbf --arch v0 --manifest-path programs/vector/Cargo.toml 2>&1 | tail -25
# the mainnet key is never copied out of its folder
mkdir -p target/deploy; [ -n "$QV_PROGRAM_KEY" ] || cp "$QV/keys/program.json" target/deploy/vector-keypair.json
ls -la target/deploy/
