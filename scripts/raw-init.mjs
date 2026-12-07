import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { readFileSync } from "node:fs";
const PROGRAM_ID = new PublicKey("67fWPVUhpVhVYYA6JQrLz9RJLdFJuDTDvHdFTy2Si8fJ");
const connection = new Connection("https://api.devnet.solana.com", "confirmed");
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync("./deploy-keypair.json", "utf8"))));
const marketId = 0;
const [marketPda] = PublicKey.findProgramAddressSync([Buffer.from("market"), Buffer.from([marketId])], PROGRAM_ID);
const [vaultPda] = PublicKey.findProgramAddressSync([Buffer.from("vault"), Buffer.from([marketId])], PROGRAM_ID);
const feed = Buffer.from("ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", "hex");
const price = 62650000;
const disc = Buffer.from([35, 35, 189, 193, 155, 48, 170, 203]);
const sym = Buffer.from("SOL-PERP");
const data = Buffer.concat([disc, Buffer.from([marketId]), Buffer.from(new Uint32Array([sym.length]).buffer), sym, feed, Buffer.from(new BigInt64Array([BigInt(price)]).buffer)]);
const ix = new TransactionInstruction({
  programId: PROGRAM_ID,
  keys: [
    { pubkey: marketPda, isSigner: false, isWritable: true },
    { pubkey: vaultPda, isSigner: false, isWritable: true },
    { pubkey: payer.publicKey, isSigner: true, isWritable: true },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
  ],
  data,
});
const tx = new Transaction().add(ix);
tx.feePayer = payer.publicKey;
tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
tx.sign(payer);
const sig = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false });
console.log("sig", sig);
await connection.confirmTransaction(sig, "confirmed");
console.log("confirmed");
