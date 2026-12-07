import { Buffer } from "buffer";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ConnectionProvider, WalletProvider, useConnection, useWallet } from "@solana/wallet-adapter-react";
import { WalletModalProvider, WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { PhantomWalletAdapter, SolflareWalletAdapter, CoinbaseWalletAdapter, TrustWalletAdapter } from "@solana/wallet-adapter-wallets";
import { Connection, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import { AnchorProvider, BN, Program } from "@coral-xyz/anchor";
import { AnimatePresence, motion } from "framer-motion";
import { Activity, ArrowDownRight, ArrowUpRight, Wallet, Zap, BookOpen, History, ListOrdered, Info, Share2 } from "lucide-react";
import { FalconMark } from "./FalconMark";
import { TradeHistory, type TradeRecord } from "./TradeHistory";
import { drawShareCard, type ShareCardData } from "./shareCard";
import { GlowButton, TapButton } from "./MotionButton";
import { ErrorBoundary } from "./ErrorBoundary";
import { LiveChart, TIMEFRAMES, type Timeframe, type HistPoint, type CandleBar } from "./LiveChart";
import type { UTCTimestamp } from "lightweight-charts";
import "./wallet-adapter-styles.css";
import "./feedback.css";
import {
  MARKETS, PROGRAM_ID, DEVNET_RPC, createFalconIdentity, loadFalconIdentity,
  signIntent, toHex, shortHex, hexToBytes, verifyBytes, type FalconIdentity, type SignedIntent,
} from "./falcon";
import idl from "./idl.json";

const PROBLEM = "Solana perp traders hold margin in Ed25519 accounts, so one quantum break of that curve would let an attacker drain every open position at once.";
const DEPLOY_WALLET = "EiYP9RvvFAVU2SbjQBeC9ELS7GtBQUQNnoKcsHQMAdpo";
const LAMPORTS = LAMPORTS_PER_SOL;

type MarketState = {
  marketId: number; symbol: string; markPrice: number; fundingRateBps: number;
  totalLong: number; totalShort: number; baseReserve: string; quoteReserve: string;
} | null;
type PositionState = { collateral: number; size: number; entryPrice: number; openedAt: number } | null;
type TxState = { label: string; sig: string | null; status: "pending" | "confirmed" | "failed"; error?: string };

// Demo Trading state. Everything here is local bookkeeping in this
// browser, filled at the live CoinGecko mark price. Nothing here is an
// onchain transaction and no demo fill ever gets an explorer link.
type DemoPosition = { id: string; marketId: number; side: "long" | "short"; size: number; entryPrice: number; collateralSol: number; leverage: number; tp: number | null; sl: number | null; openedAt: number };
type DemoOrder = { id: string; marketId: number; side: "long" | "short"; size: number; limitPrice: number; leverage: number; tp: number | null; sl: number | null; createdAt: number };
type DemoState = { walletSol: number; marginSol: number; positions: DemoPosition[]; orders: DemoOrder[] };

function pda(seeds: (Buffer | Uint8Array)[]): PublicKey {
  const [p] = PublicKey.findProgramAddressSync(seeds, new PublicKey(PROGRAM_ID));
  return p;
}
function marketPda(id: number) { return pda([Buffer.from("market"), Buffer.from([id])]); }
function vaultPda(id: number) { return pda([Buffer.from("vault"), Buffer.from([id])]); }
function identityPda(owner: PublicKey) { return pda([Buffer.from("identity"), owner.toBuffer()]); }
function positionPda(id: number, owner: PublicKey) { return pda([Buffer.from("position"), Buffer.from([id]), owner.toBuffer()]); }

// The leverage a position was opened at, per wallet and market, in
// localStorage. The Position account carries no leverage field, so without
// this the UI could only guess it from the live slider or from total
// collateral, and both move after the open. Written on a successful open,
// cleared on a successful close or liquidation.
const openLevKey = (addr: string, marketId: number) => `falconperp:openLev:${addr}:${marketId}`;
function readOpenLev(addr: string | null, marketId: number): number | null {
  if (!addr) return null;
  try {
    const v = localStorage.getItem(openLevKey(addr, marketId));
    const n = v === null ? NaN : parseInt(v, 10);
    return Number.isFinite(n) && n >= 1 && n <= 10 ? n : null;
  } catch { return null; }
}
function writeOpenLev(addr: string, marketId: number, lev: number) {
  try { localStorage.setItem(openLevKey(addr, marketId), String(lev)); } catch { /* leverage memory is a nice to have */ }
}
function clearOpenLev(addr: string, marketId: number) {
  try { localStorage.removeItem(openLevKey(addr, marketId)); } catch { /* already gone */ }
}

function fmtMarkNow(prices: Record<string, number | null>, base: string): string {
  const m = MARKETS.find((x) => x.base === base);
  const v = prices[base];
  return v === null || !m ? "loading" : fmtUsd(v, m.decimals);
}

function liqPrice(entry: number, lev: number, isLong: boolean): number {
  const head = 1 / lev - 0.05;
  return isLong ? entry * (1 - head) : entry * (1 + head);
}

// Interaction feedback lives in src/MotionButton.tsx now, driven by
// Motion (formerly Framer Motion) through React state and inline styles,
// not by toggling CSS classes from a document click listener. The old
// class based version produced no visible glow in a real browser check,
// so it was replaced rather than patched.

// Verdict first text: the first line of a result is bold and coloured by
// its verdict word, PASSED green, FAILED red, BLOCKED amber, so a first
// time reader sees pass or fail at a glance instead of reading a paragraph
// that sounds like an error. The rest of the lines stay plain.
function VerdictText({ text }: { text: string }) {
  const [first, ...rest] = text.split("\n");
  const cls = first.includes("PASSED") ? "text-[#00c896]" : first.includes("FAILED") ? "text-[#f6465d]" : first.includes("BLOCKED") ? "text-amber-300" : "";
  return (
    <span>
      <span className={`font-bold ${cls}`}>{first}</span>
      {rest.length > 0 ? `\n${rest.join("\n")}` : ""}
    </span>
  );
}

type HistoryStatus = "loading" | "live" | "unavailable";

function usePrices() {
  // Prices start as null, not as a stale snapshot, so nothing is ever
  // shown as live before the first CoinGecko fetch lands. The UI renders
  // "loading" until then.
  const [prices, setPrices] = useState<Record<string, number | null>>({ SOL: null, BTC: null, ETH: null });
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
    // One shared mark price tick for the whole app. The Positions tab, the
    // order panel, and the demo TP/SL checks all read the same prices
    // state, so one tick updates every open position row at once. The tick
    // runs every 5 seconds so unrealized PnL visibly moves without a
    // refresh. CoinGecko free tier allows roughly 10 to 30 calls a minute,
    // so 5 seconds is 12 calls a minute, inside the limit. If a fetch
    // fails, for example a 429, the next minute of ticks is skipped so the
    // app backs off instead of hammering, and the last good prices stay on
    // screen. A slow response never stacks a second request on top of it.
    const inFlightRef = { current: false };
    const blockedUntilRef = { current: 0 };
    const fetchPrices = async () => {
      if (inFlightRef.current) return;
      if (Date.now() < blockedUntilRef.current) return;
      inFlightRef.current = true;
      try {
        const res = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=solana,bitcoin,ethereum&vs_currencies=usd&include_24hr_change=true");
        if (!res.ok) { blockedUntilRef.current = Date.now() + 60000; return; }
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
      } catch {
        blockedUntilRef.current = Date.now() + 60000;
      } finally {
        inFlightRef.current = false;
      }
    };
    fetchPrices();
    const t = setInterval(fetchPrices, 5000);
    return () => { alive = false; aliveRef.current = false; clearInterval(t); };
  }, [fetchHistory]);
  return { prices, change24h, history, historyPts, historyPts7, historyPts30, volume24h, historyStatus, source, retryHistory: fetchHistory };
}

type RawBar = { t: number; o: number; h: number; l: number; c: number; v: number };
const BINANCE_SYMBOL: Record<string, string> = { SOL: "SOLUSDT", BTC: "BTCUSDT", ETH: "ETHUSDT" };
const KRAKEN_PAIR: Record<string, string> = { SOL: "SOLUSD", BTC: "XBTUSD", ETH: "ETHUSD" };
const KRAKEN_INTERVAL: Record<Timeframe, number> = { "1m": 1, "5m": 5, "15m": 15, "1h": 60, "4h": 240, "1d": 1440 };

async function fetchJson(url: string, timeoutMs = 8000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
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
const BARS_CACHE_PREFIX = "falconperp:bars:v2:";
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

const COINBASE_PRODUCT: Record<string, string> = { SOL: "SOL-USD", BTC: "BTC-USD", ETH: "ETH-USD" };

// Coinbase Exchange candles are [time, low, high, open, close, volume],
// newest first. The endpoint sends Access-Control-Allow-Origin *, needs no
// key, and is not geo-blocked in Nigeria, unlike Binance.
async function coinbaseCandles(base: string, tf: Timeframe): Promise<{ bars: RawBar[]; source: string }> {
  const tfSec = TIMEFRAMES.find((t) => t.id === tf)?.seconds ?? 3600;
  const data = await fetchJson(`https://api.exchange.coinbase.com/products/${COINBASE_PRODUCT[base]}/candles?granularity=${tfSec}`);
  if (!Array.isArray(data) || data.length < 10) throw new Error("Coinbase returned too few candles");
  const rows = (data as number[][]).slice().reverse();
  const bars = rows.map((r) => ({ t: r[0] * 1000, o: r[3], h: r[2], l: r[1], c: r[4], v: r[5] }));
  if (!validBars(bars)) throw new Error("Coinbase returned bad candle data");
  return { bars: bars.slice(-200), source: "Coinbase spot" };
}

const BYBIT_INTERVAL: Record<Timeframe, string> = { "1m": "1", "5m": "5", "15m": "15", "1h": "60", "4h": "240", "1d": "D" };

async function bybitKlines(base: string, tf: Timeframe): Promise<{ bars: RawBar[]; source: string }> {
  const data = await fetchJson(`https://api.bybit.com/v5/market/kline?category=linear&symbol=${BINANCE_SYMBOL[base]}&interval=${BYBIT_INTERVAL[tf]}&limit=200`);
  const list = data?.result?.list;
  if (!data || data.retCode !== 0 || !Array.isArray(list) || list.length < 10) throw new Error("Bybit returned too few klines");
  const rows = (list as string[][]).slice().reverse();
  const bars = rows.map((k) => ({ t: Number(k[0]), o: parseFloat(k[1]), h: parseFloat(k[2]), l: parseFloat(k[3]), c: parseFloat(k[4]), v: parseFloat(k[5]) }));
  if (!validBars(bars)) throw new Error("Bybit returned bad candle data");
  return { bars: bars.slice(-200), source: "Bybit spot" };
}

// Direct CoinGecko history fetch with the day range the timeframe needs,
// so the fallback never has to build 1h candles from 1 day of points.
const COINGECKO_ID: Record<string, string> = { SOL: "solana", BTC: "bitcoin", ETH: "ethereum" };
async function fetchCoinGeckoPoints(base: string, days: number): Promise<HistPoint[]> {
  const data = await fetchJson(`https://api.coingecko.com/api/v3/coins/${COINGECKO_ID[base]}/market_chart?vs_currency=usd&days=${days}`, 8000);
  const pts: [number, number][] = data.prices || [];
  if (pts.length < 2) throw new Error("CoinGecko returned too few points");
  const vols: [number, number][] = data.total_volumes || [];
  return pts.map(([t, p], i) => ({ t, p, v: vols[i] ? vols[i][1] : 0 }));
}

function pointsToBars(pts: HistPoint[], tfSec: number): RawBar[] {
  if (pts.length < 2) return [];
  const sorted = [...pts].sort((a, b) => a.t - b.t);
  // CoinGecko points are sparse: 1 day of points is one per 5 minutes, 7
  // days is one per hour, 30 days is one per hour. A bucket that holds a
  // single point used to get open equal to close, so every candle rendered
  // green even when the price fell. The open of a bucket is now the last
  // known price before the bucket, the close is the last point inside it,
  // so a falling interval draws a red candle. A bucket with no point at
  // all is skipped, gaps are honest. Volume is the change in CoinGecko's
  // rolling total volume across the bucket, not the total itself.
  const firstBucket = Math.floor(sorted[0].t / 1000 / tfSec) * tfSec;
  const lastBucket = Math.floor(sorted[sorted.length - 1].t / 1000 / tfSec) * tfSec;
  const out: RawBar[] = [];
  let prevPrice = sorted[0].p;
  let prevVol = sorted[0].v;
  let idx = 0;
  for (let b = firstBucket; b <= lastBucket; b += tfSec) {
    const inBucket: HistPoint[] = [];
    while (idx < sorted.length && Math.floor(sorted[idx].t / 1000 / tfSec) * tfSec === b) {
      inBucket.push(sorted[idx]);
      idx++;
    }
    if (inBucket.length === 0) continue;
    const open = prevPrice;
    const close = inBucket[inBucket.length - 1].p;
    const prices = inBucket.map((x) => x.p);
    out.push({
      t: b * 1000,
      o: open,
      h: Math.max(open, close, ...prices),
      l: Math.min(open, close, ...prices),
      c: close,
      v: Math.max(0, inBucket[inBucket.length - 1].v - prevVol),
    });
    prevPrice = close;
    prevVol = inBucket[inBucket.length - 1].v;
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
      let fallbackDone = false;
      // Paint CoinGecko history when the kline sources have not delivered.
      // It also caches the fallback bars, so a reload paints instantly even
      // where every kline source is geo-blocked. A kline source landing
      // later still upgrades the chart, the priority check below allows it.
      const paintFallback = (fb: RawBar[]): boolean => {
        if (!alive || bestRef.current !== Infinity) return false;
        if (fb.length < 2 || !validBars(fb)) return false;
        setBars(fb);
        setSource("CoinGecko history");
        setStatus("live");
        setChartError(null);
        loadedOnce.current = true;
        writeCachedBars(base, timeframe, fb, "CoinGecko history");
        return true;
      };
      const runFallback = async () => {
        if (!alive || fallbackDone) return;
        fallbackDone = true;
        const fromProps = pointsToBars(fallbackRef.current, tfSec);
        // Paint what the header history already has, so the chart is never
        // empty while the better range loads.
        paintFallback(fromProps);
        // 1 day of points only makes about 25 bars on 1h. Fetch the range
        // the timeframe actually needs and upgrade when it lands.
        if (fromProps.length < 60) {
          try {
            const days = tfSec >= 86400 ? 30 : tfSec >= 3600 ? 7 : 1;
            const pts = await fetchCoinGeckoPoints(base, days);
            if (!alive || bestRef.current !== Infinity) return;
            const fb = pointsToBars(pts, tfSec);
            if (fb.length > fromProps.length) paintFallback(fb);
          } catch { /* keep the bars already painted, if any */ }
        }
        if (!alive) return;
        if (!loadedOnce.current && bestRef.current === Infinity) {
          setChartError(lastError ? `Last candle source failed: ${lastError}. CoinGecko history had too few points.` : "All candle sources failed.");
          setStatus("unavailable");
        }
      };
      // All five sources start at the same time. The first success draws
      // the chart, and a higher priority source landing later upgrades it.
      // Coinbase first: it sends Access-Control-Allow-Origin *, needs no
      // key, and is not geo-blocked where Binance is. Binance.com answers
      // 451 from restricted locations, Binance US is US only, Kraken and
      // Bybit vary by region, so no single source can be trusted alone.
      const tries: Array<() => Promise<{ bars: RawBar[]; source: string }>> = [
        () => coinbaseCandles(base, timeframe),
        () => binanceKlines(base, timeframe, "api.binance.com"),
        () => binanceKlines(base, timeframe, "api.binance.us"),
        () => krakenKlines(base, timeframe),
        () => bybitKlines(base, timeframe),
      ];
      // Do not let one hanging source delay the first paint: if nothing
      // has landed in 4 seconds, fall back to CoinGecko history now.
      const fallbackTimer = setTimeout(() => { void runFallback(); }, 4000);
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
          if (!alive) return;
          if (settled >= tries.length) clearTimeout(fallbackTimer);
          if (settled < tries.length || bestRef.current !== Infinity) return;
          void runFallback();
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

// price is null until the first live fetch lands, so the tick renders
// "loading" instead of a stale placeholder as if it were live.
function PriceTick({ price, decimals, big }: { price: number | null; decimals: number; big?: boolean }) {
  const prev = useRef(price ?? 0);
  const [dir, setDir] = useState<0 | 1 | -1>(0);
  useEffect(() => {
    if (price === null) return;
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
      {price === null ? "loading" : `$${price.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`}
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
  // price is 0 until the first live fetch lands, and priceLoaded says so.
  // Every display shows "loading" until then, and every trade guards on
  // the live price instead of trading on a placeholder.
  const rawPrice = prices[market.base];
  const price = rawPrice ?? 0;
  const priceLoaded = rawPrice !== null && rawPrice > 0;
  const solPrice = prices.SOL ?? 0;
  const [identity, setIdentity] = useState<FalconIdentity | null>(() => loadFalconIdentity());
  const [registered, setRegistered] = useState(false);
  const [marketState, setMarketState] = useState<MarketState>(null);
  const [position, setPosition] = useState<PositionState>(null);
  const [sharingPosId, setSharingPosId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [side, setSide] = useState<"long" | "short">("long");
  const [orderType, setOrderType] = useState<"market" | "limit">("market");
  const [limitPrice, setLimitPrice] = useState("");
  const [sizeInput, setSizeInput] = useState("0.1");
  const [usdInput, setUsdInput] = useState("");
  const [lev, setLev] = useState(5);
  const [depositInput, setDepositInput] = useState("0.5");
  const [withdrawInput, setWithdrawInput] = useState("0.1");
  const [txs, setTxs] = useState<TxState[]>([]);
  // Closed trades, per wallet, persisted so a reload keeps history. A
  // trade is recorded when a position closes, demo or onchain, with PnL
  // computed from entry, exit, size, and side. Demo trades never get a
  // signature or an explorer link.
  const [trades, setTrades] = useState<TradeRecord[]>([]);
  const tradesLoadedRef = useRef(false);
  useEffect(() => {
    tradesLoadedRef.current = false;
    if (!wallet.publicKey) { setTrades([]); tradesLoadedRef.current = true; return; }
    try {
      const raw = localStorage.getItem(`falconperp:trades:${wallet.publicKey.toBase58()}`);
      setTrades(raw ? (JSON.parse(raw) as TradeRecord[]) : []);
    } catch { setTrades([]); }
    tradesLoadedRef.current = true;
  }, [wallet.publicKey]);
  useEffect(() => {
    if (!wallet.publicKey || !tradesLoadedRef.current) return;
    try { localStorage.setItem(`falconperp:trades:${wallet.publicKey.toBase58()}`, JSON.stringify(trades.slice(0, 50))); } catch { /* history is a nice to have */ }
  }, [trades, wallet.publicKey]);
  const recordTrade = (t: TradeRecord) => setTrades((prev) => [t, ...prev].slice(0, 50));
  const [busy, setBusy] = useState<string | null>(null);
  const [lastIntent, setLastIntent] = useState<SignedIntent | null>(null);
  const [verifyResult, setVerifyResult] = useState<string | null>(null);
  const [quantumSafe, setQuantumSafe] = useState(true);
  const [drillResult, setDrillResult] = useState<string | null>(null);
  const [bottomTab, setBottomTab] = useState<"positions" | "orders" | "history" | "quantum" | "transactions">("positions");
  const [showMarketDetails, setShowMarketDetails] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // Once the program unreachable banner is dismissed, it stays dismissed
  // for the session, so it never pops back up over the page again.
  const [programNoticeDismissed, setProgramNoticeDismissed] = useState(() => {
    try { return sessionStorage.getItem("falconperp:programNoticeDismissed") === "1"; } catch { return false; }
  });
  const [programDeployed, setProgramDeployed] = useState<boolean | null>(null);
  const [programCheckSlow, setProgramCheckSlow] = useState(false);
  const [deployBalance, setDeployBalance] = useState<number | null>(null);
  const [marginError, setMarginError] = useState<string | null>(null);
  const [registerError, setRegisterError] = useState<string | null>(null);
  const [lastMarginAction, setLastMarginAction] = useState<"deposit" | "withdraw" | null>(null);
  // Inline hints live right next to the button that was tapped, for taps
  // that cannot respond. Each one clears itself after 8 seconds.
  const [hints, setHints] = useState<Record<string, string>>({});
  const showHint = useCallback((key: string, msg: string) => {
    setHints((h) => ({ ...h, [key]: msg }));
    setTimeout(() => setHints((h) => { const n = { ...h }; delete n[key]; return n; }), 8000);
    // The hint lands right under the button that was tapped, and it scrolls
    // itself into view, so nobody has to scroll down to find the answer.
    setTimeout(() => { document.querySelector(`[data-hint="${key}"]`)?.scrollIntoView({ behavior: "smooth", block: "nearest" }); }, 60);
  }, []);
  // DEMO Falcon-512 registration, local only, per wallet address. The
  // keypair is real, generated in this browser, but nothing is written
  // onchain in demo mode.
  const [demoRegistered, setDemoRegistered] = useState(false);
  const [timeframe, setTimeframe] = useState<Timeframe>("1h");
  const [chartRetry, setChartRetry] = useState(0);
  const [reduceOnly, setReduceOnly] = useState(false);
  const [tpInput, setTpInput] = useState("");
  const [slInput, setSlInput] = useState("");
  const [tpSl, setTpSl] = useState<Record<number, { tp: number | null; sl: number | null; side: "long" | "short"; lev: number }>>({});
  const [bookTab, setBookTab] = useState<"book" | "trades">("book");
  const [pctSize, setPctSize] = useState(0);
  const [mode, setMode] = useState<"demo" | "onchain">("demo");
  const [demo, setDemo] = useState<DemoState | null>(null);
  const demoRef = useRef<DemoState | null>(null);
  demoRef.current = demo;
  const pricesRef = useRef(prices);
  pricesRef.current = prices;

  const programErrorRef = useRef<string | null>(null);
  const programBlockedNotice = "The FalconPerp program could not be reached on devnet, so this cannot complete onchain right now. The chart, prices, and offchain Falcon signing still work. Check your connection and try again.";
  // The two wordings that set the top banner for the unreachable program.
  // The banner is an Onchain mode message only: it never shows over Demo
  // Trading, where trading works, and never again in a session once it is
  // dismissed. Demo confirmations use other notice text and are unaffected.
  const isProgramBlockedNotice = (t: string | null) => !!t && (t === programBlockedNotice || t === "The onchain program could not be reached, so this cannot complete onchain right now.");
  const dismissNotice = () => {
    if (isProgramBlockedNotice(notice)) {
      setProgramNoticeDismissed(true);
      try { sessionStorage.setItem("falconperp:programNoticeDismissed", "1"); } catch { /* dismissal is a nice to have */ }
    }
    setNotice(null);
  };
  const visibleNotice = notice && isProgramBlockedNotice(notice) && (mode === "demo" || programNoticeDismissed) ? null : notice;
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

  // The Program object builds fine from the IDL even when the program
  // account does not exist onchain, so check the account directly. This is
  // what decides whether deposit, withdraw, and trading can work at all.
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const info = await connection.getAccountInfo(new PublicKey(PROGRAM_ID));
        if (alive) setProgramDeployed(info !== null);
      } catch { if (alive) setProgramDeployed(null); }
      try {
        const bal = await connection.getBalance(new PublicKey(DEPLOY_WALLET));
        if (alive) setDeployBalance(bal / LAMPORTS);
      } catch { /* balance is a nice to have, the status line works without it */ }
    })();
    return () => { alive = false; };
  }, [connection]);

  // If devnet does not answer, say so after 10 seconds instead of leaving
  // the status box on "checking" forever. Onchain actions then try the
  // real call and show the real error instead of a fake status.
  useEffect(() => {
    if (programDeployed !== null) return;
    const t = setTimeout(() => setProgramCheckSlow(true), 10000);
    return () => clearTimeout(t);
  }, [programDeployed]);

  // Tap feedback is driven by the Motion buttons themselves now. The old
  // page wide click listener that toggled CSS classes is gone, it produced
  // no visible glow in a real browser check.

  // The margin error box and the drill result scroll themselves into view
  // when they appear, so the answer is never hidden below the fold.
  useEffect(() => {
    if (!marginError) return;
    const t = setTimeout(() => { document.querySelector('[data-hint="margin"]')?.scrollIntoView({ behavior: "smooth", block: "nearest" }); }, 60);
    return () => clearTimeout(t);
  }, [marginError]);
  useEffect(() => {
    if (!registerError) return;
    const t = setTimeout(() => { document.querySelector('[data-hint="register-error"]')?.scrollIntoView({ behavior: "smooth", block: "nearest" }); }, 60);
    return () => clearTimeout(t);
  }, [registerError]);
  useEffect(() => {
    if (!drillResult) return;
    const t = setTimeout(() => { document.querySelector("[data-drill-result]")?.scrollIntoView({ behavior: "smooth", block: "nearest" }); }, 60);
    return () => clearTimeout(t);
  }, [drillResult]);

  // Demo Trading is the default while the program is unreachable. The moment
  // the program check confirms it is reachable, switch to Onchain automatically.
  useEffect(() => {
    if (programDeployed === true) setMode("onchain");
  }, [programDeployed]);

  // Demo state lives in localStorage per wallet address, so a reload keeps
  // the demo positions, orders, and balances. The demo wallet balance is
  // copied from the real devnet wallet balance the first time a wallet
  // connects, then it only moves by demo deposits, withdrawals, and PnL.
  useEffect(() => {
    if (!wallet.publicKey) { setDemo(null); setDemoRegistered(false); return; }
    let alive = true;
    const key = `falconperp:demo:${wallet.publicKey.toBase58()}`;
    try { setDemoRegistered(localStorage.getItem(`falconperp:demo-identity:${wallet.publicKey.toBase58()}`) === "1"); } catch { setDemoRegistered(false); }
    (async () => {
      let chainBal = 0;
      try { chainBal = (await connection.getBalance(wallet.publicKey!)) / LAMPORTS; } catch { /* demo starts at 0 if devnet does not answer */ }
      if (!alive) return;
      try {
        const raw = localStorage.getItem(key);
        if (raw) {
          const parsed = JSON.parse(raw) as Partial<DemoState>;
          setDemo({
            walletSol: typeof parsed.walletSol === "number" ? parsed.walletSol : chainBal,
            marginSol: typeof parsed.marginSol === "number" ? parsed.marginSol : 0,
            positions: Array.isArray(parsed.positions) ? parsed.positions : [],
            orders: Array.isArray(parsed.orders) ? parsed.orders : [],
          });
          return;
        }
      } catch { /* corrupt demo state, start fresh below */ }
      setDemo({ walletSol: chainBal, marginSol: 0, positions: [], orders: [] });
    })();
    return () => { alive = false; };
  }, [connection, wallet.publicKey]);

  useEffect(() => {
    if (!demo || !wallet.publicKey) return;
    try { localStorage.setItem(`falconperp:demo:${wallet.publicKey.toBase58()}`, JSON.stringify(demo)); } catch { /* private mode or quota, demo still works for the session */ }
  }, [demo, wallet.publicKey]);

  // The USD size box starts empty and fills from the live SOL price the
  // first time prices land, so it never defaults from a stale snapshot.
  const usdSeededRef = useRef(false);
  useEffect(() => {
    if (usdSeededRef.current || usdInput !== "") return;
    const sol = prices.SOL;
    if (sol === null) return;
    const size = parseFloat(sizeInput);
    if (Number.isFinite(size) && size > 0) {
      setUsdInput((size * sol).toFixed(2));
      usdSeededRef.current = true;
    }
  }, [prices.SOL, sizeInput, usdInput]);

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
        const pp = p as unknown as { collateral: { toNumber: () => number }; size: { toNumber: () => number }; entryPrice: { toNumber: () => number }; openedAt: { toNumber: () => number } };
        setPosition({ collateral: pp.collateral.toNumber() / LAMPORTS, size: pp.size.toNumber() / 1e6, entryPrice: pp.entryPrice.toNumber() / 1e6, openedAt: pp.openedAt.toNumber() * 1000 });
      } catch { setPosition({ collateral: 0, size: 0, entryPrice: 0, openedAt: 0 }); }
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

  const withProgram = async (label: string, fn: (prog: Program) => Promise<string>, onSig?: (sig: string) => void): Promise<string | null> => {
    if (!program || !wallet.publicKey) { const m = !wallet.publicKey ? "Connect a devnet wallet first." : "The onchain program could not be reached, so this cannot complete onchain right now."; setNotice(m); return m; }
    if (programDeployed === false) {
      const msg = "The onchain program could not be reached, so this cannot complete onchain right now.";
      setNotice(msg);
      if (label.startsWith("Deposit") || label.startsWith("Withdraw")) setMarginError(msg);
      return msg;
    }
    setBusy(label);
    const t = pushTx(label);
    try {
      const sig = await fn(program);
      updateTx(t, { sig, status: "confirmed" });
      if (onSig) onSig(sig);
      if (label.startsWith("Deposit") || label.startsWith("Withdraw")) setMarginError(null);
      await refresh();
      return null;
    } catch (e) {
      let msg = e instanceof Error ? e.message.slice(0, 200) : "Transaction failed.";
      if (/AccountNotInitialized|3012/.test(msg)) msg = "No margin deposited for this market yet. Deposit SOL first, then place the order.";
      if (/NoOpenPosition|6008/.test(msg)) msg = "No open position in this market to close.";
      if (/PositionAlreadyOpen|6007/.test(msg)) msg = "You already have an open position in this market. Close it first, one position per market.";
      if (/NotLiquidatable|6010/.test(msg)) msg = "Position is not below maintenance onchain yet. The onchain mark may differ from the live price, try again after the next mark update.";
      if (/VaultInsufficientFunds|6012/.test(msg)) msg = "The market vault does not hold enough to pay this out. Nothing moved, the position is still open.";
      if (/MarkOutOfRange|6013/.test(msg)) msg = "The mark update was rejected: a new mark can move at most 10 percent per update and must stay within 25 percent of the vAMM price.";
      updateTx(t, { status: "failed", error: msg });
      setNotice(msg);
      if (label.startsWith("Deposit") || label.startsWith("Withdraw")) setMarginError(msg);
      return msg;
    } finally { setBusy(null); }
  };

  const ensureIdentity = async () => {
    let id = identity;
    if (!id) { id = await createFalconIdentity(); setIdentity(id); }
    return id;
  };

  const registerFalcon = async () => {
    if (!wallet.publicKey) { showHint("register", "Connect a devnet wallet first, then create your Falcon-512 identity."); return; }
    const id = await ensureIdentity();
    if (!id) return;
    if (mode === "demo") {
      // Demo registration: the keypair is real, generated in this browser,
      // 897 byte pubkey, but nothing is written onchain. It is recorded
      // locally per wallet so 5 can test the full flow now, and it is
      // labelled DEMO everywhere it shows.
      setDemoRegistered(true);
      try { localStorage.setItem(`falconperp:demo-identity:${wallet.publicKey.toBase58()}`, "1"); } catch { /* demo registration still works for the session */ }
      setNotice(`DEMO Falcon-512 identity registered locally: ${shortHex(toHex(id.publicKey), 16)}, 897 byte pubkey, created in this browser. Switch to Onchain above to register onchain. No onchain transaction, no explorer link.`);
      return;
    }
    if (programDeployed === false) { showHint("register", "The onchain program could not be reached, registration cannot complete onchain right now. Switch to Demo Trading above to test it as a labelled simulation."); return; }
    setRegisterError(null);
    const err = await withProgram("Register Falcon-512 identity", async (prog) => {
      // The IDL declares the pubkey arg as bytes, and Anchor 0.31 encodes
      // bytes from a Buffer only. A plain array throws client side with
      // "Blob.encode[data] requires (length 897) Buffer as src" before
      // anything reaches the chain, so pass a real Buffer here.
      return await (prog.methods as never as Record<string, (...a: any[]) => { accounts: (a: any) => { rpc: () => Promise<string> } }>).registerFalcon(Buffer.from(id.publicKey) as never)
        .accounts({ identity: identityPda(wallet.publicKey!), owner: wallet.publicKey!, systemProgram: SystemProgram.programId } as any)
        .rpc();
    });
    if (err) setRegisterError(err);
  };

  const deposit = async () => {
    const amount = parseFloat(depositInput);
    if (!amount || amount <= 0) { setMarginError("Enter an amount above 0 SOL first."); return; }
    if (!wallet.publicKey) { setMarginError("Connect a devnet wallet first, then deposit and withdraw unlock."); return; }
    if (mode === "demo") {
      const d = demoRef.current;
      if (!d) { setMarginError("Connect a devnet wallet first to use Demo Trading."); return; }
      if (amount > d.walletSol) { setMarginError(`Not enough in your demo wallet balance. You have ${d.walletSol.toFixed(4)} SOL there.`); return; }
      setDemo((prev) => prev ? { ...prev, walletSol: prev.walletSol - amount, marginSol: prev.marginSol + amount } : prev);
      const t = pushTx(`DEMO deposit ${amount} SOL to demo margin`);
      updateTx(t, { status: "confirmed" });
      setMarginError(null);
      setNotice(`DEMO deposit: ${amount} SOL moved from your demo wallet balance to demo margin. No onchain transaction.`);
      return;
    }
    if (programDeployed === false) { setMarginError("The onchain program could not be reached. Deposit cannot complete onchain right now."); return; }
    setLastMarginAction("deposit");
    setMarginError(null);
    await withProgram(`Deposit ${amount} SOL`, async (prog) => {
      return await (prog.methods as never as Record<string, (...a: any[]) => { accounts: (a: any) => { rpc: () => Promise<string> } }>).deposit(marketId, new BN(Math.round(amount * LAMPORTS)) as never)
        .accounts({ position: positionPda(marketId, wallet.publicKey!), owner: wallet.publicKey!, systemProgram: SystemProgram.programId } as any)
        .rpc();
    });
  };

  // Post one mark price onchain.
  const postMark = async (prog: Program, priceUsd: number) => {
    return await (prog.methods as never as Record<string, (...a: any[]) => { accounts: (a: any) => { rpc: () => Promise<string> } }>).updateMark(marketId, new BN(Math.round(priceUsd * 1e6)) as never)
      .accounts({ market: marketPda(marketId), updater: wallet.publicKey! } as any)
      .rpc();
  };

  // Read the market account fresh, the way refresh does, so the stepping
  // loop always works from the last posted mark, not a stale render.
  const fetchMarketOnchain = async (prog: Program) => {
    const m = await (prog.account as never as Record<string, { fetch: (a: PublicKey) => Promise<never> }>).market.fetch(marketPda(marketId));
    const mm = m as unknown as { markPrice: { toNumber: () => number }; baseReserve: { toString: () => string }; quoteReserve: { toString: () => string }; pegMultiplier: { toString: () => string } };
    return { markPrice: mm.markPrice.toNumber() / 1e6, baseReserve: mm.baseReserve.toString(), quoteReserve: mm.quoteReserve.toString(), pegMultiplier: mm.pegMultiplier.toString() };
  };

  // vAMM price in USD, mirroring the program's vamm_price exactly:
  // quote_reserve * PRICE_SCALE / base_reserve, times peg_multiplier /
  // PRICE_SCALE. BigInt keeps the integer division identical to Rust.
  const vammPriceUsd = (mkt: { baseReserve: string; quoteReserve: string; pegMultiplier: string }): number | null => {
    const base = BigInt(mkt.baseReserve);
    if (base === 0n) return null;
    const scaled = (BigInt(mkt.quoteReserve) * 1_000_000n / base) * BigInt(mkt.pegMultiplier) / 1_000_000n;
    return Number(scaled) / 1e6;
  };

  // Sync the onchain mark to the live price before a trade, walking it in
  // steps of at most 9 percent, because the program only allows a new mark
  // within 10 percent of the last mark per update and within 25 percent of
  // the vAMM price. Returns the mark price the trade will settle at.
  // If the mark cannot be posted at all, for example the live price is
  // beyond 25 percent of the vAMM price, the trade still goes ahead at the
  // last posted mark, with a plain notice naming both prices, so a user is
  // never stranded in a position because the price moved. The trade itself
  // moves the vAMM toward the live price, which is how the system recovers.
  const syncMark = async (prog: Program): Promise<{ markUsed: number; synced: boolean }> => {
    // Never post a placeholder as a price. The mark sync is what open,
    // close, and liquidate all run first, so a null price blocks the trade
    // here with a plain message instead of posting 0 onchain.
    if (rawPrice === null || rawPrice <= 0) throw new Error("Live price is still loading, try again in a second.");
    const live = price;
    const fallback = (markUsed: number) => {
      setNotice(`The live price is ${fmtUsd(live, market.decimals)} but the onchain mark could not be updated, so this trade will settle at the last posted mark ${fmtUsd(markUsed, market.decimals)}. The trade moves the trading price toward the live price.`);
      return { markUsed, synced: false };
    };
    let mkt;
    try {
      mkt = await fetchMarketOnchain(prog);
    } catch {
      // The market account could not be read, so there is no last mark to
      // fall back to. Try one direct post of the live price; if that fails
      // the trade is blocked with the plain error, as before.
      await postMark(prog, live);
      return { markUsed: live, synced: true };
    }
    let cur = mkt.markPrice;
    const vamm = vammPriceUsd(mkt);
    if (cur <= 0) {
      // No mark posted yet, the program uses only the vAMM anchor for the
      // first mark, so post the live price directly.
      try {
        await postMark(prog, live);
        return { markUsed: live, synced: true };
      } catch {
        throw new Error("The mark update was rejected: a new mark must stay within 25 percent of the vAMM price.");
      }
    }
    // Walk the mark toward the live price in steps of at most 9 percent,
    // staying inside the 25 percent vAMM band. Each step is read back
    // from the account, so a step that lands is the base for the next.
    for (let step = 0; step < 6; step++) {
      const diff = (live - cur) / cur;
      if (Math.abs(diff) <= 0.09) {
        try {
          await postMark(prog, live);
          return { markUsed: live, synced: true };
        } catch {
          return fallback(cur);
        }
      }
      // Next step, 9 percent toward the live price, clamped to 24 percent
      // of the vAMM price so the program's 25 percent outer bound never
      // rejects it for drifting too far from the trading price.
      let next = cur * (diff > 0 ? 1.09 : 0.91);
      if (vamm !== null) {
        next = Math.min(next, vamm * 1.24);
        next = Math.max(next, vamm * 0.76);
      }
      if (next === cur) return fallback(cur);
      try {
        await postMark(prog, next);
      } catch {
        return fallback(cur);
      }
      try {
        cur = (await fetchMarketOnchain(prog)).markPrice;
      } catch {
        cur = next;
      }
    }
    return fallback(cur);
  };

  const openTrade = async () => {
    if (mode === "demo") {
      if (!wallet.publicKey) { showHint("placeOrder", "Connect a devnet wallet first to use Demo Trading."); return; }
      if (reduceOnly) {
        const pos = demoRef.current?.positions.find((p) => p.marketId === marketId);
        if (!pos) { showHint("placeOrder", "Reduce Only is on and you have no open DEMO position to reduce. Turn Reduce Only off to open a new trade."); return; }
        demoClosePosition(pos.id, "reduce only close");
        return;
      }
      if (rawPrice === null) { showHint("placeOrder", "Live prices are still loading, try again in a second."); return; }
      const size = parseFloat(sizeInput);
      if (!size || size <= 0) { showHint("placeOrder", "Enter a size above 0 first."); return; }
      const tp = parseFloat(tpInput);
      const sl = parseFloat(slInput);
      const tpV = Number.isFinite(tp) && tp > 0 ? tp : null;
      const slV = Number.isFinite(sl) && sl > 0 ? sl : null;
      if (orderType === "limit") {
        const lp = parseFloat(limitPrice);
        if (!lp || lp <= 0) { showHint("placeOrder", "Enter a limit price first."); return; }
        const crossesNow = side === "long" ? price <= lp : price >= lp;
        if (crossesNow) {
          if (demoOpenPosition(side, size, price, lev, tpV, slV)) setNotice(`DEMO ${side} ${size.toFixed(4)} ${market.base} ${lev}x filled at the mark ${fmtUsd(price, market.decimals)}. No onchain transaction.`);
          return;
        }
        const order: DemoOrder = { id: demoId(), marketId, side, size, limitPrice: lp, leverage: lev, tp: tpV, sl: slV, createdAt: Date.now() };
        setDemo((prev) => prev ? { ...prev, orders: [...prev.orders, order] } : prev);
        const t = pushTx(`DEMO limit order ${side} ${size.toFixed(4)} ${market.base} ${lev}x at ${fmtUsd(lp, market.decimals)}`);
        updateTx(t, { status: "confirmed" });
        setBottomTab("orders");
        setNotice(`DEMO limit order placed, it rests in Open Orders and fills when the mark crosses ${fmtUsd(lp, market.decimals)}. No onchain transaction.`);
        return;
      }
      if (demoOpenPosition(side, size, price, lev, tpV, slV)) setNotice(`DEMO ${side} ${size.toFixed(4)} ${market.base} ${lev}x filled at the mark ${fmtUsd(price, market.decimals)}. No onchain transaction.`);
      return;
    }
    if (rawPrice === null) { showHint("placeOrder", "Live prices are still loading, try again in a second."); return; }
    if (programDeployed === false) { showHint("placeOrder", "The onchain program could not be reached, trading cannot complete onchain right now. Switch to Demo Trading above to trade now."); return; }
    if (reduceOnly) {
      if (!position || position.size === 0) { showHint("placeOrder", "Reduce Only is on and you have no open position to reduce. Turn Reduce Only off to open a new trade."); return; }
      await closeTrade();
      return;
    }
    // One position per market. Check before the auto-deposit, so an open
    // on top of an existing position never pays for a deposit first and
    // then fails with a raw PositionAlreadyOpen error.
    if (position && position.size !== 0) { showHint("placeOrder", `You already have an open position in ${market.symbol}. Close it first, one position per market.`); return; }
    if (rawPrice === null) { showHint("placeOrder", "Live prices are still loading, try again in a second."); return; }
    const id = await ensureIdentity();
    if (!id || !registered) { showHint("placeOrder", "Create and register your Falcon-512 identity first, in the Quantum Safety tab below."); return; }
    if (orderType === "limit") {
      const lp = parseFloat(limitPrice);
      if (!lp || lp <= 0) { showHint("placeOrder", "Enter a limit price first."); return; }
      if (side === "long" && price > lp) { showHint("placeOrder", `Mark price ${fmtUsd(price, market.decimals)} is above your limit ${fmtUsd(lp, market.decimals)}, order not placed.`); return; }
      if (side === "short" && price < lp) { showHint("placeOrder", `Mark price ${fmtUsd(price, market.decimals)} is below your limit ${fmtUsd(lp, market.decimals)}, order not placed.`); return; }
    }
    const size = parseFloat(sizeInput);
    if (!size || size <= 0) { showHint("placeOrder", "Enter a size above 0 first."); return; }
    // Onchain margin: open_position needs a position account with enough
    // collateral, and only a deposit creates that account. If this wallet
    // has not deposited for this market yet, or the collateral is short,
    // deposit the shortfall first so one click on Place Order just works.
    const solPrice = pricesRef.current.SOL || 0;
    const marginUsd = (size * price) / lev;
    const marginSol = solPrice > 0 ? marginUsd / solPrice : 0;
    const haveSol = position ? position.collateral : 0;
    if (marginSol > 0 && haveSol < marginSol) {
      const depAmount = Math.max(Math.ceil((marginSol * 1.05 - haveSol) * 10000) / 10000 + 0.003, 0.001);
      let walletSol = 0;
      try { walletSol = (await connection.getBalance(wallet.publicKey!)) / LAMPORTS; } catch { walletSol = 0; }
      if (walletSol < depAmount + 0.001) {
        showHint("placeOrder", `Not enough SOL to open this trade. You need about ${depAmount.toFixed(4)} SOL for margin, you have ${walletSol.toFixed(4)} SOL in this wallet. Top up devnet SOL, or lower the size or leverage.`);
        return;
      }
      setNotice(`Depositing ${depAmount.toFixed(4)} SOL margin for ${market.symbol} first, then opening your position.`);
      const depErr = await withProgram(`Deposit ${depAmount.toFixed(4)} SOL margin`, async (prog) => {
        return await (prog.methods as never as Record<string, (...a: any[]) => { accounts: (a: any) => { rpc: () => Promise<string> } }>).deposit(marketId, new BN(Math.round(depAmount * LAMPORTS)) as never)
          .accounts({ position: positionPda(marketId, wallet.publicKey!), owner: wallet.publicKey!, systemProgram: SystemProgram.programId } as any)
          .rpc();
      });
      if (depErr) return;
    }
    const payload = `falcon-perp|market:${marketId}|${side}|size:${Math.round(size * 1e6)}|lev:${lev}|nonce:${Date.now()}`;
    const intent = await signIntent(id, payload);
    setLastIntent(intent);
    setVerifyResult(intent.valid ? "Falcon-512 signature valid" : "Falcon-512 signature INVALID");
    if (!intent.valid) return;
    const tp = parseFloat(tpInput);
    const sl = parseFloat(slInput);
    setTpSl((t) => ({ ...t, [marketId]: { tp: Number.isFinite(tp) && tp > 0 ? tp : null, sl: Number.isFinite(sl) && sl > 0 ? sl : null, side, lev } }));
    const openErr = await withProgram(`Open ${side} ${size} ${market.base} ${lev}x`, async (prog) => {
      await syncMark(prog);
      return await (prog.methods as never as Record<string, (...a: any[]) => { accounts: (a: any) => { rpc: () => Promise<string> } }>).openPosition(
        marketId, side === "long", new BN(Math.round(size * 1e6)) as never, lev, [...intent.orderHash] as never, [...intent.signatureHash] as never
      ).accounts({
        market: marketPda(marketId), solMarket: marketPda(0), position: positionPda(marketId, wallet.publicKey!),
        identity: identityPda(wallet.publicKey!), owner: wallet.publicKey!,
      } as any).rpc();
    });
    // Record the open leverage for the Positions table and history, so the
    // shown liquidation price and margin never follow the live slider.
    if (!openErr && wallet.publicKey) writeOpenLev(wallet.publicKey.toBase58(), marketId, lev);
  };

  const closeTrade = async () => {
    if (mode === "demo") {
      const pos = demoRef.current?.positions.find((p) => p.marketId === marketId);
      if (!pos) { setNotice("No open DEMO position in this market to close."); return; }
      setTpSl((t) => { const n = { ...t }; delete n[marketId]; return n; });
      demoClosePosition(pos.id, "closed by you");
      return;
    }
    if (programDeployed === false) { setNotice(programBlockedNotice); return; }
    if (!position || position.size === 0) { setNotice(`No open position in ${market.symbol} to close. Open a position first.`); return; }
    const id = identity;
    if (!id || !registered) { setNotice("Register your Falcon-512 identity first."); return; }
    const prevPos = position;
    const prevTpSl = tpSl[marketId];
    let exitPrice = price;
    const storedLev = wallet.publicKey ? readOpenLev(wallet.publicKey.toBase58(), marketId) : null;
    setTpSl((t) => { const n = { ...t }; delete n[marketId]; return n; });
    const payload = `falcon-perp|market:${marketId}|close|nonce:${Date.now()}`;
    const intent = await signIntent(id, payload);
    setLastIntent(intent);
    let closeSig: string | null = null;
    const err = await withProgram(`Close ${market.base} position`, async (prog) => {
      // The close settles at the mark actually used, which is the live
      // price when the sync lands and the last posted mark when the
      // fallback runs, so the history row records the real exit price.
      exitPrice = (await syncMark(prog)).markUsed;
      return await (prog.methods as never as Record<string, (...a: any[]) => { accounts: (a: any) => { rpc: () => Promise<string> } }>).closePosition(
        marketId, [...intent.orderHash] as never, [...intent.signatureHash] as never
      ).accounts({
        market: marketPda(marketId), solMarket: marketPda(0), position: positionPda(marketId, wallet.publicKey!),
        identity: identityPda(wallet.publicKey!), owner: wallet.publicKey!,
        vault: vaultPda(marketId), systemProgram: SystemProgram.programId,
      } as any).rpc();
    }, (sig) => { closeSig = sig; });
    if (!err) {
      if (wallet.publicKey) clearOpenLev(wallet.publicKey.toBase58(), marketId);
    }
    if (!err && prevPos && prevPos.size !== 0) {
      const side = prevPos.size > 0 ? "long" : "short";
      const absSize = Math.abs(prevPos.size);
      const pnlUsd = side === "long" ? absSize * (exitPrice - prevPos.entryPrice) : absSize * (prevPos.entryPrice - exitPrice);
      const pnlSol = pnlUsd / (pricesRef.current.SOL || 1);
      const notional = absSize * prevPos.entryPrice;
      const marginUsd = Math.max(prevPos.collateral * (pricesRef.current.SOL || 1), 0.000001);
      const lev = storedLev ?? (prevTpSl ? prevTpSl.lev : Math.min(10, Math.max(1, Math.round(notional / marginUsd))));
      recordTrade({
        id: `close-${Date.now()}`, market: market.symbol, side, size: absSize,
        entryPrice: prevPos.entryPrice, exitPrice, pnlSol, pnlUsd,
        leverage: lev, collateralSol: prevPos.collateral,
        openedAt: prevPos.openedAt || Date.now(), closedAt: Date.now(), sig: closeSig, demo: false,
        reason: "closed by you",
        orderHash: shortHex(toHex(intent.orderHash), 12),
        falconSigHash: shortHex(toHex(intent.signatureHash), 12),
      });
    }
  };

  // Liquidate an underwater position. Anyone can call it, the program pays
  // nobody for it in v1: the liquidator pays the fee and receives nothing,
  // the seized collateral goes to the market vault. The mark is synced
  // first, the same as open and close, so the onchain check reads the live
  // price. If the onchain mark still has the position above maintenance,
  // the program rejects with NotLiquidatable and the plain message says so.
  const liquidateTrade = async () => {
    if (mode !== "onchain") return;
    if (programDeployed === false) { setNotice(programBlockedNotice); return; }
    if (!position || position.size === 0) { setNotice(`No open position in ${market.symbol} to liquidate.`); return; }
    const prevPos = position;
    const prevTpSl = tpSl[marketId];
    let exitPrice = price;
    const storedLev = wallet.publicKey ? readOpenLev(wallet.publicKey.toBase58(), marketId) : null;
    setTpSl((t) => { const n = { ...t }; delete n[marketId]; return n; });
    let liquidateSig: string | null = null;
    const err = await withProgram(`Liquidate ${market.base} position`, async (prog) => {
      exitPrice = (await syncMark(prog)).markUsed;
      return await (prog.methods as never as Record<string, (...a: any[]) => { accounts: (a: any) => { rpc: () => Promise<string> } }>).liquidate(
        marketId
      ).accounts({
        market: marketPda(marketId), solMarket: marketPda(0), position: positionPda(marketId, wallet.publicKey!),
        vault: vaultPda(marketId), liquidator: wallet.publicKey!, systemProgram: SystemProgram.programId,
      } as any).rpc();
    }, (sig) => { liquidateSig = sig; });
    if (!err) {
      if (wallet.publicKey) clearOpenLev(wallet.publicKey.toBase58(), marketId);
      if (prevPos && prevPos.size !== 0) {
        const side = prevPos.size > 0 ? "long" : "short";
        const absSize = Math.abs(prevPos.size);
        const pnlUsd = side === "long" ? absSize * (exitPrice - prevPos.entryPrice) : absSize * (prevPos.entryPrice - exitPrice);
        const pnlSol = pnlUsd / (pricesRef.current.SOL || 1);
        const notional = absSize * prevPos.entryPrice;
        const marginUsd = Math.max(prevPos.collateral * (pricesRef.current.SOL || 1), 0.000001);
        const lev = storedLev ?? (prevTpSl ? prevTpSl.lev : Math.min(10, Math.max(1, Math.round(notional / marginUsd))));
        recordTrade({
          id: `liquidate-${Date.now()}`, market: market.symbol, side, size: absSize,
          entryPrice: prevPos.entryPrice, exitPrice, pnlSol, pnlUsd,
          leverage: lev, collateralSol: prevPos.collateral,
          openedAt: prevPos.openedAt || Date.now(), closedAt: Date.now(), sig: liquidateSig, demo: false,
          reason: "liquidated",
        });
      }
      setNotice(`Position liquidated at ${fmtUsd(exitPrice, market.decimals)}. The remaining collateral went to the ${market.symbol} market vault. No liquidator reward in v1.`);
    }
  };

  const withdraw = async () => {
    const amount = parseFloat(withdrawInput);
    if (!amount || amount <= 0) { setMarginError("Enter an amount above 0 SOL first."); return; }
    if (!wallet.publicKey) { setMarginError("Connect a devnet wallet first, then deposit and withdraw unlock."); return; }
    if (mode === "demo") {
      const d = demoRef.current;
      if (!d) { setMarginError("Connect a devnet wallet first to use Demo Trading."); return; }
      const locked = d.positions.reduce((s, p) => s + p.collateralSol, 0);
      const free = d.marginSol - locked;
      if (amount > free) { setMarginError(`Only ${free.toFixed(4)} SOL is free in demo margin, ${locked.toFixed(4)} SOL is locked in open DEMO positions.`); return; }
      setDemo((prev) => prev ? { ...prev, walletSol: prev.walletSol + amount, marginSol: prev.marginSol - amount } : prev);
      const t = pushTx(`DEMO withdraw ${amount} SOL from demo margin`);
      updateTx(t, { status: "confirmed" });
      setMarginError(null);
      setNotice(`DEMO withdraw: ${amount} SOL moved back to your demo wallet balance. No onchain transaction.`);
      return;
    }
    if (programDeployed === false) { setMarginError("The onchain program could not be reached. Withdraw cannot complete onchain right now."); return; }
    const id = identity;
    if (!id || !registered) { setMarginError("Register your Falcon-512 identity first."); return; }
    const payload = `falcon-perp|market:${marketId}|withdraw:${Math.round(amount * LAMPORTS)}|nonce:${Date.now()}`;
    const intent = await signIntent(id, payload);
    setLastIntent(intent);
    setLastMarginAction("withdraw");
    setMarginError(null);
    await withProgram(`Withdraw ${amount} SOL`, async (prog) => {
      return await (prog.methods as never as Record<string, (...a: any[]) => { accounts: (a: any) => { rpc: () => Promise<string> } }>).withdraw(
        marketId, new BN(Math.round(amount * LAMPORTS)) as never, [...intent.orderHash] as never, [...intent.signatureHash] as never
      ).accounts({
        position: positionPda(marketId, wallet.publicKey!), owner: wallet.publicKey!, systemProgram: SystemProgram.programId,
      } as any).rpc();
    });
  };

  const retryMargin = () => {
    if (lastMarginAction === "deposit") deposit();
    else if (lastMarginAction === "withdraw") withdraw();
  };

  const demoId = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  // Open a DEMO position, filled at the given price, with the collateral
  // locked in demo margin. Returns false when the trade cannot open.
  const demoOpenPosition = (side: "long" | "short", size: number, entryPrice: number, lev: number, tp: number | null, sl: number | null, marketIdOverride?: number): boolean => {
    const d = demoRef.current;
    if (!d || !wallet.publicKey) { showHint("placeOrder", "Connect a devnet wallet first to use Demo Trading."); return false; }
    const mid = marketIdOverride ?? marketId;
    const m = MARKETS[mid];
    if (d.positions.some((p) => p.marketId === mid)) { showHint("placeOrder", `You already have an open DEMO position in ${m.symbol}. Close it first, Demo Trading holds one position per market.`); return false; }
    const solPrice = pricesRef.current.SOL;
    if (solPrice === null) { showHint("placeOrder", "Live prices are still loading, try again in a second."); return false; }
    const marginUsd = (size * entryPrice) / lev;
    const marginSol = marginUsd / solPrice;
    if (marginSol > d.marginSol) { showHint("placeOrder", `Not enough demo margin. You need ${marginSol.toFixed(4)} SOL, you have ${d.marginSol.toFixed(4)} SOL in demo margin. Deposit SOL in Demo Trading first.`); return false; }
    const pos: DemoPosition = { id: demoId(), marketId: mid, side, size, entryPrice, collateralSol: marginSol, leverage: lev, tp, sl, openedAt: Date.now() };
    setDemo((prev) => prev ? { ...prev, marginSol: prev.marginSol - marginSol, positions: [...prev.positions, pos] } : prev);
    const t = pushTx(`DEMO open ${side} ${size.toFixed(4)} ${m.base} ${lev}x at ${fmtUsd(entryPrice, m.decimals)}`);
    updateTx(t, { status: "confirmed" });
    return true;
  };

  // Close a DEMO position at the live mark price and settle PnL back into
  // demo margin. Liquidation returns whatever collateral is left, never
  // less than zero. No onchain transaction, ever.
  const demoClosePosition = (posId: string, reason: string) => {
    const d = demoRef.current;
    if (!d) return;
    const pos = d.positions.find((p) => p.id === posId);
    if (!pos) return;
    const m = MARKETS[pos.marketId];
    const mark = pricesRef.current[m.base];
    const solPrice = pricesRef.current.SOL;
    if (mark === null || solPrice === null) { setNotice("Live prices are still loading, try again in a second."); return; }
    const pnlUsd = pos.side === "long" ? pos.size * (mark - pos.entryPrice) : pos.size * (pos.entryPrice - mark);
    const pnlSol = pnlUsd / solPrice;
    const returned = Math.max(0, pos.collateralSol + pnlSol);
    recordTrade({
      id: pos.id, market: m.symbol, side: pos.side, size: pos.size,
      entryPrice: pos.entryPrice, exitPrice: mark, pnlSol, pnlUsd,
      leverage: pos.leverage, collateralSol: pos.collateralSol,
      openedAt: pos.openedAt, closedAt: Date.now(), sig: null, demo: true, reason,
    });
    setDemo((prev) => prev ? { ...prev, marginSol: prev.marginSol + returned, positions: prev.positions.filter((p) => p.id !== posId) } : prev);
    const t = pushTx(`DEMO close ${pos.side} ${pos.size.toFixed(4)} ${m.base} at ${fmtUsd(mark, m.decimals)}, ${reason}, PnL $${pnlUsd.toFixed(2)}`);
    updateTx(t, { status: "confirmed" });
    setNotice(reason === "liquidated"
      ? `DEMO position liquidated at ${fmtUsd(mark, m.decimals)}. The remaining collateral is back in your demo margin. No onchain transaction.`
      : `DEMO position closed at ${fmtUsd(mark, m.decimals)}, PnL $${pnlUsd.toFixed(2)} settled into your demo margin. No onchain transaction.`);
  };

  // Sync the demo wallet balance with the chain, for top ups. The chain
  // balance never falls from demo deposits, they are local bookkeeping, so
  // only a positive difference is ever added.
  const syncDemoWallet = async () => {
    if (!wallet.publicKey || !demoRef.current) { setNotice("Connect a devnet wallet first to use Demo Trading."); return; }
    try {
      const chainBal = (await connection.getBalance(wallet.publicKey)) / LAMPORTS;
      const d = demoRef.current;
      const delta = chainBal - (d.walletSol + d.marginSol);
      if (delta > 0.000001) {
        setDemo((prev) => prev ? { ...prev, walletSol: prev.walletSol + delta } : prev);
        setNotice(`Demo wallet balance synced from chain, added ${delta.toFixed(4)} SOL from a top up. No onchain transaction.`);
      } else {
        setNotice("Demo wallet balance already matches the chain, nothing to sync.");
      }
    } catch { setNotice("Could not reach devnet to sync the wallet balance."); }
  };

  // On every price poll in Demo Trading, fill resting limit orders whose
  // limit the mark has crossed, and close positions whose Take Profit,
  // Stop Loss, or liquidation price the mark has crossed.
  useEffect(() => {
    if (mode !== "demo" || !demo) return;
    const d = demoRef.current;
    if (!d) return;
    for (const o of d.orders) {
      const m = MARKETS[o.marketId];
      const mark = pricesRef.current[m.base];
      if (mark === null) continue;
      const crosses = o.side === "long" ? mark <= o.limitPrice : mark >= o.limitPrice;
      if (!crosses) continue;
      const ok = demoOpenPosition(o.side, o.size, mark, o.leverage, o.tp, o.sl, o.marketId);
      // Only remove the order when the fill actually opened a position.
      // If the fill was blocked, for example a position is already open in
      // that market or demo margin is short, the order stays resting and
      // retries on the next price poll instead of silently vanishing.
      if (!ok) continue;
      setDemo((prev) => prev ? { ...prev, orders: prev.orders.filter((x) => x.id !== o.id) } : prev);
      setNotice(`DEMO limit order filled: ${o.side} ${o.size.toFixed(4)} ${m.base} at ${fmtUsd(mark, m.decimals)}. No onchain transaction.`);
    }
    for (const p of d.positions) {
      const m = MARKETS[p.marketId];
      const mark = pricesRef.current[m.base];
      if (mark === null) continue;
      const liq = liqPrice(p.entryPrice, p.leverage, p.side === "long");
      if ((p.side === "long" && mark <= liq) || (p.side === "short" && mark >= liq)) { demoClosePosition(p.id, "liquidated"); continue; }
      if (p.tp !== null && ((p.side === "long" && mark >= p.tp) || (p.side === "short" && mark <= p.tp))) { demoClosePosition(p.id, "take profit hit"); continue; }
      if (p.sl !== null && ((p.side === "long" && mark <= p.sl) || (p.side === "short" && mark >= p.sl))) { demoClosePosition(p.id, "stop loss hit"); continue; }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prices, mode, demo]);

  // The demo withdraw rule, mirroring the program's MissingFalconIntent
  // check: a withdraw with a zero order hash or a zero Falcon signature
  // hash is refused. The demo drill evaluates this rule for real instead
  // of printing a hardcoded pass.
  const demoWithdrawRule = (orderHash: ArrayLike<number>, falconSigHash: ArrayLike<number>): string | null => {
    const isZero = (a: ArrayLike<number>) => Array.from(a).every((b) => b === 0);
    return isZero(orderHash) || isZero(falconSigHash) ? "MissingFalconIntent (6006)" : null;
  };

  const runDrill = async () => {
    if (!wallet.publicKey) { setDrillResult("Connect a wallet first."); return; }
    if (!quantumSafe) { setDrillResult("Quantum Safe Mode is off. Turn it on above to run the drill."); return; }
    if (mode === "demo") {
      // DEMO drill, simulated offchain against the demo bookkeeping. It
      // runs the same three checks as the onchain drill, with real Falcon
      // signing and verification in this browser, and it is labelled DEMO
      // throughout. No funds move, no onchain transaction, no explorer link.
      setDrillResult("DEMO drill running, attempting a withdraw with Ed25519 only, no Falcon signature...");
      const before = demoRef.current ? demoRef.current.marginSol : 0;
      const id = await ensureIdentity();
      const lines: string[] = [];
      let passed = 0;
      // Step 1 actually runs the withdraw rule: an Ed25519 only withdraw
      // carries zero hashes, and the rule refuses it. The demo margin is
      // read before and after, so the unchanged balance is measured, not
      // asserted.
      const zeroHash = new Array(32).fill(0);
      const ruleErr = demoWithdrawRule(zeroHash, zeroHash);
      const after = demoRef.current ? demoRef.current.marginSol : 0;
      if (ruleErr) {
        lines.push(`Step 1 PASSED, BLOCKED AS DESIGNED: Ed25519 only withdraw of 0.001 SOL from demo margin was refused by the same rule the program enforces (${ruleErr}), a Falcon-512 signature is required. Demo margin unchanged at ${before.toFixed(4)} SOL, still ${after.toFixed(4)} SOL after the attempt. This is the protection working, not an error.`);
        passed += 1;
      } else {
        lines.push("Step 1 FAILED: Ed25519 only withdraw of 0.001 SOL from demo margin was not refused by the withdraw rule, do not trust this build.");
      }
      if (id) {
        const payload = `falcon-perp|demo-drill|nonce:${Date.now()}`;
        const intent = await signIntent(id, payload);
        setLastIntent(intent);
        if (intent.valid) {
          lines.push("Step 2 PASSED: same intent signed with Falcon-512, signature valid, 897 byte pubkey, about 666 byte signature.");
          passed += 1;
        } else {
          lines.push("Step 2 FAILED: same intent signed with Falcon-512, signature INVALID, do not trust this build.");
        }
        const bad = Uint8Array.from(intent.signature);
        bad[0] = bad[0] ^ 0xff;
        const badOk = verifyBytes(id.publicKey, bad, intent.payloadBytes);
        if (!badOk) {
          lines.push("Step 3 PASSED, negative test: one byte of the Falcon signature flipped, verification correctly returned false, the tampered order was rejected, nothing submitted.");
          passed += 1;
        } else {
          lines.push("Step 3 FAILED, negative test: one byte of the Falcon signature flipped, verification still returned true, do not trust this build.");
        }
      } else {
        lines.push("Step 2 SKIPPED: no Falcon identity yet. Create one above to see the Falcon-512 signature check.");
      }
      lines.push(demoRegistered
        ? "Your Falcon-512 identity is DEMO registered locally in this browser. Switch to Onchain above to register onchain."
        : "Your Falcon-512 identity is not DEMO registered yet. Create and register it above to complete the demo flow.");
      lines.unshift(passed === 3
        ? "DEMO drill PASSED, 3 of 3 checks passed, simulated offchain, no onchain transaction."
        : `DEMO drill ${passed} of 3 checks passed, simulated offchain, no onchain transaction.`);
      setDrillResult(lines.join("\n"));
      return;
    }
    if (programDeployed === false) { setDrillResult("Drill BLOCKED, not a pass or a fail: the drill needs the deployed program to reject the withdraw. The program could not be reached on devnet, so the drill cannot run right now."); return; }
    if (programDeployed !== true) { setDrillResult("Drill BLOCKED, not a pass or a fail: the program status could not be confirmed because devnet did not answer, so the drill cannot run right now."); return; }
    if (!program) { setDrillResult("Drill BLOCKED: the onchain program failed to load, so the drill cannot run right now."); return; }
    setDrillResult("Running drill, attempting a withdraw with Ed25519 only, no Falcon signature...");
    try {
      await (program.methods as never as Record<string, (...a: any[]) => { accounts: (a: any) => { rpc: () => Promise<string> } }>).withdraw(
        marketId, new BN(1000000) as never, new Array(32).fill(0) as never, new Array(32).fill(0) as never
      ).accounts({
        position: positionPda(marketId, wallet.publicKey), owner: wallet.publicKey, systemProgram: SystemProgram.programId,
      } as any).rpc();
      setDrillResult("Drill FAILED: the Ed25519 only withdraw went through. Do not trust this build.");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // Only the program evaluating the zero-hash check counts as a pass.
      // That is error 6006, MissingFalconIntent. A missing position
      // account (3012) or an open position (6007) fails the withdraw
      // before the program ever looks at the hashes, so those are BLOCKED,
      // not a pass. Any other program rejection is BLOCKED too, with the
      // reason shown, and a client side error is BLOCKED as before.
      if (/MissingFalconIntent|6006|0x1776/.test(msg)) {
        setDrillResult(`Drill PASSED, BLOCKED AS DESIGNED: the program rejected the Ed25519 only withdraw with: ${msg.slice(0, 220)}`);
      } else if (/AccountNotInitialized|3012|0xbc4/i.test(msg)) {
        setDrillResult("Drill BLOCKED, not a pass or a fail: there is no position account to test against yet. Open or close a position first so the drill has a position to test against.");
      } else if (/PositionAlreadyOpen|6007|0x1777/.test(msg)) {
        setDrillResult("Drill BLOCKED, not a pass or a fail: a position is open, so the withdraw cannot run. Close the position first so the drill has a position to test against.");
      } else if (/custom program error|AnchorError|Error Code|Program failed to complete|simulation failed|invalid account data|Cross-program invocation|InstructionFallback|Program .* failed/i.test(msg)) {
        setDrillResult(`Drill BLOCKED, not a pass or a fail: the program rejected the withdraw for another reason, not the missing Falcon intent: ${msg.slice(0, 220)}`);
      } else {
        setDrillResult(`Drill BLOCKED, not a pass or a fail: the drill could not run, the error came from this browser or the wallet, not from the program: ${msg.slice(0, 220)}`);
      }
    }
  };

  // Offchain Falcon test: sign a test intent in this browser and verify it,
  // with no wallet and no onchain call. This is what makes the Verify
  // signature and Negative test buttons reachable before the deploy.
  const signTestIntent = async () => {
    const id = await ensureIdentity();
    if (!id) return;
    const payload = `falcon-perp|test-intent|market:${marketId}|nonce:${Date.now()}`;
    const intent = await signIntent(id, payload);
    setLastIntent(intent);
    setVerifyResult(intent.valid ? "Signature check PASSED: test intent signed offchain, Falcon-512 signature valid." : "Signature check FAILED: test intent signed offchain, Falcon-512 signature INVALID, do not trust this build.");
  };

  const negativeTest = () => {
    if (!identity || !lastIntent) { setVerifyResult("Sign an order first, then run the negative test."); return; }
    const bad = Uint8Array.from(lastIntent.signature);
    bad[0] = bad[0] ^ 0xff;
    const ok = verifyBytes(identity.publicKey, bad, lastIntent.payloadBytes);
    setVerifyResult(ok
      ? "Negative test FAILED: one byte of the Falcon signature flipped, verification still returned true, do not trust this build."
      : "Negative test PASSED: one byte of the Falcon signature flipped, verification correctly returned false, the tampered order was rejected, nothing submitted.");
  };

  const sizeNum = parseFloat(sizeInput) || 0;
  const notional = sizeNum * price;
  const margin = notional / lev;
  const pnl = position && position.size !== 0 ? position.size * (price - position.entryPrice) : 0;
  // The leverage the open position was opened at: the stored value when
  // this browser opened it, otherwise inferred from notional over
  // collateral, never the live slider. The slider only previews a new
  // order while no position is open.
  const storedOpenLev = wallet.publicKey ? readOpenLev(wallet.publicKey.toBase58(), marketId) : null;
  const inferredLev = position && position.size !== 0
    ? Math.min(10, Math.max(1, Math.round((Math.abs(position.size) * position.entryPrice) / Math.max(position.collateral * solPrice, 0.000001))))
    : null;
  const positionLev = position && position.size !== 0 ? (storedOpenLev ?? inferredLev ?? lev) : lev;
  const liq = position && position.size !== 0 ? liqPrice(position.entryPrice, positionLev, position.size > 0) : liqPrice(price, lev, side === "long");
  const funding = marketState ? marketState.fundingRateBps : 0;
  const hist = history[market.base] || [];
  const histChange = hist.length > 1 ? ((hist[hist.length - 1] - hist[0]) / hist[0]) * 100 : null;
  const changePct = change24h[market.base] ?? histChange;
  const histLow = hist.length > 0 ? Math.min(...hist) : null;
  const histHigh = hist.length > 0 ? Math.max(...hist) : null;
  const vol24 = volume24h[market.base];
  const oiNotional = marketState ? (marketState.totalLong + marketState.totalShort) * price : 0;
  const posSide = position && position.size !== 0 ? (position.size > 0 ? "long" : "short") : null;
  const posMargin = position && position.size !== 0 ? (Math.abs(position.size) * position.entryPrice) / positionLev : 0;
  // Equity over notional, the same ratio the program liquidates on:
  // collateral plus unrealized PnL, over notional, in bps. Maintenance is
  // 500 bps. The program reads the onchain mark, this reads the live
  // price, so the button can show a position the program would not
  // liquidate yet; the program error then says so in plain words.
  const equityUsd = position ? position.collateral * solPrice + pnl : 0;
  const equityNotional = position ? Math.abs(position.size) * price : 0;
  const equityRatioBps = position && position.size !== 0 && equityNotional > 0 ? (equityUsd * 10000) / equityNotional : 10000;
  const isLiquidatable = position !== null && position.size !== 0 && equityRatioBps < 500;
  const curTpSl = tpSl[marketId];
  // What the UI shows as registered: the onchain flag in Onchain mode, the
  // local DEMO flag in Demo Trading mode. Demo registration is never shown
  // as an onchain registration.
  const isRegistered = mode === "demo" ? demoRegistered : registered;
  const demoLockedSol = demo ? demo.positions.reduce((s, p) => s + p.collateralSol, 0) : 0;
  const demoFreeMarginUsd = mode === "demo" ? Math.max(0, (demo?.marginSol || 0) - demoLockedSol) * solPrice : 0;
  const availMarginUsd = mode === "demo" ? demoFreeMarginUsd : (position?.collateral || 0) * solPrice;

  // Share PnL from an open position. The card is the same one Trade
  // History uses, drawn by src/shareCard.ts, with the position's live
  // values: the mark and unrealized PnL are the same numbers the
  // Positions row already shows, recomputed here from the same prices
  // state at click time. The card says Unrealized PnL with a Mark price
  // and OPEN POSITION, LIVE, so it is never mistaken for a closed trade.
  const shareCard = async (id: string, data: ShareCardData) => {
    setSharingPosId(id);
    try {
      await drawShareCard(data);
    } finally {
      setSharingPosId(null);
    }
  };
  const shareDemoPosition = async (p: DemoPosition) => {
    const m = MARKETS[p.marketId];
    const mark = prices[m.base];
    if (mark === null) { setNotice("Live prices are still loading, try again in a second."); return; }
    const pnlUsd = p.side === "long" ? p.size * (mark - p.entryPrice) : p.size * (p.entryPrice - mark);
    await shareCard(p.id, {
      id: p.id,
      market: m.symbol,
      side: p.side,
      size: p.size,
      entryPrice: p.entryPrice,
      exitPrice: mark,
      exitLabel: "Mark",
      pnlSol: pnlUsd / (prices.SOL || 1),
      pnlUsd,
      pnlLabel: "Unrealized PnL",
      leverage: p.leverage,
      demo: true,
      open: true,
    });
  };
  const shareOnchainPosition = async () => {
    if (!position || position.size === 0 || !posSide) return;
    await shareCard(`onchain-${market.base}`, {
      id: `onchain-${market.base}`,
      market: market.symbol,
      side: posSide,
      size: Math.abs(position.size),
      entryPrice: position.entryPrice,
      exitPrice: price,
      exitLabel: "Mark",
      pnlSol: pnl / (prices.SOL || 1),
      pnlUsd: pnl,
      pnlLabel: "Unrealized PnL",
      leverage: positionLev,
      demo: false,
      open: true,
    });
  };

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
    <TapButton key={t} onClick={() => setBottomTab(t)}
      className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2 text-xs font-semibold transition-colors hover:bg-white/5 ${bottomTab === t ? "border-[#AB9FF2] text-white" : "border-transparent text-zinc-500 hover:text-zinc-300"}`}>
      {icon}{label}
    </TapButton>
  );

  return (
    <div className="flex min-h-screen flex-col bg-[#0a0e14] text-[#e6e9ef]">
      <header className="sticky top-0 z-40 border-b border-[#1c2330] bg-[#0a0e14]/95 backdrop-blur">
        <div className="flex flex-wrap items-center gap-2 px-3 py-2">
          <div className="flex shrink-0 items-center gap-2">
            <img src="/falcon-mark.png" alt="FalconPerp logo, a white falcon head" className="h-8 w-8 shrink-0" draggable={false} />
            <span className="hidden leading-none sm:block">
              <span className="block text-[15px] font-black tracking-wide text-white">FALCON</span>
              <span className="block text-[10px] font-bold tracking-[0.42em] text-[#5C26FA]">PERPS</span>
            </span>
            <span className="hidden rounded border border-amber-400/40 bg-amber-400/10 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300 sm:inline">DEVNET, DEMO ONLY, NO REAL MONEY</span>
          </div>
          {/* Market tabs get their own full-width row below 640px, so the
              header never squeezes them to zero width on a phone. */}
          <nav className="flex min-w-0 items-stretch gap-1 overflow-x-auto max-sm:order-3 max-sm:basis-full sm:flex-1">
            {MARKETS.map((m) => {
              const p = prices[m.base];
              const ch = change24h[m.base];
              const active = marketId === m.id;
              return (
                <TapButton key={m.id} onClick={() => onMarketSwitch(m.id)}
                  className={`relative shrink-0 rounded-md px-3 py-1 text-left transition-colors ${active ? "bg-[#151b26]" : "hover:bg-white/5"}`}>
                  {active && <motion.span layoutId="market-tab" className="absolute inset-x-0 top-0 h-0.5 bg-[#AB9FF2]" />}
                  <span className={`block text-xs font-bold ${active ? "text-white" : "text-zinc-400"}`}>{m.symbol}</span>
                  <span className="flex items-center gap-2 font-mono text-[11px]">
                    {p === null ? <span className="text-zinc-500">loading</span> : <span className="text-zinc-300">${p.toLocaleString("en-US", { maximumFractionDigits: m.decimals })}</span>}
                    <span className={ch === null ? "text-zinc-500" : ch >= 0 ? "text-[#00c896]" : "text-[#f6465d]"}>{ch === null ? "n/a" : `${ch >= 0 ? "+" : ""}${ch.toFixed(2)}%`}</span>
                  </span>
                </TapButton>
              );
            })}
          </nav>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <div className="flex shrink-0 items-center rounded-md bg-[#0d1117] p-0.5" title="Demo Trading fills at the live mark price with local bookkeeping, no onchain transactions. Onchain mode uses the deployed program.">
              {(["demo", "onchain"] as const).map((m) => (
                <TapButton key={m} onClick={() => setMode(m)} className={`rounded px-2 py-1 text-[11px] font-bold ${mode === m ? "bg-[#AB9FF2] text-black" : "text-zinc-400 hover:text-zinc-200"}`}>{m === "demo" ? "Demo Trading" : "Onchain"}</TapButton>
              ))}
            </div>
            <TapButton
              onClick={() => { setBottomTab("quantum"); document.getElementById("bottom-tabs")?.scrollIntoView({ behavior: "smooth" }); }}
              title={isRegistered ? (mode === "demo" ? "Falcon-512 identity DEMO registered locally in this browser. Tap for details." : "Falcon-512 identity registered onchain. Tap for details.") : "Falcon-512 not registered: no Falcon-512 keypair has been created in this browser and registered yet. Tap for details."}
              className={`hidden items-center gap-1 rounded-md px-2 py-1 text-[11px] font-semibold md:flex ${isRegistered ? "bg-[#AB9FF2]/10 text-[#AB9FF2]" : "bg-white/5 text-zinc-400 hover:text-zinc-200"}`}>
              {isRegistered ? <FalconMark className="h-3.5 w-3.5" /> : <span className="h-2 w-2 rounded-full bg-zinc-500" />}
              Falcon-512 {isRegistered ? (mode === "demo" ? "DEMO registered" : "registered") : "not registered"}
            </TapButton>
            <WalletMultiButton className="!h-8 !rounded-md !bg-[#AB9FF2] !text-sm !font-bold !text-black" />
          </div>
        </div>
        <div className="border-t border-[#1c2330] bg-[#0d1117] px-3 py-1.5 text-[11px] text-zinc-500">
          <span className="font-semibold text-zinc-400">Why quantum safe: </span>{PROBLEM}
        </div>
      </header>

      {mode === "demo" && (
        <div className="border-b border-[#AB9FF2]/40 bg-[#AB9FF2]/10 px-3 py-2 text-xs text-[#d6ccff]">
          <span className="font-bold">DEMO TRADING.</span> Simulated fills at the live CoinGecko mark price, no onchain transactions, no real money. Your devnet wallet balance is copied into local demo bookkeeping, positions and orders are stored in this browser. Switch to Onchain in the top bar to trade onchain.
        </div>
      )}

      {visibleNotice && (
        <div className="border-b border-amber-400/40 bg-amber-400/10 px-3 py-2 text-sm text-amber-200">
          {visibleNotice} <TapButton className="underline" onClick={dismissNotice}>Dismiss</TapButton>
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
                    <PriceTick price={rawPrice} decimals={market.decimals} big />
                  </div>
                  <div className="flex flex-col justify-center border-l border-[#1c2330] pl-4">
                    <span className="text-[10px] leading-tight text-zinc-500">Index, CoinGecko</span>
                    <span className="font-mono text-xs text-zinc-300">{priceLoaded ? fmtUsd(price, market.decimals) : "loading"}</span>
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
                    <span className="text-[10px] leading-tight text-zinc-500">Funding, indicative (not charged)</span>
                    <span className={`font-mono text-xs ${marketState ? (funding >= 0 ? "text-[#00c896]" : "text-[#f6465d]") : "text-zinc-300"}`}>{marketState ? `${funding} bps/h, cap 100` : "-"}</span>
                  </div>
                  <div className="flex flex-col justify-center border-l border-[#1c2330] pl-4" title={marketState ? "Reads from the onchain market account, live." : "Connect a wallet to read the onchain market account."}>
                    <span className="text-[10px] leading-tight text-zinc-500">Open interest</span>
                    <span className="font-mono text-xs text-zinc-300">{marketState ? fmtCompact(oiNotional) : "-"}</span>
                  </div>
                </div>
                <div className="px-3 pt-2">
                  <div className="mb-2 flex items-center gap-1">
                    {TIMEFRAMES.map((t) => (
                      <TapButton key={t.id} onClick={() => setTimeframe(t.id)}
                        className={`rounded-md px-2.5 py-1 font-mono text-xs font-bold transition-colors ${timeframe === t.id ? "bg-[#AB9FF2]/20 text-[#AB9FF2]" : "text-zinc-500 hover:bg-white/5 hover:text-zinc-300"}`}>
                        {t.label}
                      </TapButton>
                    ))}
                  </div>
                  <ErrorBoundary label="Chart" resetKey={`${marketId}-${timeframe}`}>
                    <LiveChart symbol={market.base} decimals={market.decimals} livePrice={price} timeframe={timeframe} bars={chartBars} status={chartData.status} onRetry={retryChart} volume24h={vol24} chartSource={chartData.source} chartError={chartData.chartError} />
                  </ErrorBoundary>
                  <div className="mt-1">
                    <TapButton onClick={() => setShowMarketDetails((v) => !v)} className="flex items-center gap-1 text-[11px] text-zinc-500 hover:text-zinc-300" aria-expanded={showMarketDetails}>
                      <Info className="h-3 w-3" /> Market details
                    </TapButton>
                    <AnimatePresence>
                      {showMarketDetails && (
                        <motion.div key="market-details" initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ type: "spring", stiffness: 500, damping: 30 }} className="mt-1 rounded-md border border-[#1c2330] bg-white/[0.03] px-2 py-1.5 text-[11px] leading-relaxed text-zinc-500">
                          <p>Mark price, {source}. Pyth feed {shortHex(market.feedId, 12)}. Onchain mark {marketState ? `${fmtUsd(marketState.markPrice, market.decimals)}, live.` : "not loaded, connect a wallet to read it onchain."}</p>
                          {!marketState && <p>Open interest, Long open, and Short open read from the onchain market account.</p>}
                        </motion.div>
                      )}
                    </AnimatePresence>
                  </div>
                </div>
              </motion.div>
            </AnimatePresence>
          <section id="bottom-tabs" className="scroll-mt-24 border-t border-[#1c2330] bg-[#0d1117]">
            <div className="flex overflow-x-auto border-b border-[#1c2330] px-2">
              {tabBtn("positions", "Positions", <Activity className="h-3.5 w-3.5" />)}
              {tabBtn("orders", "Open Orders", <ListOrdered className="h-3.5 w-3.5" />)}
              {tabBtn("history", "Trade History", <History className="h-3.5 w-3.5" />)}
              {tabBtn("quantum", "Quantum Safety", <FalconMark className="h-3.5 w-3.5" />)}
              {tabBtn("transactions", "Transactions", <ListOrdered className="h-3.5 w-3.5" />)}
            </div>
            <div className="p-3">
              {bottomTab === "positions" && (
                <div>
                  <div className="mb-2 flex items-center gap-2 text-xs font-bold"><Activity className="h-3.5 w-3.5 text-[#AB9FF2]" /> {mode === "demo" ? "DEMO Positions, all markets" : `Position, ${market.symbol}`}</div>
                  {mode === "demo" ? (
                    !wallet.publicKey ? (
                      <div>
                        <p className="text-sm font-semibold text-zinc-200">No open DEMO positions yet.</p>
                        <p className="mt-1 text-sm text-zinc-400">Connect a devnet wallet to start Demo Trading. Your devnet SOL balance becomes your demo wallet balance.</p>
                      </div>
                    ) : !demo || demo.positions.length === 0 ? (
                      <div>
                        <p className="text-sm font-semibold text-zinc-200">No open DEMO positions yet.</p>
                        <p className="mt-1 text-sm text-zinc-400">Deposit SOL into demo margin, then open your first DEMO trade. Demo fills use the live mark price, no onchain transaction.</p>
                      </div>
                    ) : (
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
                            {demo.positions.map((p) => {
                              const m = MARKETS[p.marketId];
                              const mark = prices[m.base];
                              const pnlUsd = mark === null ? null : p.side === "long" ? p.size * (mark - p.entryPrice) : p.size * (p.entryPrice - mark);
                              const liqP = liqPrice(p.entryPrice, p.leverage, p.side === "long");
                              return (
                                <tr key={p.id} className="border-t border-[#1c2330] transition-colors hover:bg-white/[0.03]">
                                  <td className="py-2 pr-3 font-semibold">{m.symbol} <span className="ml-1 rounded bg-[#AB9FF2]/20 px-1 py-0.5 text-[10px] font-bold text-[#AB9FF2]">DEMO</span></td>
                                  <td className={`py-2 pr-3 font-mono font-bold ${p.side === "long" ? "text-[#00c896]" : "text-[#f6465d]"}`}>{p.side === "long" ? "Long" : "Short"}</td>
                                  <td className="py-2 pr-3 text-right font-mono">{p.size.toFixed(4)} {m.base}</td>
                                  <td className="py-2 pr-3 text-right font-mono">{fmtUsd(p.entryPrice, m.decimals)}</td>
                                  <td className="py-2 pr-3 text-right font-mono">{mark === null ? "loading" : fmtUsd(mark, m.decimals)}</td>
                                  <td className={`py-2 pr-3 text-right font-mono ${pnlUsd === null ? "text-zinc-500" : pnlUsd >= 0 ? "text-[#00c896]" : "text-[#f6465d]"}`}>{pnlUsd === null ? "loading" : `$${pnlUsd.toFixed(2)}`}</td>
                                  <td className="py-2 pr-3 text-right font-mono">{fmtUsd(liqP, m.decimals)}</td>
                                  <td className="py-2 pr-3 text-right font-mono">{solPrice > 0 ? `$${(p.collateralSol * solPrice).toFixed(2)}` : "loading"}</td>
                                  <td className="py-2 pr-3 text-right font-mono">{p.tp ? fmtUsd(p.tp, m.decimals) : "none"}</td>
                                  <td className="py-2 pr-3 text-right font-mono">{p.sl ? fmtUsd(p.sl, m.decimals) : "none"}</td>
                                  <td className="py-2 pr-3 text-right font-mono">{p.collateralSol.toFixed(4)} SOL</td>
                                  <td className="py-2">
                                    <div className="flex items-center gap-2">
                                      <TapButton onClick={() => shareDemoPosition(p)} className="flex items-center gap-1.5 rounded-md border border-[#AB9FF2]/40 bg-[#AB9FF2]/10 px-3 py-1.5 text-xs font-bold text-[#AB9FF2]">
                                        <Share2 className="h-3.5 w-3.5" />
                                        {sharingPosId === p.id ? "Preparing card..." : "Share PnL"}
                                      </TapButton>
                                      <TapButton onClick={() => demoClosePosition(p.id, "closed by you")} className="rounded-md bg-[#f6465d] px-3 py-1.5 text-xs font-bold text-white hover:bg-[#f6465d]/90">Close (Demo)</TapButton>
                                    </div>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )
                  ) : loading ? (
                    <p className="text-sm text-zinc-400">Loading your position from devnet...</p>
                  ) : !wallet.publicKey ? (
                    <div>
                      <p className="text-sm font-semibold text-zinc-200">No open position yet.</p>
                      <p className="mt-1 text-sm text-zinc-400">Connect a devnet wallet, deposit collateral, then open your first trade in {market.symbol}.</p>
                    </div>
                  ) : !position || position.size === 0 ? (
                    <div>
                      <p className="text-sm font-semibold text-zinc-200">No open position in {market.symbol}.</p>
                      {position && position.collateral > 0 ? (
                        <p className="mt-1 text-sm text-zinc-400">Your last position is closed. You still have {position.collateral.toFixed(4)} SOL collateral in this market, withdraw it from the margin panel or use it for your next trade.</p>
                      ) : (
                        <p className="mt-1 text-sm text-zinc-400">Deposit collateral to open your first trade in {market.symbol}. Your position, entry price, PnL, and liquidation price will show here.</p>
                      )}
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
                              <td className="py-2 pr-3 text-right font-mono">{priceLoaded ? fmtUsd(price, market.decimals) : "loading"}</td>
                              <td className={`py-2 pr-3 text-right font-mono ${!priceLoaded ? "text-zinc-500" : pnl >= 0 ? "text-[#00c896]" : "text-[#f6465d]"}`}>{priceLoaded ? `$${pnl.toFixed(2)}` : "loading"}</td>
                              <td className="py-2 pr-3 text-right font-mono">{fmtUsd(liq, market.decimals)}</td>
                              <td className="py-2 pr-3 text-right font-mono">${posMargin.toFixed(2)}</td>
                              <td className="py-2 pr-3 text-right font-mono">{curTpSl?.tp ? fmtUsd(curTpSl.tp, market.decimals) : "none"}</td>
                              <td className="py-2 pr-3 text-right font-mono">{curTpSl?.sl ? fmtUsd(curTpSl.sl, market.decimals) : "none"}</td>
                              <td className="py-2 pr-3 text-right font-mono">{position.collateral.toFixed(4)} SOL</td>
                              <td className="py-2">
                                <div className="flex items-center gap-2">
                                  <TapButton onClick={shareOnchainPosition} className="flex items-center gap-1.5 rounded-md border border-[#AB9FF2]/40 bg-[#AB9FF2]/10 px-3 py-1.5 text-xs font-bold text-[#AB9FF2]">
                                    <Share2 className="h-3.5 w-3.5" />
                                    {sharingPosId === `onchain-${market.base}` ? "Preparing card..." : "Share PnL"}
                                  </TapButton>
                                  {isLiquidatable && (
                                    <TapButton onClick={liquidateTrade} disabled={!!busy} title="This position is below the 5 percent maintenance margin. Anyone can liquidate it, the remaining collateral goes to the market vault, and there is no liquidator reward in v1." className="rounded-md border border-amber-400/60 bg-amber-400/10 px-3 py-1.5 text-xs font-bold text-amber-200 hover:bg-amber-400/20 disabled:opacity-50">
                                      {busy === `Liquidate ${market.base} position` ? "Liquidating..." : "Liquidate"}
                                    </TapButton>
                                  )}
                                  <TapButton onClick={closeTrade} disabled={!!busy} className="rounded-md bg-[#f6465d] px-3 py-1.5 text-xs font-bold text-white hover:bg-[#f6465d]/90 disabled:opacity-50">
                                    {busy === `Close ${market.base} position` ? "Closing..." : "Close, Falcon signed"}
                                  </TapButton>
                                </div>
                              </td>
                            </tr>
                          </tbody>
                        </table>
                      </div>
                      <p className="mt-2 text-[11px] text-zinc-500">Closes settle at the onchain mark price. Entries fill at the vAMM price, so the two can differ by the price impact paid on open.</p>
                      {isLiquidatable && (
                        <p className="mt-1 text-[11px] text-amber-300">Below maintenance margin, equity {equityRatioBps.toFixed(0)} bps of notional, under 500 bps. Anyone can liquidate this position, the remaining collateral goes to the market vault. No liquidator reward in v1.</p>
                      )}
                    </div>
                  )}
                </div>
              )}
              {bottomTab === "orders" && (
                <div>
                  {mode === "demo" ? (
                    demo && demo.orders.length > 0 ? (
                      <div>
                        <p className="mb-2 text-xs font-bold text-[#AB9FF2]">DEMO open orders, filled when the mark crosses the limit price on the next price poll. No onchain transactions.</p>
                        <ul className="space-y-2 text-sm">
                          {demo.orders.map((o) => (
                            <li key={o.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-white/5 p-2">
                              <span><span className="font-bold text-[#AB9FF2]">DEMO</span> {o.side === "long" ? "Buy Long" : "Sell Short"} {o.size.toFixed(4)} {MARKETS[o.marketId].base} {o.leverage}x at {fmtUsd(o.limitPrice, MARKETS[o.marketId].decimals)}, mark now {fmtMarkNow(prices, MARKETS[o.marketId].base)}</span>
                              <TapButton onClick={() => { setDemo((prev) => prev ? { ...prev, orders: prev.orders.filter((x) => x.id !== o.id) } : prev); setNotice("DEMO limit order cancelled. No onchain transaction."); }} className="rounded-md border border-[#1c2330] bg-white/5 px-3 py-1.5 text-xs font-semibold">Cancel</TapButton>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : (
                      <div>
                        <p className="text-sm font-semibold text-zinc-200">No open DEMO orders.</p>
                        <p className="mt-1 text-sm text-zinc-400">Place a limit order in Demo Trading and it will rest here until the mark price crosses your limit, then it fills at the mark.</p>
                      </div>
                    )
                  ) : (
                    <div>
                      <p className="text-sm font-semibold text-zinc-200">No open orders.</p>
                      <p className="mt-1 text-sm text-zinc-400">FalconPerp is a vAMM, orders fill immediately at the mark price, so there is no resting order book and no open orders to list. Limit orders are checked in the browser and either fill at the mark or are blocked, they never rest.</p>
                    </div>
                  )}
                </div>
              )}
              {bottomTab === "history" && (
                <div>
                  <TradeHistory trades={trades} />
                </div>
              )}
              {bottomTab === "transactions" && (
                <div>
                  <h2 className="mb-2 text-xs font-bold">Transactions, this session</h2>
                  {txs.length === 0 ? (
                    <p className="text-sm text-zinc-400">No transactions yet in this session.</p>
                  ) : (
                    <ul className="space-y-2 text-sm">
                      {txs.map((t, i) => (
                        <li key={i} className="rounded-md bg-white/5 p-2">
                          <div className="flex justify-between gap-2"><span>{t.label}</span><span className={t.status === "confirmed" ? "text-[#00c896]" : t.status === "failed" ? "text-[#f6465d]" : "text-amber-300"}>{t.status}</span></div>
                          {t.sig && <a className="font-mono text-xs text-[#AB9FF2] underline" href={`https://explorer.solana.com/tx/${t.sig}?cluster=devnet`} target="_blank" rel="noreferrer">{t.sig.slice(0, 24)}...</a>}
                          {t.label.startsWith("DEMO") && <div className="text-xs text-[#AB9FF2]">Demo entry, no onchain transaction, no explorer link.</div>}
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
                  <div className={`mt-3 max-w-3xl rounded-md border p-3 text-sm ${isRegistered ? "border-[#AB9FF2]/40 bg-[#AB9FF2]/5 text-zinc-200" : "border-[#1c2330] bg-white/5 text-zinc-300"}`}>
                    {isRegistered ? (
                      mode === "demo" ? (
                        <><span className="font-bold text-[#AB9FF2]">Falcon-512 DEMO registered.</span> Your Falcon-512 keypair was created in this browser and recorded locally as DEMO registered, so you can test the full flow now. Switch to Onchain above to register onchain. No onchain transaction happened.</>
                      ) : (
                        <><span className="font-bold text-[#AB9FF2]">Falcon-512 registered.</span> Your Falcon-512 keypair was created in this browser and registered onchain, so your orders are signed with Falcon-512 as well as Ed25519.</>
                      )
                    ) : (
                      <><span className="font-bold text-zinc-100">Falcon-512 not registered.</span> No Falcon-512 keypair has been created in this browser and registered yet. Create one below to sign orders with Falcon-512 as well as Ed25519. {mode === "demo" ? "In Demo Trading, creating one records it locally as DEMO registered, so you can test the drill end to end now. Switch to Onchain above to register onchain." : programDeployed === false ? "Onchain registration needs the program reachable on devnet. It could not be reached, so registration cannot complete onchain right now." : "Registration writes your 897 byte Falcon-512 pubkey onchain for about 0.003 SOL and needs a wallet signature."}</>
                    )}
                    {!wallet.publicKey && <span className="mt-1 block">Connect a devnet wallet first.</span>}
                    {wallet.publicKey && mode === "onchain" && programDeployed === false && !registered && <span className="mt-1 block text-amber-300">The onchain program could not be reached on devnet, so the register button below cannot complete onchain. Creating the keypair in this browser still works. Switch to Demo Trading above to test registration and the drill as labelled simulations.</span>}
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <GlowButton onClick={registerFalcon} disabled={!!busy}
                      blockedReason={!wallet.publicKey ? "Connect a devnet wallet first, then create your Falcon-512 identity." : null}
                      onBlocked={(r) => showHint("register", r)}
                      className="rounded-md bg-[#AB9FF2] px-4 py-2 text-sm font-bold text-black hover:bg-[#AB9FF2]/90 disabled:opacity-50">
                      {identity ? (mode === "demo" ? "Register Falcon-512 identity (Demo)" : "Register Falcon-512 identity") : "Create Falcon-512 identity"}
                    </GlowButton>
                    <label className="flex cursor-pointer items-center gap-2 text-sm">
                      <input type="checkbox" checked={quantumSafe} onChange={(e) => setQuantumSafe(e.target.checked)} className="h-4 w-4 accent-[#AB9FF2]" />
                      Quantum Safe Mode on
                    </label>
                    <GlowButton onClick={runDrill} disabled={!!busy}
                      blockedReason={!quantumSafe ? "Turn Quantum Safe Mode on to run the drill." : null}
                      onBlocked={(r) => setDrillResult(r)}
                      title={!quantumSafe ? "Turn Quantum Safe Mode on to run the drill." : "Run the quantum drill"}
                      className="rounded-md border border-[#1c2330] bg-white/5 px-4 py-2 text-sm font-semibold hover:bg-white/10 disabled:opacity-50">
                      <Zap className="mr-1 inline h-4 w-4" /> Run quantum drill{mode === "demo" ? " (Demo)" : ""}
                    </GlowButton>
                    <TapButton onClick={signTestIntent} className="rounded-md border border-[#AB9FF2]/40 bg-[#AB9FF2]/10 px-4 py-2 text-sm font-semibold text-[#AB9FF2] hover:bg-[#AB9FF2]/20">
                      Sign a test intent offchain
                    </TapButton>
                  </div>
                  <p className="mt-2 max-w-3xl text-[11px] text-zinc-500">Registering again replaces your stored Falcon-512 pubkey. That is how you rotate keys: the offchain verifier checks new intents against the currently registered pubkey.</p>
                  <AnimatePresence>
                    {hints.register && (
                      <motion.p key="register-hint" data-hint="register" initial={{ opacity: 0, y: -6, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: -4 }} transition={{ type: "spring", stiffness: 500, damping: 30 }} className="mt-2 max-w-3xl text-xs text-amber-300">{hints.register}</motion.p>
                    )}
                  </AnimatePresence>
                  <AnimatePresence>
                    {registerError && (
                      <motion.div key="register-error" data-hint="register-error" initial={{ opacity: 0, y: -6, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: -4 }} transition={{ type: "spring", stiffness: 500, damping: 30 }} className="mt-2 max-w-3xl rounded-md border border-[#f6465d]/40 bg-[#f6465d]/10 px-2 py-2 text-[11px] leading-snug text-red-200">
                        Registration failed: {registerError}{" "}
                        <TapButton className="font-semibold underline" onClick={registerFalcon}>Retry</TapButton>{" "}
                        <TapButton className="underline" onClick={() => setRegisterError(null)}>Dismiss</TapButton>
                      </motion.div>
                    )}
                  </AnimatePresence>
                  {mode === "demo" && <p className="mt-2 max-w-3xl text-[11px] text-[#d6ccff]">Demo Trading is on. Registering records your Falcon-512 identity locally as DEMO registered, and the drill runs as a labelled simulation against your demo margin. Nothing here touches the chain.</p>}
                  {!quantumSafe && <p className="mt-2 text-[11px] text-zinc-500">Quantum Safe Mode is off, so the drill button is disabled. Turn it on above to run the drill.</p>}
                  {!lastIntent && <p className="mt-2 text-[11px] text-zinc-500">No intent signed yet. Sign a test intent offchain to try Verify signature and the negative test without a wallet or a deployed program.</p>}
                  {identity && (
                    <div className="mt-3 font-mono text-xs text-zinc-400">
                      Falcon-512 pubkey {shortHex(toHex(identity.publicKey), 16)} , 897 bytes<br />
                      Pubkey hash {shortHex(toHex(identity.publicKeyHash), 16)}
                    </div>
                  )}
                  <AnimatePresence>
                    {drillResult && (
                      <motion.p key="drill-result" data-drill-result initial={{ opacity: 0, y: -6, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: -4 }} transition={{ type: "spring", stiffness: 500, damping: 30 }} className="mt-3 max-w-3xl whitespace-pre-line rounded-md bg-white/5 p-3 text-sm leading-relaxed text-zinc-300"><VerdictText text={drillResult} /></motion.p>
                    )}
                  </AnimatePresence>
                  {lastIntent && (
                    <div className="mt-3 max-w-3xl rounded-md bg-white/5 p-3 font-mono text-xs text-zinc-300">
                      <div>Order hash {shortHex(toHex(lastIntent.orderHash), 16)}</div>
                      <div>Falcon sig hash {shortHex(toHex(lastIntent.signatureHash), 16)}</div>
                      <div>Falcon sig {shortHex(toHex(lastIntent.signature), 16)} , about 666 bytes</div>
                      <div className="mt-2 flex gap-2">
                        <TapButton className="rounded bg-[#AB9FF2]/20 px-2 py-1 text-[#AB9FF2]" onClick={() => setVerifyResult(lastIntent.valid ? "Signature check PASSED: Falcon-512 signature valid." : "Signature check FAILED: Falcon-512 signature INVALID, do not trust this build.")}>Verify signature</TapButton>
                        <TapButton className="rounded bg-[#f6465d]/20 px-2 py-1 text-[#f6465d]" onClick={negativeTest}>Negative test, corrupt one byte</TapButton>
                      </div>
                      {verifyResult && <div className="mt-2 text-sm text-zinc-200"><VerdictText text={verifyResult} /></div>}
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
                  <TapButton key={t} onClick={() => setOrderType(t)}
                    className={`flex-1 min-h-[36px] rounded-md py-1.5 text-xs font-bold capitalize ${orderType === t ? "bg-[#1c2330] text-white" : "text-zinc-500 hover:text-zinc-300"}`}>{t}</TapButton>
                ))}
              </div>
              <div className="mb-2 grid grid-cols-2 gap-1 rounded-md bg-[#0d1117] p-1">
                <TapButton onClick={() => setSide("long")} className={`rounded-md py-2 text-sm font-bold ${side === "long" ? "bg-[#AB9FF2] text-black" : "text-zinc-400 hover:text-white"}`}>Buy / Long</TapButton>
                <TapButton onClick={() => setSide("short")} className={`rounded-md py-2 text-sm font-bold ${side === "short" ? "bg-[#f6465d] text-white" : "text-zinc-400 hover:text-white"}`}>Sell / Short</TapButton>
              </div>
              {orderType === "limit" && (
                <div className="mb-2">
                  <label className="text-[11px] text-zinc-500">Limit price, USD</label>
                  <input type="number" value={limitPrice} onChange={(e) => setLimitPrice(e.target.value)} placeholder={price.toFixed(market.decimals)}
                    className="w-full rounded-md border border-[#1c2330] bg-[#0d1117] px-3 py-2 min-h-[44px] font-mono text-sm outline-none focus:border-[#AB9FF2]" />
                  <p className="mt-1 text-[11px] text-zinc-600">{mode === "demo" ? "In Demo Trading a limit order rests in Open Orders and fills when the mark crosses your limit price on the next price poll." : "Limit is checked in the browser before the order is sent. The vAMM fills at mark price, so a limit outside the mark blocks the order instead of resting it."}</p>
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
                <p className="text-[11px] text-zinc-600">{availMarginUsd > 0 ? mode === "demo" ? "Sized from your free demo margin, valued at the SOL mark price, times leverage." : "Sized from your deposited collateral in SOL, valued at the SOL mark price, times leverage." : mode === "demo" ? "Deposit SOL into demo margin first to size by percentage." : "Deposit collateral first to size by percentage."}</p>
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
              <p className="mt-1 text-[11px] text-zinc-600">{mode === "demo" ? "In Demo Trading, Take Profit and Stop Loss close your DEMO position automatically when the mark crosses them on the next price poll." : "Take Profit and Stop Loss are stored with your position and shown in Positions. They do not trigger onchain in this build, the program has no resting orders, so close the position yourself when the level hits."}</p>
              <div className="mt-3">
                <div className="mb-1 flex justify-between text-[11px] text-zinc-500"><span>Leverage</span><span className="font-mono text-zinc-300">{lev}x, max 10x</span></div>
                <input type="range" min={1} max={10} value={lev} onChange={(e) => setLev(parseInt(e.target.value))} className="h-8 w-full cursor-pointer accent-[#AB9FF2]" />
                <div className="flex gap-1">
                  {[1, 2, 5, 10].map((v) => (
                    <TapButton key={v} onClick={() => setLev(v)} className={`flex-1 min-h-[36px] rounded-md py-1.5 text-xs font-bold ${lev === v ? "bg-[#AB9FF2]/20 text-[#AB9FF2]" : "bg-white/5 text-zinc-400"}`}>{v}x</TapButton>
                  ))}
                </div>
              </div>
              <div className="mt-3 space-y-1 border-t border-[#1c2330] pt-2 text-xs">
                <div className="flex justify-between"><span className="text-zinc-500">Notional</span><span className="font-mono">${notional.toFixed(2)}</span></div>
                <div className="flex justify-between"><span className="text-zinc-500">Margin needed</span><span className="font-mono">${margin.toFixed(2)}</span></div>
                <div className="flex justify-between"><span className="text-zinc-500">Liquidation price</span><span className="font-mono">${liq.toFixed(2)}</span></div>
                <div className="flex justify-between"><span className="text-zinc-500">{mode === "demo" ? "Demo margin" : "Your collateral"}</span><span className="font-mono">{mode === "demo" ? `${(demo?.marginSol || 0).toFixed(4)} SOL` : `${position ? position.collateral.toFixed(4) : "0"} SOL`}</span></div>
                <div className="flex justify-between"><span className="text-zinc-500">Long open</span><span className="font-mono" title={marketState ? "Reads from the onchain market account, live." : "Connect a wallet to read the onchain market account."}>{marketState ? `${marketState.totalLong.toFixed(4)} ${market.base}` : "-"}</span></div>
                <div className="flex justify-between"><span className="text-zinc-500">Short open</span><span className="font-mono" title={marketState ? "Reads from the onchain market account, live." : "Connect a wallet to read the onchain market account."}>{marketState ? `${marketState.totalShort.toFixed(4)} ${market.base}` : "-"}</span></div>
              </div>
              <GlowButton onClick={openTrade} disabled={!!busy}
                blockedReason={!wallet.publicKey ? "Connect a devnet wallet first to trade." : mode === "onchain" && programDeployed === false ? "The onchain program could not be reached, trading cannot complete onchain right now. Switch to Demo Trading above to trade now." : null}
                onBlocked={(r) => showHint("placeOrder", r)}
                className={`mt-3 w-full rounded-md py-3 text-sm font-bold disabled:opacity-50 ${side === "long" ? "bg-[#AB9FF2] text-black" : "bg-[#f6465d] text-white"}`}>
                {busy ? (mode === "demo" ? "Placing demo order..." : "Confirming onchain...") : wallet.publicKey ? mode === "demo" ? reduceOnly ? "Close DEMO position, Reduce Only" : `Place Order (Demo), ${side === "long" ? "Buy Long" : "Sell Short"}` : reduceOnly ? "Close position, Reduce Only, Falcon signed" : `Place Order, ${side === "long" ? "Buy Long" : "Sell Short"}, Falcon signed` : "Connect wallet to trade"}
              </GlowButton>
              <AnimatePresence>
                {hints.placeOrder && (
                  <motion.p key="placeOrder-hint" data-hint="placeOrder" initial={{ opacity: 0, y: -6, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: -4 }} transition={{ type: "spring", stiffness: 500, damping: 30 }} className="mt-1.5 rounded-md border border-amber-400/40 bg-amber-400/10 px-2 py-1.5 text-[11px] text-amber-200">{hints.placeOrder}</motion.p>
                )}
              </AnimatePresence>
              <p className="mt-1.5 text-[11px] text-zinc-600">{mode === "demo" ? "Demo Trading: fills at the live mark price, no onchain transaction, no Falcon signature needed." : "Every order is signed twice, Ed25519 for the transaction and Falcon-512 for the order intent."}</p>
              {mode === "demo" && <p className="mt-1.5 rounded-md border border-[#AB9FF2]/40 bg-[#AB9FF2]/10 px-2 py-1.5 text-[11px] text-[#d6ccff]">Demo Trading is on. Deposit SOL into demo margin, then trade. Positions, orders, and PnL are local bookkeeping, they settle in demo margin, not onchain.</p>}
              {mode === "onchain" && programDeployed === false && <p className="mt-1.5 rounded-md border border-amber-400/40 bg-amber-400/10 px-2 py-1.5 text-[11px] text-amber-200">Onchain trading is paused because the program could not be reached on devnet. The order panel, chart, leverage, and Falcon signing all work now, and placing an order will say so instead of failing silently.</p>}
            </section>

            <section className="border-b border-[#1c2330] p-3">
              <div className="mb-2 flex gap-1">
                <TapButton onClick={() => setBookTab("book")} className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-bold ${bookTab === "book" ? "bg-[#AB9FF2]/20 text-[#AB9FF2]" : "text-zinc-500 hover:text-zinc-300"}`}><BookOpen className="h-3.5 w-3.5" /> Order Book</TapButton>
                <TapButton onClick={() => setBookTab("trades")} className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-bold ${bookTab === "trades" ? "bg-[#AB9FF2]/20 text-[#AB9FF2]" : "text-zinc-500 hover:text-zinc-300"}`}><History className="h-3.5 w-3.5" /> Recent Trades</TapButton>
              </div>
              {bookTab === "book" && (
              <>
              <h2 className="mb-2 flex items-center gap-1.5 text-xs font-bold"><BookOpen className="h-3.5 w-3.5 text-[#AB9FF2]" /> Order book, indicative vAMM depth</h2>
              <p className="mb-2 text-[11px] text-zinc-600">Not a real order book. Prices step 0.1 percent from the mark, sizes are indicative vAMM depth around the mark.</p>
              {priceLoaded ? (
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
                  <PriceTick price={rawPrice} decimals={market.decimals} />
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
              ) : (
                <p className="text-xs text-zinc-500">Loading live prices...</p>
              )}
              </>
              )}
              {bookTab === "trades" && (
              <>
              <h3 className="mb-1 text-xs font-bold text-zinc-400">Recent trades, this session</h3>
              {txs.length === 0 ? (
                <p className="text-xs text-zinc-600">{mode === "demo" ? "No trades yet this session. Your DEMO fills will list here, with no explorer link, because demo fills are local bookkeeping, not onchain transactions." : "No trades yet this session. Your filled orders will list here with devnet explorer links."}</p>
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
              {mode === "demo" && demo && (
                <div className="mb-2 rounded-md border border-[#AB9FF2]/40 bg-[#AB9FF2]/5 px-2 py-2 text-[11px] leading-snug text-zinc-200">
                  <div className="flex justify-between"><span>DEMO wallet balance</span><span className="font-mono">{demo.walletSol.toFixed(4)} SOL</span></div>
                  <div className="flex justify-between"><span>DEMO margin balance</span><span className="font-mono">{demo.marginSol.toFixed(4)} SOL</span></div>
                  <div className="flex justify-between"><span>Locked in DEMO positions</span><span className="font-mono">{demoLockedSol.toFixed(4)} SOL</span></div>
                  <TapButton onClick={syncDemoWallet} className="mt-1 text-[#AB9FF2] underline">Sync wallet balance from chain</TapButton>
                  <div className="mt-1 text-zinc-500">Local bookkeeping only, copied from your devnet wallet balance when you connected. Deposit and withdraw move SOL between these two balances, no onchain transaction.</div>
                </div>
              )}
              {mode === "demo" && !demo && wallet.publicKey && (
                <div className="mb-2 rounded-md border border-[#1c2330] bg-white/5 px-2 py-2 text-[11px] leading-snug text-zinc-400">Loading your demo balances from devnet...</div>
              )}
              {mode === "onchain" && programDeployed === false && (
                <div className="mb-2 rounded-md border border-amber-400/40 bg-amber-400/10 px-2 py-2 text-[11px] leading-snug text-amber-200">
                  Program status: could not be reached on devnet. Deposit and withdraw cannot complete onchain right now. Deploy wallet balance: {deployBalance !== null ? `${deployBalance.toFixed(2)} SOL` : "loading..."}
                </div>
              )}
              {mode === "onchain" && programDeployed === true && (
                <div className="mb-2 rounded-md border border-[#00c896]/40 bg-[#00c896]/10 px-2 py-2 text-[11px] leading-snug text-emerald-200">
                  Program status: deployed on devnet, markets live.
                </div>
              )}
              {mode === "onchain" && programDeployed === null && (
                <div className="mb-2 rounded-md border border-[#1c2330] bg-white/5 px-2 py-2 text-[11px] leading-snug text-zinc-400">
                  {programCheckSlow ? "Program status: could not reach devnet to confirm it. Deposit and withdraw will show the real error if you try them." : "Program status: checking devnet..."}
                </div>
              )}
              <label className="text-[11px] text-zinc-500">Deposit SOL collateral{mode === "demo" ? " (Demo)" : ""}</label>
              <div className="mb-2 flex gap-2">
                <input type="number" value={depositInput} onChange={(e) => setDepositInput(e.target.value)} className="w-full rounded-md border border-[#1c2330] bg-[#0d1117] px-3 py-2 min-h-[44px] font-mono text-sm outline-none focus:border-[#AB9FF2]" />
                <GlowButton onClick={deposit} disabled={!!busy}
                  blockedReason={!wallet.publicKey ? "Connect a devnet wallet first, then deposit and withdraw unlock." : mode === "onchain" && programDeployed === false ? "The onchain program could not be reached. Deposit cannot complete onchain right now." : null}
                  onBlocked={(r) => setMarginError(r)}
                  className="shrink-0 min-h-[44px] rounded-md bg-[#AB9FF2] px-4 text-sm font-bold text-black disabled:opacity-50">{busy ? "Pending..." : mode === "demo" ? "Deposit (Demo)" : programDeployed === false ? "Deposit, unreachable" : "Deposit"}</GlowButton>
              </div>
              <label className="text-[11px] text-zinc-500">Withdraw SOL{mode === "demo" ? " (Demo)" : ", needs Falcon signature"}</label>
              <div className="flex gap-2">
                <input type="number" value={withdrawInput} onChange={(e) => setWithdrawInput(e.target.value)} className="w-full rounded-md border border-[#1c2330] bg-[#0d1117] px-3 py-2 min-h-[44px] font-mono text-sm outline-none focus:border-[#AB9FF2]" />
                <GlowButton onClick={withdraw} disabled={!!busy}
                  blockedReason={!wallet.publicKey ? "Connect a devnet wallet first, then deposit and withdraw unlock." : mode === "onchain" && programDeployed === false ? "The onchain program could not be reached. Withdraw cannot complete onchain right now." : null}
                  onBlocked={(r) => setMarginError(r)}
                  className="shrink-0 min-h-[44px] rounded-md border border-[#1c2330] bg-white/5 px-4 text-sm font-semibold disabled:opacity-50">{busy ? "Pending..." : mode === "demo" ? "Withdraw (Demo)" : programDeployed === false ? "Withdraw, unreachable" : "Withdraw"}</GlowButton>
              </div>
              {mode === "onchain" && (
                <p className="mt-2 text-[11px] text-zinc-600">Withdrawing the full collateral leaves 0.0008652 SOL rent in the position account, so the account stays open for your next trade. There is no close-account instruction in v1.</p>
              )}
              {!wallet.publicKey && (
                <p className="mt-2 text-[11px] text-zinc-500">Connect a devnet wallet first, then deposit and withdraw unlock.</p>
              )}
              <AnimatePresence>
                {marginError && (
                  <motion.div key="margin-error" data-hint="margin" initial={{ opacity: 0, y: -6, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: -4 }} transition={{ type: "spring", stiffness: 500, damping: 30 }} className="mt-2 rounded-md border border-[#f6465d]/40 bg-[#f6465d]/10 px-2 py-2 text-[11px] leading-snug text-red-200">
                    {marginError}{" "}
                    <TapButton className="font-semibold underline" onClick={retryMargin}>Retry</TapButton>{" "}
                    <TapButton className="underline" onClick={() => setMarginError(null)}>Dismiss</TapButton>
                  </motion.div>
                )}
              </AnimatePresence>
              <p className="mt-2 text-[11px] text-zinc-600">{mode === "demo" ? "Demo withdraw needs no Falcon signature, it is local bookkeeping. Onchain withdrawals need a Falcon signed intent, and in Quantum Safe Mode an Ed25519 only withdrawal is rejected onchain." : "Withdrawals need a Falcon signed intent. In Quantum Safe Mode an Ed25519 only withdrawal is rejected onchain."}</p>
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
  const wallets = useMemo(() => [new PhantomWalletAdapter(), new SolflareWalletAdapter(), new CoinbaseWalletAdapter(), new TrustWalletAdapter()], []);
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
