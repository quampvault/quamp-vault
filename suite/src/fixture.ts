/**
 * Prints web/test/fixtures/quantum-vault.json with the original Vector SDK, for
 * the program id in QV_PROGRAM_ID (default: the SDK's). The app's own port
 * (web/src/vector.ts) must produce the same bytes.
 *   npx tsx src/fixture.ts > ../web/test/fixtures/quantum-vault.json
 */
import { PublicKey, SystemProgram } from "@solana/web3.js";
import {
  FALCON512,
  advanceVectorDigest,
  createAdvanceInstruction,
  createInitializeInstruction,
  createSystemPassthroughInstruction,
  falcon512Keygen,
  findSystemPda,
  findVectorPda,
} from "../vendor/vector-sdk/src/index.js";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const keys = (ix: { keys: { pubkey: PublicKey; isSigner: boolean; isWritable: boolean }[] }) =>
  ix.keys.map((k) => `${k.pubkey.toBase58()}:${+k.isSigner}${+k.isWritable}`);

const seed = Uint8Array.from({ length: 48 }, (_, i) => (3 + 7 * i) & 0xff);
const { publicKey } = falcon512Keygen(seed);
const [vector] = findVectorPda(FALCON512, publicKey);
const [vault] = findSystemPda(vector);
const payer = new PublicKey("8zZJkrEEtYoi7RqXegPNhz19FL2VvAhCRfWmnjpDpxtc");
const receiver = new PublicKey("11111111111111111111111111111112");
const nonce = Uint8Array.from({ length: 32 }, (_, i) => 255 - i);

const transfer = (to: PublicKey, lamports: bigint) =>
  SystemProgram.transfer({ fromPubkey: vault, toPubkey: to, lamports });
const pass = createSystemPassthroughInstruction(FALCON512, publicKey, [transfer(receiver, 123_456_789n)]);
const self = createSystemPassthroughInstruction(FALCON512, publicKey, [transfer(payer, 5n)]);
const init = createInitializeInstruction(payer, FALCON512, publicKey);
const adv = createAdvanceInstruction(FALCON512, publicKey, new Uint8Array(666).fill(9), 987_654_321n);

console.log(
  JSON.stringify(
    {
      seedHex: hex(seed),
      publicKey: hex(publicKey),
      vector: vector.toBase58(),
      vault: vault.toBase58(),
      payer: payer.toBase58(),
      receiver: receiver.toBase58(),
      nonce: hex(nonce),
      digest: hex(advanceVectorDigest(FALCON512, nonce, publicKey, [], [pass], payer, 987_654_321n)),
      digestSelf: hex(advanceVectorDigest(FALCON512, nonce, publicKey, [], [self], payer, 42n)),
      passData: hex(pass.data),
      passKeys: keys(pass),
      initKeys: keys(init),
      initDataHead: hex(init.data.subarray(0, 8)),
      initDataLen: init.data.length,
      advData: hex(adv.data.subarray(0, 12)),
      advKeys: keys(adv),
    },
    null,
    1
  )
);
