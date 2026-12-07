#!/usr/bin/env bash
# Local validator with our Vector build preloaded and the mainnet feature set (V1 transactions).
set -eo pipefail
. "$(dirname "$0")/env.sh"
cd "$QV/vector"
PID=$(solana-keygen pubkey "$QV/keys/program.json")
PAYER=$(solana-keygen pubkey "$QV/keys/deployer.json")
exec solana-test-validator --ledger "$QV/ledger" --reset --quiet \
  --clone-feature-set --url mainnet-beta \
  --bpf-program "$PID" target/deploy/vector.so \
  --account SysvarRent111111111111111111111111111111111 fixtures/rent.json \
  --mint "$PAYER"
