// The one PnL share card generator for FalconPerp. Trade History and the
// Positions tab both draw through this file, so the card looks the same
// wherever it is shared from. A closed trade says Realized PnL with an
// Exit price. An open position says Unrealized PnL with a Mark price and
// is marked OPEN POSITION, so nobody mistakes a live position for a
// closed trade. No em dashes or double hyphens here.

export type ShareCardData = {
  id: string;
  market: string;
  side: "long" | "short";
  size: number;
  entryPrice: number;
  exitPrice: number;
  exitLabel: string;
  pnlSol: number;
  pnlUsd: number;
  pnlLabel: string;
  leverage: number;
  demo: boolean;
  open: boolean;
};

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

export async function drawShareCard(t: ShareCardData) {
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

  if (t.open) {
    ctx.fillStyle = purple;
    ctx.font = "800 32px Arial, sans-serif";
    ctx.fillText("OPEN POSITION, LIVE", 72, 480);
  }

  ctx.fillStyle = "#8a8f9c";
  ctx.font = "400 32px Arial, sans-serif";
  ctx.fillText(t.pnlLabel, 72, 540);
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
    [t.exitLabel, `$${t.exitPrice.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`],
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
