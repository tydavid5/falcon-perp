# Deployment

Program ID, devnet: 67fWPVUhpVhVYYA6JQrLz9RJLdFJuDTDvHdFTy2Si8fJ
Live demo: https://falcon-perp.vercel.app
Repo working copy: ~/workspace/solana-falcon-perp
Repo: https://github.com/tydavid5/falcon-perp

## Status, Dec 7 2026

- Program DEPLOYED to devnet Dec 7 2026, slot 530406204, deploy tx 3GmX9UCpWoRzK5u2z65yFE75UusHvgpjvnLJoiMyUa4TKWH9dbgi88ELm9nzGHYbTGKGmXiFGoQ6Lb1MTuuNWGxT, program data account 8z1gcdbH5cH8YB6xDdWAz2qvS7yDBAU3yktD53kbt3dA, authority EiYP9RvvFAVU2SbjQBeC9ELS7GtBQUQNnoKcsHQMAdpo.
- The deploy was blocked for hours by Solana SIMD-0500, active on devnet: only sBPF v3 programs are accepted for new deploys, v0, v1 and v2 are rejected with "Detected sbpf_version required by the executable which are not enabled". The fix was `cargo build-sbf --arch v3` (e_flags 0x3) and deploy from that buffer. The v3 buffer was GnjjSpWaBLztRETkPnHDquF25hU12CeGyowe7eeq1jss.
- All three markets initialized onchain with live marks, and the deploy wallet Falcon-512 identity is registered onchain.
- A 0.05 SOL deposit was made onchain into the SOL-PERP position for the deploy wallet, verified by the verifier script.
- Program builds clean with cargo build-sbf, .so at target/deploy/falcon_perp.so.
- Frontend builds clean and is live on Vercel at https://falcon-perp.vercel.app.
- Falcon-512 verified in Node and onchain: pubkey 897 bytes, secret 1281 bytes, signature 657 bytes, verify true, corrupted signature verify false.
- Two IDL bugs were found and fixed Dec 7 2026, both in app/src/idl.json: the instruction discriminators for the multi-word instructions were computed from camelCase names, but the program computes them from snake_case, so every multi-word instruction call failed with InstructionFallbackNotFound; and the account flags used the old isMut and isSigner keys, but Anchor 0.31 reads writable and signer, so every account was sent read-only and every init call failed with writable privilege escalated. Both are fixed in the checked-in IDL. The scripts in scripts/raw-*.mjs build transactions directly and do not use the Anchor client.

## Market PDAs

| Market | Market PDA | Vault PDA | Pyth feed ID |
|---|---|---|---|
| SOL-PERP | 4UF8uKE9pCQkXAt8YqsgrfG5L7wGbXRU4UmSYWpSc8FA | 2p8ZcJGpJH5TKE3xwyZJYKycMXYK1BHrFW29TgkF9gtL | ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d |
| BTC-PERP | Aq7yfhZzdknBBPyMWWn7AQYtdEcPFdVZg6c6DqeQQ75V | 5XB4YtXRnPBmJxksdhW93J82fgudrmx7ix3bJpt2azta | e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43 |
| ETH-PERP | J1A8izPc9wDswYyvj1EvStWPdAw3umd5HmZTgJnoq9yh | TQPMH3VUGdhzvgo7ZVeBd5nyuueWBsweoevU3JsP8dC | ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace |

## Devnet transactions

- Deploy: 3GmX9UCpWoRzK5u2z65yFE75UusHvgpjvnLJoiMyUa4TKWH9dbgi88ELm9nzGHYbTGKGmXiFGoQ6Lb1MTuuNWGxT
- SOL-PERP init: 3pGSTHbmFBNpXY3VUpKqQWyQu1j7kGcJ22JF3bpPqV3BdyZRnuiFqzXpBfDjmV6HafoP7oxNvHsvjdAjAYN6YPQz
- SOL-PERP mark ($62.72): wix4HdSBnCgoy6eTKi9g9rMpu8C9xNN3QhXnKy4m8aR1AFDi9z7PJHPsstVEvk6X2N6FCcQUXE8WsTTnpC3bQKp
- BTC-PERP init: 4AkyrB4ZaHYq44NeN5TAS96FUqCUL9c48ebGdr5NqBpMxbAyZStLypTn8K9uPPJ4yi4jxAdqa128CNYGtZi61xSm
- BTC-PERP mark ($48,403): 2G9FGAkAuJ2MoRBFjw7VUZJWNJPmyT4JTWBe7zEvNYwVi7JogoUnUTe9LwXKbgR77u3BDKD57xsqUjyJ8MpVEzUy
- ETH-PERP init: saamgwasvfi8PDRRUoz7sNkDiRmCbsx8sf7daWeCGUiNnHr5DsMDGN9vPGcmC4hVJ7XTRqLwuquuDiaRoVpKJkb
- ETH-PERP mark ($1,501.27): 2yGDwXkVb6pxHVxGkCgg297msGayXreU43rWwdhrX2xVpMTKgE2Cv6qTsahBC4ur7SkgpVzDBcKtH4YEiYzLTLKn
- Falcon-512 identity register (deploy wallet, identity PDA Ks9mcRT5DSgdG6V7fwLcoJJnTQgR5fuxgDxKmcNuzHh, pubkey hash 9df31acee2ab1219cb4e341322a8fa0f59562c67d15baeaa98d0dfc6dcb0a943): 2Lb54SXZkweEcGGcSzRWALrr9nTxaK5skFWoLgzTwvKHeVikR2Xzn6qYEHTfgijT39xeMV3xFNQPUgYoa5MpkwHi
- Deposit 0.05 SOL to SOL-PERP position (position PDA 8t15NraZwTivScxSN5qJLSqirZqFbhyBrvN87Yx5pGMU): confirmed onchain, position collateral 0.05 SOL read back by scripts/verifier.mjs 0.

## First real user trade, Dec 7 2026 11:16 WAT

5 traded with his own Phantom wallet, JCEFueTXmZXYg5TdxymdTGizdVH4s6db15xCiUq6TmZX, on the live site. Falcon-512 identity registered onchain first, tx 2FLPKoeqvVpZ... (full signature not captured). First open attempt failed with AccountNotInitialized 3012 because no margin had been deposited; fixed in the UI the same morning so Place Order auto-deposits the margin shortfall first, live bundle index-RBvk7FdK.js, commit c2c7a9dc. Retry worked. Open long, tx 5k9tsxvkyNMbZrrcu4MVnCDekKjJ1PdtTwCxASSeRUd6Pg9BS7K6NMnAHemvkjgRCjnznN8ifqQwj97XeWTiLWBd, slot 530428754, no error, fee 0.00008 SOL. Program log: OpenPosition, open long size 4785500 at 62650000 on market 0. Position account BhBba9knH1jZVJKWQTQzyJmpFcoVithfJmSNttNC2x5q read back onchain: market 0 SOL-PERP, size 4.7855 SOL long, entry $62.65, collateral 1.1311 SOL, order hash and Falcon signature hash both recorded and non-zero. Explorer: https://explorer.solana.com/tx/5k9tsxvkyNMbZrrcu4MVnCDekKjJ1PdtTwCxASSeRUd6Pg9BS7K6NMnAHemvkjgRCjnznN8ifqQwj97XeWTiLWBd?cluster=devnet. Still owed: close the position onchain and confirm the trade history row records the real signature and PnL.

## Verifier

Run `node scripts/verifier.mjs 0` from the repo root. It reads the market, position and identity accounts, checks the onchain Falcon pubkey hash matches the local keypair, verifies a fresh Falcon-512 signature, and runs the negative test with one byte flipped, which must return false.
