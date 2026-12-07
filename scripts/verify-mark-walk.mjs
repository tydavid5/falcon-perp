// Verify the two-bound mark redesign on devnet. Deploy wallet only.
// 1. A +15% mark in one update must be rejected with MarkOutOfRange.
// 2. The same +15% reached in two steps (+9%, +6%) must succeed.
// 3. A mark beyond 25% of the vAMM price must be rejected even in small
//    steps (tested on BTC, where no user position exists).
// 4. Marks are walked back to the live CoinGecko prices afterwards.
// Sends via sendRawTransaction + HTTP polling because the websocket
// confirm path is broken in this VM.
// Run: node scripts/verify-mark-walk.mjs
import { readFileSync } from "node:fs";
import { Connection, PublicKey } from "@solana/web3.js";
import { AnchorProvider, Program, Wallet, web3, BN } from "@coral-xyz/anchor";
import idl from "../app/src/idl.json" with { type: "json" };

const PROGRAM_ID = new PublicKey("67fWPVUhpVhVYYA6JQrLz9RJLdFJuDTDvHdFTy2Si8fJ");
const RPC = "https://api.devnet.solana.com";

const connection = new Connection(RPC, "confirmed");
const payer = web3.Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync("./deploy-keypair.json", "utf8"))));
const provider = new AnchorProvider(connection, new Wallet(payer), { commitment: "confirmed" });
const program = new Program(idl, provider);

function pda(seeds) {
  return PublicKey.findProgramAddressSync(seeds, PROGRAM_ID)[0];
}
const marketPda = (id) => pda([Buffer.from("market"), Buffer.from([id])]);

async function sendIx(ixPromise, opts = {}) {
  const ix = await ixPromise;
  const tx = new web3.Transaction().add(ix);
  tx.feePayer = payer.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
  tx.sign(payer);
  const sig = await connection.sendRawTransaction(tx.serialize(), opts);
  for (let i = 0; i < 45; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const st = await connection.getSignatureStatus(sig, { searchTransactionHistory: true });
    if (st && st.value && st.value.err) throw new Error("tx failed: " + JSON.stringify(st.value.err) + " sig " + sig);
    if (st && st.value && st.value.confirmationStatus) return sig;
  }
  throw new Error("not confirmed after 90s: " + sig);
}

async function market(id) {
  const m = await program.account.market.fetch(marketPda(id));
  const vamm = m.quoteReserve.muln(1_000_000).div(m.baseReserve).muln(m.pegMultiplier.toNumber()).divn(1_000_000).toNumber() / 1e6;
  return { mark: m.markPrice.toNumber() / 1e6, vamm };
}

async function txLogs(sig) {
  const tx = await connection.getTransaction(sig, { commitment: "confirmed" });
  return tx && tx.meta && tx.meta.logMessages ? tx.meta.logMessages.join("\n") : "";
}

// Attempt an updateMark. Rejections are sent with skipPreflight so the
// failed transaction still lands onchain with logs, giving a signature.
// Returns { ok, sig, rejected } where rejected is true only when the
// program rejected it with MarkOutOfRange (6013, 0x177d).
async function attemptMark(id, priceUsd, force = false) {
  const price = new BN(Math.round(priceUsd * 1e6));
  let sig;
  try {
    sig = await sendIx(
      program.methods.updateMark(id, price).accounts({ market: marketPda(id), updater: payer.publicKey }).instruction(),
      force ? { skipPreflight: true } : {}
    );
    return { ok: true, sig, rejected: false };
  } catch (e) {
    const m = String(e.message || e);
    // The program error is visible either in the simulation error
    // (custom program error 0x177d = 6013) or in the onchain logs.
    if (/MarkOutOfRange|6013|0x177d/.test(m)) {
      const sigMatch = m.match(/sig (\S+)/);
      return { ok: false, sig: sigMatch ? sigMatch[1] : null, rejected: true };
    }
    const sigMatch = m.match(/sig (\S+)/);
    sig = sigMatch ? sigMatch[1] : null;
    if (sig) {
      await new Promise((r) => setTimeout(r, 3000));
      const logs = await txLogs(sig);
      if (/MarkOutOfRange|6013/.test(logs)) return { ok: false, sig, rejected: true };
      return { ok: false, sig, rejected: false, detail: logs.slice(0, 300) || m.slice(0, 300) };
    }
    return { ok: false, sig: null, rejected: false, detail: m.slice(0, 300) };
  }
}

async function expectMark(id, priceUsd, label) {
  const r = await attemptMark(id, priceUsd);
  if (!r.ok) throw new Error(`${label}: expected success, got failure sig ${r.sig} ${r.detail || ""}`);
  const after = await market(id);
  console.log(`  OK ${label}: mark -> $${priceUsd} (onchain $${after.mark}) sig ${r.sig}`);
  return r.sig;
}

async function expectReject(id, priceUsd, label) {
  const before = await market(id);
  const r = await attemptMark(id, priceUsd, true);
  if (r.ok) throw new Error(`${label}: expected MarkOutOfRange rejection, but mark was accepted sig ${r.sig}`);
  if (!r.rejected) throw new Error(`${label}: failed but NOT with MarkOutOfRange sig ${r.sig} ${r.detail || ""}`);
  const after = await market(id);
  if (after.mark !== before.mark) throw new Error(`${label}: mark moved on a rejected update (${before.mark} -> ${after.mark})`);
  console.log(`  OK ${label}: rejected with MarkOutOfRange (6013), mark unchanged at $${after.mark} sig ${r.sig || "(simulation, no onchain sig)"}`);
  return r.sig;
}

async function livePrices() {
  try {
    const r = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=solana,bitcoin&vs_currencies=usd");
    const j = await r.json();
    return { sol: j.solana.usd, btc: j.bitcoin.usd };
  } catch { return null; }
}

const round2 = (x) => Math.round(x * 100) / 100;

async function main() {
  console.log("Deploy wallet:", payer.publicKey.toBase58());
  const m0 = await market(0);
  const m1 = await market(1);
  console.log(`Market 0 SOL: mark $${m0.mark} vAMM $${m0.vamm.toFixed(4)}`);
  console.log(`Market 1 BTC: mark $${m1.mark} vAMM $${m1.vamm.toFixed(4)}`);
  const live = await livePrices();
  console.log("Live CoinGecko:", live ? `SOL $${live.sol} BTC $${live.btc}` : "unreachable, will restore to pre-test marks");

  // Test 1: +15% in one update on SOL must be rejected (step bound only:
  // the target is still within 25% of the vAMM price).
  console.log("\n[Test 1] +15% in one update on SOL must be rejected");
  const jump = round2(m0.mark * 1.15);
  console.log(`  attempt $${jump} (mark $${m0.mark} -> +15%, vAMM $${m0.vamm.toFixed(2)}, ratio ${(jump / m0.vamm).toFixed(3)})`);
  const t1 = await expectReject(0, jump, "15% jump");

  // Test 2: same +15% in two steps (+9%, +6%) must succeed.
  console.log("\n[Test 2] same +15% in two steps on SOL must succeed");
  const s1 = round2(m0.mark * 1.09);
  const s2 = round2(s1 * 1.06);
  console.log(`  step 1 $${s1} (+9%), step 2 $${s2} (+6%, total ${(((s2 / m0.mark) - 1) * 100).toFixed(1)}%)`);
  const t2a = await expectMark(0, s1, "step 1 +9%");
  const t2b = await expectMark(0, s2, "step 2 +6%");

  // Test 3: outer anchor on BTC, where no user position exists. Walk the
  // mark up to just inside 25% of the vAMM price, then one small step
  // past it must be rejected.
  console.log("\n[Test 3] mark beyond 25% of vAMM must be rejected, BTC");
  const b1 = round2(m1.mark * 1.09);
  const b2 = round2(b1 * 1.09);
  const b3 = round2(b2 * 1.05);
  const bAttempt = round2(b3 * 1.01);
  console.log(`  walk $${b1} (+9%), $${b2} (+9%), $${b3} (+5%, ratio ${(b3 / m1.vamm).toFixed(3)} of vAMM)`);
  const t3a = await expectMark(1, b1, "BTC step 1 +9%");
  const t3b = await expectMark(1, b2, "BTC step 2 +9%");
  const t3c = await expectMark(1, b3, "BTC step 3 +5%");
  console.log(`  attempt $${bAttempt} (+1% step, ratio ${(bAttempt / m1.vamm).toFixed(3)} of vAMM)`);
  const t3d = await expectReject(1, bAttempt, "past 25% anchor");

  // Restore: walk both marks back to the live prices in steps of 9% or less.
  console.log("\n[Restore] walking marks back to live prices");
  const solTarget = live ? live.sol : m0.mark;
  const btcTarget = live ? live.btc : m1.mark;
  let cur = await market(0);
  console.log(`  SOL mark $${cur.mark}, target $${solTarget}`);
  while (cur.mark > solTarget * 1.001) {
    const next = Math.max(solTarget, round2(cur.mark * 0.91));
    await expectMark(0, next, `SOL restore -> $${next}`);
    cur = await market(0);
  }
  let curb = await market(1);
  console.log(`  BTC mark $${curb.mark}, target $${btcTarget}`);
  while (curb.mark > btcTarget * 1.001) {
    const next = Math.max(btcTarget, round2(curb.mark * 0.91));
    await expectMark(1, next, `BTC restore -> $${next}`);
    curb = await market(1);
  }

  const f0 = await market(0);
  const f1 = await market(1);
  console.log(`\nFinal: SOL mark $${f0.mark} vAMM $${f0.vamm.toFixed(4)}, BTC mark $${f1.mark} vAMM $${f1.vamm.toFixed(4)}`);
  console.log("Wallet balance:", (await connection.getBalance(payer.publicKey)) / 1e9, "SOL");
  console.log("\nSignatures:");
  console.log("  Test 1 reject:", t1);
  console.log("  Test 2 step 1:", t2a);
  console.log("  Test 2 step 2:", t2b);
  console.log("  Test 3 step 1:", t3a);
  console.log("  Test 3 step 2:", t3b);
  console.log("  Test 3 step 3:", t3c);
  console.log("  Test 3 reject:", t3d);
  console.log("DONE");
}

main().catch((e) => { console.error("FAILED:", e); process.exit(1); });
