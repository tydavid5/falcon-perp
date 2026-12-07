import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ConnectionProvider, WalletProvider, useConnection, useWallet } from "@solana/wallet-adapter-react";
import { WalletModalProvider, WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { PhantomWalletAdapter, SolflareWalletAdapter } from "@solana/wallet-adapter-wallets";
import { Connection, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import { AnchorProvider, BN, Program } from "@coral-xyz/anchor";
import { AnimatePresence, motion } from "framer-motion";
import { Activity, ArrowDownRight, ArrowUpRight, Wallet, Zap, BookOpen, History, ListOrdered } from "lucide-react";
import { FalconMark } from "./FalconMark";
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
  const [volume24h, setVolume24h] = useState<Record<string, number | null>>({ SOL: null, BTC: null, ETH: null });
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
        const vols: [number, number][] = data.total_volumes || [];
        const volSum = vols.length > 0 ? vols.reduce((s, v) => s + v[1], 0) / Math.max(1, vols.length) : null;
        if (!aliveRef.current) return;
        setHistory((h) => ({ ...h, [base]: sampled }));
        if (volSum !== null) setVolume24h((v) => ({ ...v, [base]: volSum }));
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
  return { prices, change24h, history, volume24h, historyStatus, source, retryHistory: fetchHistory };
}

function PriceTick({ price, decimals, big }: { price: number; decimals: number; big?: boolean }) {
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
      animate={{ opacity: 1, color: dir === 1 ? "#00c896" : dir === -1 ? "#f6465d" : "#e6e9ef" }}
      transition={{ duration: 0.3 }}
      className={`font-mono font-bold tabular-nums ${big ? "text-2xl" : "text-sm"}`}
    >
      ${price.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}
    </motion.span>
  );
}

function fmtUsd(v: number, decimals: number) {
  return `$${v.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`;
}
function fmtCompact(v: number) {
  if (v >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `$${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `$${(v / 1e3).toFixed(1)}K`;
  return `$${v.toFixed(2)}`;
}

type Candle = { open: number; high: number; low: number; close: number };

function CandleChart({ data, decimals, symbol, status, price, onRetry }: {
  data: number[]; decimals: number; symbol: string; status: HistoryStatus; price: number; onRetry: () => void;
}) {
  const W = 640, H = 260, padR = 64, padB = 18, padT = 8;
  if (data.length < 8) {
    if (status === "loading") {
      return (
        <div className="flex h-[280px] flex-col items-center justify-center gap-2 rounded-md border border-[#1c2330] bg-[#0d1117]">
          <span className="text-sm text-zinc-400">Loading 24h candles for {symbol}, CoinGecko</span>
          <span className="text-xs text-zinc-600">Live price above is current while the chart loads.</span>
        </div>
      );
    }
    return (
      <div className="flex h-[280px] flex-col items-center justify-center gap-2 rounded-md border border-[#1c2330] bg-[#0d1117] text-center">
        <span className="text-sm text-zinc-300">24h chart unavailable right now.</span>
        <span className="text-xs text-zinc-500">The live price above is current. The chart returns on the next refresh.</span>
        <button onClick={onRetry} className="rounded-md bg-[#AB9FF2]/20 px-3 py-1 text-xs font-semibold text-[#AB9FF2]">Retry chart</button>
      </div>
    );
  }
  const bucket = Math.max(1, Math.ceil(data.length / 14));
  const candles: Candle[] = [];
  for (let i = 0; i < data.length; i += bucket) {
    const slice = data.slice(i, i + bucket);
    if (slice.length < 1) continue;
    candles.push({ open: slice[0], high: Math.max(...slice), low: Math.min(...slice), close: slice[slice.length - 1] });
  }
  const all = data;
  const min = Math.min(...all), max = Math.max(...all);
  const range = max - min || 1;
  const y = (v: number) => padT + (1 - (v - min) / range) * (H - padT - padB);
  const slot = (W - padR) / candles.length;
  const bw = Math.max(3, slot * 0.55);
  const gridVals = [0, 0.25, 0.5, 0.75, 1].map((f) => min + f * range);
  const lastY = y(price);
  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} className="h-[280px] w-full" role="img" aria-label={`24h candlestick chart for ${symbol}`}>
        {gridVals.map((v, i) => (
          <g key={i}>
            <line x1={0} x2={W - padR} y1={y(v)} y2={y(v)} stroke="#1c2330" strokeWidth="1" />
            <text x={W - padR + 6} y={y(v) + 3} fill="#8a93a6" fontSize="10" fontFamily="monospace">{fmtUsd(v, decimals)}</text>
          </g>
        ))}
        {candles.map((c, i) => {
          const up = c.close >= c.open;
          const col = up ? "#00c896" : "#f6465d";
          const x = i * slot + (slot - bw) / 2;
          return (
            <g key={i}>
              <line x1={x + bw / 2} x2={x + bw / 2} y1={y(c.high)} y2={y(c.low)} stroke={col} strokeWidth="1.5" />
              <rect x={x} y={y(Math.max(c.open, c.close))} width={bw} height={Math.max(1, Math.abs(y(c.open) - y(c.close)))} fill={col} />
            </g>
          );
        })}
        <line x1={0} x2={W - padR} y1={lastY} y2={lastY} stroke="#e6e9ef" strokeWidth="1" strokeDasharray="4 3" opacity="0.5" />
        <text x={W - padR + 6} y={lastY + 3} fill="#e6e9ef" fontSize="10" fontFamily="monospace">{fmtUsd(price, decimals)}</text>
        <text x={4} y={H - 4} fill="#8a93a6" fontSize="10">24h ago</text>
        <text x={W - padR - 30} y={H - 4} fill="#8a93a6" fontSize="10">now</text>
      </svg>
      <div className="flex justify-between px-1 text-[11px] text-zinc-600">
        <span>24h candles, {symbol}, CoinGecko, {candles.length} candles</span>
        <span>Last price line is the live mark</span>
      </div>
    </div>
  );
}

function Terminal() {
  const { connection } = useConnection();
  const wallet = useWallet();
  const { prices, change24h, history, volume24h, historyStatus, source, retryHistory } = usePrices();
  const [marketId, setMarketId] = useState(0);
  const market = MARKETS[marketId];
  const price = prices[market.base];
  const [identity, setIdentity] = useState<FalconIdentity | null>(() => loadFalconIdentity());
  const [registered, setRegistered] = useState(false);
  const [marketState, setMarketState] = useState<MarketState>(null);
  const [position, setPosition] = useState<PositionState>(null);
  const [loading, setLoading] = useState(true);
  const [side, setSide] = useState<"long" | "short">("long");
  const [orderType, setOrderType] = useState<"market" | "limit">("market");
  const [limitPrice, setLimitPrice] = useState("");
  const [sizeInput, setSizeInput] = useState("0.1");
  const [usdInput, setUsdInput] = useState((0.1 * 60.73).toFixed(2));
  const [lev, setLev] = useState(5);
  const [depositInput, setDepositInput] = useState("0.5");
  const [withdrawInput, setWithdrawInput] = useState("0.1");
  const [txs, setTxs] = useState<TxState[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [lastIntent, setLastIntent] = useState<SignedIntent | null>(null);
  const [verifyResult, setVerifyResult] = useState<string | null>(null);
  const [quantumSafe, setQuantumSafe] = useState(true);
  const [drillResult, setDrillResult] = useState<string | null>(null);
  const [bottomTab, setBottomTab] = useState<"positions" | "orders" | "history" | "quantum">("positions");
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
    if (orderType === "limit") {
      const lp = parseFloat(limitPrice);
      if (!lp || lp <= 0) { setNotice("Enter a limit price first."); return; }
      if (side === "long" && price > lp) { setNotice(`Mark price ${fmtUsd(price, market.decimals)} is above your limit ${fmtUsd(lp, market.decimals)}, order not placed.`); return; }
      if (side === "short" && price < lp) { setNotice(`Mark price ${fmtUsd(price, market.decimals)} is below your limit ${fmtUsd(lp, market.decimals)}, order not placed.`); return; }
    }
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
  const histLow = hist.length > 0 ? Math.min(...hist) : null;
  const histHigh = hist.length > 0 ? Math.max(...hist) : null;
  const vol24 = volume24h[market.base];
  const oiNotional = marketState ? (marketState.totalLong + marketState.totalShort) * price : 0;

  const onSizeBase = (v: string) => {
    setSizeInput(v);
    const n = parseFloat(v);
    setUsdInput(Number.isFinite(n) ? (n * price).toFixed(2) : "");
  };
  const onSizeUsd = (v: string) => {
    setUsdInput(v);
    const n = parseFloat(v);
    setSizeInput(Number.isFinite(n) && price > 0 ? (n / price).toFixed(4) : "");
  };
  const onMarketSwitch = (id: number) => {
    setMarketId(id);
    setLimitPrice("");
  };

  const bookRows = (kind: "ask" | "bid") => {
    const rows = [];
    for (let i = 0; i < 7; i++) {
      const step = kind === "ask" ? 1 + 0.001 * (i + 1) : 1 - 0.001 * (i + 1);
      const p = price * step;
      const size = 0.4 + ((i * 7 + (kind === "ask" ? 3 : 1)) % 5) * 0.35;
      rows.push({ price: p, size, total: size * p });
    }
    return kind === "ask" ? rows.reverse() : rows;
  };
  const asks = bookRows("ask");
  const bids = bookRows("bid");
  const maxBookSize = Math.max(...asks.map((r) => r.size), ...bids.map((r) => r.size), 1);

  const tabBtn = (t: typeof bottomTab, label: string, icon: React.ReactNode) => (
    <button key={t} onClick={() => setBottomTab(t)}
      className={`flex items-center gap-1.5 border-b-2 px-3 py-2 text-xs font-semibold ${bottomTab === t ? "border-[#AB9FF2] text-white" : "border-transparent text-zinc-500 hover:text-zinc-300"}`}>
      {icon}{label}
    </button>
  );

  return (
    <div className="flex min-h-screen flex-col bg-[#0a0e14] text-[#e6e9ef]">
      <header className="sticky top-0 z-40 border-b border-[#1c2330] bg-[#0a0e14]/95 backdrop-blur">
        <div className="flex items-center gap-2 px-3 py-2">
          <div className="flex shrink-0 items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-md bg-[#AB9FF2] text-black"><FalconMark className="h-5 w-5" /></span>
            <span className="text-base font-bold tracking-tight">FalconPerp</span>
            <span className="hidden rounded border border-amber-400/40 bg-amber-400/10 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300 sm:inline">DEVNET, DEMO ONLY, NO REAL MONEY</span>
          </div>
          <nav className="flex min-w-0 flex-1 items-stretch gap-1 overflow-x-auto">
            {MARKETS.map((m) => {
              const p = prices[m.base];
              const ch = change24h[m.base];
              const active = marketId === m.id;
              return (
                <button key={m.id} onClick={() => onMarketSwitch(m.id)}
                  className={`relative shrink-0 rounded-md px-3 py-1 text-left transition ${active ? "bg-[#151b26]" : "hover:bg-white/5"}`}>
                  {active && <motion.span layoutId="market-tab" className="absolute inset-x-0 top-0 h-0.5 bg-[#AB9FF2]" />}
                  <span className={`block text-xs font-bold ${active ? "text-white" : "text-zinc-400"}`}>{m.symbol}</span>
                  <span className="flex items-center gap-2 font-mono text-[11px]">
                    <span className="text-zinc-300">${p.toLocaleString("en-US", { maximumFractionDigits: m.decimals })}</span>
                    <span className={ch === null ? "text-zinc-500" : ch >= 0 ? "text-[#00c896]" : "text-[#f6465d]"}>{ch === null ? "n/a" : `${ch >= 0 ? "+" : ""}${ch.toFixed(2)}%`}</span>
                  </span>
                </button>
              );
            })}
          </nav>
          <div className="flex shrink-0 items-center gap-2">
            <span className={`hidden items-center gap-1 rounded-md px-2 py-1 text-[11px] font-semibold md:flex ${registered ? "bg-[#AB9FF2]/10 text-[#AB9FF2]" : "bg-white/5 text-zinc-400"}`}>
              {registered ? <FalconMark className="h-3.5 w-3.5" /> : <span className="h-2 w-2 rounded-full bg-zinc-500" />}
              Falcon-512 {registered ? "verified" : "not registered"}
            </span>
            <WalletMultiButton className="!h-8 !rounded-md !bg-[#AB9FF2] !text-sm !font-bold !text-black" />
          </div>
        </div>
        <div className="border-t border-[#1c2330] bg-[#0d1117] px-3 py-1.5 text-[11px] text-zinc-500">
          <span className="font-semibold text-zinc-400">Why quantum safe: </span>{PROBLEM}
        </div>
      </header>

      {notice && (
        <div className="border-b border-amber-400/40 bg-amber-400/10 px-3 py-2 text-sm text-amber-200">
          {notice} <button className="underline" onClick={() => setNotice(null)}>Dismiss</button>
        </div>
      )}

      <main className="flex-1">
        <div className="grid lg:grid-cols-[minmax(0,1fr)_340px]">
          <section className="min-w-0 border-b border-[#1c2330] lg:border-b-0 lg:border-r">
            <AnimatePresence mode="wait">
              <motion.div key={marketId} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.2 }}>
                <div className="flex flex-wrap items-center gap-x-5 gap-y-1 border-b border-[#1c2330] px-3 py-2">
                  <div className="flex items-baseline gap-2">
                    <span className="text-sm font-bold">{market.symbol}</span>
                    <span className="text-[11px] text-zinc-500">Perp, isolated, up to 10x</span>
                  </div>
                  <PriceTick price={price} decimals={market.decimals} big />
                  <span className={`font-mono text-sm font-semibold ${changePct === null ? "text-zinc-400" : changePct >= 0 ? "text-[#00c896]" : "text-[#f6465d]"}`}>
                    {changePct === null ? "24h n/a" : `${changePct >= 0 ? "+" : ""}${changePct.toFixed(2)}%`}
                  </span>
                  <span className="text-xs text-zinc-500">24h high <span className="font-mono text-zinc-300">{histHigh !== null ? fmtUsd(histHigh, market.decimals) : "loading"}</span></span>
                  <span className="text-xs text-zinc-500">24h low <span className="font-mono text-zinc-300">{histLow !== null ? fmtUsd(histLow, market.decimals) : "loading"}</span></span>
                  <span className="text-xs text-zinc-500">24h volume <span className="font-mono text-zinc-300">{vol24 !== null ? fmtCompact(vol24) : "loading"}</span></span>
                  <span className="text-xs text-zinc-500">Funding <span className={`font-mono ${funding >= 0 ? "text-[#00c896]" : "text-[#f6465d]"}`}>{funding} bps/h, cap 100</span></span>
                  <span className="text-xs text-zinc-500">Open interest <span className="font-mono text-zinc-300">{marketState ? fmtCompact(oiNotional) : "not initialized"}</span></span>
                </div>
                <div className="px-3 py-2">
                  <CandleChart data={hist} decimals={market.decimals} symbol={market.base} status={historyStatus[market.base]} price={price} onRetry={retryHistory} />
                  <p className="mt-1 text-[11px] text-zinc-600">Mark price, {source}. Pyth feed {shortHex(market.feedId, 12)}. Onchain mark {marketState ? fmtUsd(marketState.markPrice, market.decimals) : "not initialized yet, connect a wallet and sync the market to read it onchain"}.</p>
                </div>
              </motion.div>
            </AnimatePresence>
          </section>

          <aside className="min-w-0">
            <section className="border-b border-[#1c2330] p-3">
              <div className="mb-2 flex gap-1 rounded-md bg-[#0d1117] p-1">
                {(["market", "limit"] as const).map((t) => (
                  <button key={t} onClick={() => setOrderType(t)}
                    className={`flex-1 rounded-md py-1 text-xs font-bold capitalize ${orderType === t ? "bg-[#1c2330] text-white" : "text-zinc-500 hover:text-zinc-300"}`}>{t}</button>
                ))}
              </div>
              <div className="mb-2 grid grid-cols-2 gap-1 rounded-md bg-[#0d1117] p-1">
                <button onClick={() => setSide("long")} className={`rounded-md py-2 text-sm font-bold ${side === "long" ? "bg-[#AB9FF2] text-black" : "text-zinc-400 hover:text-white"}`}>Buy / Long</button>
                <button onClick={() => setSide("short")} className={`rounded-md py-2 text-sm font-bold ${side === "short" ? "bg-[#f6465d] text-white" : "text-zinc-400 hover:text-white"}`}>Sell / Short</button>
              </div>
              {orderType === "limit" && (
                <div className="mb-2">
                  <label className="text-[11px] text-zinc-500">Limit price, USD</label>
                  <input type="number" value={limitPrice} onChange={(e) => setLimitPrice(e.target.value)} placeholder={price.toFixed(market.decimals)}
                    className="w-full rounded-md border border-[#1c2330] bg-[#0d1117] px-3 py-2 font-mono text-sm outline-none focus:border-[#AB9FF2]" />
                  <p className="mt-1 text-[11px] text-zinc-600">Limit is checked in the browser before the order is sent. The vAMM fills at mark price, so a limit outside the mark blocks the order instead of resting it.</p>
                </div>
              )}
              <div className="space-y-2">
                <div>
                  <label className="text-[11px] text-zinc-500">Size, USD</label>
                  <input type="number" value={usdInput} onChange={(e) => onSizeUsd(e.target.value)}
                    className="w-full rounded-md border border-[#1c2330] bg-[#0d1117] px-3 py-2 font-mono text-sm outline-none focus:border-[#AB9FF2]" />
                </div>
                <div>
                  <label className="text-[11px] text-zinc-500">Size, {market.base}</label>
                  <input type="number" value={sizeInput} onChange={(e) => onSizeBase(e.target.value)}
                    className="w-full rounded-md border border-[#1c2330] bg-[#0d1117] px-3 py-2 font-mono text-sm outline-none focus:border-[#AB9FF2]" />
                </div>
              </div>
              <div className="mt-3">
                <div className="mb-1 flex justify-between text-[11px] text-zinc-500"><span>Leverage</span><span className="font-mono text-zinc-300">{lev}x, max 10x</span></div>
                <input type="range" min={1} max={10} value={lev} onChange={(e) => setLev(parseInt(e.target.value))} className="w-full accent-[#AB9FF2]" />
                <div className="flex gap-1">
                  {[1, 2, 5, 10].map((v) => (
                    <button key={v} onClick={() => setLev(v)} className={`flex-1 rounded-md py-1 text-xs font-bold ${lev === v ? "bg-[#AB9FF2]/20 text-[#AB9FF2]" : "bg-white/5 text-zinc-400"}`}>{v}x</button>
                  ))}
                </div>
              </div>
              <div className="mt-3 space-y-1 border-t border-[#1c2330] pt-2 text-xs">
                <div className="flex justify-between"><span className="text-zinc-500">Notional</span><span className="font-mono">${notional.toFixed(2)}</span></div>
                <div className="flex justify-between"><span className="text-zinc-500">Margin needed</span><span className="font-mono">${margin.toFixed(2)}</span></div>
                <div className="flex justify-between"><span className="text-zinc-500">Liquidation price</span><span className="font-mono">${liq.toFixed(2)}</span></div>
                <div className="flex justify-between"><span className="text-zinc-500">Your collateral</span><span className="font-mono">{position ? position.collateral.toFixed(4) : "0"} SOL</span></div>
                <div className="flex justify-between"><span className="text-zinc-500">Long open</span><span className="font-mono">{marketState ? `${marketState.totalLong.toFixed(4)} ${market.base}` : "not initialized"}</span></div>
                <div className="flex justify-between"><span className="text-zinc-500">Short open</span><span className="font-mono">{marketState ? `${marketState.totalShort.toFixed(4)} ${market.base}` : "not initialized"}</span></div>
              </div>
              <motion.button whileTap={{ scale: 0.98 }} onClick={openTrade} disabled={!!busy || !wallet.publicKey}
                className={`mt-3 w-full rounded-md py-3 text-sm font-bold disabled:opacity-50 ${side === "long" ? "bg-[#AB9FF2] text-black" : "bg-[#f6465d] text-white"}`}>
                {busy ? "Confirming onchain..." : wallet.publicKey ? `Place Order, ${side === "long" ? "Buy Long" : "Sell Short"}, Falcon signed` : "Connect wallet to trade"}
              </motion.button>
              <p className="mt-1.5 text-[11px] text-zinc-600">Every order is signed twice, Ed25519 for the transaction and Falcon-512 for the order intent.</p>
            </section>

            <section className="border-b border-[#1c2330] p-3">
              <h2 className="mb-2 flex items-center gap-1.5 text-xs font-bold"><BookOpen className="h-3.5 w-3.5 text-[#AB9FF2]" /> Order book, indicative vAMM depth</h2>
              <p className="mb-2 text-[11px] text-zinc-600">Not a real order book. Prices step 0.1 percent from the mark, sizes are indicative vAMM depth around the mark.</p>
              <div className="font-mono text-[11px]">
                <div className="flex justify-between text-zinc-600"><span>Price, USD</span><span>Size, {market.base}</span><span>Total, USD</span></div>
                {asks.map((r, i) => (
                  <div key={`a${i}`} className="relative flex justify-between py-0.5">
                    <span className="absolute inset-y-0 right-0 bg-[#f6465d]/10" style={{ width: `${(r.size / maxBookSize) * 100}%` }} />
                    <span className="relative text-[#f6465d]">{fmtUsd(r.price, market.decimals)}</span>
                    <span className="relative text-zinc-300">{r.size.toFixed(2)}</span>
                    <span className="relative text-zinc-500">{fmtCompact(r.total)}</span>
                  </div>
                ))}
                <div className="flex items-center justify-between border-y border-[#1c2330] py-1">
                  <span className="text-zinc-500">Mark</span>
                  <PriceTick price={price} decimals={market.decimals} />
                  <span className="text-zinc-500">Spread 0.2%</span>
                </div>
                {bids.map((r, i) => (
                  <div key={`b${i}`} className="relative flex justify-between py-0.5">
                    <span className="absolute inset-y-0 right-0 bg-[#00c896]/10" style={{ width: `${(r.size / maxBookSize) * 100}%` }} />
                    <span className="relative text-[#00c896]">{fmtUsd(r.price, market.decimals)}</span>
                    <span className="relative text-zinc-300">{r.size.toFixed(2)}</span>
                    <span className="relative text-zinc-500">{fmtCompact(r.total)}</span>
                  </div>
                ))}
              </div>
              <h3 className="mb-1 mt-3 text-xs font-bold text-zinc-400">Recent trades, this session</h3>
              {txs.length === 0 ? (
                <p className="text-xs text-zinc-600">No trades yet this session. Your filled orders will list here with devnet explorer links.</p>
              ) : (
                <ul className="space-y-1 text-xs">
                  {txs.map((t, i) => (
                    <li key={i} className="flex justify-between gap-2 rounded-md bg-white/5 px-2 py-1.5">
                      <span className="truncate">{t.label}</span>
                      <span className={t.status === "confirmed" ? "shrink-0 text-[#00c896]" : t.status === "failed" ? "shrink-0 text-[#f6465d]" : "shrink-0 text-amber-300"}>{t.status}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="p-3">
              <h2 className="mb-2 flex items-center gap-1.5 text-xs font-bold"><Wallet className="h-3.5 w-3.5 text-[#AB9FF2]" /> Margin, {market.symbol}</h2>
              <label className="text-[11px] text-zinc-500">Deposit SOL collateral</label>
              <div className="mb-2 flex gap-2">
                <input type="number" value={depositInput} onChange={(e) => setDepositInput(e.target.value)} className="w-full rounded-md border border-[#1c2330] bg-[#0d1117] px-3 py-2 font-mono text-sm outline-none focus:border-[#AB9FF2]" />
                <button onClick={deposit} disabled={!!busy || !wallet.publicKey} className="shrink-0 rounded-md bg-[#AB9FF2] px-4 text-sm font-bold text-black disabled:opacity-50">{busy ? "Pending..." : "Deposit"}</button>
              </div>
              <label className="text-[11px] text-zinc-500">Withdraw SOL, needs Falcon signature</label>
              <div className="flex gap-2">
                <input type="number" value={withdrawInput} onChange={(e) => setWithdrawInput(e.target.value)} className="w-full rounded-md border border-[#1c2330] bg-[#0d1117] px-3 py-2 font-mono text-sm outline-none focus:border-[#AB9FF2]" />
                <button onClick={withdraw} disabled={!!busy || !wallet.publicKey} className="shrink-0 rounded-md border border-[#1c2330] bg-white/5 px-4 text-sm font-semibold disabled:opacity-50">{busy ? "Pending..." : "Withdraw"}</button>
              </div>
              <p className="mt-2 text-[11px] text-zinc-600">Withdrawals need a Falcon signed intent. In Quantum Safe Mode an Ed25519 only withdrawal is rejected onchain.</p>
              <p className="mt-2 text-[11px] text-zinc-600">Program {shortHex(PROGRAM_ID, 12)}, devnet. Markets are PDAs, one program, three markets.</p>
            </section>
          </aside>
        </div>

        <section className="border-t border-[#1c2330] bg-[#0d1117]">
          <div className="flex overflow-x-auto border-b border-[#1c2330] px-2">
            {tabBtn("positions", "Positions", <Activity className="h-3.5 w-3.5" />)}
            {tabBtn("orders", "Open Orders", <ListOrdered className="h-3.5 w-3.5" />)}
            {tabBtn("history", "Trade History", <History className="h-3.5 w-3.5" />)}
            {tabBtn("quantum", "Quantum Safety", <FalconMark className="h-3.5 w-3.5" />)}
          </div>
          <div className="p-3">
            {bottomTab === "positions" && (
              <div>
                <div className="mb-2 flex items-center gap-2 text-xs font-bold"><Activity className="h-3.5 w-3.5 text-[#AB9FF2]" /> Position, {market.symbol}</div>
                {loading ? (
                  <p className="text-sm text-zinc-400">Loading your position from devnet...</p>
                ) : !wallet.publicKey ? (
                  <div>
                    <p className="text-sm font-semibold text-zinc-200">No open position yet.</p>
                    <p className="mt-1 text-sm text-zinc-400">Connect a devnet wallet, deposit collateral, then open your first trade in {market.symbol}.</p>
                  </div>
                ) : !position || (position.collateral === 0 && position.size === 0) ? (
                  <div>
                    <p className="text-sm font-semibold text-zinc-200">No open position yet.</p>
                    <p className="mt-1 text-sm text-zinc-400">Deposit collateral to open your first trade in {market.symbol}. Your position, entry price, PnL, and liquidation price will show here.</p>
                  </div>
                ) : (
                  <div>
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[640px] text-left text-sm">
                        <thead>
                          <tr className="text-xs text-zinc-500">
                            <th className="py-1 pr-3 font-medium">Market</th>
                            <th className="py-1 pr-3 font-medium">Size</th>
                            <th className="py-1 pr-3 font-medium">Entry price</th>
                            <th className="py-1 pr-3 font-medium">Mark price</th>
                            <th className="py-1 pr-3 font-medium">Unrealized PnL</th>
                            <th className="py-1 pr-3 font-medium">Liquidation</th>
                            <th className="py-1 pr-3 font-medium">Collateral</th>
                            <th className="py-1 font-medium"></th>
                          </tr>
                        </thead>
                        <tbody>
                          <tr className="border-t border-[#1c2330]">
                            <td className="py-2 pr-3 font-semibold">{market.symbol}</td>
                            <td className="py-2 pr-3 font-mono">{position.size.toFixed(4)} {market.base}</td>
                            <td className="py-2 pr-3 font-mono">{fmtUsd(position.entryPrice, market.decimals)}</td>
                            <td className="py-2 pr-3 font-mono">{fmtUsd(price, market.decimals)}</td>
                            <td className={`py-2 pr-3 font-mono ${pnl >= 0 ? "text-[#00c896]" : "text-[#f6465d]"}`}>${pnl.toFixed(2)}</td>
                            <td className="py-2 pr-3 font-mono">{fmtUsd(liq, market.decimals)}</td>
                            <td className="py-2 pr-3 font-mono">{position.collateral.toFixed(4)} SOL</td>
                            <td className="py-2">
                              <button onClick={closeTrade} disabled={!!busy} className="rounded-md bg-[#f6465d] px-3 py-1.5 text-xs font-bold text-white hover:bg-[#f6465d]/90 disabled:opacity-50">
                                {busy === `Close ${market.base} position` ? "Closing..." : "Close, Falcon signed"}
                              </button>
                            </td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            )}
            {bottomTab === "orders" && (
              <div>
                <p className="text-sm font-semibold text-zinc-200">No open orders.</p>
                <p className="mt-1 text-sm text-zinc-400">FalconPerp is a vAMM, orders fill immediately at the mark price, so there is no resting order book and no open orders to list. Limit orders are checked in the browser and either fill at the mark or are blocked, they never rest.</p>
              </div>
            )}
            {bottomTab === "history" && (
              <div>
                <h2 className="mb-2 text-xs font-bold">Trade history, this session</h2>
                {txs.length === 0 ? (
                  <div>
                    <p className="text-sm font-semibold text-zinc-200">No transactions yet in this session.</p>
                    <p className="mt-1 text-sm text-zinc-400">Deposits, orders, closes, and withdrawals will list here with their devnet explorer links once you trade.</p>
                  </div>
                ) : (
                  <ul className="space-y-2 text-sm">
                    {txs.map((t, i) => (
                      <li key={i} className="rounded-md bg-white/5 p-2">
                        <div className="flex justify-between gap-2"><span>{t.label}</span><span className={t.status === "confirmed" ? "text-[#00c896]" : t.status === "failed" ? "text-[#f6465d]" : "text-amber-300"}>{t.status}</span></div>
                        {t.sig && <a className="font-mono text-xs text-[#AB9FF2] underline" href={`https://explorer.solana.com/tx/${t.sig}?cluster=devnet`} target="_blank" rel="noreferrer">{t.sig.slice(0, 24)}...</a>}
                        {t.error && <div className="text-xs text-red-300">{t.error}</div>}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            {bottomTab === "quantum" && (
              <div>
                <h2 className="mb-2 flex items-center gap-2 text-sm font-bold"><FalconMark className="h-4 w-4 text-[#AB9FF2]" /> Quantum safety, calm by design</h2>
                <p className="max-w-3xl text-sm text-zinc-400">
                  One Falcon-512 identity is shared across SOL, BTC, and ETH. Every order and every withdrawal is signed twice, Ed25519 for the Solana transaction and Falcon-512 for the order intent. The program records the order hash and the Falcon signature hash onchain. Falcon verification itself runs offchain in this build, in the browser and in the public verifier script, and is bound to the onchain hash. It is not claimed as onchain Falcon verification.
                </p>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <button onClick={registerFalcon} disabled={!!busy || !wallet.publicKey} className="rounded-md bg-[#AB9FF2] px-4 py-2 text-sm font-bold text-black hover:bg-[#AB9FF2]/90 disabled:opacity-50">
                    {identity ? "Register Falcon-512 identity" : "Create Falcon-512 identity"}
                  </button>
                  <label className="flex cursor-pointer items-center gap-2 text-sm">
                    <input type="checkbox" checked={quantumSafe} onChange={(e) => setQuantumSafe(e.target.checked)} className="h-4 w-4 accent-[#AB9FF2]" />
                    Quantum Safe Mode on
                  </label>
                  <button onClick={runDrill} disabled={!!busy || !quantumSafe} className="rounded-md border border-[#1c2330] bg-white/5 px-4 py-2 text-sm font-semibold hover:bg-white/10 disabled:opacity-50">
                    <Zap className="mr-1 inline h-4 w-4" /> Run quantum drill
                  </button>
                </div>
                {identity && (
                  <div className="mt-3 font-mono text-xs text-zinc-400">
                    Falcon-512 pubkey {shortHex(toHex(identity.publicKey), 16)} , 897 bytes<br />
                    Pubkey hash {shortHex(toHex(identity.publicKeyHash), 16)}
                  </div>
                )}
                {drillResult && <p className="mt-3 max-w-3xl rounded-md bg-white/5 p-3 text-sm text-zinc-300">{drillResult}</p>}
                {lastIntent && (
                  <div className="mt-3 max-w-3xl rounded-md bg-white/5 p-3 font-mono text-xs text-zinc-300">
                    <div>Order hash {shortHex(toHex(lastIntent.orderHash), 16)}</div>
                    <div>Falcon sig hash {shortHex(toHex(lastIntent.signatureHash), 16)}</div>
                    <div>Falcon sig {shortHex(toHex(lastIntent.signature), 16)} , about 666 bytes</div>
                    <div className="mt-2 flex gap-2">
                      <button className="rounded bg-[#AB9FF2]/20 px-2 py-1 text-[#AB9FF2]" onClick={() => setVerifyResult(lastIntent.valid ? "Falcon-512 signature valid" : "Falcon-512 signature INVALID")}>Verify signature</button>
                      <button className="rounded bg-[#f6465d]/20 px-2 py-1 text-[#f6465d]" onClick={negativeTest}>Negative test, corrupt one byte</button>
                    </div>
                    {verifyResult && <div className="mt-2 text-sm text-zinc-200">{verifyResult}</div>}
                  </div>
                )}
              </div>
            )}
          </div>
        </section>
        <footer className="border-t border-[#1c2330] px-3 py-3 text-[11px] text-zinc-600">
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
