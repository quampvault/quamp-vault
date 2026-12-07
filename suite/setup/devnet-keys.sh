#!/usr/bin/env bash
# Devnet-only test keys, kept in WSL ~/qv/keys (outside the repo). Never used on mainnet.
set -eo pipefail
. "$(dirname "$0")/env.sh"
mkdir -p "$QV/keys"; chmod 700 "$QV/keys"; cd "$QV/keys"
for k in deployer program; do [ -f $k.json ] || solana-keygen new --no-bip39-passphrase -s -o $k.json >/dev/null; done
chmod 600 ./*.json
solana config set --url https://api.devnet.solana.com --keypair "$QV/keys/deployer.json" >/dev/null
echo "deployer $(solana-keygen pubkey deployer.json)"
echo "program  $(solana-keygen pubkey program.json)"
solana airdrop 2 2>&1 | tail -1 || true
solana balance
