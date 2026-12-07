/**
 * The message a creator's Falcon key signs to prove the backup file works,
 * before anything irreversible points at the vault.
 *
 * It is readable text and can never be mistaken for a withdrawal: the vault
 * program only accepts signatures over `"vector:" || digest`.
 */
export function backupChallenge(wallet: string, vault: string, nonce: string): Uint8Array {
  return new TextEncoder().encode(
    `Quamp Quantum Vault backup check\nwallet: ${wallet}\nvault: ${vault}\nnonce: ${nonce}`
  );
}
