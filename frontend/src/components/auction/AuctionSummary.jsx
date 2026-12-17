import { useState } from "react";
import toast from "react-hot-toast";
import { Clock, Flame, Gavel, Gift, RotateCcw, Share2, Trophy } from "lucide-react";
import { shareImage, teamSheetBlob } from "../../utils/shareCard";

// Post-auction highlights (counts and names only — prices stay private)
// plus a team-sheet image to share.
export default function AuctionSummary({ auction, dark = false }) {
  const [busy, setBusy] = useState(false);
  const s = auction?.summary;
  if (!s) return null;
  const a = auction.captain_a, b = auction.captain_b;

  const share = async () => {
    setBusy(true);
    try {
      const blob = await teamSheetBlob({ matchLabel: auction.match_label, captainA: a, captainB: b });
      const how = await shareImage(blob, "bcc-teams.png", `The teams — ${auction.match_label || "BCC"} 🏏`);
      if (how === "downloaded") toast.success("Team sheet saved — share it on WhatsApp");
    } catch {
      toast.error("Couldn't make the team sheet");
    } finally {
      setBusy(false);
    }
  };

  const stats = [
    [Gavel, s.total_bids, "bids"],
    [Flame, s.bidding_wars, "bidding wars"],
    [Gift, s.players_free, "free picks"],
    [RotateCcw, s.unsold_rounds, "unsold rounds"],
    ...(s.minutes ? [[Clock, `${s.minutes}m`, "auction time"]] : []),
  ];
  const card = dark ? "bg-white/10 text-white" : "bg-white shadow-soft text-brand-ink";
  const muted = dark ? "text-white/70" : "text-brand-muted";

  return (
    <div className={`rounded-3xl p-5 ${card}`}>
      <h3 className="font-display font-extrabold uppercase text-2xl flex items-center gap-2"><Trophy size={22} className="text-brand-gold" /> Auction highlights</h3>
      <div className="grid grid-cols-3 sm:grid-cols-5 gap-2 mt-3">
        {stats.map(([Icon, value, label]) => (
          <div key={label} className={`rounded-2xl py-3 text-center ${dark ? "bg-white/10" : "bg-brand-ground"}`}>
            <Icon size={16} className={`mx-auto ${muted}`} aria-hidden="true" />
            <div className="font-display font-extrabold text-3xl leading-none mt-1 tabular-nums">{value}</div>
            <div className={`text-[11px] font-bold mt-1 ${muted}`}>{label}</div>
          </div>
        ))}
      </div>
      {s.most_contested?.length > 0 && (
        <p className="mt-3 text-sm"><span className={`font-bold ${muted}`}>Most wanted: </span>
          {s.most_contested.map((p) => `${p.name} (${p.bids} bids)`).join(" · ")}</p>
      )}
      {(s.first_pick_a || s.first_pick_b) && (
        <p className="mt-1 text-sm"><span className={`font-bold ${muted}`}>First buys: </span>
          {[s.first_pick_a && `${a?.name} → ${s.first_pick_a}`, s.first_pick_b && `${b?.name} → ${s.first_pick_b}`].filter(Boolean).join(" · ")}</p>
      )}
      <button type="button" onClick={share} disabled={busy}
        className="mt-4 w-full min-h-[52px] rounded-2xl bg-brand-gold text-brand-navy font-extrabold flex items-center justify-center gap-2 disabled:opacity-60">
        <Share2 size={18} /> {busy ? "Making the image…" : "Share the team sheet"}
      </button>
    </div>
  );
}
