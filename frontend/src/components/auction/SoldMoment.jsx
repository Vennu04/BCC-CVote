import { useEffect, useRef, useState } from "react";
import toast from "react-hot-toast";
import { Share2, X } from "lucide-react";
import { playSold, playUnsold, vibrate } from "../../utils/auctionSounds";
import { shareImage, soldCardBlob } from "../../utils/shareCard";
import { categoryLabel } from "../../utils/categories";

const SHOW_MS = 3400;
const FRESH_MS = 6000; // an event this recent when the page opens still gets its moment

const STYLES = {
  sold: { stamp: "SOLD", ring: "border-brand-gold text-brand-gold" },
  free: { stamp: "FREE PICK", ring: "border-[#4ade80] text-[#4ade80]" },
  unsold: { stamp: "UNSOLD", ring: "border-white/60 text-white/80" },
};

// The full-screen "SOLD!" moment: stamp, gavel sound, vibration, and a card
// to share. Plays once per sale (keyed by the event id from the server).
export default function SoldMoment({ event, clockOffset, size = "md", canShare = false, matchLabel, hidePrice = false }) {
  const seen = useRef(null);
  const hideTimer = useRef(null);
  const [showing, setShowing] = useState(null);

  useEffect(() => () => clearTimeout(hideTimer.current), []);

  // Keyed on the event id only: every live update brings a new `event`
  // object, and re-running on those used to cancel the hide timer, leaving
  // the overlay stuck over the bid buttons until someone tapped Close.
  const eventId = event?.id;
  useEffect(() => {
    if (!eventId) return;
    if (seen.current === null) {
      // First render: only celebrate if it literally just happened.
      const age = Date.now() + (clockOffset?.current || 0) - Date.parse(event.at_iso || 0);
      seen.current = eventId;
      if (!(age >= 0 && age < FRESH_MS)) return;
    } else if (seen.current === eventId) {
      return;
    }
    seen.current = eventId;
    setShowing(event);
    if (event.kind === "unsold") playUnsold();
    else { playSold(); vibrate([60, 40, 60, 40, 220]); }
    clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => setShowing(null), SHOW_MS);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eventId]);

  if (!showing) return null;
  const style = STYLES[showing.kind] || STYLES.sold;
  const big = size === "xl";
  const to = showing.to_team || (showing.to_name ? `Team ${showing.to_name}` : null);

  const share = async () => {
    try {
      const blob = await soldCardBlob({
        playerName: showing.player_name, category: showing.category, kind: showing.kind,
        toName: showing.to_name, toTeam: showing.to_team, matchLabel,
      });
      const how = await shareImage(blob, `sold-${showing.player_name}.png`, `${showing.player_name} joins ${to} 🏏`);
      if (how === "downloaded") toast.success("Card saved — share it on WhatsApp");
    } catch {
      toast.error("Couldn't make the card");
    }
  };

  return (
    <div className="fixed inset-0 z-[60] grid place-items-center bg-brand-navy/85 backdrop-blur-sm p-6"
      role="status" aria-live="assertive" onClick={() => setShowing(null)}>
      <div className="text-center text-white max-w-3xl" onClick={(e) => e.stopPropagation()}>
        <div className={`inline-block border-[6px] rounded-2xl px-8 py-2 font-display font-extrabold tracking-wider animate-stamp ${style.ring} ${
          big ? "text-[10rem] leading-[1.05] border-[10px]" : "text-7xl"}`}>
          {style.stamp}
        </div>
        <div className="animate-rise">
          <p className={`font-display font-extrabold uppercase mt-6 leading-none ${big ? "text-8xl" : "text-5xl"}`}>{showing.player_name}</p>
          {showing.category && <p className={`text-brand-gold font-bold mt-2 ${big ? "text-3xl" : "text-base"}`}>{categoryLabel(showing.category)}</p>}
          {showing.kind !== "unsold" && to && (
            <p className={`font-bold mt-4 ${big ? "text-5xl" : "text-2xl"}`}>
              to {to}{!hidePrice && showing.price != null && showing.kind === "sold" ? <span className="text-brand-gold"> · {showing.price}</span> : null}
            </p>
          )}
          {showing.kind === "unsold" && (
            <p className={`opacity-80 mt-3 ${big ? "text-3xl" : "text-base"}`}>Back to the end of the group — offered again later</p>
          )}
          <div className="flex gap-2 justify-center mt-6">
            {canShare && showing.kind !== "unsold" && (
              <button type="button" onClick={share}
                className="min-h-[48px] px-5 rounded-2xl bg-brand-gold text-brand-navy font-extrabold flex items-center gap-2">
                <Share2 size={18} /> Share card
              </button>
            )}
            <button type="button" onClick={() => setShowing(null)} aria-label="Close"
              className="min-h-[48px] px-4 rounded-2xl bg-white/15 font-bold flex items-center gap-1"><X size={18} /> Close</button>
          </div>
        </div>
      </div>
    </div>
  );
}
