# Security

**Nothing here is audited by an independent party.** Not this repository,
not the Vector program, not `solana-falcon512`, not the Falcon code in
`@noble/post-quantum`. Use it with amounts you can afford to lose.

## Reporting a problem

Use **Report a vulnerability** on this repository's Security tab (GitHub
private vulnerability reporting). Please do not open a public issue for
something that puts funds at risk.

## What the vault protects

- A wallet key (Ed25519) alone cannot move anything out of a vault. Only the
  Falcon-512 key can, and the chain checks its signature.
- Once a coin's creator fees point at a vault, nobody can redirect them:
  pump.fun revokes the fee sharing config's admin on the first update.
- A Falcon signature covers every instruction and account of the
  transaction, an expiry slot and the vault's nonce. A relayer cannot change
  the receiver or the amount, and a signature cannot be replayed.

## What it does not protect

1. **The program can never be fixed.** Its upgrade authority was removed
   on 8 Dec 2026 (transaction `3jiskh3YNW4ryoHEevYA5rB9icbhaG74fqMYMbpJsDcuviKpbM175NmX3AkQFMnCfgqmUKYmF2iWja49snJraNgb`), so no key can replace or close it.
   That removes the risk of one key taking every vault, and it also means a
   bug found later stays in the program for good. If one appears, the only
   remedy is to withdraw and stop using the vault.
2. **Losing the key file locks the vault for good.** Nobody has a copy and
   nothing can restore it. Anyone who has the file can withdraw.
3. **The fee split is written once.** A vault whose key is lost keeps
   receiving that coin's fees with no way out.
4. **pump.fun is outside our control.** Its programs are upgradeable and its
   admin can change a coin's creator. Fees not yet collected sit in
   pump.fun's accounts, not in the vault.
5. **Solana itself is Ed25519**: consensus, the fee payer, every other
   wallet. The vault protects what is inside it, nothing around it.
6. **Falcon signing in JavaScript uses floating point** and is not hardened
   against side channels. Sign on a device you trust.
7. **The site can lie.** A compromised front end could show one withdrawal
   and build another. The page compares the signed message with the one it
   built, which does not help if the page itself is hostile.

## Known issues

Found in a review of this code on 7 Dec 2026 (by the authors' own tooling,
not an outside auditor). None lets a third party take funds.

| # | Severity | Issue | State |
|---|---|---|---|
| 1 | medium | The Falcon signature covers the whole transaction, so a wallet that adds its own instructions (priority fee, guard) breaks a withdrawal. Seen on mainnet with Phantom; the page refused to send and nothing was lost. The withdrawal now carries its own compute budget and the signature of a one-time key, the two things Phantom documents as reasons to leave a transaction alone for priority fees. Tested on a local validator, then confirmed on mainnet with Phantom and Solflare (7–8 Dec 2026). Phantom's guard instructions have no documented skip rule, so a future wallet update could still break it; the funds stay in the vault and the command-line script in `web/scripts/vault.ts` needs no wallet. | fixed |
| 2 | medium | With holder rewards on, a referrer address from the request is written into the one-time split after only a format check. If pump.fun's distribution cannot pay that address, the coin's fees could be stuck. pump.fun's behaviour for such an address was not verified. A plain launch (vault 100 %) has no referrer. | open |
| 3 | low | The key file does not record the program id, and its `vault` field is not compared with the derived address. A changed program id makes the same file derive a different, empty vault. | open |
| 4 | low | Server registry: the 20-vaults-per-wallet cap is not atomic, and a row whose proof failed is never cleaned up. | open |
| 5 | low | The vault list does up to 12 simulations and 20 account reads per request; Collect and sync routes are unauthenticated. Costs RPC quota only. | open |
| 6 | low | If the confirmation of a withdrawal is lost, a retry builds a second withdrawal over the new nonce. It goes to the user's own receiver. | open |
| 7 | info | As in the original SDK, the digest binds the fee payer only when the payer is also an instruction account (the default: receiver = wallet). Otherwise anyone holding the signed transaction parts could relay them with another payer for up to 150 slots; receiver and amount cannot change. Withdrawals built by `client.ts` also carry the one-time seal signature over the whole message, so their fee payer cannot be swapped. | by design |
| 8 | info | `vaultPassthroughInstruction` does not reject more than 255 sub-instructions (the SDK does). | open |

## Not reviewed

- The on-chain Rust program and the Falcon verifier in it.
- pump.fun's programs and SDK internals.
- Wallet extensions other than Phantom and Solflare.
- Coins quoted in a token other than SOL.

## Dependencies

`npm audit` reports warnings in transitive dependencies of `@solana/web3.js`
and the pump.fun SDK. They come with those packages and were not assessed
one by one.

## Tests

`web/test`: 9 unit tests. `suite`: 105 checks on a local validator with the
pump.fun programs cloned from mainnet. An attack counts as refused only when
the program and error it targets refuse it. See `suite/README.md`.
