// End-to-end verification of the vault settlement upgrade on devnet.
// Deposit, open, close, full withdraw, plus a loss close and a liquidation.
// Uses only the deploy wallet. Sends via sendRawTransaction + HTTP polling
// because the websocket confirm path is broken in this VM.
// Run: node scripts/verify-settlement.mjs
import { readFileSync } from "node:fs";
import { Connection, PublicKey, SystemProgram } from "@solana/web3.js";
import { AnchorProvider, Program, Wallet, web3, BN } from "@coral-xyz/anchor";
import { falcon512 } from "@noble/post-quantum/falcon.js";
import { createHash } from "node:crypto";
import idl from "../app/src/idl.json" with { type: "json" };

const PROGRAM_ID = new PublicKey("67fWPVUhpVhVYYA6JQrLz9RJLdFJuDTDvHdFTy2Si8fJ");
const RPC = "https://api.devnet.solana.com";
const LAMPORTS = 1_000_000_000;
const PRICE_SCALE = 1_000_000;

function sha(data) { return createHash("sha256").update(data).digest(); }

const connection = new Connection(RPC, "confirmed");
const payer = web3.Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync("./deploy-keypair.json", "utf8"))));
const provider = new AnchorProvider(connection, new Wallet(payer), { commitment: "confirmed" });
const program = new Program(idl, provider);
const falcon = JSON.parse(readFileSync("./scripts/falcon-deploy.json", "utf8"));
const falconSk = Buffer.from(falcon.sk, "base64");
const falconPk = Buffer.from(falcon.pk, "base64");

function pda(seeds) {
  return PublicKey.findProgramAddressSync(seeds, PROGRAM_ID)[0];
}
const marketPda = (id) => pda([Buffer.from("market"), Buffer.from([id])]);
const vaultPda = (id) => pda([Buffer.from("vault"), Buffer.from([id])]);
const positionPda = (id) => pda([Buffer.from("position"), Buffer.from([id]), payer.publicKey.toBuffer()]);
const identityPda = () => pda([Buffer.from("identity"), payer.publicKey.toBuffer()]);

async function sendIx(ixPromise) {
  const ix = await ixPromise;
  const tx = new web3.Transaction().add(ix);
  tx.feePayer = payer.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
  tx.sign(payer);
  const sig = await connection.sendRawTransaction(tx.serialize());
  for (let i = 0; i < 45; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const st = await connection.getSignatureStatus(sig, { searchTransactionHistory: true });
    if (st && st.value && st.value.err) throw new Error("tx failed: " + JSON.stringify(st.value.err) + " sig " + sig);
    if (st && st.value && st.value.confirmationStatus) return sig;
  }
  throw new Error("not confirmed after 90s: " + sig);
}

function intent(action, marketId) {
  const payload = `falcon-perp|verify|market:${marketId}|${action}|nonce:${Date.now()}`;
  const sig = falcon512.sign(new TextEncoder().encode(payload), falconSk);
  return { orderHash: [...sha(new TextEncoder().encode(payload))], sigHash: [...sha(sig)] };
}

async function market(id) {
  const m = await program.account.market.fetch(marketPda(id));
  const vammBn = m.quoteReserve.muln(PRICE_SCALE).div(m.baseReserve).muln(m.pegMultiplier.toNumber()).divn(PRICE_SCALE);
  const vamm = vammBn.toNumber() / 1e6;
  return { mark: m.markPrice.toNumber() / 1e6, vamm, base: m.baseReserve.toString(), quote: m.quoteReserve.toString() };
}
async function position(id) {
  const p = await program.account.position.fetch(positionPda(id)).catch(() => null);
  if (!p) return null;
  const bal = await connection.getBalance(positionPda(id));
  return { collateral: p.collateral.toNumber() / 1e9, size: p.size.toNumber() / 1e6, entry: p.entryPrice.toNumber() / 1e6, lamports: bal / 1e9 };
}
async function vaultBal(id) { return (await connection.getBalance(vaultPda(id))) / 1e9; }
async function walletBal() { return (await connection.getBalance(payer.publicKey)) / 1e9; }
async function txFee(sig) {
  const tx = await connection.getTransaction(sig, { commitment: "confirmed" });
  return tx && tx.meta ? tx.meta.fee / 1e9 : 0;
}

async function updateMark(id, priceUsd) {
  const m = await market(id);
  const lo = m.vamm * 0.9, hi = m.vamm * 1.1;
  if (priceUsd < lo || priceUsd > hi) throw new Error(`mark $${priceUsd} outside 10% bound of vAMM $${m.vamm.toFixed(2)} ($${lo.toFixed(2)}-$${hi.toFixed(2)})`);
  const sig = await sendIx(program.methods.updateMark(id, new BN(Math.round(priceUsd * 1e6))).accounts({ market: marketPda(id), updater: payer.publicKey }).instruction());
  console.log(`  updateMark market ${id} -> $${priceUsd} (vAMM $${m.vamm.toFixed(2)}) sig ${sig}`);
  return sig;
}

async function deposit(id, sol) {
  const sig = await sendIx(program.methods.deposit(id, new BN(Math.round(sol * LAMPORTS))).accounts({ position: positionPda(id), owner: payer.publicKey, systemProgram: SystemProgram.programId }).instruction());
  console.log(`  deposit ${sol} SOL market ${id} sig ${sig}`);
  return sig;
}
async function open(id, isLong, sizeSol, lev) {
  const it = intent(isLong ? "open-long" : "open-short", id);
  const sig = await sendIx(program.methods.openPosition(id, isLong, new BN(Math.round(sizeSol * 1e6)), lev, it.orderHash, it.sigHash).accounts({
    market: marketPda(id), solMarket: marketPda(0), position: positionPda(id),
    identity: identityPda(), owner: payer.publicKey,
  }).instruction());
  console.log(`  open ${isLong ? "long" : "short"} ${sizeSol} SOL market ${id} ${lev}x sig ${sig}`);
  return sig;
}
async function close(id) {
  const it = intent("close", id);
  const sig = await sendIx(program.methods.closePosition(id, it.orderHash, it.sigHash).accounts({
    market: marketPda(id), solMarket: marketPda(0), position: positionPda(id),
    identity: identityPda(), owner: payer.publicKey,
    vault: vaultPda(id), systemProgram: SystemProgram.programId,
  }).instruction());
  console.log(`  close market ${id} sig ${sig}`);
  return sig;
}
async function withdraw(id, sol) {
  const it = intent("withdraw", id);
  const sig = await sendIx(program.methods.withdraw(id, new BN(Math.round(sol * LAMPORTS)), it.orderHash, it.sigHash).accounts({
    position: positionPda(id), owner: payer.publicKey, systemProgram: SystemProgram.programId,
  }).instruction());
  console.log(`  withdraw ${sol.toFixed(9)} SOL market ${id} sig ${sig}`);
  return sig;
}
async function liquidate(id) {
  const sig = await sendIx(program.methods.liquidate(id).accounts({
    market: marketPda(id), solMarket: marketPda(0), position: positionPda(id),
    vault: vaultPda(id), liquidator: payer.publicKey, systemProgram: SystemProgram.programId,
  }).instruction());
  console.log(`  liquidate market ${id} sig ${sig}`);
  return sig;
}

async function liveSolPrice() {
  try {
    const r = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd");
    const j = await r.json();
    return j.solana.usd;
  } catch { return null; }
}

async function main() {
  console.log("Deploy wallet:", payer.publicKey.toBase58());
  console.log("Wallet balance:", await walletBal(), "SOL");
  const m0 = await market(0);
  console.log("Market 0 mark $", m0.mark, "vAMM $", m0.vamm.toFixed(2));
  console.log("Position 0 before:", JSON.stringify(await position(0)));
  console.log("Vault 0 before:", await vaultBal(0), "SOL");

  // C3 negative test: a mark 20 percent away must be rejected.
  console.log("\n[C3] mark 20% above vAMM must fail with MarkOutOfRange");
  try {
    await sendIx(program.methods.updateMark(0, new BN(Math.round(m0.vamm * 1.2 * 1e6))).accounts({ market: marketPda(0), updater: payer.publicKey }).instruction());
    console.log("  FAIL: extreme mark was accepted");
    process.exit(1);
  } catch (e) {
    const msg = String(e.message || e);
    console.log("  rejected as expected:", /MarkOutOfRange|6013/.test(msg) ? "MarkOutOfRange (6013)" : msg.slice(0, 200));
    if (!/MarkOutOfRange|6013/.test(msg)) process.exit(1);
  }

  const live = await liveSolPrice();
  const base = live || m0.mark;
  console.log("\nBase price for marks:", live ? `$${live} (CoinGecko)` : `$${base} (onchain mark, CoinGecko unreachable)`);

  // Cycle A: long, profit close, full withdraw.
  console.log("\n[Cycle A] long, profit close, full withdraw (SOL-PERP)");
  await updateMark(0, base);
  await deposit(0, 0.5);
  console.log("  position after deposit:", JSON.stringify(await position(0)));
  await open(0, true, 1.0, 2);
  console.log("  position after open:", JSON.stringify(await position(0)));
  await updateMark(0, +(base * 1.03).toFixed(2));
  const vBefore = await vaultBal(0);
  const wBefore = await walletBal();
  await close(0);
  const pA = await position(0);
  const vAfter = await vaultBal(0);
  console.log("  position after close:", JSON.stringify(pA));
  console.log(`  vault before ${vBefore} after ${vAfter} (delta ${(vAfter - vBefore).toFixed(9)} SOL)`);
  console.log(`  field vs balance check: field ${pA.collateral} vs lamports-rent ${(pA.lamports - 0.0008652).toFixed(9)}`);
  const wTx = await withdraw(0, pA.collateral);
  const wAfter = await walletBal();
  const fee = await txFee(wTx);
  console.log(`  wallet before ${wBefore} after ${wAfter}, delta ${(wAfter - wBefore).toFixed(9)} (withdrawn ${pA.collateral} minus fee ${fee})`);
  console.log("  position after withdraw:", JSON.stringify(await position(0)));

  // Cycle B: short, loss close, full withdraw.
  console.log("\n[Cycle B] short, loss close, full withdraw (SOL-PERP)");
  await updateMark(0, base);
  await deposit(0, 0.3);
  await open(0, false, 0.5, 2);
  console.log("  position after open:", JSON.stringify(await position(0)));
  await updateMark(0, +(base * 1.03).toFixed(2));
  const vB0 = await vaultBal(0);
  await close(0);
  const pB = await position(0);
  const vB1 = await vaultBal(0);
  console.log("  position after close:", JSON.stringify(pB));
  console.log(`  vault before ${vB0} after ${vB1} (delta ${(vB1 - vB0).toFixed(9)} SOL, loss paid into vault)`);
  const wB0 = await walletBal();
  const wTxB = await withdraw(0, pB.collateral);
  const wB1 = await walletBal();
  const feeB = await txFee(wTxB);
  console.log(`  wallet before ${wB0} after ${wB1}, delta ${(wB1 - wB0).toFixed(9)} (withdrawn ${pB.collateral} minus fee ${feeB})`);
  console.log("  position after withdraw:", JSON.stringify(await position(0)));

  // Cycle C: 10x long, mark down 8 percent, liquidate.
  console.log("\n[Cycle C] 10x long, mark -8%, liquidate (SOL-PERP)");
  await updateMark(0, base);
  await deposit(0, 0.03);
  await open(0, true, 0.25, 10);
  console.log("  position after open:", JSON.stringify(await position(0)));
  await updateMark(0, +(base * 0.92).toFixed(2));
  const vC0 = await vaultBal(0);
  await liquidate(0);
  const pC = await position(0);
  const vC1 = await vaultBal(0);
  console.log("  position after liquidate:", JSON.stringify(pC));
  console.log(`  vault before ${vC0} after ${vC1} (delta ${(vC1 - vC0).toFixed(9)} SOL, liquidated collateral to vault)`);

  // Restore the mark to the live price.
  await updateMark(0, base);
  console.log("\nMark restored to base price. Wallet balance:", await walletBal(), "SOL");
  console.log("Vault balances:", await vaultBal(0), await vaultBal(1), await vaultBal(2));
  console.log("DONE");
}

main().catch((e) => { console.error("FAILED:", e); process.exit(1); });
