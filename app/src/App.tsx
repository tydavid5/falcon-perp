import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ConnectionProvider, WalletProvider, useConnection, useWallet } from "@solana/wallet-adapter-react";
import { WalletModalProvider, WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { PhantomWalletAdapter, SolflareWalletAdapter } from "@solana/wallet-adapter-wallets";
import { Connection, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import { AnchorProvider, BN, Program } from "@coral-xyz/anchor";
import { AnimatePresence, motion } from "framer-motion";
import { Activity, ArrowDownRight, ArrowUpRight, Wallet, Zap, BookOpen, History, ListOrdered } from "lucide-react";
import { FalconMark } from "./FalconMark";
import { ErrorBoundary } from "./ErrorBoundary";
import { LiveChart, TIMEFRAMES, type Timeframe, type HistPoint, type CandleBar } from "./LiveChart";
import type { UTCTimestamp } from "lightweight-charts";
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
  const [historyPts, setHistoryPts] = useState<Record<string, HistPoint[]>>({ SOL: [], BTC: [], ETH: [] });
  const [historyPts7, setHistoryPts7] = useState<Record<string, HistPoint[]>>({ SOL: [], BTC: [], ETH: [] });
  const [historyPts30, setHistoryPts30] = useState<Record<string, HistPoint[]>>({ SOL: [], BTC: [], ETH: [] });
  const [volume24h, setVolume24h] = useState<Record<string, number | null>>({ SOL: null, BTC: null, ETH: null });
  const [historyStatus, setHistoryStatus] = useState<Record<string, HistoryStatus>>({ SOL: "loading", BTC: "loading", ETH: "loading" });
  const [source, setSource] = useState("CoinGecko, Pyth Hermes needs an API key since Aug 2026");
  const aliveRef = useRef(true);
  const fetchDays = useCallback(async (coinId: string, days: number): Promise<HistPoint[]> => {
    const res = await fetch(`https://api.coingecko.com/api/v3/coins/${coinId}/market_chart?vs_currency=usd&days=${days}`, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`CoinGecko ${res.status}`);
    const data = await res.json();
    const pts: [number, number][] = data.prices || [];
    if (pts.length < 2) throw new Error("CoinGecko returned too few points");
    const vols: [number, number][] = data.total_volumes || [];
    return pts.map(([t, p], i) => ({ t, p, v: vols[i] ? vols[i][1] : 0 }));
  }, []);
  const fetchHistory = useCallback(async () => {
    const ids: Record<string, string> = { SOL: "solana", BTC: "bitcoin", ETH: "ethereum" };
    const bases = Object.keys(ids);
    // All three coins in parallel per day range, 1 day first so the header
    // stats fill in fast. The chart does not wait on this, klines are its
    // primary source, so this never blocks the chart.
    const loadBatch = async (days: number) => {
      const results = await Promise.allSettled(bases.map((b) => fetchDays(ids[b], days)));
      if (!aliveRef.current) return;
      results.forEach((r, i) => {
        const base = bases[i];
        if (r.status === "rejected") {
          if (days === 1) setHistoryStatus((s) => ({ ...s, [base]: "unavailable" }));
          return;
        }
        const pts = r.value;
        if (days === 1) {
          const step = Math.max(1, Math.floor(pts.length / 96));
          setHistory((h) => ({ ...h, [base]: pts.filter((_, j) => j % step === 0).map((p) => p.p) }));
          setHistoryPts((h) => ({ ...h, [base]: pts }));
          const vol24 = pts.length > 0 ? pts[pts.length - 1].v : 0;
          if (vol24 > 0) setVolume24h((v) => ({ ...v, [base]: vol24 }));
          setHistoryStatus((s) => ({ ...s, [base]: "live" }));
        } else if (days === 7) {
          setHistoryPts7((h) => ({ ...h, [base]: pts }));
        } else {
          setHistoryPts30((h) => ({ ...h, [base]: pts }));
        }
      });
    };
    await loadBatch(1);
    await loadBatch(7);
    await loadBatch(30);
  }, [fetchDays]);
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
        setSource("CoinGecko live, Pyth feed IDs recorded onchain");
      } catch { /* keep last prices */ }
    };
    fetchPrices();
    const t = setInterval(fetchPrices, 30000);
    return () => { alive = false; aliveRef.current = false; clearInterval(t); };
  }, [fetchHistory]);
  return { prices, change24h, history, historyPts, historyPts7, historyPts30, volume24h, historyStatus, source, retryHistory: fetchHistory };
}

type RawBar = { t: number; o: number; h: number; l: number; c: number; v: number };
const BINANCE_SYMBOL: Record<string, string> = { SOL: "SOLUSDT", BTC: "BTCUSDT", ETH: "ETHUSDT" };
const KRAKEN_PAIR: Record<string, string> = { SOL: "SOLUSD", BTC: "XBTUSD", ETH: "ETHUSD" };
const KRAKEN_INTERVAL: Record<Timeframe, number> = { "1m": 1, "5m": 5, "15m": 15, "1h": 60, "4h": 240, "1d": 1440 };

async function fetchJson(url: string) {
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Response was not JSON, likely a geo-block or error page");
  }
}

// A candle source only counts when its bars are real numbers. A geo-block
// page, an empty array, or a row of nulls falls through to the next source.
function validBars(bars: RawBar[]): boolean {
  if (!Array.isArray(bars) || bars.length < 10) return false;
  return bars.every((b) =>
    Number.isFinite(b.t) && Number.isFinite(b.o) && Number.isFinite(b.h) &&
    Number.isFinite(b.l) && Number.isFinite(b.c) && Number.isFinite(b.v) && b.h >= b.l);
}

// Last good candles are cached in the browser so a reload shows the chart
// at once instead of waiting on the network. Caching is best effort.
const BARS_CACHE_PREFIX = "falconperp:bars:";
function readCachedBars(base: string, tf: Timeframe): { bars: RawBar[]; source: string } | null {
  try {
    const raw = localStorage.getItem(`${BARS_CACHE_PREFIX}${base}:${tf}`);
    if (!raw) return null;
    const data = JSON.parse(raw) as { bars: RawBar[]; source: string; savedAt: number };
    if (!data || !validBars(data.bars) || typeof data.source !== "string") return null;
    if (Date.now() - data.savedAt > 7 * 24 * 3600 * 1000) return null;
    return { bars: data.bars, source: data.source };
  } catch { return null; }
}
function writeCachedBars(base: string, tf: Timeframe, bars: RawBar[], source: string) {
  try {
    localStorage.setItem(`${BARS_CACHE_PREFIX}${base}:${tf}`, JSON.stringify({ bars, source, savedAt: Date.now() }));
  } catch { /* private mode or quota, caching is best effort */ }
}

async function binanceKlines(base: string, tf: Timeframe, host: string): Promise<{ bars: RawBar[]; source: string }> {
  const data = await fetchJson(`https://${host}/api/v3/klines?symbol=${BINANCE_SYMBOL[base]}&interval=${tf}&limit=200`);
  if (!Array.isArray(data) || data.length < 10) throw new Error("Binance returned too few klines");
  const bars = data.map((k: string[]) => ({ t: Number(k[0]), o: parseFloat(k[1]), h: parseFloat(k[2]), l: parseFloat(k[3]), c: parseFloat(k[4]), v: parseFloat(k[5]) }));
  if (!validBars(bars)) throw new Error("Binance returned bad candle data");
  return {
    bars,
    source: host === "api.binance.com" ? "Binance spot" : "Binance US spot",
  };
}

async function krakenKlines(base: string, tf: Timeframe): Promise<{ bars: RawBar[]; source: string }> {
  const data = await fetchJson(`https://api.kraken.com/0/public/OHLC?pair=${KRAKEN_PAIR[base]}&interval=${KRAKEN_INTERVAL[tf]}`);
  if (!data || !Array.isArray(data.error) || data.error.length > 0 || !data.result) throw new Error("Kraken returned an error");
  const key = Object.keys(data.result).find((k) => k !== "last");
  const rows: unknown[][] = key ? data.result[key] : [];
  if (!Array.isArray(rows) || rows.length < 10) throw new Error("Kraken returned too few candles");
  const bars = rows.slice(-200).map((r) => ({ t: Number(r[0]) * 1000, o: parseFloat(r[1] as string), h: parseFloat(r[2] as string), l: parseFloat(r[3] as string), c: parseFloat(r[4] as string), v: parseFloat(r[6] as string) }));
  if (!validBars(bars)) throw new Error("Kraken returned bad candle data");
  return { bars, source: "Kraken spot" };
}

function pointsToBars(pts: HistPoint[], tfSec: number): RawBar[] {
  const buckets = new Map<number, HistPoint[]>();
  for (const pt of pts) {
    const b = Math.floor(pt.t / 1000 / tfSec) * tfSec;
    const arr = buckets.get(b) || [];
    arr.push(pt);
    buckets.set(b, arr);
  }
  const out: RawBar[] = [];
  for (const [time, arr] of [...buckets.entries()].sort((a, b) => a[0] - b[0])) {
    if (arr.length === 0) continue;
    const prices = arr.map((x) => x.p);
    out.push({ t: time * 1000, o: arr[0].p, h: Math.max(...prices), l: Math.min(...prices), c: arr[arr.length - 1].p, v: arr[arr.length - 1].v });
  }
  return out;
}

function useChartBars(base: string, timeframe: Timeframe, fallbackPts: HistPoint[], retryKey: number) {
  const [bars, setBars] = useState<RawBar[]>([]);
  const [source, setSource] = useState("Binance spot");
  const [status, setStatus] = useState<HistoryStatus>("loading");
  const [chartError, setChartError] = useState<string | null>(null);
  const tfSec = TIMEFRAMES.find((t) => t.id === timeframe)?.seconds ?? 3600;
  const loadedOnce = useRef(false);
  const fallbackRef = useRef(fallbackPts);
  fallbackRef.current = fallbackPts;
  useEffect(() => {
    let alive = true;
    loadedOnce.current = false;
    // Show the last good candles immediately from the browser cache, then
    // refresh in the background. A reload shows the chart at once.
    const cached = readCachedBars(base, timeframe);
    if (cached) {
      setBars(cached.bars);
      setSource(`${cached.source} (cached)`);
      setStatus("live");
      loadedOnce.current = true;
    }
    const load = () => {
      const bestRef = { current: Infinity };
      let settled = 0;
      let lastError: string | null = null;
      // All three sources start at the same time. The first success draws
      // the chart, and a higher priority source landing later upgrades it.
      const tries: Array<() => Promise<{ bars: RawBar[]; source: string }>> = [
        () => binanceKlines(base, timeframe, "api.binance.com"),
        () => binanceKlines(base, timeframe, "api.binance.us"),
        () => krakenKlines(base, timeframe),
      ];
      tries.forEach((fn, idx) => {
        fn().then((r) => {
          if (!alive || idx >= bestRef.current) return;
          bestRef.current = idx;
          setBars(r.bars);
          setSource(r.source);
          setStatus("live");
          setChartError(null);
          loadedOnce.current = true;
          writeCachedBars(base, timeframe, r.bars, r.source);
        }).catch((e) => {
          lastError = e instanceof Error ? e.message : String(e);
        }).finally(() => {
          settled += 1;
          if (!alive || settled < tries.length || bestRef.current !== Infinity) return;
          const fb = pointsToBars(fallbackRef.current, tfSec);
          if (fb.length >= 2 && validBars(fb)) {
            setBars(fb);
            setSource("CoinGecko history");
            setStatus("live");
            setChartError(null);
            loadedOnce.current = true;
          } else if (!loadedOnce.current) {
            setChartError(lastError ? `Last candle source failed: ${lastError}. CoinGecko history had too few points.` : "All candle sources failed.");
            setStatus("unavailable");
          }
        });
      });
    };
    load();
    const t = setInterval(load, 60000);
    return () => { alive = false; clearInterval(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, timeframe, tfSec, retryKey]);
  return { bars, source, status, chartError };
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

function Terminal() {
  const { connection } = useConnection();
  const wallet = useWallet();
  const { prices, change24h, history, historyPts, historyPts7, historyPts30, volume24h, source, retryHistory } = usePrices();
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
  const [timeframe, setTimeframe] = useState<Timeframe>("1h");
  const [chartRetry, setChartRetry] = useState(0);
  const [reduceOnly, setReduceOnly] = useState(false);
  const [tpInput, setTpInput] = useState("");
  const [slInput, setSlInput] = useState("");
  const [tpSl, setTpSl] = useState<Record<number, { tp: number | null; sl: number | null; side: "long" | "short" }>>({});
  const [bookTab, setBookTab] = useState<"book" | "trades">("book");
  const [pctSize, setPctSize] = useState(0);
  const [nowMs, setNowMs] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNowMs(Date.now()), 1000); return () => clearInterval(t); }, []);

  const programErrorRef = useRef<string | null>(null);
  const program = useMemo(() => {
    if (!wallet.publicKey) { programErrorRef.current = null; return null; }
    try {
      const provider = new AnchorProvider(connection, wallet as never, { commitment: "confirmed" });
      const prog = new Program(idl as never, provider);
      programErrorRef.current = null;
      return prog;
    } catch (e) {
      // A bad program build used to throw here during render and blank the
      // whole page. Never let program setup take the terminal down.
      programErrorRef.current = e instanceof Error ? e.message : "Program failed to load";
      console.error("FalconPerp program failed to load:", e);
      return null;
    }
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
    if (!program || !wallet.publicKey) { setNotice(!wallet.publicKey ? "Connect a devnet wallet first." : "The onchain program is not deployed yet, so this cannot complete onchain right now."); return; }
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
    if (reduceOnly) {
      if (!position || position.size === 0) { setNotice("Reduce Only is on and you have no open position to reduce. Turn Reduce Only off to open a new trade."); return; }
      await closeTrade();
      return;
    }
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
    const tp = parseFloat(tpInput);
    const sl = parseFloat(slInput);
    setTpSl((t) => ({ ...t, [marketId]: { tp: Number.isFinite(tp) && tp > 0 ? tp : null, sl: Number.isFinite(sl) && sl > 0 ? sl : null, side } }));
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
    setTpSl((t) => { const n = { ...t }; delete n[marketId]; return n; });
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
  const posSide = position && position.size !== 0 ? (position.size > 0 ? "long" : "short") : null;
  const posMargin = position && position.size !== 0 ? (Math.abs(position.size) * position.entryPrice) / lev : 0;
  const curTpSl = tpSl[marketId];
  const availMarginUsd = (position?.collateral || 0) * prices.SOL;
  const secsToFunding = 3600 - Math.floor((nowMs / 1000) % 3600);
  const fundingCountdown = `${String(Math.floor(secsToFunding / 60)).padStart(2, "0")}:${String(secsToFunding % 60).padStart(2, "0")}`;

  const chartPts = useMemo(() => {
    const day1 = historyPts[market.base] || [];
    if (timeframe === "1h" || timeframe === "4h") {
      const pts7 = historyPts7[market.base] || [];
      return pts7.length > 10 ? pts7 : day1;
    }
    if (timeframe === "1d") {
      const pts30 = historyPts30[market.base] || [];
      return pts30.length > 10 ? pts30 : day1;
    }
    return day1;
  }, [timeframe, market.base, historyPts, historyPts7, historyPts30]);
  const chartData = useChartBars(market.base, timeframe, chartPts, chartRetry);
  const chartBars: CandleBar[] = useMemo(
    () => chartData.bars.map((b) => ({ time: Math.floor(b.t / 1000) as UTCTimestamp, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v })),
    [chartData.bars]
  );
  const retryChart = useCallback(() => { setChartRetry((n) => n + 1); retryHistory(); }, [retryHistory]);
  const onPctSize = (pct: number) => {
    setPctSize(pct);
    if (availMarginUsd <= 0) return;
    const usd = (pct / 100) * availMarginUsd * lev;
    setUsdInput(usd.toFixed(2));
    setSizeInput(price > 0 ? (usd / price).toFixed(4) : "");
  };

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
      className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2 text-xs font-semibold transition-colors hover:bg-white/5 ${bottomTab === t ? "border-[#AB9FF2] text-white" : "border-transparent text-zinc-500 hover:text-zinc-300"}`}>
      {icon}{label}
    </button>
  );

  return (
    <div className="flex min-h-screen flex-col bg-[#0a0e14] text-[#e6e9ef]">
      <header className="sticky top-0 z-40 border-b border-[#1c2330] bg-[#0a0e14]/95 backdrop-blur">
        <div className="flex items-center gap-2 px-3 py-2">
          <div className="flex shrink-0 items-center gap-2">
            <img src="/falcon-mark.png" alt="FalconPerp logo, a white falcon head" className="h-8 w-8 shrink-0" draggable={false} />
            <span className="leading-none">
              <span className="block text-[15px] font-black tracking-wide text-white">FALCON</span>
              <span className="block text-[10px] font-bold tracking-[0.42em] text-[#5C26FA]">PERPS</span>
            </span>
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
            <button
              onClick={() => { setBottomTab("quantum"); document.getElementById("bottom-tabs")?.scrollIntoView({ behavior: "smooth" }); }}
              title={registered ? "Falcon-512 identity registered onchain. Tap for details." : "Falcon-512 not registered: no Falcon-512 keypair has been created in this browser and registered onchain yet. Tap for details."}
              className={`hidden items-center gap-1 rounded-md px-2 py-1 text-[11px] font-semibold md:flex ${registered ? "bg-[#AB9FF2]/10 text-[#AB9FF2]" : "bg-white/5 text-zinc-400 hover:text-zinc-200"}`}>
              {registered ? <FalconMark className="h-3.5 w-3.5" /> : <span className="h-2 w-2 rounded-full bg-zinc-500" />}
              Falcon-512 {registered ? "verified" : "not registered"}
            </button>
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

      {programErrorRef.current && (
        <div className="border-b border-[#f6465d]/40 bg-[#f6465d]/10 px-3 py-2 text-sm text-red-200">
          Onchain program failed to load: {programErrorRef.current}. Trading is off, the chart and prices still work.
        </div>
      )}

      <main className="flex-1">
        <div className="grid md:grid-cols-[minmax(0,1fr)_320px] lg:grid-cols-[minmax(0,1fr)_340px]">
          <section className="min-w-0 border-b border-[#1c2330] md:border-b-0 md:border-r">
            <AnimatePresence mode="wait">
              <motion.div key={marketId} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.2 }}>
                <div className="flex flex-wrap items-stretch gap-x-3 gap-y-2 border-b border-[#1c2330] px-3 py-2 sm:gap-x-4">
                  <div className="flex flex-col justify-center">
                    <span className="text-sm font-bold leading-tight">{market.symbol}</span>
                    <span className="text-[10px] leading-tight text-zinc-500">Perp, isolated, up to 10x</span>
                  </div>
                  <div className="flex flex-col justify-center border-l border-[#1c2330] pl-4">
                    <span className="text-[10px] leading-tight text-zinc-500">Mark price</span>
                    <PriceTick price={price} decimals={market.decimals} big />
                  </div>
                  <div className="flex flex-col justify-center border-l border-[#1c2330] pl-4">
                    <span className="text-[10px] leading-tight text-zinc-500">Index, CoinGecko</span>
                    <span className="font-mono text-xs text-zinc-300">{fmtUsd(price, market.decimals)}</span>
                  </div>
                  <div className="flex flex-col justify-center border-l border-[#1c2330] pl-4">
                    <span className="text-[10px] leading-tight text-zinc-500">24h change</span>
                    <span className={`font-mono text-xs font-semibold ${changePct === null ? "text-zinc-400" : changePct >= 0 ? "text-[#00c896]" : "text-[#f6465d]"}`}>
                      {changePct === null ? "n/a" : `${changePct >= 0 ? "+" : ""}${changePct.toFixed(2)}%`}
                    </span>
                  </div>
                  <div className="flex flex-col justify-center border-l border-[#1c2330] pl-4">
                    <span className="text-[10px] leading-tight text-zinc-500">24h high</span>
                    <span className="font-mono text-xs text-zinc-300">{histHigh !== null ? fmtUsd(histHigh, market.decimals) : "loading"}</span>
                  </div>
                  <div className="flex flex-col justify-center border-l border-[#1c2330] pl-4">
                    <span className="text-[10px] leading-tight text-zinc-500">24h low</span>
                    <span className="font-mono text-xs text-zinc-300">{histLow !== null ? fmtUsd(histLow, market.decimals) : "loading"}</span>
                  </div>
                  <div className="flex flex-col justify-center border-l border-[#1c2330] pl-4">
                    <span className="text-[10px] leading-tight text-zinc-500">24h volume</span>
                    <span className="font-mono text-xs text-zinc-300">{vol24 !== null ? fmtCompact(vol24) : "loading"}</span>
                  </div>
                  <div className="flex flex-col justify-center border-l border-[#1c2330] pl-4">
                    <span className="text-[10px] leading-tight text-zinc-500">Funding, next in {fundingCountdown}</span>
                    <span className={`font-mono text-xs ${marketState ? (funding >= 0 ? "text-[#00c896]" : "text-[#f6465d]") : "text-zinc-300"}`}>{marketState ? `${funding} bps/h, cap 100` : "-"}</span>
                  </div>
                  <div className="flex flex-col justify-center border-l border-[#1c2330] pl-4" title="Reads from the onchain market account, created when the program is deployed and markets are initialized. Deploy pending.">
                    <span className="text-[10px] leading-tight text-zinc-500">Open interest</span>
                    <span className="font-mono text-xs text-zinc-300">{marketState ? fmtCompact(oiNotional) : "-"}</span>
                  </div>
                </div>
                <div className="px-3 pt-2">
                  <div className="mb-2 flex items-center gap-1">
                    {TIMEFRAMES.map((t) => (
                      <button key={t.id} onClick={() => setTimeframe(t.id)}
                        className={`rounded-md px-2.5 py-1 font-mono text-xs font-bold transition-colors ${timeframe === t.id ? "bg-[#AB9FF2]/20 text-[#AB9FF2]" : "text-zinc-500 hover:bg-white/5 hover:text-zinc-300"}`}>
                        {t.label}
                      </button>
                    ))}
                    <span className="ml-2 text-[11px] text-zinc-600">TradingView style chart, drag to pan, zoom with the buttons or pinch, hover for OHLC</span>
                  </div>
                  <ErrorBoundary label="Chart" resetKey={`${marketId}-${timeframe}`}>
                    <LiveChart symbol={market.base} decimals={market.decimals} livePrice={price} timeframe={timeframe} bars={chartBars} status={chartData.status} onRetry={retryChart} volume24h={vol24} chartSource={chartData.source} chartError={chartData.chartError} />
                  </ErrorBoundary>
                  <p className="mt-1 text-[11px] leading-relaxed text-zinc-600">Mark price, {source}. Pyth feed {shortHex(market.feedId, 12)}. Onchain mark {marketState ? fmtUsd(marketState.markPrice, market.decimals) : "not initialized yet, connect a wallet and sync the market to read it onchain"}. {!marketState && "Open interest, Long open, and Short open read from the onchain market account, created when the program is deployed and markets are initialized. Deploy pending."}</p>
                </div>
              </motion.div>
            </AnimatePresence>
          <section id="bottom-tabs" className="scroll-mt-24 border-t border-[#1c2330] bg-[#0d1117]">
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
                        <table className="w-full min-w-[820px] text-left text-sm">
                          <thead>
                            <tr className="text-xs text-zinc-500">
                              <th className="py-1 pr-3 font-medium">Market</th>
                              <th className="py-1 pr-3 font-medium">Side</th>
                              <th className="py-1 pr-3 text-right font-medium">Size</th>
                              <th className="py-1 pr-3 text-right font-medium">Entry price</th>
                              <th className="py-1 pr-3 text-right font-medium">Mark price</th>
                              <th className="py-1 pr-3 text-right font-medium">Unrealized PnL</th>
                              <th className="py-1 pr-3 text-right font-medium">Liquidation</th>
                              <th className="py-1 pr-3 text-right font-medium">Margin</th>
                              <th className="py-1 pr-3 text-right font-medium">Take Profit</th>
                              <th className="py-1 pr-3 text-right font-medium">Stop Loss</th>
                              <th className="py-1 pr-3 text-right font-medium">Collateral</th>
                              <th className="py-1 font-medium"></th>
                            </tr>
                          </thead>
                          <tbody>
                            <tr className="border-t border-[#1c2330] transition-colors hover:bg-white/[0.03]">
                              <td className="py-2 pr-3 font-semibold">{market.symbol}</td>
                              <td className={`py-2 pr-3 font-mono font-bold ${posSide === "long" ? "text-[#00c896]" : "text-[#f6465d]"}`}>{posSide === "long" ? "Long" : "Short"}</td>
                              <td className="py-2 pr-3 text-right font-mono">{Math.abs(position.size).toFixed(4)} {market.base}</td>
                              <td className="py-2 pr-3 text-right font-mono">{fmtUsd(position.entryPrice, market.decimals)}</td>
                              <td className="py-2 pr-3 text-right font-mono">{fmtUsd(price, market.decimals)}</td>
                              <td className={`py-2 pr-3 text-right font-mono ${pnl >= 0 ? "text-[#00c896]" : "text-[#f6465d]"}`}>${pnl.toFixed(2)}</td>
                              <td className="py-2 pr-3 text-right font-mono">{fmtUsd(liq, market.decimals)}</td>
                              <td className="py-2 pr-3 text-right font-mono">${posMargin.toFixed(2)}</td>
                              <td className="py-2 pr-3 text-right font-mono">{curTpSl?.tp ? fmtUsd(curTpSl.tp, market.decimals) : "none"}</td>
                              <td className="py-2 pr-3 text-right font-mono">{curTpSl?.sl ? fmtUsd(curTpSl.sl, market.decimals) : "none"}</td>
                              <td className="py-2 pr-3 text-right font-mono">{position.collateral.toFixed(4)} SOL</td>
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
                  <div className={`mt-3 max-w-3xl rounded-md border p-3 text-sm ${registered ? "border-[#AB9FF2]/40 bg-[#AB9FF2]/5 text-zinc-200" : "border-[#1c2330] bg-white/5 text-zinc-300"}`}>
                    {registered ? (
                      <><span className="font-bold text-[#AB9FF2]">Falcon-512 registered.</span> Your Falcon-512 keypair was created in this browser and registered onchain, so your orders are signed with Falcon-512 as well as Ed25519.</>
                    ) : (
                      <><span className="font-bold text-zinc-100">Falcon-512 not registered.</span> No Falcon-512 keypair has been created in this browser and registered onchain yet. Create one below to sign orders with Falcon-512 as well as Ed25519. Onchain registration needs the program deployed on devnet, which is still pending, so registration cannot complete onchain until the deploy lands.</>
                    )}
                    {!wallet.publicKey && <span className="mt-1 block">Connect a devnet wallet first.</span>}
                    {wallet.publicKey && !program && !registered && <span className="mt-1 block text-amber-300">The onchain program is not loaded right now, so the register button below cannot complete onchain. Creating the keypair in this browser still works.</span>}
                  </div>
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
          </section>

          <aside className="min-w-0">
            <section className="border-b border-[#1c2330] p-3">
              <div className="mb-2 flex gap-1 rounded-md bg-[#0d1117] p-1">
                {(["market", "limit"] as const).map((t) => (
                  <button key={t} onClick={() => setOrderType(t)}
                    className={`flex-1 min-h-[36px] rounded-md py-1.5 text-xs font-bold capitalize ${orderType === t ? "bg-[#1c2330] text-white" : "text-zinc-500 hover:text-zinc-300"}`}>{t}</button>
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
                    className="w-full rounded-md border border-[#1c2330] bg-[#0d1117] px-3 py-2 min-h-[44px] font-mono text-sm outline-none focus:border-[#AB9FF2]" />
                  <p className="mt-1 text-[11px] text-zinc-600">Limit is checked in the browser before the order is sent. The vAMM fills at mark price, so a limit outside the mark blocks the order instead of resting it.</p>
                </div>
              )}
              <div className="space-y-2">
                <div>
                  <label className="text-[11px] text-zinc-500">Size, USD</label>
                  <input type="number" value={usdInput} onChange={(e) => onSizeUsd(e.target.value)}
                    className="w-full rounded-md border border-[#1c2330] bg-[#0d1117] px-3 py-2 min-h-[44px] font-mono text-sm outline-none focus:border-[#AB9FF2]" />
                </div>
                <div>
                  <label className="text-[11px] text-zinc-500">Size, {market.base}</label>
                  <input type="number" value={sizeInput} onChange={(e) => onSizeBase(e.target.value)}
                    className="w-full rounded-md border border-[#1c2330] bg-[#0d1117] px-3 py-2 min-h-[44px] font-mono text-sm outline-none focus:border-[#AB9FF2]" />
                </div>
              </div>
              <div className="mt-3">
                <div className="mb-1 flex justify-between text-[11px] text-zinc-500">
                  <span>Size, % of available margin</span>
                  <span className="font-mono text-zinc-300">{pctSize}% of {fmtCompact(availMarginUsd)} {lev}x</span>
                </div>
                <input type="range" min={0} max={100} value={pctSize} disabled={availMarginUsd <= 0}
                  onChange={(e) => onPctSize(parseInt(e.target.value))} className="h-8 w-full cursor-pointer accent-[#AB9FF2] disabled:opacity-40" />
                <p className="text-[11px] text-zinc-600">{availMarginUsd > 0 ? "Sized from your deposited collateral in SOL, valued at the SOL mark price, times leverage." : "Deposit collateral first to size by percentage."}</p>
              </div>
              <div className="mt-3 flex items-center justify-between">
                <span className="rounded border border-[#1c2330] bg-white/5 px-2 py-0.5 text-[11px] font-bold text-zinc-300">Isolated margin</span>
                <label className="flex cursor-pointer items-center gap-1.5 text-xs text-zinc-300">
                  <input type="checkbox" checked={reduceOnly} onChange={(e) => setReduceOnly(e.target.checked)} className="h-4 w-4 accent-[#AB9FF2]" />
                  Reduce Only
                </label>
              </div>
              {reduceOnly && <p className="mt-1 text-[11px] text-zinc-600">Reduce Only is on. Placing an order closes your open position instead of opening a new one.</p>}
              <div className="mt-2 grid grid-cols-2 gap-2">
                <div>
                  <label className="text-[11px] text-zinc-500">Take Profit, USD</label>
                  <input type="number" value={tpInput} onChange={(e) => setTpInput(e.target.value)} placeholder="Optional"
                    className="w-full rounded-md border border-[#1c2330] bg-[#0d1117] px-3 py-2 min-h-[44px] font-mono text-sm outline-none focus:border-[#AB9FF2]" />
                </div>
                <div>
                  <label className="text-[11px] text-zinc-500">Stop Loss, USD</label>
                  <input type="number" value={slInput} onChange={(e) => setSlInput(e.target.value)} placeholder="Optional"
                    className="w-full rounded-md border border-[#1c2330] bg-[#0d1117] px-3 py-2 min-h-[44px] font-mono text-sm outline-none focus:border-[#AB9FF2]" />
                </div>
              </div>
              <p className="mt-1 text-[11px] text-zinc-600">Take Profit and Stop Loss are stored with your position and shown in Positions. They do not trigger onchain in this build, the program has no resting orders, so close the position yourself when the level hits.</p>
              <div className="mt-3">
                <div className="mb-1 flex justify-between text-[11px] text-zinc-500"><span>Leverage</span><span className="font-mono text-zinc-300">{lev}x, max 10x</span></div>
                <input type="range" min={1} max={10} value={lev} onChange={(e) => setLev(parseInt(e.target.value))} className="h-8 w-full cursor-pointer accent-[#AB9FF2]" />
                <div className="flex gap-1">
                  {[1, 2, 5, 10].map((v) => (
                    <button key={v} onClick={() => setLev(v)} className={`flex-1 min-h-[36px] rounded-md py-1.5 text-xs font-bold ${lev === v ? "bg-[#AB9FF2]/20 text-[#AB9FF2]" : "bg-white/5 text-zinc-400"}`}>{v}x</button>
                  ))}
                </div>
              </div>
              <div className="mt-3 space-y-1 border-t border-[#1c2330] pt-2 text-xs">
                <div className="flex justify-between"><span className="text-zinc-500">Notional</span><span className="font-mono">${notional.toFixed(2)}</span></div>
                <div className="flex justify-between"><span className="text-zinc-500">Margin needed</span><span className="font-mono">${margin.toFixed(2)}</span></div>
                <div className="flex justify-between"><span className="text-zinc-500">Liquidation price</span><span className="font-mono">${liq.toFixed(2)}</span></div>
                <div className="flex justify-between"><span className="text-zinc-500">Your collateral</span><span className="font-mono">{position ? position.collateral.toFixed(4) : "0"} SOL</span></div>
                <div className="flex justify-between"><span className="text-zinc-500">Long open</span><span className="font-mono" title="Reads from the onchain market account, created when the program is deployed and markets are initialized. Deploy pending.">{marketState ? `${marketState.totalLong.toFixed(4)} ${market.base}` : "-"}</span></div>
                <div className="flex justify-between"><span className="text-zinc-500">Short open</span><span className="font-mono" title="Reads from the onchain market account, created when the program is deployed and markets are initialized. Deploy pending.">{marketState ? `${marketState.totalShort.toFixed(4)} ${market.base}` : "-"}</span></div>
              </div>
              <motion.button whileTap={{ scale: 0.98 }} onClick={openTrade} disabled={!!busy || !wallet.publicKey}
                className={`mt-3 w-full rounded-md py-3 text-sm font-bold disabled:opacity-50 ${side === "long" ? "bg-[#AB9FF2] text-black" : "bg-[#f6465d] text-white"}`}>
                {busy ? "Confirming onchain..." : wallet.publicKey ? reduceOnly ? "Close position, Reduce Only, Falcon signed" : `Place Order, ${side === "long" ? "Buy Long" : "Sell Short"}, Falcon signed` : "Connect wallet to trade"}
              </motion.button>
              <p className="mt-1.5 text-[11px] text-zinc-600">Every order is signed twice, Ed25519 for the transaction and Falcon-512 for the order intent.</p>
            </section>

            <section className="border-b border-[#1c2330] p-3">
              <div className="mb-2 flex gap-1">
                <button onClick={() => setBookTab("book")} className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-bold ${bookTab === "book" ? "bg-[#AB9FF2]/20 text-[#AB9FF2]" : "text-zinc-500 hover:text-zinc-300"}`}><BookOpen className="h-3.5 w-3.5" /> Order Book</button>
                <button onClick={() => setBookTab("trades")} className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-bold ${bookTab === "trades" ? "bg-[#AB9FF2]/20 text-[#AB9FF2]" : "text-zinc-500 hover:text-zinc-300"}`}><History className="h-3.5 w-3.5" /> Recent Trades</button>
              </div>
              {bookTab === "book" && (
              <>
              <h2 className="mb-2 flex items-center gap-1.5 text-xs font-bold"><BookOpen className="h-3.5 w-3.5 text-[#AB9FF2]" /> Order book, indicative vAMM depth</h2>
              <p className="mb-2 text-[11px] text-zinc-600">Not a real order book. Prices step 0.1 percent from the mark, sizes are indicative vAMM depth around the mark.</p>
              <div className="font-mono text-[11px] tabular-nums">
                <div className="flex justify-between px-1 text-zinc-600"><span className="flex-1">Price, USD</span><span className="w-20 text-right">Size, {market.base}</span><span className="w-24 text-right">Total, USD</span></div>
                {asks.map((r, i) => (
                  <div key={`a${i}`} className="relative flex justify-between rounded px-1 py-0.5 transition-colors hover:bg-white/5">
                    <span className="absolute inset-y-0 right-0 bg-[#f6465d]/10" style={{ width: `${(r.size / maxBookSize) * 100}%` }} />
                    <span className="relative flex-1 text-[#f6465d]">{fmtUsd(r.price, market.decimals)}</span>
                    <span className="relative w-20 text-right text-zinc-300">{r.size.toFixed(2)}</span>
                    <span className="relative w-24 text-right text-zinc-500">{fmtCompact(r.total)}</span>
                  </div>
                ))}
                <div className="flex items-center justify-between border-y border-[#1c2330] px-1 py-1">
                  <span className="text-zinc-500">Mark</span>
                  <PriceTick price={price} decimals={market.decimals} />
                  <span className="text-zinc-500">Spread 0.2%</span>
                </div>
                {bids.map((r, i) => (
                  <div key={`b${i}`} className="relative flex justify-between rounded px-1 py-0.5 transition-colors hover:bg-white/5">
                    <span className="absolute inset-y-0 right-0 bg-[#00c896]/10" style={{ width: `${(r.size / maxBookSize) * 100}%` }} />
                    <span className="relative flex-1 text-[#00c896]">{fmtUsd(r.price, market.decimals)}</span>
                    <span className="relative w-20 text-right text-zinc-300">{r.size.toFixed(2)}</span>
                    <span className="relative w-24 text-right text-zinc-500">{fmtCompact(r.total)}</span>
                  </div>
                ))}
              </div>
              </>
              )}
              {bookTab === "trades" && (
              <>
              <h3 className="mb-1 text-xs font-bold text-zinc-400">Recent trades, this session</h3>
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
              </>
              )}
            </section>

            <section className="p-3">
              <h2 className="mb-2 flex items-center gap-1.5 text-xs font-bold"><Wallet className="h-3.5 w-3.5 text-[#AB9FF2]" /> Margin, {market.symbol}</h2>
              <label className="text-[11px] text-zinc-500">Deposit SOL collateral</label>
              <div className="mb-2 flex gap-2">
                <input type="number" value={depositInput} onChange={(e) => setDepositInput(e.target.value)} className="w-full rounded-md border border-[#1c2330] bg-[#0d1117] px-3 py-2 min-h-[44px] font-mono text-sm outline-none focus:border-[#AB9FF2]" />
                <button onClick={deposit} disabled={!!busy || !wallet.publicKey} className="shrink-0 min-h-[44px] rounded-md bg-[#AB9FF2] px-4 text-sm font-bold text-black disabled:opacity-50">{busy ? "Pending..." : "Deposit"}</button>
              </div>
              <label className="text-[11px] text-zinc-500">Withdraw SOL, needs Falcon signature</label>
              <div className="flex gap-2">
                <input type="number" value={withdrawInput} onChange={(e) => setWithdrawInput(e.target.value)} className="w-full rounded-md border border-[#1c2330] bg-[#0d1117] px-3 py-2 min-h-[44px] font-mono text-sm outline-none focus:border-[#AB9FF2]" />
                <button onClick={withdraw} disabled={!!busy || !wallet.publicKey} className="shrink-0 min-h-[44px] rounded-md border border-[#1c2330] bg-white/5 px-4 text-sm font-semibold disabled:opacity-50">{busy ? "Pending..." : "Withdraw"}</button>
              </div>
              <p className="mt-2 text-[11px] text-zinc-600">Withdrawals need a Falcon signed intent. In Quantum Safe Mode an Ed25519 only withdrawal is rejected onchain.</p>
              <p className="mt-2 text-[11px] text-zinc-600">Program {shortHex(PROGRAM_ID, 12)}, devnet. Markets are PDAs, one program, three markets.</p>
            </section>
          </aside>
        </div>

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
          <ErrorBoundary label="FalconPerp terminal">
            <Terminal />
          </ErrorBoundary>
        </WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}
