# On-chain checks

105 checks of the vault and of the pump.fun fee path, run against a local
validator. The pump.fun programs and their config accounts are copied
read-only from mainnet-beta, so the program code is what runs on mainnet,
and every SOL is fake. The scripts refuse to run on mainnet (genesis hash).

| Suite | Checks | What it covers |
|---|---|---|
| `npm run poc` | 10 | register, fund, withdraw, six attacks |
| `npm run pump-fees` | 15 | coin, frozen fee split, distribution, withdrawal |
| `npm run vault-suite` | 61 | the vault alone: rent, nonce, tampering, relays, recovery |
| `npm run pump-suite` | 19 | empty vault, v3 sweep, graduation to PumpSwap |

The result files of the last run are in this folder (`*-result-*.json`).

## How it works

On chain this is a deployment of
[Vector](https://github.com/blueshift-gg/vector) (MIT, commit `4b31a5d`).
It verifies Falcon-512 inside the program with `solana-falcon512`.

| Piece | Address |
|---|---|
| Vector program (our build) | `ALPEJa52C7MtB7tFkgJ8T8cUsiH6fWG2jT9ffT25DPzz` |

1. **Register a key.** `Initialize` stores the 897-byte Falcon public key
   in a PDA `["vector", 4, sha256(pubkey)]`, in its prepared form.
2. **The vault** is that account's *system PDA*. It is an ordinary address
   with no private key, so anyone can send SOL to it: pump.fun creator fees
   (via fee sharing) or the platform treasury.
3. **Withdraw** is one transaction: `Advance` (666-byte Falcon signature
   over the whole transaction, `valid_until`, nonce) + `Passthrough` (System
   transfer out of the vault). The signature covers the exact receiver and
   amount. After it, the nonce moves on.

## Local validator result (`npm run poc`)

| Check | Result |
|---|---|
| Register a Falcon-512 key | OK, 51,129 CU, tx 1,148 B |
| Fees arrive in the vault (transfer) | OK |
| Withdraw with a Falcon signature | OK, **177,234 CU, tx 1,047 B** (fits even a legacy tx, limit 1,232 B) |
| Nonce = signed digest | OK |
| Attack: Ed25519 key only, no Falcon | refused (`NotAdvanced`, 0x1) |
| Attack: plain transfer out of the vault | refused (nobody has the key) |
| Attack: signature from another Falcon key | refused (`MissingRequiredSignature`) |
| Attack: expired signature | refused (`Expired`, 0x9) |
| Attack: receiver swapped after signing | refused (`MissingRequiredSignature`) |
| Attack: replaying the same withdrawal | refused (`MissingRequiredSignature`) |

## pump.fun creator fees → vault (`npm run pump-fees`)

`setup/localnet-pump.sh` starts a local validator with the pump.fun
programs (Pump, PumpSwap, Pump Fees, Mayhem) and their config accounts
**copied read-only from mainnet-beta** (list in `setup/pump-clone.txt`, made
by `npm run pump-discover`). So the program code is exactly what runs on
mainnet today, but every SOL is fake (`--mint`). Nothing is sent to mainnet.

| Check | Result |
|---|---|
| The vault holds its rent reserve (0.000891 SOL) | OK |
| Create a coin (`create_v2` + first buy), creator = our test wallet | OK |
| `create_fee_sharing_config` | OK, creator 100 % |
| `update_fee_shares`: 100 % to the vault | OK, `adminRevoked = true` straight away |
| Attack: creator's Ed25519 key sends the share back to itself | refused (`SharingConfigAdminRevoked`, 6009) |
| Another wallet trades (3 buys + 1 sell, ~2.25 SOL) | creator fees +0.007611 SOL |
| `distribute_creator_fees`, sent by a third party | vault +0.006720 SOL, exactly what left the creator vault |
| Sanity: nobody can sign a plain transfer out of the vault PDA | refused (signature verification) |
| Attack: creator's Ed25519 key, passthrough without Falcon | refused by Vector (`NotAdvanced`, 0x1) |
| Withdraw exactly the distributed fees with Falcon | OK, ~167,500 CU, tx 1,047 B |
| Nonce = signed digest; rent reserve still there | OK |
| Attack: replay, with the vault refilled first | refused by Vector (missing signature); receiver unchanged |

Every attack must fail **on the protection it targets**: the script checks
the error code and that the failing program is Vector (or pump.fun's 6009).
Any other error, for example an RPC error or missing funds, counts as FAIL.
`poc.ts` checks its attacks the same way.

What it shows:
- After the one update, **nobody can redirect the coin's fees any more**,
  not even the creator: the split is frozen with the vault as the only
  shareholder.
- Distribution is permissionless, so a bot without any key to the funds can
  push fees into the vault.
- The vault gets 0.000891 SOL less than accrued: that is the rent-exempt
  minimum, which stays in pump.fun's creator vault account.
- The vault itself must keep its own rent reserve. A withdrawal of
  everything would close the account, and a later small distribution
  could then fail.

## Extended tests (4 Dec 2026)

Two more suites, both on the local validator with the mainnet clones. Every
case uses its own fresh Falcon key, so its vault starts clean. An attack
passes only if the exact program and error it targets refuses it: the
first program that fails in the logs must be that one, and a rent refusal
must name the expected account. Attacks on a signed bundle also have a
control: the same bundle untampered would land (simulation).

**`npm run vault-suite`: the vault itself, 61 of 61.**

| Case | Result |
|---|---|
| QV-02 Five withdrawals in a row, each leaving exactly the rent | OK, nonce = digest each round, ~167–177k CU, 1,047 B |
| QV-03 Withdraw 1 lamport too much | refused (`InsufficientFundsForRent`), nonce unchanged, then the exact amount over the same nonce lands |
| QV-04 Withdraw more than the vault holds | refused by the System program (0x1, not Vector) |
| QV-04 The same signed bundle after a refill | **lands**: a signature stays live until the nonce moves or `valid_until` passes |
| Revocation: an Advance alone | moves the nonce; the pending withdrawal is then refused |
| Attacker's own valid Advance + our passthrough | refused (`NotAdvanced`); multi-Advance listing our vector: refused (signature) |
| Tampering after signing (appended or prepended instruction, `valid_until` changed, account flag flipped) | refused (signature); instructions signed with it work |
| Close / Withdraw sent top-level | refused (signature) |
| QV-12 Dust to an empty vault | refused (rent); anyone can add any amount once the vault holds its rent |
| QV-13 Close the vector account | vault keeps its SOL but is locked (`InvalidAccountOwner`) until anyone re-initializes the same key; old signatures stay dead |
| QV-15 Withdraw all of the vector account's own lamports | deletes it like Close (no FreshVector check); recovered by re-initializing |
| QV-16 SOL sent to the vector address by mistake | recovered down to its rent |
| QV-17 Someone else relays the signed withdrawal | lands, funds go to the signed receiver; if the receiver is the signing fee payer, a relay is refused |
| QV-19 Two withdrawals over one nonce | only the first lands |
| QV-20 Nonce accounts | two withdrawals in parallel land in any order; `FreshNonce` (0x7) and `ForeignNonce` (0x5) refused; moving the vector's nonce cancels them |
| QV-21 Vault funded before the key is registered | refused until Initialize, then everything comes out |
| QV-22 WSOL held by the vault | moves with a token passthrough; signing as the vector account is refused by the Token program (0x4) |
| QV-23 Initialize again for an existing key | refused, vault and nonce unchanged |

**`npm run pump-suite`: pump.fun edge cases, 19 of 19.**

| Case | Result |
|---|---|
| QV-01 Vault never funded | fees under rent: the distribution lands but moves nothing, fees wait in the creator vault; fees above rent: the distribution creates the vault. Nothing is lost either way |
| QV-08 v3 trades (creator fee stays on the curve) | `distribute` alone refused (6095 `CreatorFeesNotSwept`); a sweep naming the wrong creator refused (2006 `ConstraintSeeds`); the SDK's sweep + distribute in one tx pays the vault exactly the swept fee |
| QV-05/06 Graduation | curve bought out with fake SOL; `migrate_v2` sent by a random wallet works; the pool's coin creator is the fee sharing config. A first distribution moves the curve-era fees (0.297778 SOL). PumpSwap trades then put 0.373488 WSOL into the pool's coin-creator vault, and a second distribution moves **exactly** that amount into the vault and empties it. One Falcon withdrawal takes both |

What this means for the product:
- The UI must always sign with a short `valid_until`, never the SDK default
  (never expires), because a failed withdrawal stays valid.
- A distribution bot must send the sweep and the distribution in one
  transaction (the SDK's `buildDistributeCreatorFeesInstructions` does).
- Never build a Withdraw of the vector account's own lamports in the client.

## Running it

Linux (or WSL). The scripts are in `setup/`:
- `toolchain.sh`: Rust and the Agave CLI.
- `zig-cc.sh`: a C linker without sudo (skip it if `cc` exists).
- `devnet-keys.sh`: throwaway test keys in `~/qv/keys` (never in the repo).
- `build-vector.sh`: builds Vector at the pinned commit with the program id
  of the key in `~/qv/keys/program.json` (or `QV_PROGRAM_KEY`).
- `localnet.sh`: validator with the program preloaded.
- `localnet-pump.sh`: the same plus the pump.fun clones.

```bash
cd suite
bash setup/toolchain.sh              # once
bash setup/devnet-keys.sh            # once: throwaway keys in ~/qv/keys
git clone https://github.com/blueshift-gg/vector ~/qv/vector
bash setup/build-vector.sh
bash setup/localnet-pump.sh          # leave it running, use a second shell
npm ci
export QV_PROGRAM_ID=$(solana-keygen pubkey ~/qv/keys/program.json)
npm run poc && npm run pump-fees && npm run vault-suite && npm run pump-suite
```

The validator loads `fixtures/rent.json` from the Vector checkout.

`QV_PROGRAM_ID` must be the id the program was built with; it defaults to the
mainnet deployment. `QV_KEYS_DIR` points at the test keys (default
`~/qv/keys`), `QV_RPC` at the validator (default `http://127.0.0.1:8899`).
`npm run pump-discover` refreshes `setup/pump-clone.txt` (read-only).

`pump-sdk` 4.x brings its own `@solana/web3.js` 1.x; `src/web3v1.ts` uses
that exact copy for everything pump.fun, and the vault side uses 3.x.

## Not tested

`FreshVector` (needs the nonce before it exists), the exact `valid_until`
boundary slot, coins quoted in a token other than SOL. See `SECURITY.md` in
the repository root for what the vault does not protect.
