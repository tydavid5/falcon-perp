import { readFileSync } from "node:fs";
import { Connection, Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { AnchorProvider, BN, Program, Wallet } from "@coral-xyz/anchor";
import idl from "../app/src/idl.json" with { type: "json" };
const PROGRAM_ID = new PublicKey("67fWPVUhpVhVYYA6JQrLz9RJLdFJuDTDvHdFTy2Si8fJ");
const connection = new Connection("https://api.devnet.solana.com", "confirmed");
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync("./deploy-keypair.json", "utf8"))));
const provider = new AnchorProvider(connection, new Wallet(payer), { commitment: "confirmed" });
const program = new Program(idl, provider);
const [positionPda] = PublicKey.findProgramAddressSync([Buffer.from("position"), Buffer.from([0]), payer.publicKey.toBuffer()], PROGRAM_ID);
try {
  const sig = await program.methods.deposit(0, new BN(50_000_000))
    .accounts({ position: positionPda, owner: payer.publicKey, systemProgram: SystemProgram.programId })
    .rpc();
  console.log("DEPOSIT OK tx", sig);
} catch (e) {
  console.log("DEPOSIT FAILED:", String(e).slice(0, 500));
}
