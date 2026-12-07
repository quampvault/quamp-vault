/**
 * @pump-fun/pump-sdk bundles @solana/web3.js 1.x, while the Vector SDK uses
 * 3.x. Everything handed to pump-sdk must come from its own copy (same
 * PublicKey / Connection classes), so we import that exact copy here and
 * convert instructions to 3.x at the boundary (toV3).
 */
// @ts-expect-error the .cjs entry has no own .d.ts; typed via index.d.ts below
import * as v1 from "../node_modules/@pump-fun/pump-sdk/node_modules/@solana/web3.js/lib/index.cjs.js";
import { PublicKey, TransactionInstruction } from "@solana/web3.js";

export const web3v1 = v1 as typeof import("../node_modules/@pump-fun/pump-sdk/node_modules/@solana/web3.js/lib/index.d.ts");

export const pk1 = (k: { toBase58(): string }) => new web3v1.PublicKey(k.toBase58());
export const pk3 = (k: { toBase58(): string }) => new PublicKey(k.toBase58());

/** A 1.x instruction as a 3.x instruction (same keys, flags and data). */
export function toV3(ix: { programId: { toBase58(): string }; keys: { pubkey: { toBase58(): string }; isSigner: boolean; isWritable: boolean }[]; data: Uint8Array }) {
  return new TransactionInstruction({
    programId: pk3(ix.programId),
    keys: ix.keys.map((k) => ({ pubkey: pk3(k.pubkey), isSigner: k.isSigner, isWritable: k.isWritable })),
    data: Buffer.from(ix.data),
  });
}
