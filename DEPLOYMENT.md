# Deployment

Program ID, devnet: 67fWPVUhpVhVYYA6JQrLz9RJLdFJuDTDvHdFTy2Si8fJ
Live demo: https://falcon-perp.vercel.app
Repo working copy: ~/workspace/solana-falcon-perp

## Status

- Program builds clean with cargo build-sbf, .so at target/deploy/falcon_perp.so, 282K.
- Frontend builds clean and is live on Vercel at https://falcon-perp.vercel.app, verified HTTP 200.
- Falcon-512 verified in Node: pubkey 897 bytes, secret 1281 bytes, signature 657 bytes, verify true, corrupted signature verify false.
- Bankrun test: see scripts section, run node app/bankrun-test.mjs from the repo root.
- Devnet deploy: BLOCKED, no devnet SOL. The devnet RPC faucet is closed, requestAirdrop returns 410, use https://faucet.solana.com, and solana airdrop is rate limited on this shared IP. The deploy wallet is EiYP9RvvFAVU2SbjQBeC9ELS7GtBQUQNnoKcsHQMAdpo, balance 0 SOL. Once 2 SOL is in that wallet, run: solana program deploy --url devnet target/deploy/falcon_perp.so --program-id program-keypair.json, then node scripts/init-markets.mjs, then node scripts/verifier.mjs 0.

## Market PDAs

Computed from seeds ["market", market_id] under the program ID above. Fill in after init-markets runs on devnet.

| Market | Market PDA | Vault PDA | Pyth feed ID |
|---|---|---|---|
| SOL-PERP | 4UF8uKE9pCQkXAt8YqsgrfG5L7wGbXRU4UmSYWpSc8FA | 2p8ZcJGpJH5TKE3xwyZJYKycMXYK1BHrFW29TgkF9gtL | ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d |
| BTC-PERP | Aq7yfhZzdknBBPyMWWn7AQYtdEcPFdVZg6c6DqeQQ75V | 5XB4YtXRnPBmJxksdhW93J82fgudrmx7ix3bJpt2azta | e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43 |
| ETH-PERP | J1A8izPc9wDswYyvj1EvStWPdAw3umd5HmZTgJnoq9yh | TQPMH3VUGdhzvgo7ZVeBd5nyuueWBsweoevU3JsP8dC | ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace |

## Devnet transactions

To fill after deploy and init-markets run.
