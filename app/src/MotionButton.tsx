// Interaction feedback for FalconPerp, driven by Motion (the library
// formerly called Framer Motion, framer-motion 12). The earlier feedback
// was CSS classes toggled by a document click listener, and a real browser
// check found no visible glow, pulse, or scale on click, only a thin
// outline while held. This version drives the visuals from React state
// through Motion inline styles, so the flash is a real animated value
// that stays visible briefly after release and is measurable in
// computed style. The glow is deliberately quiet: a thin ring and a
// small soft halo, calm like a trading app, not a neon sign. Green
// means the tap was accepted, red means rejected, purple is the press
// itself. Every tap also fires a single 10ms haptic pulse where the
// device supports navigator.vibrate, so the tap can be felt as well as
// seen. No em dashes or double hyphens here.
import { motion, useReducedMotion } from "framer-motion";
import { useRef, useState } from "react";

// Quiet glows: a thin ring plus a small soft halo. The ring sits at
// 2px and about half opacity, the halo blur is 12px, so the feedback is
// clearly visible on a dark terminal but never shouts.
const PURPLE_GLOW = "0 0 0 2px rgba(171, 159, 242, 0.5), 0 0 12px 2px rgba(171, 159, 242, 0.35)";
const ACCEPT_GLOW = "0 0 0 2px rgba(0, 200, 150, 0.55), 0 0 12px 2px rgba(0, 200, 150, 0.3)";
const DENY_GLOW = "0 0 0 2px rgba(246, 70, 93, 0.6), 0 0 12px 2px rgba(246, 70, 93, 0.3), inset 0 0 0 100px rgba(246, 70, 93, 0.12)";
const NO_GLOW = "0 0 0 0 rgba(0, 0, 0, 0)";

// How long a flash lingers after release, short enough to feel calm.
const FLASH_MS = 500;

// One light haptic tap, about 10ms, a small felt tap, not a buzz.
// Guarded: only fires where navigator.vibrate exists, once per tap,
// and skipped when the user prefers reduced motion.
function tapHaptic(reduce: boolean | null) {
  if (reduce) return;
  try {
    if (typeof navigator !== "undefined" && "vibrate" in navigator) {
      navigator.vibrate(10);
    }
  } catch {
    // No haptics on this device or browser, the visual flash is enough.
  }
}

type Flash = "idle" | "accept" | "deny";

// A main action button. Press: a gentle scale down with a quiet purple
// glow that settles with a spring on release. Accepted tap: a soft green
// ring and glow that holds 500ms, so a still screenshot shortly after
// the click still shows it. Blocked tap: a soft red ring, red glow, red
// tint, and a shake that also holds, plus the reason reported through
// onBlocked so the caller shows it inline right next to the button.
// Every tap also fires one 10ms haptic pulse where supported.
export function GlowButton(props: {
  onClick?: (e: React.MouseEvent) => void;
  blockedReason?: string | null;
  onBlocked?: (reason: string) => void;
  disabled?: boolean;
  className?: string;
  title?: string;
  children: React.ReactNode;
}) {
  const [flash, setFlash] = useState<Flash>("idle");
  const timer = useRef<number | null>(null);
  const reduce = useReducedMotion();
  const fire = (kind: Flash) => {
    setFlash(kind);
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setFlash("idle"), FLASH_MS);
  };
  const handle = (e: React.MouseEvent) => {
    if (props.disabled) return;
    tapHaptic(reduce);
    if (props.blockedReason) {
      props.onBlocked?.(props.blockedReason);
      fire("deny");
      return;
    }
    fire("accept");
    props.onClick?.(e);
  };
  return (
    <motion.button
      type="button"
      title={props.title}
      disabled={props.disabled}
      onClick={handle}
      whileHover={props.disabled || reduce ? undefined : { scale: 1.02 }}
      whileTap={props.disabled || reduce ? undefined : { scale: 0.96, boxShadow: PURPLE_GLOW }}
      animate={
        flash === "accept"
          ? { scale: 1, x: 0, boxShadow: ACCEPT_GLOW }
          : flash === "deny"
            ? { scale: 1, x: [0, -10, 10, -8, 8, -6, 6, -3, 0], boxShadow: DENY_GLOW }
            : { scale: 1, x: 0, boxShadow: NO_GLOW }
      }
      transition={{
        scale: { type: "spring", stiffness: 550, damping: 24 },
        x: flash === "deny" ? { duration: 0.9, times: [0, 0.12, 0.25, 0.37, 0.5, 0.62, 0.75, 0.87, 1] } : { type: "spring", stiffness: 550, damping: 24 },
        boxShadow: { duration: 0.3 },
      }}
      className={props.className}
    >
      {props.children}
    </motion.button>
  );
}

// A lighter tap button for tabs, toggles, and toolbar controls. Same
// gentle spring press as GlowButton, with a quiet purple ring and glow
// that holds 500ms after the tap, so a tab switch is unmistakable. No
// green or red verdict here, the state change itself is the answer.
// Every tap also fires one 10ms haptic pulse where supported.
export function TapButton(props: {
  onClick?: (e: React.MouseEvent) => void;
  disabled?: boolean;
  className?: string;
  title?: string;
  children: React.ReactNode;
}) {
  const [flash, setFlash] = useState(false);
  const timer = useRef<number | null>(null);
  const reduce = useReducedMotion();
  const handle = (e: React.MouseEvent) => {
    if (props.disabled) return;
    tapHaptic(reduce);
    setFlash(true);
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setFlash(false), FLASH_MS);
    props.onClick?.(e);
  };
  return (
    <motion.button
      type="button"
      title={props.title}
      disabled={props.disabled}
      onClick={handle}
      whileHover={props.disabled || reduce ? undefined : { scale: 1.02 }}
      whileTap={props.disabled || reduce ? undefined : { scale: 0.96, boxShadow: PURPLE_GLOW }}
      animate={flash ? { scale: 1, boxShadow: PURPLE_GLOW } : { scale: 1, boxShadow: NO_GLOW }}
      transition={{
        scale: { type: "spring", stiffness: 550, damping: 24 },
        boxShadow: { duration: 0.3 },
      }}
      className={props.className}
    >
      {props.children}
    </motion.button>
  );
}
