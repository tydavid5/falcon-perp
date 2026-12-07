import { Fragment, useState } from "react";
import { Share2 } from "lucide-react";
import { TapButton } from "./MotionButton";
import { drawShareCard } from "./shareCard";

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

export function TradeHistory({ trades }: { trades: TradeRecord[] }) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [sharingId, setSharingId] = useState<string | null>(null);

  const share = async (t: TradeRecord) => {
    setSharingId(t.id);
    try {
      await drawShareCard({
        id: t.id,
        market: t.market,
        side: t.side,
        size: t.size,
        entryPrice: t.entryPrice,
        exitPrice: t.exitPrice,
        exitLabel: "Exit",
        pnlSol: t.pnlSol,
        pnlUsd: t.pnlUsd,
        pnlLabel: "Realized PnL",
        leverage: t.leverage,
        demo: t.demo,
        open: false,
      });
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
