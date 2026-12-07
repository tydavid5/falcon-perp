import { Fragment, useState } from "react";
import { Share2 } from "lucide-react";
import { TapButton } from "./MotionButton";

export type TradeRecord = {
  id: string;
  market: string;
  side: "long" | "short";
  size: number;
  entryPrice: number;
  exitPrice: number;
  pnlSol: number;
  pnlUsd: number;
  leverage: number;
  collateralSol: number;
  openedAt: number;
  closedAt: number;
  sig: string | null;
  demo: boolean;
  reason?: string;
  orderHash?: string;
  falconSigHash?: string;
};

function fmtTime(ts: number) {
  return new Date(ts).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function fmtFullTime(ts: number) {
  return new Date(ts).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function fmtMoney(v: number, decimals: number) {
  const sign = v > 0 ? "+" : v < 0 ? "-" : "";
  return `${sign}$${Math.abs(v).toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("image failed to load"));
    img.src = src;
  });
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

async function drawShareCard(t: TradeRecord) {
  const W = 1080;
  const H = 1080;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const purple = "#AB9FF2";
  const green = "#00c896";
  const red = "#f6465d";
  const pnlColor = t.pnlUsd >= 0 ? green : red;

  ctx.fillStyle = "#0b0e14";
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = purple;
  ctx.fillRect(0, 0, W, 12);

  let markX = 72;
  try {
    const img = await loadImage("/falcon-mark.png");
    ctx.drawImage(img, 72, 72, 120, 120);
    markX = 216;
  } catch {
    markX = 72;
  }
  ctx.fillStyle = "#ffffff";
  ctx.font = "800 54px Arial, sans-serif";
  ctx.textBaseline = "alphabetic";
  ctx.fillText("FALCONPERP", markX, 128);
  ctx.fillStyle = purple;
  ctx.font = "400 30px Arial, sans-serif";
  ctx.fillText("Quantum safe perp DEX, Solana devnet", markX, 178);

  if (t.demo) {
    ctx.font = "800 32px Arial, sans-serif";
    const label = "DEMO";
    const tw = ctx.measureText(label).width;
    const bw = tw + 48;
    const bx = W - 72 - bw;
    ctx.fillStyle = purple;
    roundRect(ctx, bx, 76, bw, 64, 12);
    ctx.fill();
    ctx.fillStyle = "#0b0e14";
    ctx.fillText(label, bx + 24, 120);
  }

  ctx.fillStyle = "#ffffff";
  ctx.font = "800 76px Arial, sans-serif";
  ctx.fillText(t.market, 72, 340);
  ctx.fillStyle = pnlColor;
  ctx.font = "800 56px Arial, sans-serif";
  ctx.fillText(t.side === "long" ? "LONG" : "SHORT", 72, 420);

  ctx.fillStyle = "#8a8f9c";
  ctx.font = "400 32px Arial, sans-serif";
  ctx.fillText("Realized PnL", 72, 540);
  ctx.fillStyle = pnlColor;
  ctx.font = "800 150px Arial, sans-serif";
  ctx.fillText(fmtMoney(t.pnlUsd, 2), 72, 680);
  ctx.fillStyle = "#c9ccd6";
  ctx.font = "400 44px Arial, sans-serif";
  ctx.fillText(`${fmtMoney(t.pnlSol, 4).replace("$", "")} SOL`, 72, 756);

  ctx.strokeStyle = "#1c2330";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(72, 820);
  ctx.lineTo(W - 72, 820);
  ctx.stroke();

  const stats: Array<[string, string]> = [
    ["Leverage", `${t.leverage}x`],
    ["Size", `${t.size.toFixed(4)} ${t.market.split("-")[0]}`],
    ["Entry", `$${t.entryPrice.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`],
    ["Exit", `$${t.exitPrice.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`],
  ];
  stats.forEach((s, i) => {
    const x = i % 2 === 0 ? 72 : 576;
    const y = i < 2 ? 900 : 980;
    ctx.fillStyle = "#8a8f9c";
    ctx.font = "400 28px Arial, sans-serif";
    ctx.fillText(s[0], x, y - 8);
    ctx.fillStyle = "#ffffff";
    ctx.font = "800 42px Arial, sans-serif";
    ctx.fillText(s[1], x, y + 40);
  });

  ctx.fillStyle = purple;
  ctx.font = "400 28px Arial, sans-serif";
  ctx.fillText("falcon-perp.vercel.app", 72, 1060);

  return new Promise<void>((resolve) => {
    canvas.toBlob((blob) => {
      if (!blob) { resolve(); return; }
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `falconperp-pnl-${t.id}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      resolve();
    }, "image/png");
  });
}

export function TradeHistory({ trades }: { trades: TradeRecord[] }) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [sharingId, setSharingId] = useState<string | null>(null);

  const share = async (t: TradeRecord) => {
    setSharingId(t.id);
    try {
      await drawShareCard(t);
    } finally {
      setSharingId(null);
    }
  };

  return (
    <div>
      <h2 className="mb-2 text-xs font-bold">Trade history</h2>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[820px] text-left text-sm">
          <thead>
            <tr className="text-xs text-zinc-500">
              <th className="py-1 pr-3 font-medium">Market</th>
              <th className="py-1 pr-3 font-medium">Side</th>
              <th className="py-1 pr-3 text-right font-medium">Size</th>
              <th className="py-1 pr-3 text-right font-medium">Entry</th>
              <th className="py-1 pr-3 text-right font-medium">Exit</th>
              <th className="py-1 pr-3 text-right font-medium">PnL</th>
              <th className="py-1 font-medium">Time</th>
            </tr>
          </thead>
          <tbody>
            {trades.length === 0 && (
              <tr className="border-t border-[#1c2330]">
                <td colSpan={7} className="py-3">
                  <p className="font-semibold text-zinc-200">No trades yet.</p>
                  <p className="mt-1 text-zinc-400">Close a position and it will list here with entry, exit, and PnL.</p>
                </td>
              </tr>
            )}
            {trades.map((t) => {
              const expanded = expandedId === t.id;
              const pnlColor = t.pnlUsd >= 0 ? "text-[#00c896]" : "text-[#f6465d]";
              return (
                <Fragment key={t.id}>
                  <tr
                    onClick={() => setExpandedId(expanded ? null : t.id)}
                    className="cursor-pointer border-t border-[#1c2330] transition-colors hover:bg-white/[0.03]"
                  >
                    <td className="py-2 pr-3 font-semibold">
                      {t.market}{" "}
                      {t.demo && <span className="ml-1 rounded bg-[#AB9FF2]/20 px-1 py-0.5 text-[10px] font-bold text-[#AB9FF2]">DEMO</span>}
                    </td>
                    <td className={`py-2 pr-3 font-mono font-bold ${t.side === "long" ? "text-[#00c896]" : "text-[#f6465d]"}`}>
                      {t.side === "long" ? "Long" : "Short"}
                    </td>
                    <td className="py-2 pr-3 text-right font-mono">{t.size.toFixed(4)} {t.market.split("-")[0]}</td>
                    <td className="py-2 pr-3 text-right font-mono">${t.entryPrice.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                    <td className="py-2 pr-3 text-right font-mono">${t.exitPrice.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                    <td className={`py-2 pr-3 text-right font-mono font-bold ${pnlColor}`}>{fmtMoney(t.pnlUsd, 2)}</td>
                    <td className="py-2 font-mono text-zinc-400">{fmtTime(t.closedAt)}</td>
                  </tr>
                  {expanded && (
                    <tr className="border-t border-[#1c2330]">
                      <td colSpan={7} className="py-3">
                        <div className="rounded-md bg-white/[0.03] p-3">
                          <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm sm:grid-cols-3">
                            <div><div className="text-xs text-zinc-500">Leverage</div><div className="font-mono font-semibold">{t.leverage}x</div></div>
                            <div><div className="text-xs text-zinc-500">Collateral</div><div className="font-mono font-semibold">{t.collateralSol.toFixed(4)} SOL</div></div>
                            <div><div className="text-xs text-zinc-500">Size</div><div className="font-mono font-semibold">{t.size.toFixed(4)} {t.market.split("-")[0]}</div></div>
                            <div><div className="text-xs text-zinc-500">Entry price</div><div className="font-mono font-semibold">${t.entryPrice.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div></div>
                            <div><div className="text-xs text-zinc-500">Exit price</div><div className="font-mono font-semibold">${t.exitPrice.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div></div>
                            <div><div className="text-xs text-zinc-500">PnL, USD</div><div className={`font-mono font-semibold ${pnlColor}`}>{fmtMoney(t.pnlUsd, 2)}</div></div>
                            <div><div className="text-xs text-zinc-500">PnL, SOL</div><div className={`font-mono font-semibold ${pnlColor}`}>{fmtMoney(t.pnlSol, 4).replace("$", "")} SOL</div></div>
                            <div><div className="text-xs text-zinc-500">Opened</div><div className="font-mono">{fmtFullTime(t.openedAt)}</div></div>
                            <div><div className="text-xs text-zinc-500">Closed</div><div className="font-mono">{fmtFullTime(t.closedAt)}</div></div>
                            {t.reason && <div><div className="text-xs text-zinc-500">Close reason</div><div className="font-semibold">{t.reason}</div></div>}
                            {t.orderHash && <div><div className="text-xs text-zinc-500">Order hash</div><div className="break-all font-mono text-xs">{t.orderHash}</div></div>}
                            {t.falconSigHash && <div><div className="text-xs text-zinc-500">Falcon signature hash</div><div className="break-all font-mono text-xs">{t.falconSigHash}</div></div>}
                          </div>
                          <div className="mt-3 flex flex-wrap items-center gap-2">
                            <TapButton
                              onClick={() => share(t)}
                              className="flex items-center gap-1.5 rounded-md border border-[#AB9FF2]/40 bg-[#AB9FF2]/10 px-3 py-1.5 text-xs font-bold text-[#AB9FF2]"
                            >
                              <Share2 className="h-3.5 w-3.5" />
                              {sharingId === t.id ? "Preparing card..." : "Share PnL"}
                            </TapButton>
                            {t.demo ? (
                              <span className="rounded bg-[#AB9FF2]/20 px-2 py-1 text-[11px] font-bold text-[#AB9FF2]">DEMO trade, no onchain transaction, no explorer link.</span>
                            ) : t.sig ? (
                              <a
                                className="font-mono text-xs text-[#AB9FF2] underline"
                                href={`https://explorer.solana.com/tx/${t.sig}?cluster=devnet`}
                                target="_blank"
                                rel="noreferrer"
                              >
                                View close transaction on Solana Explorer
                              </a>
                            ) : (
                              <span className="text-xs text-zinc-500">Close transaction signature not recorded.</span>
                            )}
                          </div>
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
