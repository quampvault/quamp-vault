/**
 * The on-chain side of a Quantum Vault: addresses, instructions and the digest
 * a Falcon-512 key signs. Works in the browser and on the server; it holds no
 * key and does no signing itself (see `./falcon`).
 *
 * The program is a build of Vector (MIT, github.com/blueshift-gg/vector,
 * commit 4b31a5d). This file is a Falcon-only port of its TypeScript SDK to
 * `@solana/web3.js` 1.x. `../test/vault.test.ts` pins its output, byte
 * for byte, to vectors produced by the original SDK.
 *
 * How a vault works:
 *  - `initialize` stores the 897-byte Falcon public key in an account at
 *    `["vector", [4], sha256(publicKey)]` (the "vector account").
 *  - The vault is that account's system PDA, `[vectorAccount]`. It is a plain
 *    system address with no private key, so anything can be sent to it.
 *  - Funds leave in one transaction: `advance` (a Falcon signature over the
 *    whole transaction, an expiry slot and the account's nonce) followed by
 *    `passthrough` (the System transfer, signed by the program as the vault).
 */
import { PublicKey, SystemProgram, SYSVAR_INSTRUCTIONS_PUBKEY, TransactionInstruction } from '@solana/web3.js';
import { sha256 } from '@noble/hashes/sha256';

/** Our deployment of the Vector program. Public; the same id on every cluster. */
export const QV_PROGRAM_ID = new PublicKey(
  (process.env.NEXT_PUBLIC_QV_PROGRAM_ID ?? '').trim() || 'ALPEJa52C7MtB7tFkgJ8T8cUsiH6fWG2jT9ffT25DPzz'
);

export const FALCON_SCHEME_ID = 4;
export const FALCON_PUBLIC_KEY_LEN = 897;
export const FALCON_SECRET_KEY_LEN = 1281;
export const FALCON_SIGNATURE_LEN = 666;
/** Header (76) plus the prepared key (1024): what `initialize` allocates. */
export const VECTOR_ACCOUNT_LEN = 76 + 1024;

const ADVANCE = 0;
const PASSTHROUGH = 1;
const INITIALIZE = 2;

const SEED = new TextEncoder().encode('vector');
const SIGNED_PREFIX = new TextEncoder().encode('vector:');

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function u16(buf: Uint8Array, value: number, offset: number) {
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >> 8) & 0xff;
}

function u64(value: bigint): Uint8Array {
  if (value < 0n || value > 0xffff_ffff_ffff_ffffn) throw new Error('value must fit a u64');
  const out = new Uint8Array(8);
  for (let i = 0; i < 8; i++) out[i] = Number((value >> BigInt(8 * i)) & 0xffn);
  return out;
}

function assertPublicKey(publicKey: Uint8Array) {
  if (publicKey.length !== FALCON_PUBLIC_KEY_LEN) throw new Error(`A Falcon-512 public key is ${FALCON_PUBLIC_KEY_LEN} bytes`);
}

/** The account that stores the Falcon key and the nonce. */
export function vectorAddress(publicKey: Uint8Array): PublicKey {
  assertPublicKey(publicKey);
  return PublicKey.findProgramAddressSync([SEED, Uint8Array.of(FALCON_SCHEME_ID), sha256(publicKey)], QV_PROGRAM_ID)[0];
}

/** The vault: the system PDA of the vector account. This is where fees go. */
export function vaultAddressOf(vector: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([vector.toBytes()], QV_PROGRAM_ID)[0];
}

export function vaultAddress(publicKey: Uint8Array): PublicKey {
  return vaultAddressOf(vectorAddress(publicKey));
}

/** Register a Falcon key. Anyone may pay; the key decides the address. */
export function initializeInstruction(payer: PublicKey, publicKey: Uint8Array): TransactionInstruction {
  return new TransactionInstruction({
    programId: QV_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: vectorAddress(publicKey), isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from(concat(Uint8Array.of(INITIALIZE, FALCON_SCHEME_ID), publicKey)),
  });
}

/** `advance`: carries the Falcon signature and the last slot it may land in. */
export function advanceInstruction(publicKey: Uint8Array, signature: Uint8Array, validUntil: bigint): TransactionInstruction {
  if (signature.length !== FALCON_SIGNATURE_LEN) throw new Error(`A signature is ${FALCON_SIGNATURE_LEN} bytes on the wire`);
  return new TransactionInstruction({
    programId: QV_PROGRAM_ID,
    keys: [
      { pubkey: vectorAddress(publicKey), isSigner: false, isWritable: true },
      { pubkey: SYSVAR_INSTRUCTIONS_PUBKEY, isSigner: false, isWritable: false },
    ],
    data: Buffer.from(concat(Uint8Array.of(ADVANCE), u64(validUntil), signature)),
  });
}

/**
 * `passthrough`: run `sub` with the vault as its signer. Only valid after an
 * `advance` for the same key earlier in the transaction.
 */
export function vaultPassthroughInstruction(publicKey: Uint8Array, sub: TransactionInstruction[]): TransactionInstruction {
  const vector = vectorAddress(publicKey);
  const vault = vaultAddressOf(vector);
  const keys = [
    { pubkey: SYSVAR_INSTRUCTIONS_PUBKEY, isSigner: false, isWritable: false },
    { pubkey: vector, isSigner: false, isWritable: false },
  ];
  const parts: Uint8Array[] = [Uint8Array.of(PASSTHROUGH, 1, 1, sub.length)];
  for (const ix of sub) {
    if (ix.keys.length > 255 || ix.data.length > 65535) throw new Error('Sub-instruction too large');
    keys.push({ pubkey: ix.programId, isSigner: false, isWritable: false });
    for (const meta of ix.keys) {
      // The program signs for the vault during the inner call.
      keys.push({ pubkey: meta.pubkey, isSigner: meta.isSigner && !meta.pubkey.equals(vault), isWritable: meta.isWritable });
    }
    const head = new Uint8Array(3);
    head[0] = ix.keys.length;
    u16(head, ix.data.length, 1);
    parts.push(head, ix.data);
  }
  return new TransactionInstruction({ programId: QV_PROGRAM_ID, keys, data: Buffer.from(concat(...parts)) });
}

/** A System transfer out of the vault, for use inside a passthrough. */
export function vaultTransfer(publicKey: Uint8Array, to: PublicKey, lamports: bigint): TransactionInstruction {
  return SystemProgram.transfer({ fromPubkey: vaultAddress(publicKey), toPubkey: to, lamports });
}

/** The instructions sysvar as the runtime writes it, with the given index in its footer. */
function instructionsSysvar(instructions: TransactionInstruction[], feePayer: PublicKey, currentIndex: number): Uint8Array {
  // The sysvar carries message-level flags: an account that signs or is
  // writable anywhere in the transaction is so in every instruction.
  const flags = new Map<string, { s: boolean; w: boolean }>();
  flags.set(feePayer.toBase58(), { s: true, w: true });
  for (const ix of instructions) {
    for (const m of ix.keys) {
      const k = m.pubkey.toBase58();
      const f = flags.get(k);
      if (f) {
        f.s = f.s || m.isSigner;
        f.w = f.w || m.isWritable;
      } else flags.set(k, { s: m.isSigner, w: m.isWritable });
    }
  }
  let size = 2 + 2 * instructions.length + 2;
  for (const ix of instructions) size += 2 + 33 * ix.keys.length + 32 + 2 + ix.data.length;
  const buf = new Uint8Array(size);
  let off = 0;
  u16(buf, instructions.length, off);
  off += 2 + 2 * instructions.length;
  instructions.forEach((ix, i) => {
    u16(buf, off, 2 + 2 * i);
    u16(buf, ix.keys.length, off);
    off += 2;
    for (const m of ix.keys) {
      const f = flags.get(m.pubkey.toBase58())!;
      buf[off++] = (f.s ? 1 : 0) | (f.w ? 2 : 0);
      buf.set(m.pubkey.toBytes(), off);
      off += 32;
    }
    buf.set(ix.programId.toBytes(), off);
    off += 32;
    u16(buf, ix.data.length, off);
    off += 2;
    buf.set(ix.data, off);
    off += ix.data.length;
  });
  u16(buf, currentIndex, off);
  return buf;
}

/**
 * What the Falcon key signs to authorise a transaction made of
 * `[...pre, advance, ...post]`, paid by `feePayer`, valid up to and including
 * slot `validUntil`, against the vault's current `nonce`. The result is the
 * account's next nonce, so a signature is good exactly once.
 *
 * The digest covers every instruction and account flag of the transaction;
 * anything added, removed or reordered afterwards makes the signature invalid.
 */
export function advanceDigest(params: {
  publicKey: Uint8Array;
  nonce: Uint8Array;
  pre?: TransactionInstruction[];
  post: TransactionInstruction[];
  feePayer: PublicKey;
  validUntil: bigint;
}): Uint8Array {
  const { publicKey, nonce, pre = [], post, feePayer, validUntil } = params;
  if (nonce.length !== 32) throw new Error('A nonce is 32 bytes');
  const placeholder = advanceInstruction(publicKey, new Uint8Array(FALCON_SIGNATURE_LEN), validUntil);
  const all = [...pre, placeholder, ...post];
  const index = pre.length;
  const buf = instructionsSysvar(all, feePayer, index);
  // Everything in the advance's data after its discriminator and expiry (the
  // signature itself) is left out of the message.
  const start = buf[2 + 2 * index] | (buf[3 + 2 * index] << 8);
  const dataEnd = start + 2 + 33 * placeholder.keys.length + 32 + 2 + placeholder.data.length;
  const message = sha256(concat(buf.subarray(0, dataEnd - FALCON_SIGNATURE_LEN), buf.subarray(dataEnd)));
  return sha256(concat(message, nonce, vectorAddress(publicKey).toBytes()));
}

/** The bytes handed to the Falcon signer: `"vector:" || digest`. */
export function signedMessage(digest: Uint8Array): Uint8Array {
  return concat(SIGNED_PREFIX, digest);
}

/** The vault's current nonce, read from its vector account's data. */
export function nonceFromAccountData(data: Uint8Array): Uint8Array {
  if (data.length < 76) throw new Error('Not a vector account');
  if (data[72] !== FALCON_SCHEME_ID) throw new Error('Not a Falcon-512 vault');
  return Uint8Array.from(data.subarray(0, 32));
}
