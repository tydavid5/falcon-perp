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
const tx = await program.methods.deposit(0, new BN(50_000_000))
  .accounts({ position: positionPda, owner: payer.publicKey, systemProgram: SystemProgram.programId })
  .transaction();
const ix = tx.instructions[0];
console.log("program", ix.programId.toBase58());
console.log("keys", ix.keys.map(k => ({ pubkey: k.pubkey.toBase58(), signer: k.isSigner, writable: k.isWritable })));
console.log("data", Buffer.from(ix.data).toString("hex"));
