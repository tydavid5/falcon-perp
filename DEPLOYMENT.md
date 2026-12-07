# Deployment

Program ID, devnet: 67fWPVUhpVhVYYA6JQrLz9RJLdFJuDTDvHdFTy2Si8fJ
Live demo: https://falcon-perp.vercel.app
Repo working copy: ~/workspace/solana-falcon-perp
Repo: https://github.com/tydavid5/falcon-perp

## Vault settlement upgrade, Dec 7 2026 (C1, C2, C3)

Three deploys landed today, same program ID. The first two carried a transfer
path that the verification cycle caught before any user hit it, and the third
is the verified one. No user funds were touched; only the deploy wallet traded.

### What was wrong

- C1, phantom profit: close_position wrote PnL into the collateral field but
  moved no lamports, so a profit was not backed and a full withdraw failed.
- C2, liquidation could never fire: the check used collateral alone, so for a
  SOL-denominated market the mark cancelled out of the ratio and it never
  moved with price. A position whose loss exceeded its collateral could
  neither close nor liquidate.
- C3, permissionless mark: update_mark accepted any price from any signer,
  and close settles at the mark while liquidation reads it, so an extreme
  mark could grief-liquidate positions.
- Found by the verification cycle, not the audit: the System Program
  transfer refuses a source that carries data, and the vault and position
  accounts both carry data. The first settlement build used a System Program
  CPI and every close failed onchain with "Transfer: from must not carry
  data". The same latent bug was in liquidate and withdraw, which also moved
  lamports out of the position account through the System Program. All three
  now move lamports directly, which the program can do because it owns both
  accounts. Deposit still uses the System Program CPI because its source is
  the user wallet, which carries no data.

### The fix, in the final program

- close_position settles PnL through the market vault by direct lamport
  moves, then reconciles the collateral field to the position account's
  actual lamport balance minus the rent-exempt minimum, so the field always
  equals what can actually be withdrawn. A loss bigger than the balance
  transfers only up to balance minus rent and the field floors at 0, so a
  wiped-out position can always close. The vault pays a profit only if it
  holds the profit plus its rent minimum, otherwise the close fails with
  VaultInsufficientFunds (6012) instead of creating a phantom profit.
- liquidate uses equity, collateral plus unrealized PnL at the mark, signed
  by side, over notional, and fires below 500 bps maintenance. It moves
  every spendable lamport in the position to the vault.
- update_mark stays permissionless but rejects a mark outside the allowed
  range, error MarkOutOfRange (6013). The bound was redesigned the same day
  because the 10 percent rule alone deadlocked the DEX, see the Mark bound
  redesign section below: a new mark must be within 10 percent of the last
  mark per update and within 25 percent of the vAMM price. The frontend
  posts the live price from the user wallet before every open and close,
  walking the mark in steps, and falls back to the last posted mark rather
  than blocking the trade.
- ClosePosition gained vault and systemProgram accounts. The frontend close
  call passes both, live bundle index-BMeWRfgP.js, verified live to contain
  the vault account and both new error names. No other UI, copy, or logic
  changed in this upgrade.

### Deploys, same program ID 67fWPVUhpVhVYYA6JQrLz9RJLdFJuDTDvHdFTy2Si8fJ

- Deploy 1, slot 530508451, tx 2TKZVHH9JhBb7ordPkJHjYfbAFKpzqhm7i2cmSq82GTjYfRzUBMgMpjBAmq6ipC7bxgchm3cqVphnczr8WhYU29g, data 302,920 bytes: vault settlement only, via System Program CPI. Superseded, close failed onchain.
- Deploy 2, slot 530510300, tx 5E8KSJdw5MAuEuX7Fvehje9aJNbxwckyT4cgqKFj4ZPGX6yznTCwdceiLGzd5xr5fd8Dcvup1Q3LFHBC8hb4vkfe, data 304,792 bytes: settlement plus reconciliation plus C2 plus C3, still via System Program CPI. Superseded, close failed the same way.
- Deploy 3, FINAL, slot 530512540, tx 41XQmGiip3cV7GVnY7jNkZrMY2evRh5y1GxyqojAbeapnUs4rhYMYupM5CoUf7vfDabBu7LxAA9VQQAQPAjFScpr, data 303,224 bytes: direct lamport moves in close, liquidate, and withdraw. Verified onchain below. 10 Rust unit tests pass, including new tests for the equity ratio and the 10 percent mark bound.

### Vault seeds, 1 SOL each from the deploy wallet

- SOL vault 2p8ZcJGpJH5TKE3xwyZJYKycMXYK1BHrFW29TgkF9gtL: tx 4A6XQLkn31vvn18JmrGa6eDtdh16veSBZDY6zBcXkCqzsXyzooDKrjFEDuvxcYApnUgadrEpMwbCB6aPTxp2k34f
- BTC vault 5XB4YtXRnPBmJxksdhW93J82fgudrmx7ix3bJpt2azta: tx agSFSdqqHanyB3h6fX5TnVM6npvtYmwEBtRhDinPp65VVx6h9kZXGZuyWUxbh2RuPmRjazoXCx8J7N3s7DPCmb8
- ETH vault TQPMH3VUGdhzvgo7ZVeBd5nyuueWBsweoevU3JsP8dC: tx 37WTbM91kbb4GuxPrigXSFBeER3M8QYqhTBNxG2eZSUHm1g5Z4yd76hi5zoJkxCYEjWXuNzx6XfMc4JHayLfwDAb
- Each vault held 1.0003502 SOL after seeding (1 SOL plus 0.0003502 rent). Deploy wallet was 5.74128485 SOL before seeding, 2.71093545 SOL after.

### Verification cycle, deploy wallet only, Dec 7 2026

Full script at scripts/verify-settlement.mjs. All amounts exact to the lamport.

- C3 negative test: a mark 20 percent above the vAMM price was rejected with MarkOutOfRange (6013).
- Cleanup close of the position left open by the interrupted first run: long 1 SOL, entry $62.619063, collateral 0.55 SOL. Close tx 3N5WaBg22vSPwUPGcFc9bL6d3cnTZhSHDG7GDdxTigUn5jiVx1RfNaLjqFLfFvUwSRedtkHaMigTfL9GME62QtDZ. After: collateral field 0.565423537, balance 0.566288737, field equals balance minus 0.0008652 rent exactly. Vault paid 0.015423537 SOL profit.
- Cycle A, long profit close, full withdraw: deposit 0.5 SOL tx 5VWT4e8hXxx773DsMgjQWCRumgfjoNqAVdv1sTrT3HGYV2SoucYD41vTnEByx29e1iUQZCj3wAU3BByCWaJT4y8a. Open long 1 SOL 2x tx akDi1qYcpcVpeMS8VkoQVwH2yRmzNmbRYUyzbHwiKN5iVtJysmqp7v2zY8Vk7W37atXxhSBNKBzJWM9yzNQHxgZ, entry $62.619063. Mark $61.43 then $63.27. Close tx 32vr84ikmN778cCw2a4xm6X6m767uwtUxZkgUDjkBPuT9VGiCvjJGfNZ7tXL7jRiwdsgikeDAMs7GJyQsGRWJ7qT. After close: field 1.075711777, balance 1.076576977, field equals balance minus rent exactly. Vault delta minus 0.010288240 SOL, the profit. Withdraw full 1.075711777 tx 5QDGhp7W5YQfFbyKNHaKKYNAP3jGgrkdphAjbghurzoCWMzRfY5eNuyuGsugZH9vm5KDDsDTR2S6J7gPKtqxM8bB. Wallet delta 1.075701777, withdrawn minus 0.000005 fee exactly. Position after: collateral 0, balance 0.0008652 rent only.
- Cycle B, short loss close, full withdraw: deposit 0.3 SOL tx 3NRPYoYF8SzXa77cthteJYatcNxF3P1hysaPsDAKRNxe89L5Bi7pQGCUPdxdmNZgP2BML3WUqextGZeYoDyBDhyy. Open short 0.5 SOL 2x tx 4BbvLpfFnmyfmNCPAQKuXWSnUEcpFRYmTo8yDjfT57FaER8qYJDu7yr9hJ6bk9daJr3M8Edk5DmKyAAxwGDU3ZdW. Mark $63.27. Close tx zJKY9piifBfopmjj9rWfyYWG9AzUgM5w9ZSnkpC3UNuSqz75JdykD1U33XZBBJVYuZniTQm98yvbGaPW9cZCNTL. After close: field 0.294855888, balance 0.295721088, field equals balance minus rent exactly. Vault delta plus 0.005144112 SOL, the loss paid in. Withdraw full 0.294855888 tx C9gqkhymmuNBVZsbwNZMTuu1K2vqCm3GeHQ7L8TXaNAD9WHjLX8hppiRpQc8fR1yrJY1tX8Nqn5khrfqcX1sRFs. Wallet delta 0.294850888, withdrawn minus fee exactly. Position after: collateral 0, balance rent only.
- Cycle C, 10x long liquidated: deposit 0.03 SOL tx 5nbwRZ8YvMek8PK1gL9qDr5vx9991QVQCQYtP3JWV9vd9UAKAJWFAhEPV9W78Cwp4qGbb7Fnr2MfAARs4Fp3cX95. Open long 0.25 SOL 10x tx 3PckWGyKBT5EgZyYgvsxGZT9Y3srnhvh5uGsMxvXPLX9AEKcAUHa7g4qVb3G5KwEn6rSYTyCXnWEVzDU5CAJxMKP, entry $62.619063. Mark down 8 percent to $56.52. Liquidate tx 39Y77ZSihRrA5p1wEdpAo2sMvVruFSsTCJXXXPxCZFuDhNszn9UcMdKVTGWGgKU591TLyHQkahWAB3H7irUEm5ve. After: collateral 0, size 0, balance rent only. Vault delta plus 0.030000000 SOL exactly, the full liquidated collateral. Under the old collateral-only check this position would not have liquidated.
- Mark restored to $61.43 after the cycles. Final deploy wallet balance 2.747465315 SOL. Final vault balances: SOL 1.009782535, BTC 1.0003502, ETH 1.0003502.

### 5's open position, not touched

5's short position BhBba9knH1jZVJKWQTQzyJmpFcoVithfJmSNttNC2x5q still holds
1.1319652 SOL in lamports against a collateral field of 1.119410349 SOL.
The new close reconciles the field to balance minus rent, so when he closes
it the 0.0126 SOL excess is recovered into the field and becomes
withdrawable. Nothing was closed or withdrawn for him.

### v1 limitations of this upgrade, honest

- A profit bigger than the vault's spendable balance fails the close with
  VaultInsufficientFunds instead of paying out. Each vault holds 1 SOL seed,
  so a single close paying more than about 1 SOL profit cannot settle. The
  vaults need topping up as volume grows, and a later version should split
  settlement or cap position size against vault funds.
- The mark bound is two-part: within 10 percent of the last mark per update,
  and within 25 percent of the vAMM price. A live move beyond 25 percent of
  the vAMM price still cannot be posted, and then the frontend falls back to
  the last posted mark with a notice naming both prices and the trade goes
  ahead, so a user is never stranded in a position because the price moved.
  The trade moves the vAMM toward the live price, which is how the system
  recovers. Mainnet needs a verified oracle, not this bound.
- Liquidation has no liquidator incentive in v1; anyone can call it but
  nobody is paid to. The liquidated collateral goes to the market vault.

## Mark bound redesign, Dec 7 2026 (deadlock fix)

Same program ID 67fWPVUhpVhVYYA6JQrLz9RJLdFJuDTDvHdFTy2Si8fJ. Deploy slot
530521073, tx niy5GMpLV6Pgq4ynzX4zD2ReGtMqcZjSLB6Q3cdAxnS3AvL5emVhJgxwgNhP1k591H7RSXxV4Ry2V4xTcQrhwJb, data 303,648 bytes, buffer
6jdQX8wf58Q3pUepU2NaoF3MLyeM91heAr9GNiX1EQzs. 15 Rust unit tests pass,
including 5 new ones for the two-bound mark check.

### What was wrong

The C3 bound rejected any mark more than 10 percent away from the current
vAMM price. The frontend posts the mark before every open and close, and a
rejection blocked the trade, while the vAMM price only moves on trades. So
if the live price moved more than 10 percent from the vAMM price with no
trades in between, the mark sync failed, the trade was blocked, the vAMM
never moved, and the sync kept failing. The DEX bricked itself.

### The fix

update_mark now requires BOTH bounds, reusing MarkOutOfRange (6013):
1. Within 10 percent of the last mark price per update, so the mark can
   walk to the live price in steps but never jump to an extreme value.
2. Within 25 percent of the current vAMM price, so the mark cannot be
   walked far away from the real market.
If the stored mark is 0 (no mark posted yet), only the vAMM anchor applies.
The funding computation is unchanged (mark vs vAMM diff capped at 100 bps).
The MarkOutOfRange error message now reads "Mark is outside the allowed
range, 10 percent per update and 25 percent from the vAMM price", and
app/src/idl.json was updated to match. No instruction or account changed,
so the frontend close, open, and mark calls are untouched. Vault
settlement (C1) and equity liquidation (C2) are unchanged.

### Verification, deploy wallet only, Dec 7 2026

Full script at scripts/verify-mark-walk.mjs. Starting state: SOL mark
$61.43, vAMM $62.6222; BTC mark $48,403, vAMM $48,403.
- Test 1: SOL mark +15% in one update to $70.64 rejected with
  MarkOutOfRange (6013), mark unchanged at $61.43. Tx
  x8XzJ6GyoCXXvKRHw6z7AF6RmwXuXRp8sLaLV8LzY9C2ERLffMBTZCqHqfn4LtiWXp1c2MHC923nrUUxJKGopKv.
- Test 2: same +15% in two steps, +9% to $66.96 then +6% to $70.98, both
  accepted. Tx 3nfXByk8Lj7QLt84d3qqy5pYh37tdPSJeKiwu9nQfWtVACvHyvhjPDZeswddr1kQoo5vWW5r3FdjKft7h4gVAMbu and
  NPvLv1v2YNFAD5Dis4tWycdoJrWggpqULVBRVvGLLpJVmhUFiFMvikpVQpLk1KHvCTgmRiovR7mN43NFttj5KRh.
  The second step is +13.3% from the vAMM price, which the old bound
  would have rejected, so this proves the new program is live.
- Test 3: BTC mark walked in three steps to $60,382.98 (24.8% above the
  vAMM price), then a +1% step to $60,986.81 (26.0% above vAMM) rejected
  with MarkOutOfRange (6013), mark unchanged at $60,382.98. Tx
  3rkg2kYcdmzMDTH1hs7vHkbENTsHoTXW6zdNH4sCSE1Ld2EeUM51SvmZz9aq7xFuh5SukpuRdxNRgET9GGYprHsy.
  The walk steps were accepted on tx 4Ni4hKCATBeLMEAXz2wLk6jLPxaQhgopHM1D8JTMhdqV22saA3qhMcQF3doKJ4WGCan1CB4MkwEyLZu5a72L1DoQ,
  2NNBahaaXTwciXk25ZPUxYGEUKFCa4Y8ZmGtmVm6s5QCD3jyiPdAkweAr4jeBpffs4SvmyafJLEnwmSq3aJMWvyv, and
  7BydvnifdYDX7jRGjiz7xzhSY8jm9Qeci5v8JCf9pWjC6WQbHcfNTDd3CZ26oKoEV3zbV87AdH8kAH2WfuaMQK3.
- Marks restored to the live CoinGecko prices by walking back in steps of
  9% or less: SOL to $60.74, BTC to $47,765. Final state: SOL mark $60.74,
  vAMM $62.6222; BTC mark $47,765, vAMM $48,403. Deploy wallet balance
  2.744693515 SOL after verification.
- 5's open short position BhBba9knH1jZVJKWQTQzyJmpFcoVithfJmSNttNC2x5q was
  not touched: still 1.1319652 SOL in lamports, field 1.119410349 SOL,
  size -2.4699 SOL, entry $62.65. During the SOL walk to $70.98 its equity
  ratio stayed near 34%, far above the 500 bps maintenance threshold, so
  it was never at liquidation risk.

### Frontend half, Dec 7 2026: stepping and fallback

The program side alone does not fix the user experience: the old frontend
posted the live price in one updateMark call, so a live price more than 10
percent from the last mark still failed the sync and blocked the trade.
app/src/App.tsx now walks the mark and never strands the user:

- syncMark reads the market account fresh, computes the vAMM price from
  the reserves exactly the way the program does (quote_reserve times peg
  multiplier over base_reserve), and posts the live price in steps of at
  most 9 percent, each step re-read from the account and clamped inside 24
  percent of the vAMM price, up to 6 steps.
- If a step is rejected, or the live price is beyond 25 percent of the
  vAMM price, the trade still goes ahead at the last posted mark, with a
  plain notice naming the live price and the mark being used and saying the
  trade will settle at the last posted mark. The trade moves the vAMM
  toward the live price, which is how the system recovers. A user is never
  stranded in a position because the price moved.
- Close and liquidate record the mark actually used as the exit price in
  trade history, so the history row matches the settlement instead of the
  live price when the fallback runs. The MarkOutOfRange error text now
  reads the new rule, 10 percent per update and 25 percent from the vAMM
  price. The quantum drill does not call syncMark and is unaffected.
- Verified Dec 7 2026 in headless Chromium against the local production
  build, fake Phantom wallet with a real Ed25519 signature, mocked devnet
  RPC and CoinGecko, with real clicks on Place Order. Stepping test, live
  $70.00 against a $60.74 mark: sends were deposit 0.024 SOL, updateMark
  $66.2066, updateMark $70.00, openPosition, and the final onchain mark
  was $70.00 with no fallback notice. Fallback test, live $90.00 with
  updateMark forced to fail: sends were deposit 0.024 SOL, one updateMark
  attempt, then openPosition anyway, and the notice read "The live price
  is $90.00 but the onchain mark could not be updated, so this trade will
  settle at the last posted mark $60.74. The trade moves the trading price
  toward the live price." Zero uncaught page errors in both runs. The
  harness is scratch at /tmp/markcheck/verify-mark-frontend.mjs, not part
  of the repo.

## Status, Dec 7 2026

- Program DEPLOYED to devnet Dec 7 2026, slot 530406204, deploy tx 3GmX9UCpWoRzK5u2z65yFE75UusHvgpjvnLJoiMyUa4TKWH9dbgi88ELm9nzGHYbTGKGmXiFGoQ6Lb1MTuuNWGxT, program data account 8z1gcdbH5cH8YB6xDdWAz2qvS7yDBAU3yktD53kbt3dA, authority EiYP9RvvFAVU2SbjQBeC9ELS7GtBQUQNnoKcsHQMAdpo. Superseded the same day by the vault settlement upgrade, deploy 3, slot 530512540, tx 41XQmGiip3cV7GVnY7jNkZrMY2evRh5y1GxyqojAbeapnUs4rhYMYupM5CoUf7vfDabBu7LxAA9VQQAQPAjFScpr. Superseded again the same day by the mark bound redesign, slot 530521073, tx niy5GMpLV6Pgq4ynzX4zD2ReGtMqcZjSLB6Q3cdAxnS3AvL5emVhJgxwgNhP1k591H7RSXxV4Ry2V4xTcQrhwJb, same program ID 67fWPVUhpVhVYYA6JQrLz9RJLdFJuDTDvHdFTy2Si8fJ, which is the current program. Walk test, deploy wallet only: a 15 percent mark jump in one update rejected with MarkOutOfRange, the same 15 percent in two steps accepted, a mark over 25 percent from the vAMM price rejected. Verification script scripts/verify-mark-walk.mjs, in the repo at commit de6ff5ae. See the Mark bound redesign section above.
- The deploy was blocked for hours by Solana SIMD-0500, active on devnet: only sBPF v3 programs are accepted for new deploys, v0, v1 and v2 are rejected with "Detected sbpf_version required by the executable which are not enabled". The fix was `cargo build-sbf --arch v3` (e_flags 0x3) and deploy from that buffer. The v3 buffer was GnjjSpWaBLztRETkPnHDquF25hU12CeGyowe7eeq1jss.
- All three markets initialized onchain with live marks, and the deploy wallet Falcon-512 identity is registered onchain.
- A 0.05 SOL deposit was made onchain into the SOL-PERP position for the deploy wallet, verified by the verifier script.
- Program builds clean with cargo build-sbf, .so at target/deploy/falcon_perp.so.
- Frontend builds clean and is live on Vercel at https://falcon-perp.vercel.app. Current live bundle assets/index-DN3Okloj.js, the mark stepping and fallback frontend, verified live Dec 7 2026 to contain the fallback notice, the new 6013 text, and the stepping code, with no old 10-percent-only mark string. The M-pass items are still in it: Liquidate button, open-leverage store, indicative funding label, registered pill, 6006-only drill classifier, no funding countdown, no "Falcon-512 verified", no "not deployed" copy.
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

5 traded with his own Phantom wallet, JCEFueTXmZXYg5TdxymdTGizdVH4s6db15xCiUq6TmZX, on the live site. Falcon-512 identity registered onchain first, tx 2FLPKoeqvVpZ... (full signature not captured). First open attempt failed with AccountNotInitialized 3012 because no margin had been deposited; fixed in the UI the same morning so Place Order auto-deposits the margin shortfall first, live bundle at the time index-RBvk7FdK.js, commit c2c7a9dc. Retry worked. Open long, tx 5k9tsxvkyNMbZrrcu4MVnCDekKjJ1PdtTwCxASSeRUd6Pg9BS7K6NMnAHemvkjgRCjnznN8ifqQwj97XeWTiLWBd, slot 530428754, no error, fee 0.00008 SOL. Program log: OpenPosition, open long size 4785500 at 62650000 on market 0. Position account BhBba9knH1jZVJKWQTQzyJmpFcoVithfJmSNttNC2x5q read back onchain: market 0 SOL-PERP, size 4.7855 SOL long, entry $62.65, collateral 1.1311 SOL, order hash and Falcon signature hash both recorded and non-zero. Explorer: https://explorer.solana.com/tx/5k9tsxvkyNMbZrrcu4MVnCDekKjJ1PdtTwCxASSeRUd6Pg9BS7K6NMnAHemvkjgRCjnznN8ifqQwj97XeWTiLWBd?cluster=devnet.

First close, same day: tx 3YHz9fXFmdjsqwxzCBw1fVKhWcHvoUTV7P7yKNF7TryFNwx1N7rFSzHDaxkXxWt3k42J68hLX96o3PuzK8J9UjP6, slot 530430096, no error, program log ClosePosition pnl +8,387,587 lamports. The collateral field became 1.139487587 SOL while the position account still held 1.1319652 SOL in lamports, because close_position in v1 wrote PnL to the field but moved no lamports. The profit was phantom, and a full withdraw of the field amount would have failed. That is the C1 vault settlement bug, fixed by the upgrade above.

Second trade, same day: long 5.6974 SOL 9x, confirmed in the UI, full open tx not captured. It closed at a loss, collateral 1.1395 SOL down to 1.1194 SOL, about 0.02 SOL lost. The full close tx was not captured.

Short closed, Dec 7 2026 19:30 WAT, first real user close under the fixed vault settlement: tx 554t4tah7DNvM8MVP8Rty2U8tnf8n7npFzcNbEo5JgXvEoV2Ah5Qxu3aPqPZXaJsYeRQTqTNWSRvN69kK9STvgJb, slot 530552918, no error, fee 0.00008 SOL. Program log ClosePosition pnl +77,247,851 lamports (0.077247851 SOL). The SOL vault paid the profit exactly, vault delta minus 77,247,851 lamports. Position account BhBba9knH1jZVJKWQTQzyJmpFcoVithfJmSNttNC2x5q read back onchain: size 0, entry $62.65 retained, collateral field 1.208347851 SOL, lamport balance 1.209213051 SOL, field equals balance minus 0.0008652 SOL rent exactly. The old 0.011689651 SOL locked excess was recovered into the field, so the full 1.208347851 SOL is now withdrawable from the margin panel. Explorer: https://explorer.solana.com/tx/554t4tah7DNvM8MVP8Rty2U8tnf8n7npFzcNbEo5JgXvEoV2Ah5Qxu3aPqPZXaJsYeRQTqTNWSRvN69kK9STvgJb?cluster=devnet.

Trade history: history rows live in the browser's localStorage, so the onchain close above was verified from chain, but the history row recording the real signature and PnL was not independently verified from chain.

## Verifier

Run `node scripts/verifier.mjs 0` from the repo root. It reads the market, position and identity accounts, checks the onchain Falcon pubkey hash matches the local keypair, verifies a fresh Falcon-512 signature, and runs the negative test with one byte flipped, which must return false.
