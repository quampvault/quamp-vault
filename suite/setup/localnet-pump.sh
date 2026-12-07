#!/usr/bin/env bash
# Local validator: our Vector build + pump.fun programs and config accounts
# cloned read-only from mainnet-beta (list in pump-clone.txt, made by
# `npx tsx src/pump-discover.ts`). Fake SOL only: the payer gets it from --mint.
set -eo pipefail
. "$(dirname "$0")/env.sh"
LIST="$(dirname "$0")/pump-clone.txt"
cd "$QV/vector"
PID=$(solana-keygen pubkey "${QV_PROGRAM_KEY:-$QV/keys/program.json}")
PAYER=$(solana-keygen pubkey "$QV/keys/deployer.json")
ARGS=()
while read -r kind addr; do
  [ -z "$addr" ] && continue
  case "$kind" in
    program) ARGS+=(--clone-upgradeable-program "$addr") ;;
    account) ARGS+=(--maybe-clone "$addr") ;;
  esac
done < <(tr -d '\r' < "$LIST")
exec solana-test-validator --ledger "$QV/ledger-pump" --reset --quiet \
  --clone-feature-set --url "${QV_CLONE_RPC:-mainnet-beta}" \
  "${ARGS[@]}" \
  --bpf-program "$PID" target/deploy/vector.so \
  --account SysvarRent111111111111111111111111111111111 fixtures/rent.json \
  --mint "$PAYER"
