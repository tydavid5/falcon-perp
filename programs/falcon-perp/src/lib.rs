use anchor_lang::prelude::*;
use anchor_lang::solana_program::hash::hash as sha256_hash;
use anchor_lang::system_program::{transfer, Transfer};

declare_id!("67fWPVUhpVhVYYA6JQrLz9RJLdFJuDTDvHdFTy2Si8fJ");

pub const PRICE_SCALE: i64 = 1_000_000;
pub const SIZE_SCALE: i64 = 1_000_000;
pub const MAINTENANCE_MARGIN_BPS: i64 = 500;
pub const MAX_LEVERAGE: u8 = 10;
pub const FALCON_PUBKEY_LEN: usize = 897;

#[program]
pub mod falcon_perp {
    use super::*;

    pub fn initialize_market(
        ctx: Context<InitializeMarket>,
        market_id: u8,
        symbol: String,
        pyth_feed_id: [u8; 32],
        init_price: i64,
    ) -> Result<()> {
        require!(market_id < 3, FalconError::BadMarketId);
        require!(init_price > 0, FalconError::BadPrice);
        let mut symbol_bytes = [0u8; 8];
        let raw = symbol.as_bytes();
        require!(raw.len() <= 8, FalconError::BadSymbol);
        symbol_bytes[..raw.len()].copy_from_slice(raw);
        let base_reserve: u128 = 10_000u128 * SIZE_SCALE as u128;
        let quote_reserve: u128 =
            base_reserve * init_price as u128 / PRICE_SCALE as u128;
        let market = &mut ctx.accounts.market;
        market.market_id = market_id;
        market.symbol = symbol_bytes;
        market.pyth_feed_id = pyth_feed_id;
        market.peg_multiplier = PRICE_SCALE as u64;
        market.base_reserve = base_reserve;
        market.quote_reserve = quote_reserve;
        market.mark_price = init_price;
        market.mark_ts = Clock::get()?.unix_timestamp;
        market.funding_rate_bps = 0;
        market.cumulative_funding = 0;
        market.total_long = 0;
        market.total_short = 0;
        market.bump = ctx.bumps.market;
        msg!("FalconPerp market {} initialized at price {}", market_id, init_price);
        Ok(())
    }

    pub fn register_falcon(
        ctx: Context<RegisterFalcon>,
        falcon_pubkey: Vec<u8>,
    ) -> Result<()> {
        require!(
            falcon_pubkey.len() == FALCON_PUBKEY_LEN,
            FalconError::BadFalconPubkey
        );
        let digest = sha256_hash(&falcon_pubkey);
        let identity = &mut ctx.accounts.identity;
        identity.owner = ctx.accounts.owner.key();
        identity.falcon_pubkey_hash = digest.to_bytes();
        let mut stored = [0u8; FALCON_PUBKEY_LEN];
        stored.copy_from_slice(&falcon_pubkey);
        identity.falcon_pubkey = stored;
        identity.created_at = Clock::get()?.unix_timestamp;
        identity.bump = ctx.bumps.identity;
        msg!("Falcon identity registered for {}", identity.owner);
        Ok(())
    }

    pub fn deposit(ctx: Context<Deposit>, market_id: u8, amount: u64) -> Result<()> {
        require!(amount > 0, FalconError::BadAmount);
        let owner_key = ctx.accounts.owner.key();
        let bump = ctx.bumps.position;
        let position_info = ctx.accounts.position.to_account_info();
        let owner_info = ctx.accounts.owner.to_account_info();
        let system_info = ctx.accounts.system_program.to_account_info();
        let cpi = CpiContext::new(
            system_info,
            Transfer {
                from: owner_info,
                to: position_info,
            },
        );
        transfer(cpi, amount)?;
        let position = &mut ctx.accounts.position;
        if position.owner == Pubkey::default() {
            position.owner = owner_key;
            position.market_id = market_id;
            position.bump = bump;
        }
        require!(
            position.market_id == market_id,
            FalconError::BadMarketId
        );
        position.collateral = position
            .collateral
            .checked_add(amount)
            .ok_or(FalconError::MathOverflow)?;
        msg!("Deposit {} lamports to market {}", amount, market_id);
        Ok(())
    }

    pub fn open_position(
        ctx: Context<OpenPosition>,
        market_id: u8,
        is_long: bool,
        size: i64,
        leverage: u8,
        order_hash: [u8; 32],
        falcon_sig_hash: [u8; 32],
    ) -> Result<()> {
        require!(size > 0, FalconError::BadAmount);
        require!(leverage >= 1 && leverage <= MAX_LEVERAGE, FalconError::BadLeverage);
        require!(order_hash != [0u8; 32], FalconError::MissingFalconIntent);
        require!(falcon_sig_hash != [0u8; 32], FalconError::MissingFalconIntent);
        let market = &mut ctx.accounts.market;
        require!(market.market_id == market_id, FalconError::BadMarketId);
        let position = &mut ctx.accounts.position;
        require!(position.size == 0, FalconError::PositionAlreadyOpen);
        require!(position.market_id == market_id, FalconError::BadMarketId);
        let exec_price = vamm_price(market)?;
        let notional = (size as i128 * exec_price as i128) / PRICE_SCALE as i128;
        let required_margin = notional / leverage as i128;
        let sol_price = ctx.accounts.sol_market.mark_price;
        require!(sol_price > 0, FalconError::BadPrice);
        require!(
            collateral_usd_scaled(position.collateral, sol_price) >= required_margin,
            FalconError::InsufficientMargin
        );
        let k = market.base_reserve * market.quote_reserve;
        if is_long {
            let new_base = market.base_reserve - size as u128;
            require!(new_base > 0, FalconError::MathOverflow);
            let new_quote = k / new_base;
            market.base_reserve = new_base;
            market.quote_reserve = new_quote;
            market.total_long += size;
            position.size = size;
        } else {
            let new_base = market.base_reserve + size as u128;
            let new_quote = k / new_base;
            market.base_reserve = new_base;
            market.quote_reserve = new_quote;
            market.total_short += size;
            position.size = -size;
        }
        position.entry_price = exec_price;
        position.last_order_hash = order_hash;
        position.last_falcon_sig_hash = falcon_sig_hash;
        position.opened_at = Clock::get()?.unix_timestamp;
        msg!(
            "Open {} size {} at {} on market {}",
            if is_long { "long" } else { "short" },
            size,
            exec_price,
            market_id
        );
        Ok(())
    }

    pub fn close_position(
        ctx: Context<ClosePosition>,
        market_id: u8,
        order_hash: [u8; 32],
        falcon_sig_hash: [u8; 32],
    ) -> Result<()> {
        require!(order_hash != [0u8; 32], FalconError::MissingFalconIntent);
        require!(falcon_sig_hash != [0u8; 32], FalconError::MissingFalconIntent);
        let market = &mut ctx.accounts.market;
        require!(market.market_id == market_id, FalconError::BadMarketId);
        let position = &mut ctx.accounts.position;
        require!(position.size != 0, FalconError::NoOpenPosition);
        require!(position.market_id == market_id, FalconError::BadMarketId);
        let exit_price = market.mark_price;
        let size = position.size;
        let sol_price = ctx.accounts.sol_market.mark_price;
        require!(sol_price > 0, FalconError::BadPrice);
        let pnl = pnl_lamports(size, position.entry_price, exit_price, sol_price);
        let k = market.base_reserve * market.quote_reserve;
        if size > 0 {
            let new_base = market.base_reserve + size as u128;
            market.base_reserve = new_base;
            market.quote_reserve = k / new_base;
            market.total_long -= size;
        } else {
            let new_base = market.base_reserve - (-size) as u128;
            require!(new_base > 0, FalconError::MathOverflow);
            market.base_reserve = new_base;
            market.quote_reserve = k / new_base;
            market.total_short -= -size;
        }
        // Settle PnL through the market vault, then reconcile the collateral
        // field to the position account's actual lamport balance minus rent,
        // so the field always equals what can actually be withdrawn. A
        // profit is paid out of the vault, a loss is paid into the vault.
        // A loss bigger than the balance transfers only up to balance minus
        // rent and the field floors at 0, so a wiped-out position can always
        // close instead of erroring. Reconciling to the real balance also
        // recovers any drift left by closes that ran before settlement
        // existed, where the field and the balance had diverged.
        // Lamports move directly, not through the System Program: its
        // transfer refuses a source that carries data, and both the vault
        // and the position are program-owned accounts with data, so the CPI
        // always failed with "from must not carry data". The program can
        // debit them directly because it owns them.
        let rent = Rent::get()?;
        let position_rent_min = rent.minimum_balance(position.to_account_info().data_len());
        let position_lamports = position.to_account_info().lamports();
        if pnl > 0 {
            let amount = pnl as u64;
            let vault_min = rent.minimum_balance(8);
            require!(
                ctx.accounts.vault.to_account_info().lamports() >= amount + vault_min,
                FalconError::VaultInsufficientFunds
            );
            **ctx.accounts.vault.to_account_info().try_borrow_mut_lamports()? -= amount;
            **position.to_account_info().try_borrow_mut_lamports()? += amount;
        } else if pnl < 0 {
            let loss = (-pnl) as u64;
            let spendable = position_lamports.saturating_sub(position_rent_min);
            let amount = loss.min(spendable);
            if amount > 0 {
                **position.to_account_info().try_borrow_mut_lamports()? -= amount;
                **ctx.accounts.vault.to_account_info().try_borrow_mut_lamports()? += amount;
            }
        }
        let settled_lamports = position.to_account_info().lamports();
        position.collateral = settled_lamports.saturating_sub(position_rent_min);
        position.size = 0;
        position.last_order_hash = order_hash;
        position.last_falcon_sig_hash = falcon_sig_hash;
        msg!("Close market {} pnl {} lamports", market_id, pnl);
        Ok(())
    }

    pub fn update_mark(ctx: Context<UpdateMark>, market_id: u8, price: i64) -> Result<()> {
        require!(price > 0, FalconError::BadPrice);
        let market = &mut ctx.accounts.market;
        require!(market.market_id == market_id, FalconError::BadMarketId);
        let vamm = vamm_price(market)?;
        // update_mark stays permissionless so the frontend can post the live
        // price from any user wallet before every open and close, but a new
        // mark must satisfy two bounds. First, within 10 percent of the last
        // mark, so the mark can walk to the live price in steps but never
        // jump to an extreme value in one update. Second, within 25 percent
        // of the vAMM price, so the mark cannot be walked far away from the
        // real market. The old single bound, within 10 percent of the vAMM
        // price, deadlocked the DEX: the frontend posts the mark before
        // every open and close, and a rejection blocked the trade, while
        // the vAMM price only moves on trades, so a live move over 10
        // percent with no trades in between could never be posted at all.
        // A stored mark of 0 means no mark has been posted yet, so only the
        // vAMM anchor applies there. Mainnet still needs a verified oracle
        // instead of this bound.
        require!(
            mark_in_range(vamm, market.mark_price, price),
            FalconError::MarkOutOfRange
        );
        let diff_bps = (price as i128 - vamm as i128) * 10_000i128 / vamm as i128;
        let capped = diff_bps.clamp(-100, 100) as i64;
        market.funding_rate_bps = capped;
        market.cumulative_funding += capped;
        market.mark_price = price;
        market.mark_ts = Clock::get()?.unix_timestamp;
        msg!("Mark market {} price {} funding {} bps", market_id, price, capped);
        Ok(())
    }

    pub fn liquidate(ctx: Context<Liquidate>, market_id: u8) -> Result<()> {
        let market = &ctx.accounts.market;
        require!(market.market_id == market_id, FalconError::BadMarketId);
        let sol_price = ctx.accounts.sol_market.mark_price;
        require!(sol_price > 0, FalconError::BadPrice);
        let position = &mut ctx.accounts.position;
        require!(position.size != 0, FalconError::NoOpenPosition);
        let margin_ratio_bps = margin_ratio_bps(
            position.collateral,
            position.size,
            position.entry_price,
            market.mark_price,
            sol_price,
        );
        require!(
            margin_ratio_bps < MAINTENANCE_MARGIN_BPS as i128,
            FalconError::NotLiquidatable
        );
        // Move every spendable lamport in the position to the vault. Direct
        // lamport move, not a System Program transfer: the position account
        // carries data, so the CPI would fail with "from must not carry
        // data". This also recovers any drift between the collateral field
        // and the balance, the same reconciliation as close.
        let rent = Rent::get()?;
        let position_info = ctx.accounts.position.to_account_info();
        let position_rent_min = rent.minimum_balance(position_info.data_len());
        let spendable = position_info.lamports().saturating_sub(position_rent_min);
        if spendable > 0 {
            **position_info.try_borrow_mut_lamports()? -= spendable;
            **ctx.accounts.vault.to_account_info().try_borrow_mut_lamports()? += spendable;
        }
        let position = &mut ctx.accounts.position;
        position.collateral = 0;
        position.size = 0;
        msg!("Liquidate market {} trader {}", market_id, position.owner);
        Ok(())
    }

    pub fn withdraw(
        ctx: Context<Withdraw>,
        market_id: u8,
        amount: u64,
        order_hash: [u8; 32],
        falcon_sig_hash: [u8; 32],
    ) -> Result<()> {
        require!(order_hash != [0u8; 32], FalconError::MissingFalconIntent);
        require!(falcon_sig_hash != [0u8; 32], FalconError::MissingFalconIntent);
        let (pos_market, pos_size, pos_collateral) = {
            let pos = &ctx.accounts.position;
            (pos.market_id, pos.size, pos.collateral)
        };
        require!(pos_market == market_id, FalconError::BadMarketId);
        require!(pos_size == 0, FalconError::PositionAlreadyOpen);
        require!(amount > 0 && amount <= pos_collateral, FalconError::BadAmount);
        // Direct lamport move, not a System Program transfer: the position
        // account carries data, so the CPI would fail with "from must not
        // carry data". The program can debit the position directly because
        // it owns it; crediting the owner needs no signer.
        **ctx.accounts.position.to_account_info().try_borrow_mut_lamports()? -= amount;
        **ctx.accounts.owner.to_account_info().try_borrow_mut_lamports()? += amount;
        let position = &mut ctx.accounts.position;
        position.collateral -= amount;
        position.last_order_hash = order_hash;
        position.last_falcon_sig_hash = falcon_sig_hash;
        msg!("Withdraw {} lamports from market {}", amount, market_id);
        Ok(())
    }
}

fn collateral_usd_scaled(collateral: u64, sol_price: i64) -> i128 {
    collateral as i128 * sol_price as i128 / 1_000_000_000i128
}

fn pnl_lamports(size: i64, entry_price: i64, exit_price: i64, sol_price: i64) -> i128 {
    let pnl_var = (size as i128 * (exit_price as i128 - entry_price as i128)) / PRICE_SCALE as i128;
    pnl_var * 1_000_000_000i128 / sol_price as i128
}

fn vamm_price(market: &Market) -> Result<i64> {
    require!(market.base_reserve > 0, FalconError::MathOverflow);
    let price = (market.quote_reserve as i128 * PRICE_SCALE as i128)
        / market.base_reserve as i128;
    let scaled = price * market.peg_multiplier as i128 / PRICE_SCALE as i128;
    Ok(scaled as i64)
}

// Equity over notional in bps. Equity is collateral plus unrealized PnL at
// the mark, signed by side. Using collateral alone made the ratio constant
// for SOL-denominated markets, because the mark cancelled out, so an
// underwater position could never liquidate.
fn margin_ratio_bps(
    collateral: u64,
    size: i64,
    entry_price: i64,
    mark_price: i64,
    sol_price: i64,
) -> i128 {
    let notional = (size.abs() as i128 * mark_price as i128) / PRICE_SCALE as i128;
    if notional <= 0 {
        return 10_000i128;
    }
    let unrealized_pnl_usd =
        (size as i128 * (mark_price as i128 - entry_price as i128)) / PRICE_SCALE as i128;
    let equity_usd = collateral_usd_scaled(collateral, sol_price) + unrealized_pnl_usd;
    equity_usd * 10_000i128 / notional
}

// True when a posted mark satisfies both bounds: within 10 percent of the
// last mark (per-update move limit) and within 25 percent of the vAMM price
// (outer anchor). A stored mark of 0 means no mark has been posted yet, so
// only the vAMM anchor applies.
fn mark_in_range(vamm: i64, last_mark: i64, price: i64) -> bool {
    let p = price as i128;
    let lower_vamm = vamm as i128 * 75 / 100;
    let upper_vamm = vamm as i128 * 125 / 100;
    if p < lower_vamm || p > upper_vamm {
        return false;
    }
    if last_mark > 0 {
        let lower = last_mark as i128 * 90 / 100;
        let upper = last_mark as i128 * 110 / 100;
        if p < lower || p > upper {
            return false;
        }
    }
    true
}

#[derive(Accounts)]
#[instruction(market_id: u8)]
pub struct InitializeMarket<'info> {
    #[account(
        init,
        payer = payer,
        space = 8 + 200,
        seeds = [b"market".as_ref(), [market_id].as_ref()],
        bump
    )]
    pub market: Account<'info, Market>,
    #[account(
        init,
        payer = payer,
        space = 8,
        seeds = [b"vault".as_ref(), [market_id].as_ref()],
        bump
    )]
    pub vault: Account<'info, Vault>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RegisterFalcon<'info> {
    #[account(
        init_if_needed,
        payer = owner,
        space = 8 + 1000,
        seeds = [b"identity".as_ref(), owner.key().as_ref()],
        bump
    )]
    pub identity: Account<'info, Identity>,
    #[account(mut)]
    pub owner: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(market_id: u8)]
pub struct Deposit<'info> {
    #[account(
        init_if_needed,
        payer = owner,
        space = 8 + 200,
        seeds = [b"position".as_ref(), [market_id].as_ref(), owner.key().as_ref()],
        bump
    )]
    pub position: Account<'info, Position>,
    #[account(mut)]
    pub owner: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(market_id: u8)]
pub struct OpenPosition<'info> {
    #[account(mut, seeds = [b"market".as_ref(), [market_id].as_ref()], bump = market.bump)]
    pub market: Account<'info, Market>,
    #[account(seeds = [b"market".as_ref(), [0u8].as_ref()], bump = sol_market.bump)]
    pub sol_market: Account<'info, Market>,
    #[account(
        mut,
        seeds = [b"position".as_ref(), [market_id].as_ref(), owner.key().as_ref()],
        bump = position.bump
    )]
    pub position: Account<'info, Position>,
    #[account(seeds = [b"identity".as_ref(), owner.key().as_ref()], bump = identity.bump)]
    pub identity: Account<'info, Identity>,
    pub owner: Signer<'info>,
}

#[derive(Accounts)]
#[instruction(market_id: u8)]
pub struct ClosePosition<'info> {
    #[account(mut, seeds = [b"market".as_ref(), [market_id].as_ref()], bump = market.bump)]
    pub market: Account<'info, Market>,
    #[account(seeds = [b"market".as_ref(), [0u8].as_ref()], bump = sol_market.bump)]
    pub sol_market: Account<'info, Market>,
    #[account(
        mut,
        seeds = [b"position".as_ref(), [market_id].as_ref(), owner.key().as_ref()],
        bump = position.bump
    )]
    pub position: Account<'info, Position>,
    #[account(seeds = [b"identity".as_ref(), owner.key().as_ref()], bump = identity.bump)]
    pub identity: Account<'info, Identity>,
    pub owner: Signer<'info>,
    #[account(mut, seeds = [b"vault".as_ref(), [market_id].as_ref()], bump)]
    pub vault: Account<'info, Vault>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(market_id: u8)]
pub struct UpdateMark<'info> {
    #[account(mut, seeds = [b"market".as_ref(), [market_id].as_ref()], bump = market.bump)]
    pub market: Account<'info, Market>,
    pub updater: Signer<'info>,
}

#[derive(Accounts)]
#[instruction(market_id: u8)]
pub struct Liquidate<'info> {
    #[account(seeds = [b"market".as_ref(), [market_id].as_ref()], bump = market.bump)]
    pub market: Account<'info, Market>,
    #[account(seeds = [b"market".as_ref(), [0u8].as_ref()], bump = sol_market.bump)]
    pub sol_market: Account<'info, Market>,
    #[account(
        mut,
        seeds = [b"position".as_ref(), [market_id].as_ref(), position.owner.as_ref()],
        bump = position.bump
    )]
    pub position: Account<'info, Position>,
    #[account(mut, seeds = [b"vault".as_ref(), [market_id].as_ref()], bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut)]
    pub liquidator: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(market_id: u8)]
pub struct Withdraw<'info> {
    #[account(
        mut,
        seeds = [b"position".as_ref(), [market_id].as_ref(), owner.key().as_ref()],
        bump = position.bump
    )]
    pub position: Account<'info, Position>,
    #[account(mut)]
    pub owner: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[account]
pub struct Market {
    pub market_id: u8,
    pub symbol: [u8; 8],
    pub pyth_feed_id: [u8; 32],
    pub peg_multiplier: u64,
    pub base_reserve: u128,
    pub quote_reserve: u128,
    pub mark_price: i64,
    pub mark_ts: i64,
    pub funding_rate_bps: i64,
    pub cumulative_funding: i64,
    pub total_long: i64,
    pub total_short: i64,
    pub bump: u8,
}

#[account]
pub struct Identity {
    pub owner: Pubkey,
    pub falcon_pubkey_hash: [u8; 32],
    pub falcon_pubkey: [u8; 897],
    pub created_at: i64,
    pub bump: u8,
}

#[account]
pub struct Position {
    pub owner: Pubkey,
    pub market_id: u8,
    pub collateral: u64,
    pub size: i64,
    pub entry_price: i64,
    pub last_order_hash: [u8; 32],
    pub last_falcon_sig_hash: [u8; 32],
    pub opened_at: i64,
    pub bump: u8,
}

#[account]
pub struct Vault {}

#[error_code]
pub enum FalconError {
    #[msg("Bad market id, use 0 for SOL, 1 for BTC, 2 for ETH")]
    BadMarketId,
    #[msg("Bad price")]
    BadPrice,
    #[msg("Bad symbol")]
    BadSymbol,
    #[msg("Bad Falcon pubkey, expected 897 bytes")]
    BadFalconPubkey,
    #[msg("Bad amount")]
    BadAmount,
    #[msg("Bad leverage, use 1 to 10")]
    BadLeverage,
    #[msg("Missing Falcon intent, order hash and Falcon signature hash are required")]
    MissingFalconIntent,
    #[msg("Position already open for this market")]
    PositionAlreadyOpen,
    #[msg("No open position for this market")]
    NoOpenPosition,
    #[msg("Insufficient margin for this size and leverage")]
    InsufficientMargin,
    #[msg("Position is not liquidatable, margin is above maintenance")]
    NotLiquidatable,
    #[msg("Math overflow")]
    MathOverflow,
    #[msg("Vault does not hold enough lamports to pay this profit")]
    VaultInsufficientFunds,
    #[msg("Mark is outside the allowed range, 10 percent per update and 25 percent from the vAMM price")]
    MarkOutOfRange,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn market_for(price: i64) -> Market {
        let base: u128 = 10_000u128 * SIZE_SCALE as u128;
        Market {
            market_id: 0,
            symbol: *b"SOL-PERP",
            pyth_feed_id: [0u8; 32],
            peg_multiplier: PRICE_SCALE as u64,
            base_reserve: base,
            quote_reserve: base * price as u128 / PRICE_SCALE as u128,
            mark_price: price,
            mark_ts: 0,
            funding_rate_bps: 0,
            cumulative_funding: 0,
            total_long: 0,
            total_short: 0,
            bump: 255,
        }
    }

    #[test]
    fn vamm_price_matches_init_price() {
        let m = market_for(60_730_000);
        assert_eq!(vamm_price(&m).unwrap(), 60_730_000);
    }

    #[test]
    fn funding_caps_at_100_bps() {
        let diff_bps = (100_000_000i128 - 60_730_000i128) * 10_000i128 / 60_730_000i128;
        assert_eq!(diff_bps.clamp(-100, 100), 100);
    }

    #[test]
    fn long_pnl_is_positive_when_mark_rises() {
        let size: i64 = 100_000;
        let entry: i64 = 60_730_000;
        let exit: i64 = 66_803_000;
        let pnl = pnl_lamports(size, entry, exit, exit);
        assert!(pnl > 0);
        assert_eq!(pnl, 9_090_909);
    }

    #[test]
    fn collateral_usd_scales_with_sol_price() {
        assert_eq!(collateral_usd_scaled(500_000_000, 60_730_000), 30_365_000);
    }

    #[test]
    fn falcon_pubkey_length_is_897() {
        assert_eq!(FALCON_PUBKEY_LEN, 897);
    }

    #[test]
    fn max_leverage_is_10_and_maintenance_is_5_percent() {
        assert_eq!(MAX_LEVERAGE, 10);
        assert_eq!(MAINTENANCE_MARGIN_BPS, 500);
    }

    #[test]
    fn equity_ratio_falls_with_price_for_a_long() {
        // 10x long: 1 SOL size at $60.73 entry, 0.1 SOL collateral, SOL $60.73.
        // At entry the ratio is 1000 bps. Down 6 percent it is below the
        // 500 bps maintenance threshold, so the position is liquidatable.
        // The old collateral-only check stayed at 1000 bps at every price.
        let collateral = 100_000_000u64;
        let size = 1_000_000i64;
        let entry = 60_730_000i64;
        let sol = 60_730_000i64;
        assert_eq!(margin_ratio_bps(collateral, size, entry, entry, sol), 1000);
        let down_6 = 57_086_200i64;
        assert!(margin_ratio_bps(collateral, size, entry, down_6, sol) < 500);
    }

    #[test]
    fn equity_ratio_falls_when_a_short_moves_against_it() {
        // 10x short, same numbers. Up 6 percent the short is liquidatable.
        let collateral = 100_000_000u64;
        let size = -1_000_000i64;
        let entry = 60_730_000i64;
        let sol = 60_730_000i64;
        assert_eq!(margin_ratio_bps(collateral, size, entry, entry, sol), 1000);
        let up_6 = 64_373_800i64;
        assert!(margin_ratio_bps(collateral, size, entry, up_6, sol) < 500);
    }

    #[test]
    fn mark_step_bound_is_10_percent_either_way() {
        let vamm = 60_730_000i64;
        let last = 60_730_000i64;
        assert!(mark_in_range(vamm, last, 66_803_000));
        assert!(mark_in_range(vamm, last, 54_657_000));
        assert!(!mark_in_range(vamm, last, 67_500_000));
        assert!(!mark_in_range(vamm, last, 54_000_000));
    }

    #[test]
    fn mark_15_percent_jump_in_one_update_is_rejected() {
        // +15% from the last mark in a single update, still within 25%
        // of the vAMM price, so only the per-update bound rejects it.
        let vamm = 60_730_000i64;
        let last = 60_730_000i64;
        assert!(!mark_in_range(vamm, last, 69_839_500));
    }

    #[test]
    fn mark_15_percent_walked_in_two_steps_is_accepted() {
        // The same +15% reached as +9% then +6% relative to the running
        // mark. Each step is inside both bounds.
        let vamm = 60_730_000i64;
        assert!(mark_in_range(vamm, 60_730_000, 66_195_700));
        assert!(mark_in_range(vamm, 66_195_700, 70_167_442));
    }

    #[test]
    fn mark_beyond_25_percent_of_vamm_is_rejected_even_in_small_steps() {
        // Last mark already far from the vAMM price; a small step that
        // would take it past the 25% anchor is rejected even though the
        // step itself is only +1.3% of the last mark.
        let vamm = 60_730_000i64;
        let last = 75_000_000i64;
        assert!(!mark_in_range(vamm, last, 76_000_000));
    }

    #[test]
    fn mark_9_percent_step_is_accepted() {
        let vamm = 60_730_000i64;
        assert!(mark_in_range(vamm, 60_730_000, 66_195_700));
    }

    #[test]
    fn mark_first_post_uses_vamm_anchor_only() {
        // No last mark yet (0): a price within 25% of the vAMM price is
        // accepted, and one beyond it is rejected.
        let vamm = 60_730_000i64;
        assert!(mark_in_range(vamm, 0, 60_730_000));
        assert!(!mark_in_range(vamm, 0, 80_000_000));
    }
}
