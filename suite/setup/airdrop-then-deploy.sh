#!/usr/bin/env bash
# Retry the devnet faucet every 10 min (max 8 h). Once the payer has 3 SOL, deploy Vector to devnet.
. "$(dirname "$0")/env.sh"
need=3
for i in $(seq 1 48); do
  bal=$(solana -u devnet balance --lamports | awk '{print $1}')
  echo "$(date -u +%H:%M) try $i balance ${bal} lamports"
  if [ "${bal:-0}" -ge $((need * 1000000000)) ]; then break; fi
  solana -u devnet airdrop 1 2>&1 | tail -1
  sleep 600
done
bal=$(solana -u devnet balance --lamports | awk '{print $1}')
if [ "${bal:-0}" -lt $((need * 1000000000)) ]; then echo "GAVE UP: not enough devnet SOL"; exit 2; fi
cd "$QV/vector"
solana program deploy -u devnet --program-id "$QV/keys/program.json" target/deploy/vector.so
solana program show -u devnet "$(solana-keygen pubkey "$QV/keys/program.json")"
echo DEPLOYED
