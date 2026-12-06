import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { Connection, Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { AnchorProvider, BN, Program, Wallet } from "@coral-xyz/anchor";
import { falcon512 } from "@noble/post-quantum/falcon.js";
import { createHash } from "node:crypto";
import idl from "../app/src/idl.json" with { type: "json" };

const PROGRAM_ID = new PublicKey("67fWPVUhpVhVYYA6JQrLz9RJLdFJuDTDvHdFTy2Si8fJ");
const RPC = "https://api.devnet.solana.com";
const MARKETS = [
  { id: 0, symbol: "SOL-PERP", feedId: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", cg: "solana" },
  { id: 1, symbol: "BTC-PERP", feedId: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43", cg: "bitcoin" },
  { id: 2, symbol: "ETH-PERP", feedId: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace", cg: "ethereum" },
];

function pda(seeds) {
  return PublicKey.findProgramAddressSync(seeds, PROGRAM_ID)[0];
}
function hexBytes(hex) { return [...Buffer.from(hex, "hex")]; }

async function main() {
  const connection = new Connection(RPC, "confirmed");
  const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync("./deploy-keypair.json", "utf8"))));
  console.log("Payer", payer.publicKey.toBase58(), "balance", await connection.getBalance(payer.publicKey) / 1e9, "SOL");
  const provider = new AnchorProvider(connection, new Wallet(payer), { commitment: "confirmed" });
  const program = new Program(idl, provider);

  const cg = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=solana,bitcoin,ethereum&vs_currencies=usd").then((r) => r.json());
  const prices = { 0: cg.solana.usd, 1: cg.bitcoin.usd, 2: cg.ethereum.usd };
  console.log("Live prices", prices);

  for (const m of MARKETS) {
    const marketPda = pda([Buffer.from("market"), Buffer.from([m.id])]);
    const vaultPda = pda([Buffer.from("vault"), Buffer.from([m.id])]);
    console.log(m.symbol, "market PDA", marketPda.toBase58(), "vault PDA", vaultPda.toBase58(), "feed", "0x" + m.feedId);
    const existing = await connection.getAccountInfo(marketPda);
    if (!existing) {
      const sig = await program.methods.initializeMarket(m.id, m.symbol, hexBytes(m.feedId), new BN(Math.round(prices[m.id] * 1e6)))
        .accounts({ market: marketPda, vault: vaultPda, payer: payer.publicKey, systemProgram: SystemProgram.programId })
        .rpc();
      console.log("  initialized, tx", sig);
    } else {
      console.log("  already initialized");
    }
    const sig2 = await program.methods.updateMark(m.id, new BN(Math.round(prices[m.id] * 1e6)))
      .accounts({ market: marketPda, updater: payer.publicKey })
      .rpc();
    console.log("  mark updated, tx", sig2);
  }

  let falcon;
  if (existsSync("./scripts/falcon-deploy.json")) {
    falcon = JSON.parse(readFileSync("./scripts/falcon-deploy.json", "utf8"));
  } else {
    const keys = falcon512.keygen();
    falcon = { pk: Buffer.from(keys.publicKey).toString("base64"), sk: Buffer.from(keys.secretKey).toString("base64") };
    writeFileSync("./scripts/falcon-deploy.json", JSON.stringify(falcon, null, 2));
  }
  const falconPk = Buffer.from(falcon.pk, "base64");
  const hash = createHash("sha256").update(falconPk).digest("hex");
  console.log("Falcon-512 pubkey hash", hash);
  const identityPda = pda([Buffer.from("identity"), payer.publicKey.toBuffer()]);
  console.log("Identity PDA", identityPda.toBase58());
  try {
    const sig = await program.methods.registerFalcon([...falconPk])
      .accounts({ identity: identityPda, owner: payer.publicKey, systemProgram: SystemProgram.programId })
      .rpc();
    console.log("Falcon identity registered, tx", sig);
  } catch (e) {
    console.log("Register Falcon result:", String(e).slice(0, 300));
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
