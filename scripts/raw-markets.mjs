import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { readFileSync } from "node:fs";
const PROGRAM_ID = new PublicKey("67fWPVUhpVhVYYA6JQrLz9RJLdFJuDTDvHdFTy2Si8fJ");
const connection = new Connection("https://api.devnet.solana.com", "confirmed");
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync("./deploy-keypair.json", "utf8"))));
const MARKETS = [
  { id: 0, symbol: "SOL-PERP", feed: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", cg: "solana" },
  { id: 1, symbol: "BTC-PERP", feed: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43", cg: "bitcoin" },
  { id: 2, symbol: "ETH-PERP", feed: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace", cg: "ethereum" },
];
const INIT_DISC = Buffer.from([35, 35, 189, 193, 155, 48, 170, 203]);
const MARK_DISC = Buffer.from([98, 230, 25, 119, 192, 144, 30, 147]);
async function send(ix) {
  const tx = new Transaction().add(ix);
  tx.feePayer = payer.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
  tx.sign(payer);
  const sig = await connection.sendRawTransaction(tx.serialize());
  for (let i = 0; i < 45; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const st = await connection.getSignatureStatus(sig, { searchTransactionHistory: true });
    if (st && st.value && st.value.confirmationStatus) { console.log("  confirmed", st.value.confirmationStatus); return sig; }
    if (st && st.value && st.value.err) throw new Error("tx failed: " + JSON.stringify(st.value.err));
  }
  throw new Error("not confirmed after 90s: " + sig);
}
const cg = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=solana,bitcoin,ethereum&vs_currencies=usd").then((r) => r.json());
console.log("Live prices", cg);
for (const m of MARKETS) {
  const price = Math.round(cg[m.cg].usd * 1e6);
  const [marketPda] = PublicKey.findProgramAddressSync([Buffer.from("market"), Buffer.from([m.id])], PROGRAM_ID);
  const [vaultPda] = PublicKey.findProgramAddressSync([Buffer.from("vault"), Buffer.from([m.id])], PROGRAM_ID);
  const existing = await connection.getAccountInfo(marketPda);
  if (!existing) {
    const sym = Buffer.from(m.symbol);
    const data = Buffer.concat([INIT_DISC, Buffer.from([m.id]), Buffer.from(new Uint32Array([sym.length]).buffer), sym, Buffer.from(m.feed, "hex"), Buffer.from(new BigInt64Array([BigInt(price)]).buffer)]);
    const ix = new TransactionInstruction({ programId: PROGRAM_ID, keys: [
      { pubkey: marketPda, isSigner: false, isWritable: true },
      { pubkey: vaultPda, isSigner: false, isWritable: true },
      { pubkey: payer.publicKey, isSigner: true, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ], data });
    console.log(m.symbol, "init tx", await send(ix));
  } else {
    console.log(m.symbol, "already initialized");
  }
  const data2 = Buffer.concat([MARK_DISC, Buffer.from([m.id]), Buffer.from(new BigInt64Array([BigInt(price)]).buffer)]);
  const ix2 = new TransactionInstruction({ programId: PROGRAM_ID, keys: [
    { pubkey: marketPda, isSigner: false, isWritable: true },
    { pubkey: payer.publicKey, isSigner: true, isWritable: false },
  ], data: data2 });
  console.log(m.symbol, "mark tx", await send(ix2), "price", price / 1e6);
}
console.log("ALL MARKETS DONE");
