import { Buffer } from "buffer";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";

// Vite does not provide a Buffer global, but the Solana libraries and the
// PDA helpers in App.tsx use Buffer.from. Without this, every PDA
// derivation throws ReferenceError: Buffer is not defined in the browser.
if (typeof globalThis.Buffer === "undefined") {
  globalThis.Buffer = Buffer;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
