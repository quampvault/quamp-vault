/**
 * The backup file a creator downloads when a vault is made. It is the only
 * copy of the Falcon secret key: the site never stores or receives it.
 */
import { FALCON_PUBLIC_KEY_LEN, FALCON_SECRET_KEY_LEN, vaultAddress } from './vector';
import { publicKeyOf, type FalconKeypair } from './falcon';

export const KEY_FILE_TYPE = 'quamp-quantum-vault-key';

const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

function fromHex(value: unknown, length: number, what: string): Uint8Array {
  if (typeof value !== 'string' || value.length !== length * 2 || !/^[0-9a-f]+$/i.test(value)) {
    throw new Error(`This file has no valid ${what}`);
  }
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = parseInt(value.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function publicKeyHex(publicKey: Uint8Array): string {
  return toHex(publicKey);
}

export function publicKeyFromHex(value: unknown): Uint8Array {
  return fromHex(value, FALCON_PUBLIC_KEY_LEN, 'public key');
}

export function serializeKeyFile(keypair: FalconKeypair): string {
  return JSON.stringify(
    {
      type: KEY_FILE_TYPE,
      version: 1,
      scheme: 'falcon-512',
      warning: 'Anyone with this file can withdraw from the vault. If it is lost, the vault can never be opened. Keep it offline.',
      vault: vaultAddress(keypair.publicKey).toBase58(),
      publicKey: toHex(keypair.publicKey),
      secretKey: toHex(keypair.secretKey),
    },
    null,
    2
  );
}

/** Read a backup file. Throws a sentence fit for the UI when it is not usable. */
export function parseKeyFile(text: string): FalconKeypair {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error('This is not a Quantum Vault key file');
  }
  if (!raw || raw.type !== KEY_FILE_TYPE || raw.scheme !== 'falcon-512') throw new Error('This is not a Quantum Vault key file');
  const secretKey = fromHex(raw.secretKey, FALCON_SECRET_KEY_LEN, 'secret key');
  const publicKey = fromHex(raw.publicKey, FALCON_PUBLIC_KEY_LEN, 'public key');
  if (toHex(publicKeyOf(secretKey)) !== toHex(publicKey)) throw new Error('This key file is damaged: its two keys do not match');
  return { secretKey, publicKey };
}
