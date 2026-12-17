import { useEffect, useRef, useState } from "react";

export const REACTION_EMOJIS = ["👏", "🔥", "😮", "😂", "🏏", "💰"];

// Tap-to-react row for anyone watching.
export function ReactionBar({ onReact, dark = false }) {
  const [cooling, setCooling] = useState(false);
  const tap = (emoji) => {
    if (cooling) return;
    onReact(emoji);
    setCooling(true);
    setTimeout(() => setCooling(false), 1200);
  };
  return (
    <div className="flex items-center gap-1.5" role="group" aria-label="React">
      {REACTION_EMOJIS.map((e) => (
        <button key={e} type="button" onClick={() => tap(e)} disabled={cooling} aria-label={`React ${e}`}
          className={`w-11 h-11 rounded-full text-xl grid place-items-center transition-transform active:scale-90 disabled:opacity-50 ${
            dark ? "bg-white/10 hover:bg-white/20" : "bg-white shadow-soft hover:bg-brand-ground"}`}>
          {e}
        </button>
      ))}
    </div>
  );
}

// Emojis floating up the screen as people react (each one shown once).
export function FloatingReactions({ reactions, big = false }) {
  const seen = useRef(null);
  const [flying, setFlying] = useState([]);

  useEffect(() => {
    const list = reactions || [];
    if (seen.current === null) {
      seen.current = new Set(list.map((r) => r.id));
      return;
    }
    const fresh = list.filter((r) => !seen.current.has(r.id));
    if (!fresh.length) return;
    fresh.forEach((r) => seen.current.add(r.id));
    const added = fresh.map((r) => ({ ...r, left: 8 + Math.random() * 30, delay: Math.random() * 0.4 }));
    setFlying((f) => [...f, ...added].slice(-24));
    const ids = new Set(added.map((r) => r.id));
    setTimeout(() => setFlying((f) => f.filter((r) => !ids.has(r.id))), 3200);
  }, [reactions]);

  if (!flying.length) return null;
  return (
    <div className="pointer-events-none fixed bottom-24 right-0 w-48 h-[60vh] z-50" aria-hidden="true">
      {flying.map((r) => (
        <span key={r.id} className={`absolute bottom-0 animate-float-up ${big ? "text-6xl" : "text-4xl"}`}
          style={{ left: `${r.left}%`, animationDelay: `${r.delay}s` }}>
          {r.emoji}
          {big && r.name && <span className="block text-sm font-bold text-white/80 text-center">{r.name.split(" ")[0]}</span>}
        </span>
      ))}
    </div>
  );
}
