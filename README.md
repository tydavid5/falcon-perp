# FalconPerp

Solana perp traders hold margin in Ed25519 accounts, so one quantum break of that curve would let an attacker drain every open position at once.

FalconPerp is a quantum safe perp DEX on Solana devnet. One generic Anchor program, three markets, SOL-PERP, BTC-PERP, and ETH-PERP, each market its own PDA with its own vAMM reserves, peg multiplier, Pyth feed ID, funding state, and vault. One Falcon-512 identity per trader, registered once, used for orders in any market. Isolated margin per market, up to 10x leverage, maintenance margin 5 percent, permissionless liquidation, funding capped at 100 bps per hour.

## Why now

Solana Foundation announced Dec 3 2026 that post-quantum asset security lands on mainnet Mar 31 2027, with pre-registered recovery keys in Falcon-512, ML-DSA-44, and SLH-DSA-128s, and transaction v1 raising the limit to 4,096 bytes. Falcon-512 fits, 897 byte pubkey and 666 byte signature. Blueshift published a Falcon implementation for onchain programs May 2 2026, and added ML-DSA to Vector Sep 13 2026. Source: solana.com post-quantum page, see links below.

FalconPerp builds the recovery key idea into trading today: your Falcon-512 key is the recovery key, and the program records the Falcon signature hash for every close and withdrawal, with verification done offchain (see Honest limits).

## How it works

1. Connect a devnet wallet, Phantom or Solflare.
2. Create a Falcon-512 identity in the browser, with @noble/post-quantum. The secret key stays in your browser local storage for this demo, the 897 byte pubkey is registered onchain in an identity PDA, and only its SHA-256 hash plus the pubkey are stored onchain.
3. Deposit SOL collateral into a position PDA for a market. Collateral lives in the position PDA, isolated per market.
4. Open long or short. The order intent is a canonical string, market, side, size, leverage, nonce. It is signed twice: Ed25519 for the Solana transaction, and Falcon-512 for the order intent. The program records the order payload hash and the Falcon signature hash onchain in the position account.
5. The vAMM is constant product, x times y equals k, with a mark price posted onchain by update_mark. Funding is the capped difference between mark price and vAMM price.
6. Close or withdraw with a Falcon signed intent. The program rejects any close or withdraw with a zero order hash or zero Falcon signature hash, and Falcon verification itself is offchain in this build.
7. Run the quantum drill in the UI. It attempts a withdraw with Ed25519 only and no Falcon signature, and shows the onchain rejection.

## Honest limits, read this before judging

- Falcon verification in this build is hybrid, not onchain. The program records the order hash and the Falcon signature hash onchain, and the browser plus the public verifier script at scripts/verifier.mjs independently verify the Falcon-512 signature against the registered pubkey. The program does not verify a Falcon signature inside the BPF program. The README, the UI, and the verifier all say this plainly. Do not read this project as claiming onchain Falcon verification.
- The Falcon implementation used here is @noble/post-quantum Falcon Round 3, not the final FN-DSA standard. Sizes match the task brief, 897 byte pubkey, about 666 byte signature.
- Mark price: Pyth Hermes now requires an API key since Aug 26 2026, so the frontend reads live prices from CoinGecko and posts the price onchain with update_mark. The Pyth feed IDs below are recorded onchain in each market PDA, and the price source is labelled in the UI. The program does not verify a Pyth pull oracle account in v1.
- Settlement: closes settle through the market vault. Each vault holds a 1 SOL seed, and a profit bigger than the vault's spendable balance fails the close with VaultInsufficientFunds instead of creating a phantom profit. The collateral field always equals what can actually be withdrawn, the position balance minus rent.
- Liquidation: equity based, collateral plus unrealized PnL over notional, fires below 5 percent maintenance margin. A wiped-out position can always close at zero. Liquidation is program-level in v1 and un-incentivized: anyone can call it, the liquidator pays the fee and receives nothing, and the seized collateral goes to the market vault. A Liquidate button appears in the UI when a position is below maintenance.
- Mark bound: update_mark accepts a new mark only if it is within 10 percent of the last mark price per update and within 25 percent of the current vAMM price, so a single bad price cannot grief-liquidate a position. The frontend walks the mark to the live price in steps of at most 9 percent before every open and close. If the live price is beyond 25 percent of the vAMM price and the mark cannot be posted, the trade still goes ahead at the last posted mark with a plain notice naming both prices, so a user is never stranded in a position because the price moved. The trade itself moves the vAMM toward the live price, which is how the system recovers. Mainnet needs a verified oracle instead of this bound.
- Funding: the rate shown is indicative and not charged in this build. No instruction ever charges funding.
- Entry vs exit: entries fill at the vAMM execution price, closes settle at the onchain mark price. The two can differ by the price impact paid on open.
- Key rotation: re-registering replaces the stored Falcon-512 pubkey. That is how you rotate keys; the offchain verifier checks new intents against the currently registered pubkey.
- Devnet only, demo only, no mainnet, no real money. Collateral is devnet SOL.

## Markets

| Market | ID | Pyth feed ID |
|---|---|---|
| SOL-PERP | 0 | ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d |
| BTC-PERP | 1 | e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43 |
| ETH-PERP | 2 | ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace |

Program ID, devnet: 67fWPVUhpVhVYYA6JQrLz9RJLdFJuDTDvHdFTy2Si8fJ

Deployed to devnet Dec 7 2026, slot 530406204, deploy tx 3GmX9UCpWoRzK5u2z65yFE75UusHvgpjvnLJoiMyUa4TKWH9dbgi88ELm9nzGHYbTGKGmXiFGoQ6Lb1MTuuNWGxT. All three markets are initialized onchain with live marks, the deploy wallet Falcon-512 identity is registered onchain, and a 0.05 SOL deposit was made onchain into the SOL-PERP position. Market PDAs, vault PDAs, and all devnet transaction signatures are in DEPLOYMENT.md. Upgraded the same day, slot 530512540, deploy tx 41XQmGiip3cV7GVnY7jNkZrMY2evRh5y1GxyqojAbeapnUs4rhYMYupM5CoUf7vfDabBu7LxAA9VQQAQPAjFScpr, with vault settlement, equity-based liquidation, and the mark bound. See DEPLOYMENT.md for the verification cycles. The mark bound was redesigned the same day, slot 530521073, deploy tx niy5GMpLV6Pgq4ynzX4zD2ReGtMqcZjSLB6Q3cdAxnS3AvL5emVhJgxwgNhP1k591H7RSXxV4Ry2V4xTcQrhwJb: a new mark must be within 10 percent of the last mark per update and within 25 percent of the vAMM price, with the frontend walking the mark in steps and falling back to the last posted mark rather than blocking the trade.

## Run it

Program:
```bash
anchor build
anchor deploy --provider.cluster devnet
node scripts/init-markets.mjs
```

Frontend:
```bash
cd app
npm install
npm run dev
```

Verifier, checks the onchain Falcon pubkey hash, verifies a fresh Falcon signature, and runs the negative test:
```bash
node scripts/verifier.mjs 0
```

## Design choices

- One generic program, not three programs. Each market is a PDA, so adding a fourth market is one initialize_market call, no redeploy.
- Isolated margin, so a bad trade in BTC-PERP cannot drain SOL-PERP collateral.
- Framer Motion for animations, picked because the market switcher, price ticks, and panel transitions need spring based motion with layout animations, and it composes with React state without a separate animation runtime. No heavy animation blocks trading, ticks are opacity and color only, and the layout is responsive down to a narrow mobile viewport with Positions, Open Orders, Trade History, Quantum Safety, and Transactions tabs.
- Optimistic UI: deposit and trade buttons show a pending state immediately, then confirmed with an explorer link when the devnet transaction lands. Skeleton loading is used instead of blank screens while market and position accounts load.

## Links

- Solana post-quantum: https://solana.com (post-quantum asset security announcement, Dec 3 2026)
- Pyth price feed IDs: https://pyth.network/developers/price-feed-ids
- Solana hackathon: https://hackathons.solana.com/hackathons/perps-and-prediction-markets
- Live demo: https://falcon-perp.vercel.app
