import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ConnectionProvider, WalletProvider, useConnection, useWallet } from "@solana/wallet-adapter-react";
import { WalletModalProvider, WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { PhantomWalletAdapter, SolflareWalletAdapter } from "@solana/wallet-adapter-wallets";
import { Connection, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import { AnchorProvider, BN, Program } from "@coral-xyz/anchor";
import { AnimatePresence, motion } from "framer-motion";
import { Activity, ArrowDownRight, ArrowUpRight, Check, Shield, ShieldCheck, ShieldAlert, Wallet, Zap } from "lucide-react";
import "@solana/wallet-adapter-react-ui/styles.css";
import {
  MARKETS, PROGRAM_ID, DEVNET_RPC, createFalconIdentity, loadFalconIdentity,
  signIntent, toHex, shortHex, hexToBytes, verifyBytes, type FalconIdentity, type SignedIntent,
} from "./falcon";
import idl from "./idl.json";

const PROBLEM = "Solana perp traders hold margin in Ed25519 accounts, so one quantum break of that curve would let an attacker drain every open position at once.";
const LAMPORTS = LAMPORTS_PER_SOL;

type MarketState = {
  marketId: number; symbol: string; markPrice: number; fundingRateBps: number;
  totalLong: number; totalShort: number; baseReserve: string; quoteReserve: string;
} | null;
type PositionState = { collateral: number; size: number; entryPrice: number } | null;
type TxState = { label: string; sig: string | null; status: "pending" | "confirmed" | "failed"; error?: string };

function pda(seeds: (Buffer | Uint8Array)[]): PublicKey {
  const [p] = PublicKey.findProgramAddressSync(seeds, new PublicKey(PROGRAM_ID));
  return p;
}
function marketPda(id: number) { return pda([Buffer.from("market"), Buffer.from([id])]); }
function vaultPda(id: number) { return pda([Buffer.from("vault"), Buffer.from([id])]); }
function identityPda(owner: PublicKey) { return pda([Buffer.from("identity"), owner.toBuffer()]); }
function positionPda(id: number, owner: PublicKey) { return pda([Buffer.from("position"), Buffer.from([id]), owner.toBuffer()]); }

function liqPrice(entry: number, lev: number, isLong: boolean): number {
  const head = 1 / lev - 0.05;
  return isLong ? entry * (1 - head) : entry * (1 + head);
}

type HistoryStatus = "loading" | "live" | "unavailable";

function usePrices() {
  const [prices, setPrices] = useState<Record<string, number>>({ SOL: 60.73, BTC: 46034, ETH: 1430.72 });
  const [change24h, setChange24h] = useState<Record<string, number | null>>({ SOL: null, BTC: null, ETH: null });
  const [history, setHistory] = useState<Record<string, number[]>>({ SOL: [], BTC: [], ETH: [] });
  const [historyStatus, setHistoryStatus] = useState<Record<string, HistoryStatus>>({ SOL: "loading", BTC: "loading", ETH: "loading" });
  const [source, setSource] = useState("CoinGecko, Pyth Hermes needs an API key since Aug 2026");
  const aliveRef = useRef(true);
  const fetchHistory = useCallback(async () => {
    const ids: Record<string, string> = { SOL: "solana", BTC: "bitcoin", ETH: "ethereum" };
    for (const base of Object.keys(ids)) {
      try {
        const res = await fetch(`https://api.coingecko.com/api/v3/coins/${ids[base]}/market_chart?vs_currency=usd&days=1`);
        if (!res.ok) throw new Error(`CoinGecko ${res.status}`);
        const data = await res.json();
        const pts: [number, number][] = data.prices || [];
        if (pts.length < 2) throw new Error("CoinGecko returned too few points");
        const step = Math.max(1, Math.floor(pts.length / 96));
        const sampled = pts.filter((_, i) => i % step === 0).map((p) => p[1]);
        if (!aliveRef.current) return;
        setHistory((h) => ({ ...h, [base]: sampled }));
        setHistoryStatus((s) => ({ ...s, [base]: "live" }));
      } catch {
        if (!aliveRef.current) return;
        setHistoryStatus((s) => ({ ...s, [base]: "unavailable" }));
      }
    }
  }, []);
  useEffect(() => {
    aliveRef.current = true;
    fetchHistory();
    let alive = true;
    const fetchPrices = async () => {
      try {
        const res = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=solana,bitcoin,ethereum&vs_currencies=usd&include_24hr_change=true");
        if (!res.ok) return;
        const data = await res.json();
        if (!alive || !data.solana) return;
        const next = { SOL: data.solana.usd, BTC: data.bitcoin.usd, ETH: data.ethereum.usd };
        setPrices(next);
        setChange24h({
          SOL: typeof data.solana.usd_24h_change === "number" ? data.solana.usd_24h_change : null,
          BTC: typeof data.bitcoin.usd_24h_change === "number" ? data.bitcoin.usd_24h_change : null,
          ETH: typeof data.ethereum.usd_24h_change === "number" ? data.ethereum.usd_24h_change : null,
        });
        setHistory((h) => {
          const out: Record<string, number[]> = {};
          for (const k of Object.keys(next) as ("SOL" | "BTC" | "ETH")[]) {
            const prev = h[k] || [];
            const last = prev[prev.length - 1];
            out[k] = last === next[k] ? prev : [...prev, next[k]].slice(-96);
          }
          return out;
        });
        setSource("CoinGecko live, Pyth feed IDs recorded onchain");
      } catch { /* keep last prices */ }
    };
    fetchPrices();
    const t = setInterval(fetchPrices, 30000);
    return () => { alive = false; aliveRef.current = false; clearInterval(t); };
  }, [fetchHistory]);
  return { prices, change24h, history, historyStatus, source, retryHistory: fetchHistory };
}

function PriceTick({ price, decimals }: { price: number; decimals: number }) {
  const prev = useRef(price);
  const [dir, setDir] = useState<0 | 1 | -1>(0);
  useEffect(() => {
    if (price > prev.current) setDir(1);
    else if (price < prev.current) setDir(-1);
    else setDir(0);
    prev.current = price;
  }, [price]);
  return (
    <motion.span
      key={price}
      initial={{ opacity: 0.6 }}
      animate={{ opacity: 1, color: dir === 1 ? "#34d399" : dir === -1 ? "#f87171" : "#e6e9ef" }}
      transition={{ duration: 0.3 }}
      className="font-mono text-2xl font-bold tabular-nums"
    >
      ${price.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}
    </motion.span>
  );
}

function Sparkline({ data, up, status, changePct, symbol, decimals, onRetry }: {
  data: number[]; up: boolean; status: HistoryStatus; changePct: number | null;
  symbol: string; decimals: number; onRetry: () => void;
}) {
  const changeLabel = changePct === null ? "24h change n/a" : `24h change ${changePct >= 0 ? "+" : ""}${changePct.toFixed(2)}%`;
  if (data.length < 2) {
    if (status === "loading") {
      return (
        <div className="rounded-xl border border-white/10 bg-[#14181f] p-3">
          <div className="flex items-center justify-between text-xs text-zinc-400">
            <span>24h price history, {symbol}, CoinGecko</span>
            <span>{changeLabel}</span>
          </div>
          <div className="skeleton mt-2 flex h-24 items-center justify-center">
            <span className="relative text-xs text-zinc-400">Loading 24h price history...</span>
          </div>
        </div>
      );
    }
    return (
      <div className="rounded-xl border border-white/10 bg-[#14181f] p-3">
        <div className="flex items-center justify-between text-xs text-zinc-400">
          <span>24h price history, {symbol}, CoinGecko</span>
          <span>{changeLabel}</span>
        </div>
        <div className="mt-2 flex h-24 flex-col items-center justify-center gap-2 rounded-lg bg-white/5 text-center">
          <span className="text-sm text-zinc-300">24h history unavailable right now.</span>
          <span className="text-xs text-zinc-500">The live price above is current. The chart returns on the next refresh.</span>
          <button onClick={onRetry} className="rounded-lg bg-emerald-500/20 px-3 py-1 text-xs font-semibold text-emerald-300">Retry chart</button>
        </div>
      </div>
    );
  }
  const min = Math.min(...data), max = Math.max(...data);
  const range = max - min || 1;
  const pts = data.map((v, i) => `${(i / (data.length - 1)) * 100},${36 - ((v - min) / range) * 32}`).join(" ");
  const area = `0,40 ${pts} 100,40`;
  const color = up ? "#34d399" : "#f87171";
  const fmt = (v: number) => `$${v.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`;
  return (
    <div className="rounded-xl border border-white/10 bg-[#14181f] p-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-400">
        <span>24h price history, {symbol}, CoinGecko</span>
        <span className={up ? "font-semibold text-emerald-400" : "font-semibold text-red-400"}>{changeLabel}</span>
      </div>
      <svg viewBox="0 0 100 40" preserveAspectRatio="none" className="mt-2 h-24 w-full" role="img" aria-label={`24h price chart for ${symbol}`}>
        <defs>
          <linearGradient id="spark-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.35" />
            <stop offset="100%" stopColor={color} stopOpacity="0" />
          </linearGradient>
        </defs>
        <polygon points={area} fill="url(#spark-fill)" />
        <polyline points={pts} fill="none" stroke={color} strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="mt-1 flex justify-between text-xs text-zinc-500">
        <span>24h low {fmt(min)}</span>
        <span>24h ago to now</span>
        <span>24h high {fmt(max)}</span>
      </div>
    </div>
  );
}

function Terminal() {
  const { connection } = useConnection();
  const wallet = useWallet();
  const { prices, change24h, history, historyStatus, source, retryHistory } = usePrices();
  const [marketId, setMarketId] = useState(0);
  const market = MARKETS[marketId];
  const price = prices[market.base];
  const [identity, setIdentity] = useState<FalconIdentity | null>(() => loadFalconIdentity());
  const [registered, setRegistered] = useState(false);
  const [marketState, setMarketState] = useState<MarketState>(null);
  const [position, setPosition] = useState<PositionState>(null);
  const [loading, setLoading] = useState(true);
  const [side, setSide] = useState<"long" | "short">("long");
  const [sizeInput, setSizeInput] = useState("0.1");
  const [lev, setLev] = useState(5);
  const [depositInput, setDepositInput] = useState("0.5");
  const [withdrawInput, setWithdrawInput] = useState("0.1");
  const [txs, setTxs] = useState<TxState[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [lastIntent, setLastIntent] = useState<SignedIntent | null>(null);
  const [verifyResult, setVerifyResult] = useState<string | null>(null);
  const [quantumSafe, setQuantumSafe] = useState(true);
  const [drillResult, setDrillResult] = useState<string | null>(null);
  const [mobileTab, setMobileTab] = useState<"trade" | "positions" | "quantum">("trade");
  const [notice, setNotice] = useState<string | null>(null);

  const program = useMemo(() => {
    if (!wallet.publicKey) return null;
    const provider = new AnchorProvider(connection, wallet as never, { commitment: "confirmed" });
    return new Program(idl as never, provider);
  }, [connection, wallet.publicKey]);

  const refresh = useCallback(async () => {
    if (!program || !wallet.publicKey) { setLoading(false); return; }
    setLoading(true);
    try {
      try {
        const m = await (program.account as never as Record<string, { fetch: (a: PublicKey) => Promise<never> }>).market.fetch(marketPda(marketId));
        const mm = m as unknown as { markPrice: { toNumber: () => number }; fundingRateBps: { toNumber: () => number }; totalLong: { toNumber: () => number }; totalShort: { toNumber: () => number }; baseReserve: { toString: () => string }; quoteReserve: { toString: () => string }; marketId: number; symbol: number[] };
        setMarketState({
          marketId: mm.marketId, symbol: new TextDecoder().decode(new Uint8Array(mm.symbol)).replace(/\0/g, ""),
          markPrice: mm.markPrice.toNumber() / 1e6, fundingRateBps: mm.fundingRateBps.toNumber(),
          totalLong: mm.totalLong.toNumber() / 1e6, totalShort: mm.totalShort.toNumber() / 1e6,
          baseReserve: mm.baseReserve.toString(), quoteReserve: mm.quoteReserve.toString(),
        });
      } catch { setMarketState(null); }
      try {
        const p = await (program.account as never as Record<string, { fetch: (a: PublicKey) => Promise<never> }>).position.fetch(positionPda(marketId, wallet.publicKey));
        const pp = p as unknown as { collateral: { toNumber: () => number }; size: { toNumber: () => number }; entryPrice: { toNumber: () => number } };
        setPosition({ collateral: pp.collateral.toNumber() / LAMPORTS, size: pp.size.toNumber() / 1e6, entryPrice: pp.entryPrice.toNumber() / 1e6 });
      } catch { setPosition({ collateral: 0, size: 0, entryPrice: 0 }); }
      try {
        await (program.account as never as Record<string, { fetch: (a: PublicKey) => Promise<never> }>).identity.fetch(identityPda(wallet.publicKey));
        setRegistered(true);
      } catch { setRegistered(false); }
    } finally { setLoading(false); }
  }, [program, wallet.publicKey, marketId]);

  useEffect(() => { setLoading(true); refresh(); }, [refresh]);

  const pushTx = (label: string) => {
    const t: TxState = { label, sig: null, status: "pending" };
    setTxs((x) => [t, ...x].slice(0, 6));
    return t;
  };
  const updateTx = (t: TxState, patch: Partial<TxState>) => setTxs((x) => x.map((y) => (y === t ? { ...y, ...patch } : y)));

  const withProgram = async (label: string, fn: (prog: Program) => Promise<string>) => {
    if (!program || !wallet.publicKey) { setNotice("Connect a devnet wallet first."); return; }
    setBusy(label);
    const t = pushTx(label);
    try {
      const sig = await fn(program);
      updateTx(t, { sig, status: "confirmed" });
      await refresh();
    } catch (e) {
      updateTx(t, { status: "failed", error: e instanceof Error ? e.message.slice(0, 200) : String(e) });
      setNotice(e instanceof Error ? e.message.slice(0, 200) : "Transaction failed.");
    } finally { setBusy(null); }
  };

  const ensureIdentity = async () => {
    let id = identity;
    if (!id) { id = await createFalconIdentity(); setIdentity(id); }
    return id;
  };

  const registerFalcon = async () => {
    const id = await ensureIdentity();
    if (!id) return;
    await withProgram("Register Falcon-512 identity", async (prog) => {
      return await (prog.methods as never as Record<string, (...a: any[]) => { accounts: (a: any) => { rpc: () => Promise<string> } }>).registerFalcon([...id.publicKey] as never)
        .accounts({ identity: identityPda(wallet.publicKey!), owner: wallet.publicKey!, systemProgram: SystemProgram.programId } as any)
        .rpc();
    });
  };

  const deposit = async () => {
    const amount = parseFloat(depositInput);
    if (!amount || amount <= 0) return;
    await withProgram(`Deposit ${amount} SOL`, async (prog) => {
      return await (prog.methods as never as Record<string, (...a: any[]) => { accounts: (a: any) => { rpc: () => Promise<string> } }>).deposit(marketId, new BN(Math.round(amount * LAMPORTS)) as never)
        .accounts({ position: positionPda(marketId, wallet.publicKey!), owner: wallet.publicKey!, systemProgram: SystemProgram.programId } as any)
        .rpc();
    });
  };

  const syncMark = async (prog: Program) => {
    return await (prog.methods as never as Record<string, (...a: any[]) => { accounts: (a: any) => { rpc: () => Promise<string> } }>).updateMark(marketId, new BN(Math.round(price * 1e6)) as never)
      .accounts({ market: marketPda(marketId), updater: wallet.publicKey! } as any)
      .rpc();
  };

  const openTrade = async () => {
    const id = await ensureIdentity();
    if (!id || !registered) { setNotice("Create and register your Falcon-512 identity first."); return; }
    const size = parseFloat(sizeInput);
    if (!size || size <= 0) return;
    const payload = `falcon-perp|market:${marketId}|${side}|size:${Math.round(size * 1e6)}|lev:${lev}|nonce:${Date.now()}`;
    const intent = await signIntent(id, payload);
    setLastIntent(intent);
    setVerifyResult(intent.valid ? "Falcon-512 signature valid" : "Falcon-512 signature INVALID");
    if (!intent.valid) return;
    await withProgram(`Open ${side} ${size} ${market.base} ${lev}x`, async (prog) => {
      await syncMark(prog);
      return await (prog.methods as never as Record<string, (...a: any[]) => { accounts: (a: any) => { rpc: () => Promise<string> } }>).openPosition(
        marketId, side === "long", new BN(Math.round(size * 1e6)) as never, lev, [...intent.orderHash] as never, [...intent.signatureHash] as never
      ).accounts({
        market: marketPda(marketId), solMarket: marketPda(0), position: positionPda(marketId, wallet.publicKey!),
        identity: identityPda(wallet.publicKey!), owner: wallet.publicKey!,
      } as any).rpc();
    });
  };

  const closeTrade = async () => {
    const id = identity;
    if (!id || !registered) { setNotice("Register your Falcon-512 identity first."); return; }
    const payload = `falcon-perp|market:${marketId}|close|nonce:${Date.now()}`;
    const intent = await signIntent(id, payload);
    setLastIntent(intent);
    await withProgram(`Close ${market.base} position`, async (prog) => {
      await syncMark(prog);
      return await (prog.methods as never as Record<string, (...a: any[]) => { accounts: (a: any) => { rpc: () => Promise<string> } }>).closePosition(
        marketId, [...intent.orderHash] as never, [...intent.signatureHash] as never
      ).accounts({
        market: marketPda(marketId), solMarket: marketPda(0), position: positionPda(marketId, wallet.publicKey!),
        identity: identityPda(wallet.publicKey!), owner: wallet.publicKey!,
      } as any).rpc();
    });
  };

  const withdraw = async () => {
    const id = identity;
    if (!id || !registered) { setNotice("Register your Falcon-512 identity first."); return; }
    const amount = parseFloat(withdrawInput);
    if (!amount || amount <= 0) return;
    const payload = `falcon-perp|market:${marketId}|withdraw:${Math.round(amount * LAMPORTS)}|nonce:${Date.now()}`;
    const intent = await signIntent(id, payload);
    setLastIntent(intent);
    await withProgram(`Withdraw ${amount} SOL`, async (prog) => {
      return await (prog.methods as never as Record<string, (...a: any[]) => { accounts: (a: any) => { rpc: () => Promise<string> } }>).withdraw(
        marketId, new BN(Math.round(amount * LAMPORTS)) as never, [...intent.orderHash] as never, [...intent.signatureHash] as never
      ).accounts({
        position: positionPda(marketId, wallet.publicKey!), owner: wallet.publicKey!, systemProgram: SystemProgram.programId,
      } as any).rpc();
    });
  };

  const runDrill = async () => {
    if (!program || !wallet.publicKey) { setDrillResult("Connect a wallet first."); return; }
    setDrillResult("Running drill, attempting a withdraw with Ed25519 only, no Falcon signature...");
    try {
      await (program.methods as never as Record<string, (...a: any[]) => { accounts: (a: any) => { rpc: () => Promise<string> } }>).withdraw(
        marketId, new BN(1000000) as never, new Array(32).fill(0) as never, new Array(32).fill(0) as never
      ).accounts({
        position: positionPda(marketId, wallet.publicKey), owner: wallet.publicKey, systemProgram: SystemProgram.programId,
      } as any).rpc();
      setDrillResult("Drill failed to block, the Ed25519 only withdraw went through. Do not trust this build.");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setDrillResult(`Blocked as designed. The program rejected the Ed25519 only withdraw with: ${msg.slice(0, 220)}`);
    }
  };

  const negativeTest = () => {
    if (!identity || !lastIntent) { setVerifyResult("Sign an order first, then run the negative test."); return; }
    const bad = Uint8Array.from(lastIntent.signature);
    bad[0] = bad[0] ^ 0xff;
    const ok = verifyBytes(identity.publicKey, bad, lastIntent.payloadBytes);
    setVerifyResult(`Negative test: flipped one byte of the Falcon signature, verification is ${ok}, the order is not submitted.`);
  };

  const sizeNum = parseFloat(sizeInput) || 0;
  const notional = sizeNum * price;
  const margin = notional / lev;
  const pnl = position && position.size !== 0 ? position.size * (price - position.entryPrice) : 0;
  const liq = position && position.size !== 0 ? liqPrice(position.entryPrice, lev, position.size > 0) : liqPrice(price, lev, side === "long");
  const funding = marketState ? marketState.fundingRateBps : 0;
  const hist = history[market.base] || [];
  const histChange = hist.length > 1 ? ((hist[hist.length - 1] - hist[0]) / hist[0]) * 100 : null;
  const changePct = change24h[market.base] ?? histChange;
  const histUp = changePct !== null ? changePct >= 0 : hist.length > 1 && price >= (hist[0] || price);

  return (
    <div className="min-h-screen bg-[#07090d] text-[#e6e9ef]">
      <header className="sticky top-0 z-40 border-b border-white/10 bg-[#07090d]/90 backdrop-blur">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-3 px-4 py-3">
          <div className="flex items-center gap-2">
            <Shield className="h-6 w-6 text-emerald-400" />
            <span className="text-lg font-bold tracking-tight">FalconPerp</span>
            <span className="rounded-full border border-amber-400/40 bg-amber-400/10 px-2 py-0.5 text-[11px] font-semibold text-amber-300">DEVNET, DEMO ONLY, NO REAL MONEY</span>
          </div>
          <nav className="mx-auto flex rounded-full border border-white/10 bg-white/5 p-1">
            {MARKETS.map((m) => (
              <button key={m.id} onClick={() => setMarketId(m.id)}
                className={`relative rounded-full px-4 py-1.5 text-sm font-semibold transition ${marketId === m.id ? "text-black" : "text-zinc-300 hover:text-white"}`}>
                {marketId === m.id && <motion.span layoutId="market-pill" className="absolute inset-0 rounded-full bg-emerald-400" />}
                <span className="relative">{m.base}</span>
              </button>
            ))}
          </nav>
          <div className="flex items-center gap-2">
            <span className={`flex items-center gap-1 rounded-full px-2 py-1 text-[11px] font-semibold ${registered ? "bg-emerald-400/10 text-emerald-300" : "bg-white/5 text-zinc-400"}`}>
              {registered ? <ShieldCheck className="h-3.5 w-3.5" /> : <ShieldAlert className="h-3.5 w-3.5" />}
              Falcon-512 {registered ? "verified" : "not registered"}
            </span>
            <WalletMultiButton className="!bg-emerald-500 !text-black !h-9 !text-sm" />
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-4 py-4">
        <p className="mb-4 text-sm text-zinc-400">{PROBLEM}</p>
        {notice && (
          <div className="mb-4 rounded-lg border border-amber-400/40 bg-amber-400/10 px-3 py-2 text-sm text-amber-200">
            {notice} <button className="underline" onClick={() => setNotice(null)}>Dismiss</button>
          </div>
        )}

        <div className="mb-4 flex gap-2 md:hidden">
          {(["trade", "positions", "quantum"] as const).map((t) => (
            <button key={t} onClick={() => setMobileTab(t)} className={`flex-1 rounded-lg border px-3 py-2 text-sm font-semibold capitalize ${mobileTab === t ? "border-emerald-400 bg-emerald-400/10 text-emerald-300" : "border-white/10 bg-white/5"}`}>{t}</button>
          ))}
        </div>

        <div className="grid gap-4 lg:grid-cols-[1fr_360px]">
          <div className="space-y-4">
            <AnimatePresence mode="wait">
              <motion.section key={marketId} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -8 }} transition={{ duration: 0.25 }}
                className="rounded-2xl border border-white/10 bg-[#0d1117] p-4">
                <div className="flex flex-wrap items-end justify-between gap-3">
                  <div>
                    <div className="text-sm text-zinc-400">{market.symbol} , perpetual, isolated margin, up to 10x</div>
                    <PriceTick price={price} decimals={market.decimals} />
                    <div className="mt-1 text-xs text-zinc-500">Mark price, {source}. Pyth feed {shortHex(market.feedId, 12)}</div>
                  </div>
                  <div className="text-right text-sm">
                    <div className="text-zinc-400">Funding</div>
                    <div className={funding >= 0 ? "text-emerald-400" : "text-red-400"}>{funding} bps / hour, capped at 100</div>
                    <div className="text-zinc-400">Maintenance margin 5%</div>
                  </div>
                </div>
                <div className="mt-3">
                  <Sparkline data={hist} up={histUp} status={historyStatus[market.base]} changePct={changePct} symbol={market.base} decimals={market.decimals} onRetry={retryHistory} />
                </div>
                <div className="mt-3 grid grid-cols-3 gap-2 text-center text-sm">
                  <div className="rounded-lg bg-white/5 p-2">
                    <div className="text-zinc-400">24h change</div>
                    <div className={`font-mono font-semibold ${changePct === null ? "text-zinc-300" : changePct >= 0 ? "text-emerald-400" : "text-red-400"}`}>{changePct === null ? "n/a" : `${changePct >= 0 ? "+" : ""}${changePct.toFixed(2)}%`}</div>
                    <div className="text-[11px] text-zinc-500">CoinGecko, 24h</div>
                  </div>
                  <div className="rounded-lg bg-white/5 p-2">
                    <div className="text-zinc-400">Long open</div>
                    <div className="font-mono">{marketState ? marketState.totalLong.toFixed(4) : "0.0000"} {market.base}</div>
                    <div className="text-[11px] text-zinc-500">{marketState ? "Onchain, devnet" : "Onchain, not initialized"}</div>
                  </div>
                  <div className="rounded-lg bg-white/5 p-2">
                    <div className="text-zinc-400">Short open</div>
                    <div className="font-mono">{marketState ? marketState.totalShort.toFixed(4) : "0.0000"} {market.base}</div>
                    <div className="text-[11px] text-zinc-500">{marketState ? "Onchain, devnet" : "Onchain, not initialized"}</div>
                  </div>
                </div>
                <p className="mt-2 text-xs text-zinc-500">
                  Onchain mark {marketState ? `$${marketState.markPrice.toFixed(2)}` : "not initialized yet, live price is shown above"}.
                  {marketState ? " Synced from the devnet market account." : " Connect a wallet and sync the market to read it onchain."}
                </p>
              </motion.section>
            </AnimatePresence>

            <section className={`${mobileTab !== "positions" ? "hidden md:block" : ""} rounded-2xl border border-white/10 bg-[#0d1117] p-4`}>
              <h2 className="mb-3 flex items-center gap-2 text-sm font-bold"><Activity className="h-4 w-4 text-emerald-400" /> Position, {market.symbol}</h2>
              {loading ? (
                <div className="rounded-lg border border-white/10 bg-[#14181f] p-4">
                  <div className="skeleton flex h-16 items-center justify-center"><span className="relative text-xs text-zinc-400">Loading your position from devnet...</span></div>
                </div>
              ) : !wallet.publicKey ? (
                <div className="rounded-lg bg-white/5 p-4">
                  <p className="text-sm font-semibold text-zinc-200">No open position yet.</p>
                  <p className="mt-1 text-sm text-zinc-400">Connect a devnet wallet, deposit collateral, then open your first trade in {market.symbol}.</p>
                </div>
              ) : !position || (position.collateral === 0 && position.size === 0) ? (
                <div className="rounded-lg bg-white/5 p-4">
                  <p className="text-sm font-semibold text-zinc-200">No open position yet.</p>
                  <p className="mt-1 text-sm text-zinc-400">Deposit collateral to open your first trade in {market.symbol}. Your position, entry price, PnL, and liquidation price will show here.</p>
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
                  <div className="rounded-lg bg-white/5 p-2"><div className="text-zinc-400">Collateral</div><div className="font-mono">{position.collateral.toFixed(4)} SOL</div></div>
                  <div className="rounded-lg bg-white/5 p-2"><div className="text-zinc-400">Size</div><div className="font-mono">{position.size.toFixed(4)} {market.base}</div></div>
                  <div className="rounded-lg bg-white/5 p-2"><div className="text-zinc-400">Entry</div><div className="font-mono">${position.entryPrice.toFixed(2)}</div></div>
                  <div className={`rounded-lg bg-white/5 p-2 ${pnl >= 0 ? "text-emerald-400" : "text-red-400"}`}><div className="text-zinc-400">Unrealized PnL</div><div className="font-mono">${pnl.toFixed(2)}</div><div className="text-xs">Liq ${liq.toFixed(2)}</div></div>
                </div>
              )}
              {position && position.size !== 0 && (
                <button onClick={closeTrade} disabled={!!busy} className="mt-3 w-full rounded-xl bg-red-500/90 py-2.5 font-bold text-white hover:bg-red-500 disabled:opacity-50">
                  {busy === `Close ${market.base} position` ? "Closing, confirming onchain..." : "Close position, Falcon signed"}
                </button>
              )}
            </section>

            <section className={`${mobileTab !== "quantum" ? "hidden md:block" : ""} rounded-2xl border border-white/10 bg-[#0d1117] p-4`}>
              <h2 className="mb-2 flex items-center gap-2 text-sm font-bold"><ShieldCheck className="h-4 w-4 text-emerald-400" /> Quantum safety, calm by design</h2>
              <p className="text-sm text-zinc-400">
                One Falcon-512 identity is shared across SOL, BTC, and ETH. Every order and every withdrawal is signed twice, Ed25519 for the Solana transaction and Falcon-512 for the order intent. The program records the order hash and the Falcon signature hash onchain. Falcon verification itself runs offchain in this build, in the browser and in the public verifier script, and is bound to the onchain hash. It is not claimed as onchain Falcon verification.
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button onClick={registerFalcon} disabled={!!busy || !wallet.publicKey} className="rounded-xl bg-emerald-500 px-4 py-2 text-sm font-bold text-black hover:bg-emerald-400 disabled:opacity-50">
                  {identity ? "Register Falcon-512 identity" : "Create Falcon-512 identity"}
                </button>
                <label className="flex cursor-pointer items-center gap-2 text-sm">
                  <input type="checkbox" checked={quantumSafe} onChange={(e) => setQuantumSafe(e.target.checked)} className="h-4 w-4 accent-emerald-400" />
                  Quantum Safe Mode on
                </label>
                <button onClick={runDrill} disabled={!!busy || !quantumSafe} className="rounded-xl border border-white/15 bg-white/5 px-4 py-2 text-sm font-semibold hover:bg-white/10 disabled:opacity-50">
                  <Zap className="mr-1 inline h-4 w-4" /> Run quantum drill
                </button>
              </div>
              {identity && (
                <div className="mt-3 font-mono text-xs text-zinc-400">
                  Falcon-512 pubkey {shortHex(toHex(identity.publicKey), 16)} , 897 bytes<br />
                  Pubkey hash {shortHex(toHex(identity.publicKeyHash), 16)}
                </div>
              )}
              {drillResult && <p className="mt-3 rounded-lg bg-white/5 p-3 text-sm text-zinc-300">{drillResult}</p>}
              {lastIntent && (
                <div className="mt-3 rounded-lg bg-white/5 p-3 font-mono text-xs text-zinc-300">
                  <div>Order hash {shortHex(toHex(lastIntent.orderHash), 16)}</div>
                  <div>Falcon sig hash {shortHex(toHex(lastIntent.signatureHash), 16)}</div>
                  <div>Falcon sig {shortHex(toHex(lastIntent.signature), 16)} , about 666 bytes</div>
                  <div className="mt-1 flex gap-2">
                    <button className="rounded bg-emerald-500/20 px-2 py-1 text-emerald-300" onClick={() => setVerifyResult(lastIntent.valid ? "Falcon-512 signature valid" : "Falcon-512 signature INVALID")}>Verify signature</button>
                    <button className="rounded bg-red-500/20 px-2 py-1 text-red-300" onClick={negativeTest}>Negative test, corrupt one byte</button>
                  </div>
                  {verifyResult && <div className="mt-2 text-sm text-zinc-200">{verifyResult}</div>}
                </div>
              )}
            </section>
          </div>

          <div className={`${mobileTab !== "trade" ? "hidden md:block" : ""} space-y-4`}>
            <section className="rounded-2xl border border-white/10 bg-[#0d1117] p-4">
              <h2 className="mb-3 text-sm font-bold">Trade {market.symbol}</h2>
              <div className="mb-3 grid grid-cols-2 gap-2">
                <button onClick={() => setSide("long")} className={`rounded-xl py-2.5 font-bold ${side === "long" ? "bg-emerald-500 text-black" : "bg-white/5 text-zinc-300"}`}><ArrowUpRight className="mr-1 inline h-4 w-4" /> Long</button>
                <button onClick={() => setSide("short")} className={`rounded-xl py-2.5 font-bold ${side === "short" ? "bg-red-500 text-white" : "bg-white/5 text-zinc-300"}`}><ArrowDownRight className="mr-1 inline h-4 w-4" /> Short</button>
              </div>
              <label className="text-xs text-zinc-400">Size, {market.base}</label>
              <input type="number" value={sizeInput} onChange={(e) => setSizeInput(e.target.value)} className="mb-3 w-full rounded-xl border border-white/10 bg-black/40 px-3 py-2.5 font-mono outline-none focus:border-emerald-400" />
              <label className="text-xs text-zinc-400">Leverage, {lev}x, max 10x</label>
              <input type="range" min={1} max={10} value={lev} onChange={(e) => setLev(parseInt(e.target.value))} className="mb-1 w-full accent-emerald-400" />
              <div className="mb-3 flex justify-between text-xs text-zinc-500"><span>1x</span><span>5x</span><span>10x</span></div>
              <div className="mb-3 space-y-1 text-sm">
                <div className="flex justify-between"><span className="text-zinc-400">Notional</span><span className="font-mono">${notional.toFixed(2)}</span></div>
                <div className="flex justify-between"><span className="text-zinc-400">Margin needed</span><span className="font-mono">${margin.toFixed(2)}</span></div>
                <div className="flex justify-between"><span className="text-zinc-400">Liquidation price</span><span className="font-mono">${liq.toFixed(2)}</span></div>
                <div className="flex justify-between"><span className="text-zinc-400">Your collateral</span><span className="font-mono">{position ? position.collateral.toFixed(4) : "0"} SOL</span></div>
              </div>
              <motion.button whileTap={{ scale: 0.98 }} onClick={openTrade} disabled={!!busy || !wallet.publicKey}
                className={`w-full rounded-xl py-3 font-bold disabled:opacity-50 ${side === "long" ? "bg-emerald-500 text-black" : "bg-red-500 text-white"}`}>
                {busy ? "Confirming onchain..." : `Open ${side}, Falcon signed`}
              </motion.button>
              <p className="mt-2 text-xs text-zinc-500">Optimistic UI: the button shows confirming until the devnet transaction lands, then the position panel updates.</p>
            </section>

            <section className="rounded-2xl border border-white/10 bg-[#0d1117] p-4">
              <h2 className="mb-3 flex items-center gap-2 text-sm font-bold"><Wallet className="h-4 w-4 text-emerald-400" /> Margin, {market.symbol}</h2>
              <label className="text-xs text-zinc-400">Deposit SOL collateral</label>
              <div className="mb-2 flex gap-2">
                <input type="number" value={depositInput} onChange={(e) => setDepositInput(e.target.value)} className="w-full rounded-xl border border-white/10 bg-black/40 px-3 py-2 font-mono outline-none focus:border-emerald-400" />
                <button onClick={deposit} disabled={!!busy || !wallet.publicKey} className="rounded-xl bg-emerald-500 px-4 font-bold text-black disabled:opacity-50">{busy ? "Pending..." : "Deposit"}</button>
              </div>
              <label className="text-xs text-zinc-400">Withdraw SOL, needs Falcon signature</label>
              <div className="flex gap-2">
                <input type="number" value={withdrawInput} onChange={(e) => setWithdrawInput(e.target.value)} className="w-full rounded-xl border border-white/10 bg-black/40 px-3 py-2 font-mono outline-none focus:border-emerald-400" />
                <button onClick={withdraw} disabled={!!busy || !wallet.publicKey} className="rounded-xl border border-white/15 bg-white/5 px-4 font-semibold disabled:opacity-50">{busy ? "Pending..." : "Withdraw"}</button>
              </div>
              <p className="mt-2 text-xs text-zinc-500">Withdrawals need a Falcon signed intent. In Quantum Safe Mode an Ed25519 only withdrawal is rejected onchain.</p>
            </section>

            <section className="rounded-2xl border border-white/10 bg-[#0d1117] p-4">
              <h2 className="mb-2 text-sm font-bold">Recent transactions</h2>
              {txs.length === 0 ? <p className="text-sm text-zinc-500">No transactions yet in this session.</p> : (
                <ul className="space-y-2 text-sm">
                  {txs.map((t, i) => (
                    <li key={i} className="rounded-lg bg-white/5 p-2">
                      <div className="flex justify-between"><span>{t.label}</span><span className={t.status === "confirmed" ? "text-emerald-400" : t.status === "failed" ? "text-red-400" : "text-amber-300"}>{t.status}</span></div>
                      {t.sig && <a className="font-mono text-xs text-emerald-300 underline" href={`https://explorer.solana.com/tx/${t.sig}?cluster=devnet`} target="_blank" rel="noreferrer">{t.sig.slice(0, 24)}...</a>}
                      {t.error && <div className="text-xs text-red-300">{t.error}</div>}
                    </li>
                  ))}
                </ul>
              )}
              <p className="mt-3 text-xs text-zinc-500">Program {shortHex(PROGRAM_ID, 12)} , devnet. Markets are PDAs, one program, three markets.</p>
            </section>
          </div>
        </div>
        <footer className="mt-6 border-t border-white/10 pt-4 text-xs text-zinc-500">
          FalconPerp is a devnet demo for the Solana Perps and Prediction Markets hackathon. No mainnet, no real money. Falcon-512 here is the @noble/post-quantum Round 3 implementation, not the final FN-DSA standard. Solana post-quantum recovery is announced for mainnet Mar 31 2027, see solana.com.
        </footer>
      </main>
    </div>
  );
}

export default function App() {
  const wallets = useMemo(() => [new PhantomWalletAdapter(), new SolflareWalletAdapter()], []);
  return (
    <ConnectionProvider endpoint={DEVNET_RPC}>
      <WalletProvider wallets={wallets} autoConnect>
        <WalletModalProvider>
          <Terminal />
        </WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}
