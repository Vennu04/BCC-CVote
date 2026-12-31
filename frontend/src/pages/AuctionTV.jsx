import { useEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, useParams, useSearchParams } from "react-router-dom";
import { ArrowLeft, Coins, Maximize, Minimize, RotateCcw } from "lucide-react";
import { useAuction } from "../hooks/useAuction";
import { useAuth } from "../context/AuthContext";
import { isStaff } from "../utils/roles";
import { CATEGORIES, CATEGORY_ORDER, categoryLabel } from "../utils/categories";
import { playBid } from "../utils/auctionSounds";
import CountdownBadge from "../components/CountdownBadge";
import TeamCrest from "../components/TeamCrest";
import BidClock from "../components/auction/BidClock";
import SoldMoment from "../components/auction/SoldMoment";
import AuctionSummary from "../components/auction/AuctionSummary";
import { FloatingReactions } from "../components/auction/Reactions";
import { LiveStatus, OnlineDot, SoundToggle } from "../components/auction/LiveBits";
import { poolProgress } from "../utils/auctionView";

// Big screen for the venue TV / projector (and, with ?overlay=1, a
// see-through lower third for a YouTube/OBS stream). Read-only: nobody can
// bid from here. Points are hidden unless a staff member switches them on.

function Stat({ label, value }) {
  if (value == null || value === "") return null;
  return (
    <div className="rounded-2xl bg-white/10 px-4 py-2 text-center">
      <div className="font-display font-extrabold text-4xl leading-none tabular-nums">{value}</div>
      <div className="text-sm font-bold text-white/60 mt-1">{label}</div>
    </div>
  );
}

function TeamPanel({ summary, online, showPoints, budget, align, lastName }) {
  if (!summary) return null;
  const team = summary.team_name || `Team ${summary.name}`;
  const roster = [...(summary.roster || [])].reverse();
  return (
    <section className={`rounded-3xl bg-white/[0.06] p-5 flex flex-col min-h-0 ${align === "right" ? "text-right" : ""}`}>
      <div className={`flex items-center gap-3 ${align === "right" ? "flex-row-reverse" : ""}`}>
        <TeamCrest name={team} size={56} />
        <div className="min-w-0">
          <h2 className="font-display font-extrabold uppercase text-3xl leading-none truncate">{team}</h2>
          <p className={`text-lg text-white/70 font-semibold flex items-center gap-2 ${align === "right" ? "justify-end" : ""}`}>
            <OnlineDot online={online} /> {summary.name}
          </p>
        </div>
      </div>
      {showPoints && summary.points_remaining != null && (
        <div className="mt-4">
          <div className="flex items-baseline justify-between text-white/70 font-bold">
            <span>Points left</span>
            <span className="font-display font-extrabold text-4xl text-brand-gold tabular-nums">{summary.points_remaining}</span>
          </div>
          <div className="h-3 rounded-full bg-white/10 overflow-hidden mt-1">
            <div className="h-full rounded-full bg-brand-gold transition-all duration-700"
              style={{ width: `${Math.max(0, Math.min(100, (summary.points_remaining / (budget || 1)) * 100))}%` }} />
          </div>
        </div>
      )}
      <div className="grid grid-cols-5 gap-1.5 mt-4">
        {CATEGORY_ORDER.map((g) => (
          <div key={g} className="rounded-xl bg-white/10 py-2 text-center">
            <div className="font-display font-extrabold text-2xl leading-none">{summary.group_counts?.[g] ?? 0}</div>
            <div className="text-[11px] font-extrabold text-white/60 mt-0.5">{CATEGORIES[g].short}</div>
          </div>
        ))}
      </div>
      <p className="mt-4 text-white/60 font-bold">{summary.roster_count} players</p>
      <ol className="mt-1 space-y-1 overflow-y-auto min-h-0 flex-1">
        {roster.map((p, i) => (
          <li key={p.user_id} className={`text-2xl font-bold truncate ${lastName && p.name === lastName ? "text-brand-gold" : ""}`}>
            {p.name}
          </li>
        ))}
      </ol>
    </section>
  );
}

export default function AuctionTV() {
  const { id } = useParams();
  const [params] = useSearchParams();
  const overlay = params.get("overlay") === "1";
  const { user } = useAuth();
  const staff = isStaff(user);
  const { auction, loading, blocked, connection, clockOffset } = useAuction(id);
  const [showPoints, setShowPoints] = useState(false);
  const [full, setFull] = useState(false);

  useEffect(() => {
    if (!overlay) return undefined;
    const prev = document.body.style.background;
    document.body.style.background = "transparent";
    document.documentElement.style.background = "transparent";
    return () => { document.body.style.background = prev; document.documentElement.style.background = ""; };
  }, [overlay]);

  useEffect(() => {
    const onChange = () => setFull(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);
  const toggleFull = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.());

  // A soft blip on every new bid.
  const bidKey = auction?.current_player ? `${auction.current_player.id}:${auction.current_player.current_high_bidder}:${auction.current_player.current_high_bid}` : null;
  const lastBidKey = useRef(null);
  useEffect(() => {
    if (!bidKey) return;
    if (lastBidKey.current && lastBidKey.current !== bidKey && auction.current_player.current_high_bidder) playBid();
    lastBidKey.current = bidKey;
  }, [bidKey, auction]);

  const nameOf = useMemo(() => {
    const m = {};
    if (auction?.captain_a) m[auction.captain_a.captain_id] = auction.captain_a.name;
    if (auction?.captain_b) m[auction.captain_b.captain_id] = auction.captain_b.name;
    return m;
  }, [auction?.captain_a, auction?.captain_b]);

  if (loading) return <div className="min-h-screen bg-brand-navy text-white grid place-items-center text-2xl">Loading…</div>;
  if (!auction && blocked === "forbidden") {
    return <Navigate to="/matches" replace state={{ notice: "A live auction is only open to its two captains and the auction admins." }} />;
  }
  if (!auction) {
    return (
      <div className="min-h-screen bg-brand-navy text-white grid place-items-center text-center p-6">
        <div>
          <p className="text-3xl font-bold">{blocked === "not_found" ? "This auction no longer exists" : "Couldn't load the auction"}</p>
          <Link to="/auction" className="inline-block mt-4 underline">Back</Link>
        </div>
      </div>
    );
  }

  const cp = auction.current_player;
  // Captains see their own numbers anyway; staff choose (the TV may face the
  // whole room); spectators never get them from the server at all.
  const prices = !auction.spectator && (!staff || showPoints);
  // The latest buy glows gold in its new team's list while the auction runs.
  const lastName = auction.status === "active" && auction.last_event?.kind !== "unsold" ? auction.last_event?.player_name : null;
  const leader = cp?.current_high_bidder;
  const ins = cp?.insights || {};
  const progress = cp?.release_order;
  const pool = poolProgress(auction);
  const justSold = (auction.recent_sales || []).slice(0, 3);

  if (overlay) {
    return (
      <div className="min-h-screen flex flex-col justify-end p-8 text-white">
        <SoldMoment event={auction.last_event} clockOffset={clockOffset} size="xl" hidePrice={!prices} />
        {cp && (
          <div className="rounded-3xl bg-brand-navy/90 px-8 py-5 flex items-center gap-8 shadow-2xl">
            <div className="flex-1 min-w-0">
              <p className="text-brand-gold font-bold text-2xl">{categoryLabel(cp.category)}</p>
              <p className="font-display font-extrabold uppercase text-7xl leading-none truncate">{cp.name}</p>
            </div>
            <div className="text-right">
              <p className="text-white/70 font-bold text-2xl">{leader ? `Leading: ${leader}` : "Base price"}</p>
              {prices && <p className="font-display font-extrabold text-7xl text-brand-gold leading-none">{cp.current_high_bid}</p>}
            </div>
            <BidClock countdown={auction.countdown} clockOffset={clockOffset} size="md" />
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gradient-to-b from-brand-navy-light to-brand-navy text-white flex flex-col">
      <SoldMoment event={auction.last_event} clockOffset={clockOffset} size="xl" canShare={!auction.spectator} matchLabel={auction.match_label} hidePrice={!prices} />
      <FloatingReactions reactions={auction.reactions} big />

      <header className="flex items-center gap-4 px-6 py-4 border-b border-white/10">
        <Link to={`/auction/${id}`} className="text-white/70 hover:text-white" aria-label="Back to the auction"><ArrowLeft size={24} /></Link>
        <div className="min-w-0">
          <p className="font-display font-extrabold uppercase tracking-wider text-3xl leading-none">
            {auction.is_test ? "Practice auction" : "BCC live auction"}
          </p>
          <p className="text-white/70 font-semibold truncate">{auction.match_label}</p>
        </div>
        {auction.status === "active" && (
          <span className="ml-2 inline-flex items-center gap-2 text-[#ff8a99] font-extrabold tracking-wider">
            <span className="w-3 h-3 rounded-full bg-[#ff8a99] animate-pulse" /> LIVE
          </span>
        )}
        {auction.status === "active" && pool.total > 0 && (
          <div className="ml-4 w-48" data-testid="tv-progress">
            <p className="text-sm font-bold text-white/70 tabular-nums">{pool.done} of {pool.total} sold</p>
            <div className="h-2 rounded-full bg-white/10 overflow-hidden mt-1">
              <div className="h-full rounded-full bg-brand-gold transition-all duration-700" style={{ width: `${(pool.done / pool.total) * 100}%` }} />
            </div>
          </div>
        )}
        <div className="ml-auto flex items-center gap-3">
          <LiveStatus connection={connection} watching={auction.presence?.watching} />
          {staff && !auction.spectator && auction.status !== "completed" && (
            <button type="button" onClick={() => setShowPoints((v) => !v)} aria-pressed={showPoints}
              className="min-h-[40px] px-3 rounded-xl bg-white/10 hover:bg-white/15 text-sm font-bold flex items-center gap-1.5">
              <Coins size={16} /> {showPoints ? "Points shown" : "Points hidden"}
            </button>
          )}
          <SoundToggle />
          <button type="button" onClick={toggleFull} className="min-h-[40px] px-3 rounded-xl bg-white/10 hover:bg-white/15" aria-label="Full screen">
            {full ? <Minimize size={18} /> : <Maximize size={18} />}
          </button>
          <CountdownBadge endsAtIso={auction.status === "active" ? auction.ends_at_iso : null} />
        </div>
      </header>

      <main className="flex-1 grid gap-5 p-5 lg:grid-cols-[1fr_1.6fr_1fr] min-h-0">
        <TeamPanel summary={auction.captain_a} online={auction.presence?.captain_a_online} showPoints={prices}
          budget={auction.points_budget} lastName={lastName} />

        <section className="rounded-3xl bg-white/[0.04] ring-2 ring-brand-gold/60 p-8 flex flex-col items-center justify-center text-center min-h-[60vh]">
          {auction.status === "pending" && (
            <>
              <p className="font-display font-extrabold uppercase text-6xl">Starting soon</p>
              <p className="text-2xl text-white/70 mt-4">
                {auction.captain_a?.name} {auction.captain_a_joined ? "✓ here" : "… joining"} · {auction.captain_b?.name} {auction.captain_b_joined ? "✓ here" : "… joining"}
              </p>
            </>
          )}
          {auction.status === "active" && !cp && (
            <p className="font-display font-extrabold uppercase text-5xl text-white/70">{auction.is_paused ? "Paused" : "Next player coming up…"}</p>
          )}
          {auction.status === "active" && cp && (
            <>
              <div className="flex items-center gap-3 flex-wrap justify-center">
                <span className={`rounded-full px-4 py-1.5 text-xl font-extrabold ${CATEGORIES[cp.category]?.chip || "bg-white/20"}`}>{categoryLabel(cp.category)}</span>
                {progress && <span className="text-xl text-white/60 font-bold">Player {progress.index} of {progress.of_total}</span>}
                {cp.deprioritized && <span className="rounded-full px-4 py-1.5 text-xl font-extrabold bg-[#fff3d1] text-[#7a4f00] inline-flex items-center gap-1.5"><RotateCcw size={18} /> Unsold round</span>}
              </div>
              <h1 className="font-display font-extrabold uppercase leading-[0.9] mt-6 text-[clamp(4rem,9vw,9rem)] break-words max-w-full">{cp.name}</h1>
              {ins.team_name && <p className="text-2xl text-white/60 font-semibold mt-2">{ins.team_name}</p>}
              <div className="flex flex-wrap gap-3 justify-center mt-6">
                <Stat label="Bat avg" value={ins.batting_average} />
                <Stat label="Strike rate" value={ins.strike_rate} />
                <Stat label="Bowl avg" value={ins.bowling_average} />
                <Stat label="Economy" value={ins.economy} />
                <Stat label="Attendance" value={ins.attendance_percentage != null ? `${Math.round(ins.attendance_percentage)}%` : null} />
              </div>
              <div className="mt-8 flex flex-wrap items-center justify-center gap-10">
                <div>
                  <p className="text-2xl text-white/70 font-bold">{leader ? "Top bid" : "Base price"}</p>
                  {prices ? (
                    <p key={bidKey} className="font-display font-extrabold text-[7rem] leading-none text-brand-gold tabular-nums animate-bid-pop">
                      {cp.current_high_bid ?? "—"}
                    </p>
                  ) : (
                    <p key={bidKey} className="font-display font-extrabold text-6xl leading-none text-brand-gold animate-bid-pop">{leader || "Open"}</p>
                  )}
                  {leader && prices && <p className="text-3xl font-bold mt-1">{leader}</p>}
                </div>
                <BidClock countdown={auction.countdown} clockOffset={clockOffset} size="xl" tick
                  waitingOn={nameOf[auction.countdown?.waiting_on]} />
              </div>
            </>
          )}
          {auction.status === "completed" && (
            <div className="w-full max-w-2xl text-left">
              <p className="font-display font-extrabold uppercase text-6xl text-center mb-6">The teams are set</p>
              <AuctionSummary auction={auction} dark />
            </div>
          )}
        </section>

        <TeamPanel summary={auction.captain_b} online={auction.presence?.captain_b_online} showPoints={prices}
          budget={auction.points_budget} align="right" lastName={lastName} />
      </main>

      {auction.status === "active" && (justSold.length > 0 || auction.upcoming?.length > 0) && (
        <footer className="px-6 pb-5 flex items-center gap-3 text-xl overflow-hidden">
          {justSold.length > 0 && (
            <>
              <span className="font-extrabold text-[#4ade80] shrink-0">Just sold</span>
              {justSold.map((p, i) => (
                <span key={`${p.name}-${i}`} className="rounded-full bg-white/10 px-4 py-1.5 font-bold whitespace-nowrap">
                  {p.name} <span className="text-white/60">→ {p.to_team || p.to_name}</span>
                </span>
              ))}
              {auction.upcoming?.length > 0 && <span className="w-px h-8 bg-white/20 shrink-0 mx-1" aria-hidden="true" />}
            </>
          )}
          {auction.upcoming?.length > 0 && (
            <>
              <span className="font-extrabold text-brand-gold shrink-0">Coming up</span>
              {auction.upcoming.slice(0, justSold.length ? 3 : 6).map((p) => (
                <span key={p.id} className="rounded-full bg-white/10 px-4 py-1.5 font-bold whitespace-nowrap">{p.name}</span>
              ))}
            </>
          )}
        </footer>
      )}
    </div>
  );
}
