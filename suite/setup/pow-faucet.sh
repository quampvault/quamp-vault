#!/usr/bin/env bash
# Devnet SOL the way faucet.solana.com tells AI agents to: the proof-of-work faucet.
set -o pipefail
. "$(dirname "$0")/env.sh"
if ! command -v devnet-pow >/dev/null; then
  # devnet-pow 0.1.4 does not build with current Rust (old `time` / `wasm-bindgen`): build it with Rust 1.79.
  rustup toolchain install 1.79.0 --profile minimal 2>&1 | tail -1
  cargo +1.79.0 install devnet-pow --locked 2>&1 | grep -E "^error|Installed|Replaced" | head -20     || true
  command -v devnet-pow >/dev/null || cargo +1.79.0 install devnet-pow 2>&1 | grep -E "^error|Installed" | head -20
fi
solana config get | grep -E 'RPC URL|Keypair'
devnet-pow mine -d 3 --reward 0.02 --no-infer -t 3200000000 2>&1 | tail -5
solana -u devnet balance
