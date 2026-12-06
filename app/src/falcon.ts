import { falcon512 } from "@noble/post-quantum/falcon.js";

export const PROGRAM_ID = "67fWPVUhpVhVYYA6JQrLz9RJLdFJuDTDvHdFTy2Si8fJ";
export const DEVNET_RPC = "https://api.devnet.solana.com";

export type MarketDef = {
  id: number;
  symbol: string;
  base: string;
  feedId: string;
  coinGeckoId: string;
  decimals: number;
  initPrice: number;
};

export const MARKETS: MarketDef[] = [
  {
    id: 0,
    symbol: "SOL-PERP",
    base: "SOL",
    feedId: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
    coinGeckoId: "solana",
    decimals: 2,
    initPrice: 60.73,
  },
  {
    id: 1,
    symbol: "BTC-PERP",
    base: "BTC",
    feedId: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
    coinGeckoId: "bitcoin",
    decimals: 0,
    initPrice: 46034,
  },
  {
    id: 2,
    symbol: "ETH-PERP",
    base: "ETH",
    feedId: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
    coinGeckoId: "ethereum",
    decimals: 2,
    initPrice: 1430.72,
  },
];

export function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function sha256(data: Uint8Array): Promise<Uint8Array> {
  const buf = await crypto.subtle.digest("SHA-256", data as BufferSource);
  return new Uint8Array(buf);
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function shortHex(hex: string, n = 10): string {
  return hex.length > n * 2 ? `${hex.slice(0, n)}...${hex.slice(-n)}` : hex;
}

export type FalconIdentity = {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
  publicKeyHash: Uint8Array;
};

export function loadFalconIdentity(): FalconIdentity | null {
  try {
    const raw = localStorage.getItem("falcon-perp-identity");
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const publicKey = Uint8Array.from(atob(parsed.pk), (c) => c.charCodeAt(0));
    const secretKey = Uint8Array.from(atob(parsed.sk), (c) => c.charCodeAt(0));
    const publicKeyHash = Uint8Array.from(atob(parsed.hash), (c) => c.charCodeAt(0));
    if (publicKey.length !== 897) return null;
    return { publicKey, secretKey, publicKeyHash };
  } catch {
    return null;
  }
}

export function saveFalconIdentity(id: FalconIdentity) {
  const enc = (b: Uint8Array) => btoa(String.fromCharCode(...b));
  localStorage.setItem(
    "falcon-perp-identity",
    JSON.stringify({ pk: enc(id.publicKey), sk: enc(id.secretKey), hash: enc(id.publicKeyHash) })
  );
}

export async function createFalconIdentity(): Promise<FalconIdentity> {
  const keys = falcon512.keygen();
  const publicKeyHash = await sha256(keys.publicKey);
  const id: FalconIdentity = { publicKey: keys.publicKey, secretKey: keys.secretKey, publicKeyHash };
  saveFalconIdentity(id);
  return id;
}

export type SignedIntent = {
  payload: string;
  payloadBytes: Uint8Array;
  orderHash: Uint8Array;
  signature: Uint8Array;
  signatureHash: Uint8Array;
  valid: boolean;
};

export async function signIntent(id: FalconIdentity, payload: string): Promise<SignedIntent> {
  const payloadBytes = new TextEncoder().encode(payload);
  const signature = falcon512.sign(payloadBytes, id.secretKey);
  const valid = falcon512.verify(signature, payloadBytes, id.publicKey);
  const orderHash = await sha256(payloadBytes);
  const signatureHash = await sha256(signature);
  return { payload, payloadBytes, orderHash, signature, signatureHash, valid };
}

export function verifyIntent(id: FalconIdentity, intent: SignedIntent): boolean {
  try {
    return falcon512.verify(intent.signature, intent.payloadBytes, id.publicKey);
  } catch {
    return false;
  }
}

export function verifyBytes(publicKey: Uint8Array, signature: Uint8Array, payloadBytes: Uint8Array): boolean {
  try {
    return falcon512.verify(signature, payloadBytes, publicKey);
  } catch {
    return false;
  }
}
