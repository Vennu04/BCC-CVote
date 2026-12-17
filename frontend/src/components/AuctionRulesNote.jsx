import { useState } from "react";
import { Info, ChevronDown, ChevronUp } from "lucide-react";
import { CATEGORY_LABELS as GROUP_LABELS } from "../utils/categories";


// Pulls every number from the live auction response (points_budget,
// starting_price, session_minutes, group_quotas) instead of hardcoding a
// second copy — this can't drift out of sync with what auction.py actually
// enforces.
export default function AuctionRulesNote({ auction }) {
  const [open, setOpen] = useState(false);
  if (!auction) return null;

  const quotas = Object.entries(auction.group_quotas || {}).filter(([, q]) => q > 0);

  return (
    <div className="card">
      <button
        onClick={() => setOpen(!open)}
        className="w-full flex items-center justify-between text-left"
      >
        <span className="flex items-center gap-2 font-semibold text-brand-ink text-sm">
          <Info size={16} className="text-pitch-600" /> Auction Rules
        </span>
        {open ? <ChevronUp size={16} className="text-brand-muted" /> : <ChevronDown size={16} className="text-brand-muted" />}
      </button>

      {open && (
        <div className="mt-3 pt-3 border-t space-y-3 text-xs text-brand-muted">
          <div>
            <p className="font-semibold text-gray-800 mb-1">Points &amp; Pricing</p>
            <ul className="list-disc list-inside space-y-0.5">
              <li>Every player starts at a base price of <strong>{auction.starting_price} pts</strong> — the base itself is never drawn from anyone's purse.</li>
              <li>Each captain has a <strong>{auction.points_budget}-point</strong> purse that only pays for the <em>extra</em> amount bid above the base.</li>
              <li>The opening bid can be the base price itself (no extra) — after that, each new bid must beat the current one by at least 0.5.</li>
            </ul>
          </div>

          <div>
            <p className="font-semibold text-gray-800 mb-1">Categories &amp; Quotas (this auction)</p>
            <ul className="list-disc list-inside space-y-0.5">
              {quotas.map(([group, quota]) => (
                <li key={group}>{GROUP_LABELS[group] || group}: <strong>{quota}</strong> per captain</li>
              ))}
              <li>Extra Power All-Rounders and Batsmen are two separate pools, not one combined group.</li>
            </ul>
          </div>

          <div>
            <p className="font-semibold text-gray-800 mb-1">Procedure</p>
            <ul className="list-disc list-inside space-y-0.5">
              <li>The entire auction runs itself once admin clicks <strong>Start</strong> — the first player releases automatically, and every player after that releases itself the moment the previous one's bidding resolves, moving on to the next category by itself once one runs out, all the way to completion. Who comes up next is always picked automatically (by batting/bowling average), never hand-picked.</li>
              {auction.bid_countdown_seconds > 0 && (
                <li><strong>Going once, going twice…</strong> After every bid or pass, the other captain has <strong>{auction.bid_countdown_seconds} seconds</strong> to answer. If the clock runs out they count as passed — the top bid wins the player (or, if nobody bid, the player goes unsold for now).</li>
              )}
              <li>If nobody bids or passes on a player within <strong>{auction.release_timeout_seconds || 30} seconds</strong>, the player is passed and offered again later.</li>
              <li>If both captains decline a player at the base price, that player becomes the <strong>last option</strong> in their category — offered again only after everyone else in it is resolved.</li>
              <li>The moment a captain's roster fills a category's quota, every remaining player in that category goes to the <strong>other</strong> captain for free.</li>
              <li>If a captain's points hit 0, the opponent can claim any remaining player, in any category, for free (<strong>Free Pick</strong>) without bidding against them — but never more than their own half of that category.</li>
              <li>Each auction runs for <strong>{auction.session_minutes} minutes</strong>. Whatever's still unresolved when time's up is split free, alternating so both captains end up even in every category.</li>
              <li>Once the auction completes, prices paid are confidential — only the final team rosters (names) remain visible.</li>
            </ul>
          </div>
        </div>
      )}
    </div>
  );
}
