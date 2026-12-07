/**
 * Falcon-512 for the Quantum Vault: key generation, signing and verification.
 *
 * Key generation and signing run **in the creator's browser only**. The server
 * imports this file for `verify` alone: it never sees a secret key.
 *
 * `@noble/post-quantum` is not audited and signs with floating point, which is
 * weaker against side channels than a hardware signer; the site says so.
 */
import { falcon512 } from '@noble/post-quantum/falcon.js';
import { FALCON_PUBLIC_KEY_LEN, FALCON_SECRET_KEY_LEN, FALCON_SIGNATURE_LEN, signedMessage } from './vector';

export interface FalconKeypair {
  secretKey: Uint8Array;
  publicKey: Uint8Array;
}

export function generateKeypair(): FalconKeypair {
  const kp = falcon512.keygen();
  return { secretKey: Uint8Array.from(kp.secretKey), publicKey: Uint8Array.from(kp.publicKey) };
}

export function publicKeyOf(secretKey: Uint8Array): Uint8Array {
  if (secretKey.length !== FALCON_SECRET_KEY_LEN) throw new Error('Not a Falcon-512 secret key');
  return Uint8Array.from(falcon512.getPublicKey(secretKey));
}

/** Sign raw bytes. Returns noble's compressed detached signature (variable length). */
export function signBytes(secretKey: Uint8Array, message: Uint8Array): Uint8Array {
  return Uint8Array.from(falcon512.sign(message, secretKey));
}

export function verifyBytes(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  if (publicKey.length !== FALCON_PUBLIC_KEY_LEN) return false;
  try {
    return falcon512.verify(signature, message, publicKey);
  } catch {
    return false;
  }
}

/**
 * Sign a vault digest for the program: `"vector:" || digest`, zero-padded to
 * the fixed 666 bytes the on-chain verifier reads.
 */
export function signVaultDigest(secretKey: Uint8Array, digest: Uint8Array): Uint8Array {
  const detached = signBytes(secretKey, signedMessage(digest));
  if (detached.length > FALCON_SIGNATURE_LEN) throw new Error('Signature does not fit the wire format; sign again');
  const out = new Uint8Array(FALCON_SIGNATURE_LEN);
  out.set(detached);
  return out;
}
