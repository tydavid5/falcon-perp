// Interaction feedback for FalconPerp, driven by Motion (the library
// formerly called Framer Motion, framer-motion 12). The earlier feedback
// was CSS classes toggled by a document click listener, and a real browser
// check found no visible glow, pulse, or scale on click, only a thin
// outline while held. This version drives the visuals from React state
// through Motion inline styles, so the flash is a real animated value
// that stays visible for 900ms after release and is measurable in
// computed style. Green means the tap was accepted, red means rejected,
// purple is the press itself. No em dashes or double hyphens here.
import { motion, useReducedMotion } from "framer-motion";
import { useRef, useState } from "react";

const PURPLE_GLOW = "0 0 0 4px rgba(171, 159, 242, 0.9), 0 0 28px 8px rgba(171, 159, 242, 0.7)";
const ACCEPT_GLOW = "0 0 0 3px rgba(0, 200, 150, 0.95), 0 0 26px 8px rgba(0, 200, 150, 0.55)";
const DENY_GLOW = "0 0 0 3px rgba(246, 70, 93, 0.95), 0 0 22px 6px rgba(246, 70, 93, 0.6), inset 0 0 0 100px rgba(246, 70, 93, 0.22)";
const NO_GLOW = "0 0 0 0 rgba(0, 0, 0, 0)";

type Flash = "idle" | "accept" | "deny";

// A main action button. Press: scale down with a purple glow that
// settles with a spring on release. Accepted tap: green ring and glow
// that holds 900ms, so a still screenshot half a second after the click
// still shows it. Blocked tap: red ring, red glow, red tint, and a shake
// that also holds 900ms, plus the reason reported through onBlocked so
// the caller shows it inline right next to the button.
export function GlowButton(props: {
  onClick?: () => void;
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
    timer.current = window.setTimeout(() => setFlash("idle"), 900);
  };
  const handle = () => {
    if (props.disabled) return;
    if (props.blockedReason) {
      props.onBlocked?.(props.blockedReason);
      fire("deny");
      return;
    }
    fire("accept");
    props.onClick?.();
  };
  return (
    <motion.button
      type="button"
      title={props.title}
      disabled={props.disabled}
      onClick={handle}
      whileHover={props.disabled || reduce ? undefined : { scale: 1.03 }}
      whileTap={props.disabled || reduce ? undefined : { scale: 0.9, boxShadow: PURPLE_GLOW }}
      animate={
        flash === "accept"
          ? { scale: 1, x: 0, boxShadow: ACCEPT_GLOW }
          : flash === "deny"
            ? { scale: 1, x: [0, -6, 6, -4, 4, 0], boxShadow: DENY_GLOW }
            : { scale: 1, x: 0, boxShadow: NO_GLOW }
      }
      transition={{
        scale: { type: "spring", stiffness: 550, damping: 24 },
        x: flash === "deny" ? { duration: 0.5, times: [0, 0.2, 0.4, 0.6, 0.8, 1] } : { type: "spring", stiffness: 550, damping: 24 },
        boxShadow: { duration: 0.3 },
      }}
      className={props.className}
    >
      {props.children}
    </motion.button>
  );
}

// A lighter tap button for tabs, toggles, and toolbar controls. Same
// spring press as GlowButton, with a purple ring and glow that holds
// 900ms after the tap, so a tab switch is unmistakable. No green or red
// verdict here, the state change itself is the answer.
export function TapButton(props: {
  onClick?: () => void;
  disabled?: boolean;
  className?: string;
  title?: string;
  children: React.ReactNode;
}) {
  const [flash, setFlash] = useState(false);
  const timer = useRef<number | null>(null);
  const reduce = useReducedMotion();
  const handle = () => {
    if (props.disabled) return;
    setFlash(true);
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setFlash(false), 900);
    props.onClick?.();
  };
  return (
    <motion.button
      type="button"
      title={props.title}
      disabled={props.disabled}
      onClick={handle}
      whileHover={props.disabled || reduce ? undefined : { scale: 1.04 }}
      whileTap={props.disabled || reduce ? undefined : { scale: 0.9, boxShadow: PURPLE_GLOW }}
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
