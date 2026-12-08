# Quamp Quantum Vault

Creator fees of a pump.fun coin go to a vault that pays out **only with a
post-quantum Falcon-512 signature**, and the chain itself checks that
signature. The creator's ordinary wallet key (Ed25519) cannot move the
vault's funds and cannot redirect the coin's fees.

**Not audited.** Read `SECURITY.md` before you rely on any of this.

## What is ours and what is not

- **The on-chain program is [Vector](https://github.com/blueshift-gg/vector)
  by Blueshift Labs (MIT).** We deployed it unchanged except for the program
  id. We did not write it and we do not claim it.
- **Ours is the pump.fun integration**: sending a coin's creator fees to a
  vault for good, moving accrued fees in, the withdrawal a browser builds and
  signs, the key file, and the tests.

## How it works

1. **Key.** The creator's browser makes a Falcon-512 key and saves it as a
   file. The site never receives the secret key.
2. **Register.** `Initialize` stores the public key in a program account
   `["vector", 4, sha256(pubkey)]`. The **vault** is that account's system
   PDA: an ordinary address with no private key.
3. **Launch.** Right after the coin is created, its pump.fun fee sharing
   config is written once: the vault is a shareholder in the creator's place
   (100 % on a plain launch). pump.fun revokes the config's admin on that
   update, so nobody can change it again, the creator included. pump.fun's
   own programs stay upgradeable, so pump.fun itself could still change
   them (see `SECURITY.md`).
4. **Collect.** pump.fun's `distribute_creator_fees` is permissionless.
   Anyone can send it; the fees can only land in the vault.
5. **Withdraw.** One transaction: two Compute Budget instructions (400,000
   compute units and a fixed priority fee, plus the signature of a one-time
   "seal" key, so a wallet leaves the transaction as it is), then `Advance`
   (666-byte Falcon signature over the whole transaction, a `valid_until`
   slot and the vault's nonce) and `Passthrough` (a System transfer out of
   the vault). The signature covers the receiver and the amount. The vault
   always keeps its rent reserve. The wallet only pays the network fee.

## Mainnet deployment

| | |
|---|---|
| Program | `ALPEJa52C7MtB7tFkgJ8T8cUsiH6fWG2jT9ffT25DPzz` |
| Program data | `BUBY1E9DXSqfWqiuRVDTUNRvJFDXWCMbonarShwtxpJT` |
| Upgrade authority | **none**, removed on 8 Dec 2026 in transaction `3jiskh3YNW4ryoHEevYA5rB9icbhaG74fqMYMbpJsDcuviKpbM175NmX3AkQFMnCfgqmUKYmF2iWja49snJraNgb` |
| Source | Vector at commit `4b31a5dab4fe52555e84c19fc89f53c31f3a1c5a`, `declare_id!` changed |
| Size, sha256 | 577,280 bytes, `fd7a5853b9ec58375c402a0d7132d87776e7326feeeb47ed05dd82744b4e215f` |

Check the hash yourself:

```bash
solana program dump -u mainnet-beta ALPEJa52C7MtB7tFkgJ8T8cUsiH6fWG2jT9ffT25DPzz vector.so
sha256sum vector.so
```

**The program can no longer be upgraded.** Its upgrade authority was
removed on 8 Dec 2026, so nobody, us included, can replace or close it.
Check it yourself:

```bash
solana program show -u mainnet-beta ALPEJa52C7MtB7tFkgJ8T8cUsiH6fWG2jT9ffT25DPzz
```

It prints `Authority: none`. The other side of this: a bug in this binary
can never be fixed. See `SECURITY.md`.

Used on mainnet since 7 Dec 2026: vaults registered, fees of two coins
collected into one vault, full and partial withdrawals signed with Phantom
and Solflare. All of it can be read on any explorer under the program id.

The build was made with `cargo build-sbf`, not in the reproducible Docker
image, so `solana-verify` may not reproduce the same bytes. The hash above
is of our build and equals the on-chain program.

## Withdraw without the website

You need the vault's key file and any Solana keypair file with a little SOL
for the network fee (about 0.00005 SOL). Nothing else, and no website.

```bash
cd web && npm ci
npm run vault -- status   --key quamp-vault-XXXXXXXX.json
npm run vault -- withdraw --key quamp-vault-XXXXXXXX.json --payer ~/.config/solana/id.json                           --to <your address> --sol all
```

Without `--yes` the withdrawal is only built and simulated; add `--yes` to
send it. `--sol` takes an amount such as `0.5` or `all`. `--rpc <url>` picks
another RPC node (default: the public mainnet one). To move a coin's
accrued fees into its vault first:

```bash
npm run vault -- collect --mint <coin address> --payer ~/.config/solana/id.json --yes
```

The script is `web/scripts/vault.ts`. It reads both files locally and sends
only the signed transaction to the RPC node.

## Layout

| Folder | What |
|---|---|
| `web/src/` | The library the site runs: `vector.ts` (addresses, instructions, the digest Falcon signs), `falcon.ts`, `keyfile.ts`, `split.ts` (the one-time fee split), `collect.ts`, `client.ts` (registration and withdrawal in the browser), `challenge.ts` |
| `web/reference/server.ts` | The server checks made before a launch may point at a vault. Reference only, not compiled here |
| `web/scripts/vault.ts` | Status, Collect and withdrawal from the command line |
| `web/test/` | 9 unit tests; 6 check that the port produces the same bytes as the original SDK |
| `suite/` | 105 on-chain checks on a local validator with the pump.fun programs cloned from mainnet. See `suite/README.md` |
| `suite/vendor/vector-sdk/` | Vector's TypeScript SDK (Blueshift, MIT), used by the suites |

## Run the tests

```bash
cd web && npm ci && npm test && npm run typecheck
```

The on-chain suites need a local validator: `suite/README.md`.

## License

MIT, see `LICENSE`. Third-party code: `NOTICE.md`.
