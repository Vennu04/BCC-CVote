import { useEffect, useRef, useState } from "react";
import { playTick } from "../../utils/auctionSounds";

// Seconds left on the server's countdown, corrected for this device's clock.
export function useClockLeft(countdown, clockOffset) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!countdown) return undefined;
    const t = setInterval(() => setNow(Date.now()), 200);
    return () => clearInterval(t);
  }, [countdown]);
  if (!countdown?.ends_at_iso) return null;
  const offset = clockOffset?.current || 0;
  return Math.max(0, (Date.parse(countdown.ends_at_iso) - (now + offset)) / 1000);
}

// What the auctioneer would be saying right now.
export function clockCall(countdown, left) {
  if (!countdown || left == null) return null;
  if (countdown.kind === "idle") return left > 0 ? "Who'll open the bidding?" : "No bids — passing…";
  if (countdown.kind === "pass") return left > 0 ? "Last call…" : "Unsold…";
  const share = left / (countdown.seconds || 1);
  if (left <= 0) return "SOLD!";
  if (share <= 1 / 3) return "Going twice…";
  if (share <= 2 / 3) return "Going once…";
  return "Bidding open";
}

// The going-once / going-twice countdown ring for the player up now.
// waitingOn: name of the captain who has to answer before it runs out.
export default function BidClock({ countdown, clockOffset, waitingOn, size = "md", tick = false }) {
  const left = useClockLeft(countdown, clockOffset);
  const lastTick = useRef(null);
  const secs = left == null ? null : Math.ceil(left);

  useEffect(() => {
    if (!tick || !countdown || countdown.kind === "idle" || secs == null) return;
    if (secs > 0 && secs <= 3 && lastTick.current !== secs) {
      lastTick.current = secs;
      playTick();
    }
  }, [secs, tick, countdown]);

  if (!countdown || left == null) return null;
  if (size === "bar") {
    // One line for the captain's sticky bid bar, which covers the big ring.
    const hot = left <= 5 && countdown.kind !== "idle";
    return (
      <div role="timer" aria-label={`${secs} seconds left. ${clockCall(countdown, left)}`}
        className={`flex items-center gap-2 rounded-xl px-3 py-1.5 text-sm font-bold ${hot ? "bg-[#fce8e6] text-[#a1251b]" : "bg-brand-ground text-brand-navy"}`}>
        <span className={`font-display font-extrabold text-xl tabular-nums w-8 text-center ${hot ? "animate-urgent" : ""}`}>{secs}s</span>
        <span className="font-display font-extrabold uppercase tracking-wide">{clockCall(countdown, left)}</span>
        {waitingOn && countdown.kind !== "idle" && <span className="ml-auto text-xs font-semibold opacity-80">waiting on {waitingOn}</span>}
      </div>
    );
  }
  const total = countdown.seconds || 1;
  const share = Math.max(0, Math.min(1, left / total));
  const urgent = left <= 5;
  const call = clockCall(countdown, left);
  const big = size === "xl";
  const r = 44;
  const circ = 2 * Math.PI * r;
  const ring = countdown.kind === "idle" ? "#94a3b8" : urgent ? "#c8102e" : "#f5b301";

  return (
    <div className={`flex items-center ${big ? "gap-6" : "gap-3"}`} role="timer" aria-live="off"
      aria-label={`${secs} seconds left. ${call}`}>
      <div className={`relative shrink-0 ${big ? "w-40 h-40" : "w-16 h-16"}`}>
        <svg viewBox="0 0 100 100" className="w-full h-full -rotate-90" aria-hidden="true">
          <circle cx="50" cy="50" r={r} fill="none" stroke="currentColor" strokeOpacity="0.15" strokeWidth="9" />
          <circle cx="50" cy="50" r={r} fill="none" stroke={ring} strokeWidth="9" strokeLinecap="round"
            strokeDasharray={circ} strokeDashoffset={circ * (1 - share)}
            style={{ transition: "stroke-dashoffset 0.2s linear" }} />
        </svg>
        <span className={`absolute inset-0 grid place-items-center font-display font-extrabold tabular-nums ${
          big ? "text-6xl" : "text-2xl"} ${urgent ? "text-[#c8102e] animate-urgent" : ""}`}>
          {secs}
        </span>
      </div>
      <div className="min-w-0">
        <p className={`font-display font-extrabold uppercase tracking-wide leading-none ${big ? "text-5xl" : "text-xl"} ${
          urgent && countdown.kind !== "idle" ? "text-[#c8102e]" : ""}`}>{call}</p>
        {waitingOn && countdown.kind !== "idle" && (
          <p className={`${big ? "text-2xl mt-2" : "text-sm mt-0.5"} opacity-75 font-semibold`}>Waiting on {waitingOn}</p>
        )}
        {countdown.kind === "idle" && (
          <p className={`${big ? "text-2xl mt-2" : "text-sm mt-0.5"} opacity-75 font-semibold`}>No bid yet</p>
        )}
      </div>
    </div>
  );
}
