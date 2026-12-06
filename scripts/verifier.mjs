import { readFileSync } from "node:fs";
import { Connection, PublicKey } from "@solana/web3.js";
import { AnchorProvider, Program, Wallet, web3 } from "@coral-xyz/anchor";
import { falcon512 } from "@noble/post-quantum/falcon.js";
import { createHash } from "node:crypto";
import idl from "../app/src/idl.json" with { type: "json" };

const PROGRAM_ID = new PublicKey("67fWPVUhpVhVYYA6JQrLz9RJLdFJuDTDvHdFTy2Si8fJ");
const RPC = "https://api.devnet.solana.com";

function sha(data) { return createHash("sha256").update(data).digest(); }

async function main() {
  const [,, marketIdArg, ownerArg] = process.argv;
  const marketId = parseInt(marketIdArg || "0", 10);
  const connection = new Connection(RPC, "confirmed");
  const payer = web3.Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync("./deploy-keypair.json", "utf8"))));
  const owner = ownerArg ? new PublicKey(ownerArg) : payer.publicKey;
  const provider = new AnchorProvider(connection, new Wallet(payer), { commitment: "confirmed" });
  const program = new Program(idl, provider);
  const [marketPda] = PublicKey.findProgramAddressSync([Buffer.from("market"), Buffer.from([marketId])], PROGRAM_ID);
  const [positionPda] = PublicKey.findProgramAddressSync([Buffer.from("position"), Buffer.from([marketId]), owner.toBuffer()], PROGRAM_ID);
  const [identityPda] = PublicKey.findProgramAddressSync([Buffer.from("identity"), owner.toBuffer()], PROGRAM_ID);
  const market = await program.account.market.fetch(marketPda);
  const position = await program.account.position.fetch(positionPda).catch(() => null);
  const identity = await program.account.identity.fetch(identityPda).catch(() => null);
  console.log("Market", marketId, "mark price", market.markPrice.toNumber() / 1e6, "funding bps", market.fundingRateBps.toNumber());
  console.log("Position", position ? `collateral ${position.collateral.toNumber() / 1e9} SOL, size ${position.size.toNumber() / 1e6}, entry ${position.entryPrice.toNumber() / 1e6}` : "none");
  if (!identity) { console.log("No Falcon identity onchain for", owner.toBase58()); return; }
  const onchainHash = Buffer.from(identity.falconPubkeyHash).toString("hex");
  console.log("Onchain Falcon pubkey hash", onchainHash);
  console.log("Onchain Falcon pubkey length", identity.falconPubkey.length, "bytes");

  const payload = `falcon-perp|verify|market:${marketId}|owner:${owner.toBase58()}|nonce:${Date.now()}`;
  const falcon = JSON.parse(readFileSync("./scripts/falcon-deploy.json", "utf8"));
  const secretKey = Buffer.from(falcon.sk, "base64");
  const publicKey = Buffer.from(falcon.pk, "base64");
  const computedHash = sha(publicKey).toString("hex");
  console.log("Local Falcon pubkey hash matches onchain:", computedHash === onchainHash);
  const sig = falcon512.sign(new TextEncoder().encode(payload), secretKey);
  const valid = falcon512.verify(sig, new TextEncoder().encode(payload), publicKey);
  console.log("Fresh Falcon-512 signature verifies:", valid);
  console.log("Order hash", sha(new TextEncoder().encode(payload)).toString("hex"));
  console.log("Falcon sig hash", sha(sig).toString("hex"));
  const bad = Uint8Array.from(sig);
  bad[0] ^= 0xff;
  const badValid = falcon512.verify(bad, new TextEncoder().encode(payload), publicKey);
  console.log("Negative test, corrupted signature verifies:", badValid, "(must be false)");
  if (position) {
    const orderMatch = Buffer.from(position.lastOrderHash).toString("hex");
    const sigMatch = Buffer.from(position.lastFalconSigHash).toString("hex");
    console.log("Last onchain order hash", orderMatch);
    console.log("Last onchain Falcon sig hash", sigMatch);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
