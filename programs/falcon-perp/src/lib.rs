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
        let new_collateral = position.collateral as i128 + pnl;
        require!(new_collateral >= 0, FalconError::InsufficientMargin);
        position.collateral = new_collateral as u64;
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
        let notional = (position.size.abs() as i128 * market.mark_price as i128)
            / PRICE_SCALE as i128;
        let margin_ratio_bps = if notional > 0 {
            collateral_usd_scaled(position.collateral, sol_price) * 10_000i128 / notional
        } else {
            10_000i128
        };
        require!(
            margin_ratio_bps < MAINTENANCE_MARGIN_BPS as i128,
            FalconError::NotLiquidatable
        );
        let remaining = position.collateral;
        let trader_key = position.owner;
        let bump = position.bump;
        let market_id_bytes = [market_id];
        let bump_bytes = [bump];
        let seeds: &[&[u8]] = &[
            b"position",
            &market_id_bytes,
            trader_key.as_ref(),
            &bump_bytes,
        ];
        let position_info = ctx.accounts.position.to_account_info();
        let vault_info = ctx.accounts.vault.to_account_info();
        let system_info = ctx.accounts.system_program.to_account_info();
        let signer_seeds = &[seeds];
        let cpi = CpiContext::new_with_signer(
            system_info,
            Transfer {
                from: position_info,
                to: vault_info,
            },
            signer_seeds,
        );
        let position = &mut ctx.accounts.position;
        position.collateral = 0;
        position.size = 0;
        if remaining > 0 {
            transfer(cpi, remaining)?;
        }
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
        let (pos_market, pos_size, pos_collateral, pos_bump) = {
            let pos = &ctx.accounts.position;
            (pos.market_id, pos.size, pos.collateral, pos.bump)
        };
        require!(pos_market == market_id, FalconError::BadMarketId);
        require!(pos_size == 0, FalconError::PositionAlreadyOpen);
        require!(amount > 0 && amount <= pos_collateral, FalconError::BadAmount);
        let owner_key = ctx.accounts.owner.key();
        let market_id_bytes = [market_id];
        let bump_bytes = [pos_bump];
        let seeds: &[&[u8]] = &[
            b"position",
            &market_id_bytes,
            owner_key.as_ref(),
            &bump_bytes,
        ];
        let position_info = ctx.accounts.position.to_account_info();
        let owner_info = ctx.accounts.owner.to_account_info();
        let system_info = ctx.accounts.system_program.to_account_info();
        let signer_seeds = &[seeds];
        let cpi = CpiContext::new_with_signer(
            system_info,
            Transfer {
                from: position_info,
                to: owner_info,
            },
            signer_seeds,
        );
        transfer(cpi, amount)?;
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
}
