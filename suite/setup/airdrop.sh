#!/usr/bin/env bash
# Ask the devnet faucet for SOL (1 SOL at a time, it is rate limited), then show the balance.
. "$(dirname "$0")/env.sh"
for a in 1 1 1; do solana -u devnet airdrop $a 2>&1 | tail -1; sleep 3; done
solana -u devnet balance
