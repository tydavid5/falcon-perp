# Mainnet Ready?

FalconPerp runs on Solana devnet today. It is not a mainnet product, and this note states plainly what would have to change before real funds could touch it. Nothing here is claimed as done.

## What is live today

- Anchor program deployed to devnet, program ID 67fWPVUhpVhVYYA6JQrLz9RJLdFJuDTDvHdFTy2Si8fJ.
- Three markets initialized onchain, SOL-PERP, BTC-PERP, ETH-PERP, with live marks posted by update_mark.
- Falcon-512 identity registration onchain, order intents signed twice, Ed25519 for the transaction and Falcon-512 for the intent, with the order hash and Falcon signature hash recorded onchain.
- Demo Trading mode in the UI, clearly labelled, for trying the flow without a deployed program.

## What blocks real money from being traded

1. **No mainnet deployment.** The program, markets, and identities exist only on devnet. A mainnet deploy needs real SOL for the program account, buffer, and rent, plus fresh market initialization.
2. **No audit.** The program is unaudited. Margin, liquidation, funding, and the Falcon identity logic must be audited by an independent firm before real collateral is accepted. A bug in any of these could drain user funds.
3. **Mark price is not oracle verified.** The frontend reads prices from CoinGecko and posts them onchain with update_mark. The Pyth feed IDs are recorded onchain, but the program does not verify a Pyth pull oracle account. Mainnet needs verified Pyth pull prices, with a staleness check and a fallback.
4. **No real liquidity.** The vAMM is constant product with virtual reserves. There is no real counterparty, no liquidity provider, and no insurance fund. Real trading needs funded liquidity, an insurance fund, and position limits.
5. **Falcon verification is offchain.** The program records the order hash and the Falcon signature hash onchain, and the browser plus the public verifier script verify the signature. The program does not verify a Falcon signature inside the BPF program. Mainnet needs either onchain Falcon verification or a clearly stated hybrid model with the verification step run by an independent verifier service.
6. **No legal review.** A perp DEX handling real funds is regulated in most jurisdictions. Licensing, terms of use, and geoblocking must be reviewed by counsel before launch.

## Suggested order

Audit first, then oracle verification and liquidity design, then a guarded mainnet beta with capped collateral and an insurance fund, then a full launch after the beta proves out. The devnet build is the proof of the flow, not the proof of safety.
