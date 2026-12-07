import { useEffect, useRef, useState } from "react";
import {
  createChart, CandlestickSeries, HistogramSeries, CrosshairMode, ColorType,
  type IChartApi, type ISeriesApi, type CandlestickData, type HistogramData, type UTCTimestamp,
} from "lightweight-charts";
import { Crosshair, TrendingUp, Ruler, ZoomIn, ZoomOut, RotateCcw } from "lucide-react";

export type Timeframe = "1m" | "5m" | "15m" | "1h" | "4h" | "1d";
export const TIMEFRAMES: { id: Timeframe; label: string; seconds: number }[] = [
  { id: "1m", label: "1m", seconds: 60 },
  { id: "5m", label: "5m", seconds: 300 },
  { id: "15m", label: "15m", seconds: 900 },
  { id: "1h", label: "1h", seconds: 3600 },
  { id: "4h", label: "4h", seconds: 14400 },
  { id: "1d", label: "1d", seconds: 86400 },
];

export type HistPoint = { t: number; p: number; v: number };
export type HistoryStatus = "loading" | "live" | "unavailable";

type Bar = CandlestickData<UTCTimestamp> & { volume: number };

function bucketCandles(pts: HistPoint[], tfSec: number): Bar[] {
  const buckets = new Map<number, HistPoint[]>();
  for (const pt of pts) {
    const b = Math.floor(pt.t / 1000 / tfSec) * tfSec;
    const arr = buckets.get(b) || [];
    arr.push(pt);
    buckets.set(b, arr);
  }
  const out: Bar[] = [];
  for (const [time, arr] of [...buckets.entries()].sort((a, b) => a[0] - b[0])) {
    if (arr.length === 0) continue;
    const prices = arr.map((x) => x.p);
    out.push({
      time: time as UTCTimestamp,
      open: arr[0].p,
      high: Math.max(...prices),
      low: Math.min(...prices),
      close: arr[arr.length - 1].p,
      volume: arr[arr.length - 1].v,
    });
  }
  return out;
}

export function LiveChart({ symbol, decimals, livePrice, timeframe, historyPts, status, onRetry }: {
  symbol: string; decimals: number; livePrice: number; timeframe: Timeframe;
  historyPts: HistPoint[]; status: HistoryStatus; onRetry: () => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volumeRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const barsRef = useRef<Bar[]>([]);
  const tfSec = TIMEFRAMES.find((t) => t.id === timeframe)?.seconds ?? 3600;
  const sessionOnly = timeframe === "1m" || timeframe === "5m";
  const [legend, setLegend] = useState<{ o: number; h: number; l: number; c: number } | null>(null);
  const [magnet, setMagnet] = useState(false);
  const [tool, setTool] = useState<"crosshair" | "trend" | "measure">("crosshair");

  useEffect(() => {
    const el = containerRef.current;
    if (!el || status !== "live") return;
    const chart = createChart(el, {
      width: el.clientWidth,
      height: 320,
      layout: { background: { type: ColorType.Solid, color: "#0a0e14" }, textColor: "#8a93a6", fontSize: 11 },
      grid: { vertLines: { color: "#141a24" }, horzLines: { color: "#141a24" } },
      crosshair: { mode: magnet ? CrosshairMode.Magnet : CrosshairMode.Normal },
      rightPriceScale: { borderColor: "#1c2330" },
      timeScale: { borderColor: "#1c2330", timeVisible: true, secondsVisible: false },
    });
    const candles = chart.addSeries(CandlestickSeries, {
      upColor: "#00c896", downColor: "#f6465d", wickUpColor: "#00c896", wickDownColor: "#f6465d", borderVisible: false,
    });
    const volume = chart.addSeries(HistogramSeries, { priceFormat: { type: "volume" }, priceScaleId: "" });
    chart.priceScale("").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    chartRef.current = chart;
    candleRef.current = candles;
    volumeRef.current = volume;
    const ro = new ResizeObserver(() => chart.applyOptions({ width: el.clientWidth }));
    ro.observe(el);
    chart.subscribeCrosshairMove((param) => {
      if (!param.time || !param.seriesData || param.seriesData.size === 0) { setLegend(null); return; }
      const data = param.seriesData.get(candles) as CandlestickData | undefined;
      if (data && typeof data.open === "number") setLegend({ o: data.open, h: data.high, l: data.low, c: data.close });
      else setLegend(null);
    });
    return () => { ro.disconnect(); chart.remove(); chartRef.current = null; candleRef.current = null; volumeRef.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol, timeframe, status, magnet]);

  useEffect(() => {
    if (!candleRef.current || !volumeRef.current || status !== "live") return;
    let bars: Bar[];
    if (sessionOnly) {
      const cutoff = (Math.floor(Date.now() / 1000 / tfSec) - 60) * tfSec;
      bars = barsRef.current.filter((b) => (b.time as number) >= cutoff);
      if (bars.length === 0 && historyPts.length > 0) {
        const last = historyPts[historyPts.length - 1];
        const t = Math.floor(Date.now() / 1000 / tfSec) * tfSec as UTCTimestamp;
        bars = [{ time: t, open: last.p, high: last.p, low: last.p, close: last.p, volume: 0 }];
      }
    } else {
      bars = bucketCandles(historyPts, tfSec);
    }
    barsRef.current = bars;
    candleRef.current.setData(bars);
    volumeRef.current.setData(bars.map((b) => ({
      time: b.time,
      value: b.volume,
      color: b.close >= b.open ? "rgba(0, 200, 150, 0.4)" : "rgba(246, 70, 93, 0.4)",
    } as HistogramData<UTCTimestamp>)));
    if (bars.length > 0) candleRef.current.priceScale().applyOptions({ autoScale: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [historyPts, timeframe, symbol, status]);

  useEffect(() => {
    const series = candleRef.current;
    const vol = volumeRef.current;
    if (!series || !vol || status !== "live") return;
    const bars = barsRef.current;
    if (bars.length === 0) return;
    const nowBucket = Math.floor(Date.now() / 1000 / tfSec) * tfSec as UTCTimestamp;
    const last = bars[bars.length - 1];
    if (nowBucket > last.time) {
      const next: Bar = { time: nowBucket, open: last.close, high: Math.max(last.close, livePrice), low: Math.min(last.close, livePrice), close: livePrice, volume: sessionOnly ? 1 : 0 };
      bars.push(next);
      series.update(next);
      vol.update({ time: nowBucket, value: next.volume, color: next.close >= next.open ? "rgba(0, 200, 150, 0.4)" : "rgba(246, 70, 93, 0.4)" });
    } else {
      const updated: Bar = {
        ...last,
        high: Math.max(last.high, livePrice),
        low: Math.min(last.low, livePrice),
        close: livePrice,
        volume: sessionOnly ? last.volume + 1 : last.volume,
      };
      bars[bars.length - 1] = updated;
      series.update(updated);
      vol.update({ time: updated.time, value: updated.volume, color: updated.close >= updated.open ? "rgba(0, 200, 150, 0.4)" : "rgba(246, 70, 93, 0.4)" });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [livePrice]);

  const zoom = (factor: number) => {
    const chart = chartRef.current;
    if (!chart) return;
    const range = chart.timeScale().getVisibleLogicalRange();
    if (!range) return;
    const center = (range.from + range.to) / 2;
    const half = ((range.to - range.from) / 2) * factor;
    chart.timeScale().setVisibleLogicalRange({ from: center - half, to: center + half });
  };

  const fmt = (v: number) => `$${v.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`;

  if (status === "loading") {
    return (
      <div className="flex h-[340px] flex-col items-center justify-center gap-2 rounded-md border border-[#1c2330] bg-[#0d1117]">
        <span className="text-sm text-zinc-400">Loading {timeframe} candles for {symbol}, CoinGecko</span>
        <span className="text-xs text-zinc-600">Live price above is current while the chart loads.</span>
      </div>
    );
  }
  if (status === "unavailable" || historyPts.length < 2) {
    return (
      <div className="flex h-[340px] flex-col items-center justify-center gap-2 rounded-md border border-[#1c2330] bg-[#0d1117] text-center">
        <span className="text-sm text-zinc-300">{timeframe} chart unavailable right now.</span>
        <span className="text-xs text-zinc-500">The live price above is current. The chart returns on the next refresh.</span>
        <button onClick={onRetry} className="rounded-md bg-[#AB9FF2]/20 px-3 py-1 text-xs font-semibold text-[#AB9FF2]">Retry chart</button>
      </div>
    );
  }

  const toolBtn = (id: "crosshair" | "trend" | "measure", label: string, icon: React.ReactNode, disabled?: boolean) => (
    <button key={id} title={disabled ? `${label}, not wired yet` : label} disabled={disabled}
      onClick={() => { if (!disabled) setTool(id); }}
      className={`flex h-8 w-8 items-center justify-center rounded-md ${tool === id && !disabled ? "bg-[#AB9FF2]/20 text-[#AB9FF2]" : "text-zinc-500 hover:bg-white/5 hover:text-zinc-300"} ${disabled ? "cursor-not-allowed opacity-40" : ""}`}>
      {icon}
    </button>
  );

  return (
    <div className="flex gap-1">
      <div className="flex shrink-0 flex-col items-center gap-1 border-r border-[#1c2330] pr-1 pt-1" aria-label="Drawing tools">
        {toolBtn("crosshair", magnet ? "Crosshair, magnet on, click to turn off" : "Crosshair, click to turn magnet on", <Crosshair className="h-4 w-4" />)}
        <button title="Crosshair magnet" onClick={() => setMagnet((m) => !m)} className={`flex h-8 w-8 items-center justify-center rounded-md text-[10px] font-bold ${magnet ? "bg-[#AB9FF2]/20 text-[#AB9FF2]" : "text-zinc-500 hover:bg-white/5"}`}>MAG</button>
        {toolBtn("trend", "Trend line", <TrendingUp className="h-4 w-4" />, true)}
        {toolBtn("measure", "Measure", <Ruler className="h-4 w-4" />, true)}
        <button title="Zoom in" onClick={() => zoom(0.8)} className="flex h-8 w-8 items-center justify-center rounded-md text-zinc-500 hover:bg-white/5 hover:text-zinc-300"><ZoomIn className="h-4 w-4" /></button>
        <button title="Zoom out" onClick={() => zoom(1.25)} className="flex h-8 w-8 items-center justify-center rounded-md text-zinc-500 hover:bg-white/5 hover:text-zinc-300"><ZoomOut className="h-4 w-4" /></button>
        <button title="Reset view" onClick={() => chartRef.current?.timeScale().scrollToRealTime()} className="flex h-8 w-8 items-center justify-center rounded-md text-zinc-500 hover:bg-white/5 hover:text-zinc-300"><RotateCcw className="h-4 w-4" /></button>
        <span className="mt-1 text-center text-[9px] leading-tight text-zinc-600">Trend and<br />Measure<br />not wired<br />yet</span>
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex h-6 items-center gap-3 px-1 font-mono text-[11px] text-zinc-400">
          {legend ? (
            <span>O <span className="text-zinc-200">{fmt(legend.o)}</span> H <span className="text-zinc-200">{fmt(legend.h)}</span> L <span className="text-zinc-200">{fmt(legend.l)}</span> C <span className={legend.c >= legend.o ? "text-[#00c896]" : "text-[#f6465d]"}>{fmt(legend.c)}</span> <span className={legend.c >= legend.o ? "text-[#00c896]" : "text-[#f6465d]"}>{legend.c >= legend.o ? "+" : ""}{((legend.c - legend.o) / legend.o * 100).toFixed(2)}%</span></span>
          ) : (
            <span className="text-zinc-600">Hover the chart for OHLC, drag to pan, scroll to zoom</span>
          )}
          <span className="ml-auto text-zinc-600">{symbol} {timeframe}</span>
        </div>
        <div ref={containerRef} className="h-[320px] w-full" />
        <div className="flex justify-between px-1 pt-1 text-[11px] text-zinc-600">
          <span>
            {sessionOnly
              ? `${timeframe} candles are built live in this session from price ticks. CoinGecko history comes in 5 minute steps, so there are no historical ${timeframe} candles.`
              : `${timeframe} candles built from CoinGecko 24h history, 5 minute steps, aggregated to ${timeframe}. Volume is approximate.`}
          </span>
          <span>Volume below, live candle updates on every price tick</span>
        </div>
      </div>
    </div>
  );
}
