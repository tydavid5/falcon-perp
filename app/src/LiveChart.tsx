import { useEffect, useMemo, useRef, useState } from "react";
import {
  createChart, CandlestickSeries, HistogramSeries, CrosshairMode, ColorType,
  type IChartApi, type ISeriesApi, type CandlestickData, type HistogramData, type UTCTimestamp,
} from "lightweight-charts";
import { Crosshair, TrendingUp, Ruler, ZoomIn, ZoomOut, RotateCcw, Info } from "lucide-react";
import { AnimatePresence, motion } from "framer-motion";
import { TapButton } from "./MotionButton";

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
export type CandleBar = CandlestickData<UTCTimestamp> & { volume: number };

// Bars fed to lightweight-charts must be finite, sorted, de-duplicated by
// time, and have high >= low. Anything else makes setData or update throw,
// and without a guard that throw used to unmount the whole page.
export function sanitizeBars(bars: CandleBar[]): CandleBar[] {
  const byTime = new Map<number, CandleBar>();
  for (const b of bars) {
    if (!b || !Number.isFinite(b.time) || !Number.isFinite(b.open) || !Number.isFinite(b.high) ||
      !Number.isFinite(b.low) || !Number.isFinite(b.close) || !Number.isFinite(b.volume)) continue;
    const high = Math.max(b.high, b.low, b.open, b.close);
    const low = Math.min(b.high, b.low, b.open, b.close);
    byTime.set(b.time, { ...b, high, low, volume: Math.max(0, b.volume) });
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

function fmtCompact(v: number) {
  if (v >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `$${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `$${(v / 1e3).toFixed(1)}K`;
  return `$${v.toFixed(2)}`;
}

export function LiveChart({ symbol, decimals, livePrice, timeframe, bars, status, onRetry, volume24h, chartSource, chartError }: {
  symbol: string; decimals: number; livePrice: number; timeframe: Timeframe;
  bars: CandleBar[]; status: HistoryStatus; onRetry: () => void;
  volume24h: number | null; chartSource: string; chartError?: string | null;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volumeRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const barsRef = useRef<CandleBar[]>([]);
  const tfSec = TIMEFRAMES.find((t) => t.id === timeframe)?.seconds ?? 3600;
  const [legend, setLegend] = useState<{ o: number; h: number; l: number; c: number } | null>(null);
  const [barCount, setBarCount] = useState(0);
  const [magnet, setMagnet] = useState(false);
  const [crosshairOn, setCrosshairOn] = useState(true);
  const [showSources, setShowSources] = useState(false);
  const [tool, setTool] = useState<"crosshair" | "trend" | "measure">("crosshair");
  const [chartFailed, setChartFailed] = useState<string | null>(null);
  // Short tap hint for toolbar buttons that are disabled for now, shown
  // right under the toolbar instead of leaving a dead button with no answer.
  const [toolHint, setToolHint] = useState<string | null>(null);
  const safeBars = useMemo(() => sanitizeBars(bars), [bars]);
  // Cached bars render at once while a fresh fetch runs, so the chart is
  // never held hostage by a slow source.
  const hasBars = safeBars.length >= 2;
  const showChart = status === "live" || (status === "loading" && hasBars);

  useEffect(() => {
    setChartFailed(null);
  }, [symbol, timeframe]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !showChart) return;
    let chart: IChartApi | null = null;
    try {
      chart = createChart(el, {
      width: el.clientWidth,
      height: 320,
      layout: { background: { type: ColorType.Solid, color: "#0a0e14" }, textColor: "#8a93a6", fontSize: 11 },
      grid: { vertLines: { color: "#141a24" }, horzLines: { color: "#141a24" } },
      crosshair: { mode: !crosshairOn ? CrosshairMode.Hidden : magnet ? CrosshairMode.Magnet : CrosshairMode.Normal },
      rightPriceScale: { borderColor: "#1c2330" },
      timeScale: { borderColor: "#1c2330", timeVisible: true, secondsVisible: false },
      handleScroll: { mouseWheel: false, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: true },
      handleScale: { mouseWheel: false, pinch: true, axisPressedMouseMove: true, axisDoubleClickReset: true },
    });
    const candles = chart.addSeries(CandlestickSeries, {
      upColor: "#00c896", downColor: "#f6465d", wickUpColor: "#00c896", wickDownColor: "#f6465d", borderVisible: false,
    });
    const volume = chart.addSeries(HistogramSeries, { priceFormat: { type: "volume" }, priceScaleId: "" });
    chart.priceScale("").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    chartRef.current = chart;
    candleRef.current = candles;
    volumeRef.current = volume;
    const ro = new ResizeObserver(() => chart?.applyOptions({ width: el.clientWidth }));
    ro.observe(el);
    chart.subscribeCrosshairMove((param) => {
      if (!param.time || !param.seriesData || param.seriesData.size === 0) { setLegend(null); return; }
      const data = param.seriesData.get(candles) as CandlestickData | undefined;
      if (data && typeof data.open === "number") setLegend({ o: data.open, h: data.high, l: data.low, c: data.close });
      else setLegend(null);
    });
    return () => { ro.disconnect(); chart?.remove(); chartRef.current = null; candleRef.current = null; volumeRef.current = null; };
    } catch (e) {
      setChartFailed(e instanceof Error ? e.message : "Chart failed to start");
      if (chart) { try { chart.remove(); } catch { /* already torn down */ } }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol, timeframe, showChart, magnet, crosshairOn]);

  useEffect(() => {
    if (!candleRef.current || !volumeRef.current || !showChart) return;
    if (safeBars.length < 2) return;
    try {
      barsRef.current = safeBars;
      setBarCount(safeBars.length);
      candleRef.current.setData(safeBars);
      volumeRef.current.setData(safeBars.map((b) => ({
        time: b.time,
        value: b.volume,
        color: b.close >= b.open ? "rgba(0, 200, 150, 0.4)" : "rgba(246, 70, 93, 0.4)",
      } as HistogramData<UTCTimestamp>)));
      candleRef.current.priceScale().applyOptions({ autoScale: true });
      chartRef.current?.timeScale().setVisibleRange({ from: safeBars[0].time, to: safeBars[safeBars.length - 1].time });
    } catch (e) {
      setChartFailed(e instanceof Error ? e.message : "Chart failed to draw the candles");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [safeBars, showChart]);

  useEffect(() => {
    const series = candleRef.current;
    const vol = volumeRef.current;
    if (!series || !vol || !showChart) return;
    const bars = barsRef.current;
    if (bars.length === 0) return;
    if (!Number.isFinite(livePrice) || livePrice <= 0) return;
    try {
      const nowBucket = Math.floor(Date.now() / 1000 / tfSec) * tfSec as UTCTimestamp;
      const last = bars[bars.length - 1];
      if (nowBucket < last.time) return;
      if (nowBucket > last.time) {
        const next: CandleBar = { time: nowBucket, open: last.close, high: Math.max(last.close, livePrice), low: Math.min(last.close, livePrice), close: livePrice, volume: 0 };
        bars.push(next);
        series.update(next);
        vol.update({ time: nowBucket, value: next.volume, color: next.close >= next.open ? "rgba(0, 200, 150, 0.4)" : "rgba(246, 70, 93, 0.4)" });
      } else {
        const updated: CandleBar = {
          ...last,
          high: Math.max(last.high, livePrice),
          low: Math.min(last.low, livePrice),
          close: livePrice,
          volume: last.volume,
        };
        bars[bars.length - 1] = updated;
        series.update(updated);
        vol.update({ time: updated.time, value: updated.volume, color: updated.close >= updated.open ? "rgba(0, 200, 150, 0.4)" : "rgba(246, 70, 93, 0.4)" });
      }
    } catch (e) {
      setChartFailed(e instanceof Error ? e.message : "Chart failed on a live tick");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [livePrice]);

  const resetView = () => {
    const chart = chartRef.current;
    const bars = barsRef.current;
    if (!chart || bars.length === 0) return;
    try {
      chart.timeScale().setVisibleRange({ from: bars[0].time, to: bars[bars.length - 1].time });
      candleRef.current?.priceScale().applyOptions({ autoScale: true });
      volumeRef.current?.priceScale().applyOptions({ autoScale: true });
    } catch { /* keep the current view when the range is not usable */ }
  };

  const zoom = (factor: number) => {
    const chart = chartRef.current;
    if (!chart) return;
    try {
      const range = chart.timeScale().getVisibleLogicalRange();
      if (!range) return;
      const center = (range.from + range.to) / 2;
      const half = ((range.to - range.from) / 2) * factor;
      chart.timeScale().setVisibleLogicalRange({ from: center - half, to: center + half });
    } catch { /* keep the current zoom when the range is not usable */ }
  };

  const fmt = (v: number) => `$${v.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`;

  // No candles yet: a skeleton in the same layout as the chart, so the
  // timeframe tabs and header above are already visible and nothing jumps
  // when the candles land. The rest of the page never waits on this.
  if (!hasBars && status !== "unavailable" && !chartFailed) {
    return (
      <div className="flex gap-1">
        <div className="flex shrink-0 flex-col items-center gap-1 border-r border-[#1c2330] pr-1 pt-1" aria-hidden="true">
          <span className="skeleton h-10 w-10 sm:h-8 sm:w-8" />
          <span className="skeleton h-10 w-10 sm:h-8 sm:w-8" />
          <span className="skeleton h-10 w-10 sm:h-8 sm:w-8" />
          <span className="skeleton h-10 w-10 sm:h-8 sm:w-8" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex h-6 items-center px-1">
            <span className="skeleton h-3 w-48" />
          </div>
          <div className="skeleton flex h-[320px] w-full flex-col items-center justify-center gap-2 px-4 text-center">
            <span className="relative text-sm text-zinc-400">Loading {timeframe} candles for {symbol}...</span>
          </div>
        </div>
      </div>
    );
  }
  if (status === "unavailable" || chartFailed) {
    return (
      <div className="flex h-[340px] flex-col items-center justify-center gap-2 rounded-md border border-[#1c2330] bg-[#0d1117] text-center">
        <span className="text-sm text-zinc-300">{timeframe} chart unavailable right now.</span>
        <span className="max-w-md text-xs text-zinc-500">
          {chartFailed || chartError || "Binance, Kraken, and CoinGecko all failed to return candles. The live price above is current. The chart returns on the next refresh."}
        </span>
        <TapButton onClick={() => { setChartFailed(null); onRetry(); }} className="rounded-md bg-[#AB9FF2]/20 px-3 py-1 text-xs font-semibold text-[#AB9FF2]">Retry chart</TapButton>
      </div>
    );
  }

  const toolBtn = (id: "crosshair" | "trend" | "measure", label: string, icon: React.ReactNode, disabled?: boolean) => (
    <TapButton key={id} title={label}
      onClick={() => { if (disabled) { setToolHint(`${label} coming soon.`); return; } setToolHint(null); setTool(id); }}
      className={`flex h-10 w-10 items-center justify-center rounded-md transition-colors sm:h-8 sm:w-8 ${tool === id && !disabled ? "bg-[#AB9FF2]/20 text-[#AB9FF2]" : "text-zinc-500 hover:bg-white/5 hover:text-zinc-300"} ${disabled ? "opacity-40" : ""}`}>
      {icon}
    </TapButton>
  );

  return (
    <div className="flex gap-1">
      <div className="flex shrink-0 flex-col items-center gap-1 border-r border-[#1c2330] pr-1 pt-1" aria-label="Drawing tools">
        <TapButton title={crosshairOn ? "Crosshair on, click to hide it" : "Crosshair off, click to show it"} onClick={() => { setToolHint(null); setTool("crosshair"); setCrosshairOn((v) => !v); }}
          className={`flex h-10 w-10 items-center justify-center rounded-md transition-colors sm:h-8 sm:w-8 ${crosshairOn ? "bg-[#AB9FF2]/20 text-[#AB9FF2]" : "text-zinc-500 hover:bg-white/5 hover:text-zinc-300"}`}>
          <Crosshair className="h-4 w-4" />
        </TapButton>
        <TapButton title="Crosshair magnet" onClick={() => { setToolHint(null); setMagnet((m) => !m); }} className={`flex h-10 w-10 items-center justify-center rounded-md text-[10px] font-bold transition-colors sm:h-8 sm:w-8 ${magnet ? "bg-[#AB9FF2]/20 text-[#AB9FF2]" : "text-zinc-500 hover:bg-white/5"}`}>MAG</TapButton>
        {toolBtn("trend", "Trend line", <TrendingUp className="h-4 w-4" />, true)}
        {toolBtn("measure", "Measure", <Ruler className="h-4 w-4" />, true)}
        <TapButton title="Zoom in" onClick={() => zoom(0.8)} className="flex h-10 w-10 items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-white/5 hover:text-zinc-300 sm:h-8 sm:w-8"><ZoomIn className="h-4 w-4" /></TapButton>
        <TapButton title="Zoom out" onClick={() => zoom(1.25)} className="flex h-10 w-10 items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-white/5 hover:text-zinc-300 sm:h-8 sm:w-8"><ZoomOut className="h-4 w-4" /></TapButton>
        <TapButton title="Reset view" onClick={resetView} className="flex h-10 w-10 items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-white/5 hover:text-zinc-300 sm:h-8 sm:w-8"><RotateCcw className="h-4 w-4" /></TapButton>
        <AnimatePresence>
          {toolHint && (
            <motion.span key="tool-hint" initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ type: "spring", stiffness: 500, damping: 30 }} className="mt-1 max-w-[76px] text-center text-[9px] leading-tight text-amber-300">{toolHint}</motion.span>
          )}
        </AnimatePresence>
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex h-6 items-center gap-3 px-1 font-mono text-[11px] text-zinc-400">
          {legend ? (
            <span>O <span className="text-zinc-200">{fmt(legend.o)}</span> H <span className="text-zinc-200">{fmt(legend.h)}</span> L <span className="text-zinc-200">{fmt(legend.l)}</span> C <span className={legend.c >= legend.o ? "text-[#00c896]" : "text-[#f6465d]"}>{fmt(legend.c)}</span> <span className={legend.c >= legend.o ? "text-[#00c896]" : "text-[#f6465d]"}>{legend.c >= legend.o ? "+" : ""}{((legend.c - legend.o) / legend.o * 100).toFixed(2)}%</span></span>
          ) : (
            <span className="text-zinc-600">Hover the chart for OHLC, drag to pan, zoom with the buttons or pinch, page scroll works as normal</span>
          )}
          <span className="ml-auto text-zinc-600">{symbol} {timeframe}</span>
        </div>
        <div ref={containerRef} className="h-[320px] w-full" />
        <div className="flex flex-wrap justify-between gap-x-4 gap-y-0.5 px-1 pt-1 text-[11px] text-zinc-600">
          <TapButton onClick={() => setShowSources((v) => !v)} className="flex items-center gap-1 text-zinc-500 hover:text-zinc-300" aria-expanded={showSources}>
            <Info className="h-3 w-3" /> Data sources
          </TapButton>
        </div>
        <AnimatePresence>
          {showSources && (
            <motion.div key="chart-sources" initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ type: "spring", stiffness: 500, damping: 30 }} className="mt-1 rounded-md border border-[#1c2330] bg-white/[0.03] px-2 py-1.5 text-[11px] leading-relaxed text-zinc-500">
              <p>Candles from {chartSource}, {barCount} bars. Mark price from CoinGecko. Live ticks update the current candle in place.</p>
              <p>24h volume approx {volume24h !== null ? fmtCompact(volume24h) : "loading"}, same value as the header above. Spot exchange volume is approximate for perps.</p>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}
