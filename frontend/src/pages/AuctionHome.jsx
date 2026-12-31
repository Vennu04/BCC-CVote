import { useEffect, useState } from "react";
import { Navigate } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { canRunAuctions } from "../utils/roles";
import api from "../utils/api";
import Navbar from "../components/Navbar";
import PageHeader from "../components/PageHeader";
import { useMyAuction } from "../hooks/useMyAuction";
import { Link } from "react-router-dom";
import { Eye, Gavel, Tv } from "lucide-react";
import { CATEGORY_LABELS, CATEGORY_ORDER } from "../utils/categories";

// The rules auction.py enforces — the numbers are admin-editable (All tools ›
// Settings) and read live from /settings/auction-rules; these defaults only
// show until that answers.
const DEFAULT_RULES = { points_budget: 17, starting_price: 8.5, session_minutes: 25, release_timeout_seconds: 30, bid_countdown_seconds: 20, min_pool_size: 20, max_per_side: 14 };
const rulesText = (r) => [
  ["Purse", `${r.points_budget} points per captain. Only the amount above the base price comes out of it.`],
  ["Base price", `${r.starting_price} for every player. The opening bid can be the base itself.`],
  ["Raises", "At least 0.5 above the current bid."],
  ["Clock", `${r.session_minutes} minutes from the start. Anyone left at the end is shared out equally, free.`],
  ["Idle player", `No bid or drop for ${r.release_timeout_seconds} seconds → passed, and offered again at the end of its category.`],
  ...(r.bid_countdown_seconds > 0 ? [["Going once…", `After a bid or pass the other captain has ${r.bid_countdown_seconds} seconds to answer — then the top bid wins the player.`]] : []),
  ["Order", `${CATEGORY_ORDER.map((k) => CATEGORY_LABELS[k]).join(" → ")}, in a fixed stats-based order.`],
  ["Fair split", "Each captain gets half of every category. Once your half is full, the rest go to the other side free."],
  ["Free pick", "If a captain's points run out, the other can take any remaining player free — up to their own half."],
  ["Pool", `At least ${r.min_pool_size} players, at most ${r.max_per_side} per side. Captains are never in the pool.`],
];

// Auction tab when no auction is live — jumps straight into a live one.
export default function AuctionHome() {
  const liveAuctionId = useMyAuction();
  const { user } = useAuth();
  const [rules, setRules] = useState(DEFAULT_RULES);
  const [live, setLive] = useState([]);
  useEffect(() => { api.get("/settings/auction-rules").then((r) => setRules(r.data.rules)).catch(() => {}); }, []);
  useEffect(() => {
    const load = () => api.get("/auction/live").then((r) => setLive(r.data.auctions || [])).catch(() => {});
    load();
    const t = setInterval(load, 20000);
    return () => clearInterval(t);
  }, []);
  if (liveAuctionId) return <Navigate to={`/auction/${liveAuctionId}`} replace />;
  // Live auctions are only for their two captains and the auction admins;
  // anyone else lands on Matches, where the final teams appear.
  if (user && !canRunAuctions(user)) return <Navigate to="/matches" replace />;

  return (
    <div className="min-h-screen bg-brand-ground">
      <Navbar />
      <PageHeader title="Auction" subtitle="Live bidding for each match's teams" />
      <div className="max-w-3xl mx-auto px-4 py-4 space-y-4">
        {live.length > 0 ? live.map((a) => (
          <div key={a.id} className="bg-white rounded-2xl shadow-soft p-4">
            <p className="flex items-center gap-2 text-xs font-extrabold tracking-wider">
              {a.status === "active"
                ? <><span className="w-2 h-2 rounded-full bg-[#c8102e] animate-pulse" /><span className="text-[#c8102e]">LIVE NOW</span></>
                : <span className="text-brand-muted">STARTING SOON</span>}
              {a.is_test && <span className="text-[#7a4f00] bg-[#fff3d1] rounded-full px-2 py-0.5">Practice</span>}
            </p>
            <p className="font-black text-brand-ink text-lg mt-1">{a.captain_a} vs {a.captain_b}</p>
            {a.match_label && <p className="text-sm text-brand-muted">{a.match_label}</p>}
            <div className="grid grid-cols-2 gap-2 mt-3">
              <Link to={`/auction/${a.id}`} className="min-h-[48px] rounded-xl bg-brand-gold text-brand-navy font-extrabold flex items-center justify-center gap-2"><Eye size={18} /> Watch live</Link>
              <Link to={`/auction/${a.id}/tv`} className="min-h-[48px] rounded-xl border-2 border-brand-navy text-brand-navy font-extrabold flex items-center justify-center gap-2"><Tv size={18} /> TV screen</Link>
            </div>
          </div>
        )) : (
          <div className="bg-white rounded-2xl shadow-soft p-5 text-center">
            <Gavel className="mx-auto text-gray-300 mb-2" size={36} />
            <p className="font-bold text-brand-ink">No live auction right now</p>
            <p className="text-sm text-brand-muted mt-1">When an auction goes live you can watch it here. If you're one of its captains, this tab opens it straight away.</p>
          </div>
        )}
        <div className="bg-white rounded-2xl shadow-soft p-4">
          <h2 className="font-black text-brand-ink mb-2">How the auction works</h2>
          <dl className="divide-y divide-gray-100">
            {rulesText(rules).map(([k, v]) => (
              <div key={k} className="py-2 grid grid-cols-[6.5rem_1fr] gap-3 text-sm">
                <dt className="font-bold text-gray-700">{k}</dt>
                <dd className="text-brand-muted">{v}</dd>
              </div>
            ))}
          </dl>
        </div>
      </div>
    </div>
  );
}
