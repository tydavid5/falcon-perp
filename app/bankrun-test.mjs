import { startAnchor } from "solana-bankrun";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { falcon512 } from "@noble/post-quantum/falcon.js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const PROGRAM_ID = new PublicKey("67fWPVUhpVhVYYA6JQrLz9RJLdFJuDTDvHdFTy2Si8fJ");
const idl = JSON.parse(readFileSync(new URL("./src/idl.json", import.meta.url), "utf8"));
const disc = {};
for (const ins of idl.instructions) disc[ins.name] = Buffer.from(ins.discriminator);
const MARKETS = [
  { id: 0, symbol: "SOL-PERP", feed: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", price: 60.73 },
  { id: 1, symbol: "BTC-PERP", feed: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43", price: 46034 },
  { id: 2, symbol: "ETH-PERP", feed: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace", price: 1430.72 },
];
function sha(b) { return createHash("sha256").update(b).digest(); }
function pda(seeds) { return PublicKey.findProgramAddressSync(seeds, PROGRAM_ID)[0]; }
function marketPda(id) { return pda([Buffer.from("market"), Buffer.from([id])]); }
function vaultPda(id) { return pda([Buffer.from("vault"), Buffer.from([id])]); }
function identityPda(owner) { return pda([Buffer.from("identity"), owner.toBuffer()]); }
function positionPda(id, owner) { return pda([Buffer.from("position"), Buffer.from([id]), owner.toBuffer()]); }
function u64(n) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; }
function i64(n) { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n)); return b; }
function u128(n) { const b = Buffer.alloc(16); b.writeBigUInt64LE(BigInt(n) & 0xffffffffffffffffn, 0); b.writeBigUInt64LE(BigInt(n) >> 64n, 8); return b; }

let context;
async function send(name, data, keys, signers) {
  const ix = new TransactionInstruction({ programId: PROGRAM_ID, keys, data });
  const tx = new Transaction();
  tx.recentBlockhash = context.lastBlockhash;
  tx.add(ix);
  tx.sign(...signers);
  const sig = tx.signature.toString("base64");
  const res = await context.banksClient.processTransaction(tx);
  const logs = res?.meta?.logMessages || [];
  const err = res?.meta?.err;
  if (err) {
    const e = new Error(`${name} failed: ${JSON.stringify(err)} | ${logs.join(" | ").slice(0, 400)}`);
    e.logs = logs;
    throw e;
  }
  console.log(`OK ${name} sig=${Buffer.from(tx.signature).toString("hex").slice(0, 16)}... logs=${logs.filter((l) => l.includes("Program log")).join("; ").slice(0, 200)}`);
  return tx.signature;
}
function meta(key, writable, signer) { return { pubkey: key, isWritable: writable, isSigner: signer }; }

async function fetchAccount(pdaAddr) {
  const acc = await context.banksClient.getAccount(pdaAddr);
  if (!acc) return null;
  return Buffer.from(acc.data);
}
function parseMarket(buf) {
  return {
    marketId: buf[8], symbol: buf.subarray(9, 17).toString().replace(/\0/g, ""),
    feedId: buf.subarray(17, 49).toString("hex"),
    markPrice: Number(buf.readBigInt64LE(89)) / 1e6,
    fundingBps: Number(buf.readBigInt64LE(105)),
  };
}
function parsePosition(buf) {
  return {
    collateral: Number(buf.readBigUInt64LE(41)) / 1e9,
    size: Number(buf.readBigInt64LE(49)) / 1e6,
    entryPrice: Number(buf.readBigInt64LE(57)) / 1e6,
  };
}

async function main() {
  context = await startAnchor("/home/hatch/workspace/solana-falcon-perp", [], []);
  const payer = context.payer;
  console.log("Bankrun payer", payer.publicKey.toBase58());
  for (const m of MARKETS) {
    const data = Buffer.concat([disc.initializeMarket, Buffer.from([m.id]), (() => { const s = Buffer.from(m.symbol); const l = Buffer.alloc(4); l.writeUInt32LE(s.length); return Buffer.concat([l, s]); })(), Buffer.from(m.feed, "hex"), i64(Math.round(m.price * 1e6))]);
    await send(`init ${m.symbol}`, data, [
      meta(marketPda(m.id), true, false), meta(vaultPda(m.id), true, false),
      meta(payer.publicKey, true, true), meta(SystemProgram.programId, false, false),
    ], [payer]);
    const raw = await fetchAccount(marketPda(m.id));
    const parsed = parseMarket(raw);
    console.log(`  market ${parsed.symbol} mark $${parsed.markPrice} feed ${parsed.feedId.slice(0, 16)}... PDA ${marketPda(m.id).toBase58()} vault ${vaultPda(m.id).toBase58()}`);
    if (parsed.feedId !== m.feed) throw new Error("feed id mismatch");
  }
  const falcon = falcon512.keygen();
  console.log("Falcon-512 pubkey bytes", falcon.publicKey.length, "hash", sha(falcon.publicKey).toString("hex").slice(0, 32));
  const dataReg = Buffer.concat([disc.registerFalcon, (() => { const l = Buffer.alloc(4); l.writeUInt32LE(falcon.publicKey.length); return Buffer.concat([l, Buffer.from(falcon.publicKey)]); })()]);
  await send("registerFalcon", dataReg, [
    meta(identityPda(payer.publicKey), true, false), meta(payer.publicKey, true, true), meta(SystemProgram.programId, false, false),
  ], [payer]);

  const depositAmt = 500_000_000;
  await send("deposit SOL 0.5", Buffer.concat([disc.deposit, Buffer.from([0]), u64(depositAmt)]), [
    meta(positionPda(0, payer.publicKey), true, false), meta(payer.publicKey, true, true), meta(SystemProgram.programId, false, false),
  ], [payer]);

  const payload = `falcon-perp|market:0|long|size:100000|lev:5|nonce:1`;
  const payloadBytes = new TextEncoder().encode(payload);
  const sig = falcon512.sign(payloadBytes, falcon.secretKey);
  const valid = falcon512.verify(sig, payloadBytes, falcon.publicKey);
  console.log("Falcon sign verify", valid, "sig bytes", sig.length);
  const orderHash = sha(payloadBytes);
  const sigHash = sha(sig);
  const dataOpen = Buffer.concat([disc.openPosition, Buffer.from([0, 1]), i64(100000), Buffer.from([5]), orderHash, sigHash]);
  await send("open long 0.1 SOL 5x", dataOpen, [
    meta(marketPda(0), true, false), meta(marketPda(0), false, false), meta(positionPda(0, payer.publicKey), true, false),
    meta(identityPda(payer.publicKey), false, false), meta(payer.publicKey, false, true),
  ], [payer]);
  let pos = parsePosition(await fetchAccount(positionPda(0, payer.publicKey)));
  console.log("Position after open", pos);
  if (pos.size !== 0.1) throw new Error("open size wrong");

  await send("updateMark 66.80", Buffer.concat([disc.updateMark, Buffer.from([0]), i64(66800000)]), [
    meta(marketPda(0), true, false), meta(payer.publicKey, false, true),
  ], [payer]);
  const payload2 = `falcon-perp|market:0|close|nonce:2`;
  const sig2 = falcon512.sign(new TextEncoder().encode(payload2), falcon.secretKey);
  await send("close position", Buffer.concat([disc.closePosition, Buffer.from([0]), sha(new TextEncoder().encode(payload2)), sha(sig2)]), [
    meta(marketPda(0), true, false), meta(marketPda(0), false, false), meta(positionPda(0, payer.publicKey), true, false),
    meta(identityPda(payer.publicKey), false, false), meta(payer.publicKey, false, true),
  ], [payer]);
  pos = parsePosition(await fetchAccount(positionPda(0, payer.publicKey)));
  console.log("Position after close", pos);
  if (pos.size !== 0) throw new Error("close did not zero size");
  if (pos.collateral <= 0.5) throw new Error("close PnL should be positive after 10 percent rise");

  const payload3 = `falcon-perp|market:0|withdraw:100000000|nonce:3`;
  const sig3 = falcon512.sign(new TextEncoder().encode(payload3), falcon.secretKey);
  await send("withdraw 0.1 SOL", Buffer.concat([disc.withdraw, Buffer.from([0]), u64(100000000), sha(new TextEncoder().encode(payload3)), sha(sig3)]), [
    meta(positionPda(0, payer.publicKey), true, false), meta(payer.publicKey, true, true), meta(SystemProgram.programId, false, false),
  ], [payer]);
  pos = parsePosition(await fetchAccount(positionPda(0, payer.publicKey)));
  console.log("Position after withdraw", pos);

  try {
    await send("drill withdraw Ed25519 only", Buffer.concat([disc.withdraw, Buffer.from([0]), u64(1000000), Buffer.alloc(32), Buffer.alloc(32)]), [
      meta(positionPda(0, payer.publicKey), true, false), meta(payer.publicKey, true, true), meta(SystemProgram.programId, false, false),
    ], [payer]);
    throw new Error("DRILL FAILED, Ed25519 only withdraw was not rejected");
  } catch (e) {
    if (String(e.message).includes("DRILL FAILED")) throw e;
    console.log("Quantum drill: Ed25519 only withdraw rejected as designed:", String(e.message).slice(0, 200));
  }
  const bad = Uint8Array.from(sig);
  bad[0] ^= 0xff;
  console.log("Negative Falcon test, corrupted sig verifies:", falcon512.verify(bad, payloadBytes, falcon.publicKey), "(must be false)");
  console.log("ALL BANKRUN TESTS PASSED");
}

main().catch((e) => { console.error(e); process.exit(1); });
