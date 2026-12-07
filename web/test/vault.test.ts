/**
 * The Quantum Vault port (src/vector.ts) must produce the
 * same bytes as the original Vector SDK. The fixture was printed by that SDK
 * (suite/vendor/vector-sdk, see suite/src/fixture.ts) for a Falcon key made from a fixed seed.
 */
import { describe, expect, it } from 'vitest';
import { PublicKey, SystemProgram } from '@solana/web3.js';
import fx from './fixtures/quantum-vault.json';
import {
  advanceDigest,
  advanceInstruction,
  initializeInstruction,
  nonceFromAccountData,
  vaultAddress,
  vaultPassthroughInstruction,
  vaultTransfer,
  vectorAddress,
} from '../src/vector';
import { generateKeypair, publicKeyOf, signBytes, signVaultDigest, verifyBytes } from '../src/falcon';
import { parseKeyFile, serializeKeyFile } from '../src/keyfile';
import { backupChallenge } from '../src/challenge';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const bytes = (h: string) => Uint8Array.from(Buffer.from(h, 'hex'));
const keys = (ix: { keys: { pubkey: PublicKey; isSigner: boolean; isWritable: boolean }[] }) =>
  ix.keys.map((k) => `${k.pubkey.toBase58()}:${+k.isSigner}${+k.isWritable}`);

const publicKey = bytes(fx.publicKey);
const payer = new PublicKey(fx.payer);
const receiver = new PublicKey(fx.receiver);
const nonce = bytes(fx.nonce);

describe('quantum vault: same bytes as the original SDK', () => {
  it('derives the vector account and the vault', () => {
    expect(vectorAddress(publicKey).toBase58()).toBe(fx.vector);
    expect(vaultAddress(publicKey).toBase58()).toBe(fx.vault);
  });

  it('builds initialize', () => {
    const ix = initializeInstruction(payer, publicKey);
    expect(keys(ix)).toEqual(fx.initKeys);
    expect(ix.data.length).toBe(fx.initDataLen);
    expect(hex(ix.data.subarray(0, 8))).toBe(fx.initDataHead);
    expect(hex(ix.data.subarray(2))).toBe(fx.publicKey);
  });

  it('builds advance and passthrough', () => {
    const adv = advanceInstruction(publicKey, new Uint8Array(666).fill(9), 987_654_321n);
    expect(keys(adv)).toEqual(fx.advKeys);
    expect(hex(adv.data.subarray(0, 12))).toBe(fx.advData);
    const pass = vaultPassthroughInstruction(publicKey, [vaultTransfer(publicKey, receiver, 123_456_789n)]);
    expect(keys(pass)).toEqual(fx.passKeys);
    expect(hex(pass.data)).toBe(fx.passData);
  });

  it('computes the digest the key signs', () => {
    const post = [vaultPassthroughInstruction(publicKey, [vaultTransfer(publicKey, receiver, 123_456_789n)])];
    expect(hex(advanceDigest({ publicKey, nonce, post, feePayer: payer, validUntil: 987_654_321n }))).toBe(fx.digest);
    // The receiver is also the fee payer: its flags are promoted in the sysvar.
    const self = [vaultPassthroughInstruction(publicKey, [vaultTransfer(publicKey, payer, 5n)])];
    expect(hex(advanceDigest({ publicKey, nonce, post: self, feePayer: payer, validUntil: 42n }))).toBe(fx.digestSelf);
  });

  it('a different receiver, amount, payer or expiry changes the digest', () => {
    const base = { publicKey, nonce, feePayer: payer, validUntil: 987_654_321n };
    const d = (to: PublicKey, lamports: bigint, over: Partial<typeof base> = {}) =>
      hex(advanceDigest({ ...base, ...over, post: [vaultPassthroughInstruction(publicKey, [vaultTransfer(publicKey, to, lamports)])] }));
    const ref = d(receiver, 123_456_789n);
    expect(d(SystemProgram.programId, 123_456_789n)).not.toBe(ref);
    expect(d(receiver, 123_456_790n)).not.toBe(ref);
    expect(d(receiver, 123_456_789n, { validUntil: 987_654_322n })).not.toBe(ref);
    expect(d(receiver, 123_456_789n, { nonce: new Uint8Array(32) })).not.toBe(ref);
  });

  it('reads the nonce only from a Falcon vector account', () => {
    const data = new Uint8Array(1100);
    data.set(nonce, 0);
    data[72] = 4;
    expect(hex(nonceFromAccountData(data))).toBe(fx.nonce);
    data[72] = 1;
    expect(() => nonceFromAccountData(data)).toThrow();
    expect(() => nonceFromAccountData(new Uint8Array(10))).toThrow();
  });
});

describe('quantum vault: Falcon key, key file and backup proof', () => {
  const kp = generateKeypair();

  it('signs and verifies; another key or message fails', () => {
    expect(kp.publicKey.length).toBe(897);
    expect(kp.secretKey.length).toBe(1281);
    expect(hex(publicKeyOf(kp.secretKey))).toBe(hex(kp.publicKey));
    const msg = new TextEncoder().encode('hello');
    const sig = signBytes(kp.secretKey, msg);
    expect(verifyBytes(kp.publicKey, msg, sig)).toBe(true);
    expect(verifyBytes(kp.publicKey, new TextEncoder().encode('hellp'), sig)).toBe(false);
    expect(verifyBytes(generateKeypair().publicKey, msg, sig)).toBe(false);
    expect(verifyBytes(new Uint8Array(3), msg, sig)).toBe(false);
    expect(signVaultDigest(kp.secretKey, new Uint8Array(32)).length).toBe(666);
  });

  it('key file round-trips and refuses a damaged one', () => {
    const text = serializeKeyFile(kp);
    const back = parseKeyFile(text);
    expect(hex(back.secretKey)).toBe(hex(kp.secretKey));
    expect(hex(back.publicKey)).toBe(hex(kp.publicKey));
    expect(JSON.parse(text).vault).toBe(vaultAddress(kp.publicKey).toBase58());
    expect(() => parseKeyFile('not json')).toThrow();
    expect(() => parseKeyFile(JSON.stringify({ ...JSON.parse(text), secretKey: 'abcd' }))).toThrow();
    // A file whose public key does not belong to its secret key.
    const other = generateKeypair();
    expect(() => parseKeyFile(JSON.stringify({ ...JSON.parse(text), publicKey: hex(other.publicKey) }))).toThrow();
  });

  it('the backup challenge names the wallet, the vault and the nonce', () => {
    const vault = vaultAddress(kp.publicKey).toBase58();
    const text = new TextDecoder().decode(backupChallenge('WalletA', vault, 'n1'));
    expect(text).toContain('WalletA');
    expect(text).toContain(vault);
    expect(text).toContain('n1');
    expect(text.startsWith('vector:')).toBe(false);
    expect(hex(backupChallenge('WalletA', vault, 'n1'))).not.toBe(hex(backupChallenge('WalletB', vault, 'n1')));
  });
});
