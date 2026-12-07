import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { falcon512 } from "@noble/post-quantum/falcon.js";
const PROGRAM_ID = new PublicKey("67fWPVUhpVhVYYA6JQrLz9RJLdFJuDTDvHdFTy2Si8fJ");
const connection = new Connection("https://api.devnet.solana.com", "confirmed");
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync("./deploy-keypair.json", "utf8"))));
let falcon;
if (existsSync("./scripts/falcon-deploy.json")) {
  falcon = JSON.parse(readFileSync("./scripts/falcon-deploy.json", "utf8"));
} else {
  const keys = falcon512.keygen();
  falcon = { pk: Buffer.from(keys.publicKey).toString("base64"), sk: Buffer.from(keys.secretKey).toString("base64") };
  writeFileSync("./scripts/falcon-deploy.json", JSON.stringify(falcon, null, 2));
}
const falconPk = Buffer.from(falcon.pk, "base64");
console.log("Falcon-512 pubkey", falconPk.length, "bytes, hash", createHash("sha256").update(falconPk).digest("hex"));
const [identityPda] = PublicKey.findProgramAddressSync([Buffer.from("identity"), payer.publicKey.toBuffer()], PROGRAM_ID);
console.log("Identity PDA", identityPda.toBase58());
const disc = Buffer.from([51, 181, 142, 31, 251, 226, 227, 114]);
const data = Buffer.concat([disc, Buffer.from(new Uint32Array([falconPk.length]).buffer), falconPk]);
const ix = new TransactionInstruction({ programId: PROGRAM_ID, keys: [
  { pubkey: identityPda, isSigner: false, isWritable: true },
  { pubkey: payer.publicKey, isSigner: true, isWritable: true },
  { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
], data });
const tx = new Transaction().add(ix);
tx.feePayer = payer.publicKey;
tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
tx.sign(payer);
const sig = await connection.sendRawTransaction(tx.serialize());
console.log("tx", sig);
for (let i = 0; i < 45; i++) {
  await new Promise((r) => setTimeout(r, 2000));
  const st = await connection.getSignatureStatus(sig, { searchTransactionHistory: true });
  if (st && st.value && st.value.confirmationStatus) { console.log("confirmed", st.value.confirmationStatus); break; }
  if (st && st.value && st.value.err) throw new Error("tx failed: " + JSON.stringify(st.value.err));
}
console.log("FALCON IDENTITY REGISTERED ONCHAIN");
