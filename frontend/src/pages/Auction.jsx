import { useState, useEffect, useMemo, useRef } from "react";
import { Link, Navigate, useParams } from "react-router-dom";
import toast from "react-hot-toast";
import Navbar from "../components/Navbar";
import AuctionRulesNote from "../components/AuctionRulesNote";
import CountdownBadge from "../components/CountdownBadge";
import PlayerInsightsCard from "../components/PlayerInsightsCard";
import FairnessBanner from "../components/FairnessBanner";
import ReleaseOrderLog from "../components/ReleaseOrderLog";
import AuctionChat from "../components/AuctionChat";
import UpcomingPlayers, { NextUpStrip } from "../components/UpcomingPlayers";
import { useAuth } from "../context/AuthContext";
import { useAuction } from "../hooks/useAuction";
import { Gavel, ThumbsDown, Trophy, Gift, FlaskConical, Bell, Zap, AlertTriangle, Check, Minus, Plus, Tv, Eye, RotateCcw } from "lucide-react";
import BidClock from "../components/auction/BidClock";
import SoldMoment from "../components/auction/SoldMoment";
import AuctionSummary from "../components/auction/AuctionSummary";
import { ReactionBar, FloatingReactions } from "../components/auction/Reactions";
import { LiveStatus, OnlineDot, SoundToggle } from "../components/auction/LiveBits";
import {
  playTurnAlertSound, vibrateTurnAlert, flashTabTitle,
  notificationsSupported, requestTurnNotificationPermission, showTurnNotification,
} from "../utils/turnAlert";
import { CATEGORY_LABELS as GROUP_LABELS, CATEGORY_ORDER, CATEGORIES } from "../utils/categories";
import CategoryTag from "../components/CategoryTag";
import { mySide, bidTrail } from "../utils/auctionView";
import { stillNeeded } from "../utils/upcoming";


// Fixed order/labels for every auction — not derived from the data, so a
// category with zero players left still shows up as "(0 left)" instead of
// disappearing, giving captains a stable 4-row layout to plan around.

function AvailablePlayersPool({ auction }) {
  const players = auction.available_players || [];
  const currentId = auction.current_player?.id;

  const byCategory = useMemo(() => {
    const map = { extra_power_allrounder: [], extra_power_batsman: [], power: [], power_batsman: [], classic: [] };
    for (const p of players) {
      if (map[p.category]) map[p.category].push(p);
    }
    return map;
  }, [players]);

  return (
    <div className="card">
      <h3 className="font-extrabold text-brand-ink mb-3">Available players</h3>
      <div className="space-y-4">
        {CATEGORY_ORDER.map((cat) => {
          const list = byCategory[cat];
          return (
            <div key={cat}>
              <p className="flex items-center gap-2 mb-1.5">
                <CategoryTag category={cat} full /> <span className="text-xs text-brand-muted">({list.length} left)</span>
              </p>
              {list.length === 0 ? (
                <p className="text-xs text-brand-muted">None remaining</p>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {list.map((p) => {
                    const isCurrent = p.id === currentId;
                    return (
                      <span
                        key={p.id}
                        className={`inline-flex items-center gap-1 text-sm rounded-full px-3 py-1 ${
                          isCurrent
                            ? "bg-brand-gold text-brand-navy font-extrabold"
                            : "bg-brand-ground text-brand-ink"
                        }`}
                      >
                        {isCurrent && <Gavel size={13} aria-label="Up now" />}{p.name}
                      </span>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function CaptainCard({ summary, isYou, startingPrice, online }) {
  if (!summary) return null;
  // Once the auction is complete, prices/points are wiped from the API
  // response entirely (confidential) — points_remaining comes back null, so
  // this just shows the final name-only roster instead of any numbers.
  const pricesHidden = summary.points_remaining == null;
  return (
    <div className={`card !p-4 ${isYou ? "ring-2 ring-brand-navy" : ""}`}>
      <div className="flex items-center justify-between mb-1">
        <h3 className="font-extrabold text-brand-ink flex items-center gap-2">
          {online != null && <OnlineDot online={online} />}{summary.name}{isYou && " (You)"}
        </h3>
        {!pricesHidden && (
          <span className="text-sm text-brand-muted">
            <span className="font-display font-extrabold text-2xl text-brand-navy">{summary.points_remaining}</span> pts left
          </span>
        )}
      </div>
      <p className="text-xs text-brand-muted mb-2">{summary.roster_count} players picked</p>
      <div className="grid grid-cols-5 gap-1 mb-3 text-center">
        {CATEGORY_ORDER.filter((g) => g in (summary.group_counts || {})).map((group) => (
          <div key={group} className="rounded-lg bg-brand-ground py-1.5">
            <div className="font-display font-bold text-lg leading-none text-brand-ink">{summary.group_counts[group]}</div>
            <div className="text-[10px] font-extrabold text-brand-muted mt-0.5" title={GROUP_LABELS[group]}>{CATEGORIES[group]?.short || group}</div>
          </div>
        ))}
      </div>
      {summary.roster?.length > 0 && (
        <div className="border-t border-brand-line pt-2 space-y-1">
          {summary.roster.map((p) => (
            <div key={p.user_id} className="flex items-center justify-between text-xs">
              <span className="text-brand-ink font-semibold">{p.name}</span>
              {!pricesHidden && (
                <span className="text-brand-muted">
                  {p.assigned_via === "leftover_free" || p.assigned_via === "free_pick"
                    ? "free"
                    // p.price is the full sold price (base + extra) — only the extra
                    // actually comes out of the 17-pt budget, so showing just "X pts"
                    // here reads as a budget overspend when it isn't one.
                    : `${p.price} (${(p.price - startingPrice).toFixed(1)} pts used)`}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// The five groups in release order: done (both halves filled), now (the
// player up for bidding is from it) or still to come.
function GroupProgress({ auction }) {
  const quotas = auction.group_quotas || {};
  const now = auction.current_player?.category || auction.auto_release_category;
  const filled = (g) => (auction.captain_a?.group_counts?.[g] || 0) + (auction.captain_b?.group_counts?.[g] || 0);
  const groups = CATEGORY_ORDER.filter((g) => (quotas[g] || 0) > 0);
  if (groups.length === 0) return null;
  return (
    <ol aria-label="Groups" className="grid gap-1.5" style={{ gridTemplateColumns: `repeat(${groups.length}, minmax(0, 1fr))` }}>
      {groups.map((g) => {
        const done = filled(g) >= 2 * quotas[g];
        const isNow = !done && g === now;
        return (
          <li key={g} aria-current={isNow ? "step" : undefined}
            className={`rounded-lg py-1.5 text-center text-[11px] font-extrabold tracking-wide flex items-center justify-center gap-0.5 ${
              isNow ? CATEGORIES[g].chip + " ring-2 ring-brand-navy" : done ? "bg-pitch-50 text-pitch-700" : "bg-white text-brand-muted"}`}>
            {done && <Check size={12} strokeWidth={3} aria-label="done" />}{CATEGORIES[g].short}
          </li>
        );
      })}
    </ol>
  );
}

// "Royals 8.5 → You 9 → Royals 9.5" — the back-and-forth on the player up now.
function BidTrail({ trail, compact = false }) {
  if (!trail.length) return null;
  const shown = compact ? trail.slice(-3) : trail.slice(-6);
  return (
    <ol aria-label="Bids on this player" className="flex flex-wrap items-center gap-1 text-xs font-bold">
      {trail.length > shown.length && <li className="text-brand-muted">…</li>}
      {shown.map((b, i) => (
        <li key={i} className="flex items-center gap-1">
          {i > 0 && <span className="text-brand-muted" aria-hidden="true">→</span>}
          <span className={`rounded-full px-2 py-0.5 ${b.voided ? "bg-brand-ground text-brand-muted line-through" : b.mine ? "bg-brand-navy text-white" : "bg-brand-ground text-brand-ink"}`}>
            {compact ? b.who.split(" ")[0] : b.who}{b.amount != null && ` ${b.amount}`}
          </span>
        </li>
      ))}
    </ol>
  );
}

// The other captain at a glance: points left and how many more of this
// group they still need. Hidden from spectators (no points).
function RivalLine({ rival, quotas, category }) {
  if (!rival || rival.points_remaining == null) return null;
  const need = category ? stillNeeded(rival, quotas, category) : null;
  return (
    <p className="text-xs text-brand-muted" data-testid="rival-line">
      <span className="font-bold text-brand-ink">{rival.name}</span>: {rival.points_remaining} pts left
      {need != null && <> · {need > 0 ? `needs ${need} more ${CATEGORIES[category]?.short || ""}` : `${CATEGORIES[category]?.short || "group"} full`}</>}
    </p>
  );
}

// Before the start: who's here, and what each captain will be picking.
function Lobby({ auction, me, onSeeOrder }) {
  const quotas = CATEGORY_ORDER.map((g) => [g, auction.group_quotas?.[g] || 0]).filter(([, q]) => q > 0);
  const caps = [[auction.captain_a, auction.captain_a_joined], [auction.captain_b, auction.captain_b_joined]];
  return (
    <div className="card text-center py-6" data-testid="lobby">
      <p className="font-display font-extrabold uppercase text-2xl text-brand-ink">Starting soon</p>
      <p className="text-sm text-brand-muted mt-1">The admin starts the clock — the first player comes up by itself.</p>
      <div className="flex items-center justify-center gap-4 mt-4 flex-wrap">
        {caps.map(([c, joined]) => c && (
          <span key={c.captain_id} className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-sm font-bold ${joined ? "bg-pitch-50 text-pitch-700" : "bg-brand-ground text-brand-muted"}`}>
            {joined ? <Check size={14} strokeWidth={3} /> : <span className="w-2 h-2 rounded-full bg-gray-300" />}
            {c.name}{me && c.captain_id === me.captain_id ? " (you)" : ""} · {joined ? "here" : "joining…"}
          </span>
        ))}
      </div>
      {quotas.length > 0 && (
        <div className="mt-5">
          <p className="text-xs font-extrabold uppercase tracking-wide text-brand-muted">{me ? "You'll pick" : "Each captain picks"}</p>
          <div className="flex flex-wrap justify-center gap-1.5 mt-1.5">
            {quotas.map(([g, q]) => (
              <span key={g} className={`rounded-full px-2.5 py-1 text-xs font-extrabold ${CATEGORIES[g]?.chip || "bg-brand-ground"}`}>{q} × {CATEGORIES[g]?.short || g}</span>
            ))}
          </div>
          <p className="text-xs text-brand-muted mt-2">{auction.points_budget} points each · base price {auction.starting_price} is free</p>
        </div>
      )}
      <button type="button" onClick={onSeeOrder} className="mt-4 text-sm font-bold text-brand-navy underline underline-offset-2 min-h-[44px] px-2">
        See the order players come up ›
      </button>
    </div>
  );
}

function AuctionSkeleton() {
  return (
    <div className="min-h-screen bg-brand-ground" aria-busy="true" aria-label="Loading auction">
      <Navbar />
      <div className="bg-brand-navy h-32" />
      <div className="max-w-3xl mx-auto px-4 py-4 space-y-3.5 animate-pulse">
        <div className="h-8 rounded-lg bg-white" />
        <div className="h-48 rounded-3xl bg-white" />
        <div className="h-24 rounded-2xl bg-white" />
        <div className="h-32 rounded-2xl bg-white" />
      </div>
    </div>
  );
}

export default function Auction() {
  const { id } = useParams();
  const { user } = useAuth();
  const {
    auction, loading, error, blocked, bidding, dropping, freePicking, sendingChat,
    placeBid, dropCurrentPlayer, freePick, sendChatMessage, sendReaction, refetch,
    connection, clockOffset,
  } = useAuction(id);
  const [amount, setAmount] = useState("");
  const [activePanel, setActivePanel] = useState("teams");
  const panelTabsRef = useRef(null);

  const isParticipant = useMemo(() => {
    if (!auction || !user) return false;
    return [auction.captain_a?.captain_id, auction.captain_b?.captain_id].includes(user.id);
  }, [auction, user]);

  // Once the OTHER captain's purse is fully drained, every remaining player in
  // any category can be claimed for free instead of going through the normal
  // bid/drop cycle — a drained captain can't contest anything anymore, in any
  // category, since they can't even afford the 8.5 starting bid.
  const otherCaptainDrained = useMemo(() => {
    if (!auction || !user) return false;
    const other = auction.captain_a?.captain_id === user.id ? auction.captain_b : auction.captain_a;
    return !!other?.is_drained;
  }, [auction, user]);

  const freePickable = useMemo(() => {
    if (!isParticipant || !otherCaptainDrained || !user) return [];
    const mine = auction.captain_a?.captain_id === user.id ? auction.captain_a : auction.captain_b;
    const myGroupCounts = mine?.group_counts || {};
    const quotas = auction.group_quotas || {};
    // Still bounded by the picking captain's own quota per category — free
    // pick lets you claim anything left over, not exceed your own fair share.
    return (auction.available_players || []).filter(
      (p) => (myGroupCounts[p.category] ?? 0) < (quotas[p.category] ?? Infinity)
    );
  }, [auction, isParticipant, otherCaptainDrained, user]);

  const myRemaining = useMemo(() => {
    if (!auction || !user) return null;
    const mine = auction.captain_a?.captain_id === user.id ? auction.captain_a : auction.captain_b;
    return mine?.points_remaining ?? null;
  }, [auction, user]);

  // Real live-auction data: captains who currently hold the highest bid on a
  // player occasionally still clicked Drop anyway (reconsidering, or just
  // going for the wrong button under time pressure) and got rejected --
  // correct behavior server-side (conceding a bid you're winning isn't
  // allowed), but confusing without knowing why. Hiding Drop for whoever's
  // already leading heads that off before it happens, instead of just
  // explaining the rejection after the fact.
  const iAmCurrentLeader = useMemo(() => {
    if (!auction?.current_player || !user) return false;
    const mine = auction.captain_a?.captain_id === user.id ? auction.captain_a : auction.captain_b;
    return !!mine && auction.current_player.current_high_bidder === mine.name;
  }, [auction, user]);

  // The 17-point purse only ever pays for the extra amount above the 8.5
  // base — the base itself is never drawn from it — so the highest TOTAL
  // bid a captain can actually afford is base + however much extra they
  // have left, not just their remaining extra-points figure on its own.
  const myMaxBid = useMemo(() => {
    if (!auction || myRemaining == null) return null;
    return auction.starting_price + myRemaining;
  }, [auction, myRemaining]);

  const stepAmount = (delta) => {
    setAmount((prev) => {
      const current = parseFloat(prev) || 0;
      let next = Math.round((current + delta) * 2) / 2; // snap to 0.5 increments
      next = Math.max(next, 0.5);
      if (myMaxBid != null) next = Math.min(next, myMaxBid);
      return String(next);
    });
  };

  useEffect(() => {
    if (auction?.current_player) {
      const floor = auction.current_player.current_high_bid;
      // Nobody's bid on this player yet -- the floor itself (the base
      // price) is a valid opening bid, unlike raising an existing bid,
      // which must clear it by at least 0.5.
      const minValid = auction.current_player.current_high_bidder ? floor + 0.5 : floor;
      const suggested = myMaxBid != null ? Math.min(minValid, myMaxBid) : minValid;
      setAmount(String(suggested));
    }
  }, [auction?.current_player?.id, auction?.current_player?.current_high_bid, auction?.current_player?.current_high_bidder, myMaxBid]);

  // Notify both captains of the updated points balance after every bid/
  // free-pick/leftover-award — not just the silently-refreshing numbers on
  // the cards above, so nobody has to go looking for it mid-auction. A mere
  // "drop" (declining a player) doesn't change anyone's points or roster, so
  // it's deliberately silent — no confirmation, no notification, just an
  // instant no-friction click.
  const feedBaselineRef = useRef(null);
  useEffect(() => {
    const feed = auction?.bid_feed;
    if (!feed || !isParticipant) return;
    if (feedBaselineRef.current === null) {
      feedBaselineRef.current = feed.length;
      return;
    }
    if (feed.length > feedBaselineRef.current) {
      // timeout_drop reaches the same silent end state a manual mutual drop
      // already does (see the "drop" exclusion above it) -- no points/roster
      // change, so no toast here either. It's still fully visible in the
      // static Live Feed list below for anyone who wants to see why a
      // player disappeared.
      const added = feed.slice(feedBaselineRef.current);
      added.filter((b) => b.action === "void").forEach((b) => {
        toast(`Admin cancelled ${b.captain_name}'s bid of ${b.amount} on ${b.player_name}`, { icon: "↩️", duration: 5000 });
      });
      const newEntries = added.filter((b) => ["bid", "free_pick", "leftover_free"].includes(b.action));
      newEntries.forEach((b) => {
        const verb = b.action === "bid" ? `bid ${b.amount} on`
          : b.action === "free_pick" ? "free-picked"
          : "got free (your half of that group was full) —";
        toast(`${b.captain_name} ${verb} ${b.player_name}`, { duration: 3000 });
      });
      if (newEntries.length > 0) {
        toast(
          `Points left — ${auction.captain_a?.name}: ${auction.captain_a?.points_remaining} · ${auction.captain_b?.name}: ${auction.captain_b?.points_remaining}`,
          { icon: "💰", duration: 4000 }
        );
      }
      feedBaselineRef.current = feed.length;
    }
  }, [auction?.bid_feed, isParticipant]);

  // "Your turn" alerting -- added after real live-auction data showed
  // captains going quiet for minutes at a time on a player they weren't
  // currently leading, even with the tab open, stalling the whole round for
  // the other captain. Fires once per distinct (player, leader) state, not
  // on every poll tick, so it doesn't nag on top of an already-seen alert.
  const [needsMyTurn, setNeedsMyTurn] = useState(false);
  const [notifPermission, setNotifPermission] = useState(
    notificationsSupported() ? Notification.permission : "unsupported"
  );
  const lastAlertedKeyRef = useRef(null);

  useEffect(() => {
    if (!isParticipant || auction?.status !== "active" || !auction?.current_player) {
      setNeedsMyTurn(false);
      return;
    }
    const key = auction.current_player.id + ":" + (auction.current_player.current_high_bidder || "none");
    if (iAmCurrentLeader) {
      setNeedsMyTurn(false);
      lastAlertedKeyRef.current = key;
      return;
    }
    setNeedsMyTurn(true);
    if (lastAlertedKeyRef.current !== key) {
      lastAlertedKeyRef.current = key;
      playTurnAlertSound();
      vibrateTurnAlert();
      showTurnNotification(
        auction.current_player.current_high_bidder
          ? `${auction.current_player.current_high_bidder} bid ${auction.current_player.current_high_bid} on ${auction.current_player.name} — your move.`
          : `${auction.current_player.name} is up — bid or drop.`
      );
    }
  }, [auction?.current_player?.id, auction?.current_player?.current_high_bidder, auction?.current_player?.current_high_bid, auction?.status, isParticipant, iAmCurrentLeader]);

  // Flashes the tab title only while actually waiting on you, so switching
  // away to check WhatsApp still shows it at a glance when you look back.
  useEffect(() => {
    if (!needsMyTurn) return;
    return flashTabTitle("⚡ YOUR TURN!");
  }, [needsMyTurn]);

  const handleEnableNotifications = async () => {
    const result = await requestTurnNotificationPermission();
    setNotifPermission(result);
  };

  if (loading) return <AuctionSkeleton />;

  // Opened by someone who may not see this live auction (a direct link):
  // back to Matches, where the final teams appear once the auction is over.
  if (!auction && blocked === "forbidden") {
    return <Navigate to="/matches" replace state={{ notice: "A live auction is only open to its two captains and the auction admins." }} />;
  }

  if (!auction && blocked) {
    // The link opened fine but this account can't see the auction (only its
    // two captains and admins can) or it's gone — retrying won't help.
    return (
      <div className="min-h-screen bg-brand-ground">
        <Navbar />
        <div className="max-w-3xl mx-auto px-4 py-8">
          <div className="card text-center py-12">
            <Gavel className="mx-auto text-brand-muted mb-3" size={40} />
            <p className="text-gray-700 font-medium">
              {blocked === "forbidden" ? "This auction isn't open to you" : "This auction no longer exists"}
            </p>
            <p className="text-brand-muted text-sm mt-1 mb-4">
              {blocked === "forbidden"
                ? "Only the two captains in it and the admins can watch it."
                : "It may have been deleted. Check the Auction tab for live ones."}
            </p>
            <Link to="/auction" className="btn-secondary inline-block">Go to Auction</Link>
          </div>
        </div>
      </div>
    );
  }

  if (!auction && error) {
    // Distinct from the genuine "no such auction" case below — this is a
    // failed fetch (network/server error), not a bad/stale auction link,
    // and deserves a retry action instead of a dead-end message.
    return (
      <div className="min-h-screen bg-brand-ground">
        <Navbar />
        <div className="max-w-3xl mx-auto px-4 py-8">
          <div className="card text-center py-12">
            <AlertTriangle className="mx-auto text-amber-500 mb-3" size={40} />
            <p className="text-gray-700 font-medium">Couldn't load this auction</p>
            <p className="text-brand-muted text-sm mt-1 mb-4">Check your connection and try again</p>
            <button onClick={refetch} className="btn-secondary">
              Retry
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!auction) {
    return (
      <div className="min-h-screen bg-brand-ground">
        <Navbar />
        <div className="max-w-3xl mx-auto px-4 py-8 text-brand-muted text-sm">Auction not found.</div>
      </div>
    );
  }

  const canBid = isParticipant && auction.status === "active" && auction.current_player;

  const panels = [
    { key: "teams", label: "Teams" },
    ...(auction.status !== "completed" ? [{ key: "pool", label: "Coming up" }, { key: "feed", label: "Feed" }] : []),
    { key: "chat", label: "Chat" },
    { key: "rules", label: "Rules" },
  ];
  const panel = panels.some((p) => p.key === activePanel) ? activePanel : "teams";
  const hasQueue = Array.isArray(auction.upcoming);
  const myCaptainSummary = isParticipant
    ? (auction.captain_a?.captain_id === user?.id ? auction.captain_a : auction.captain_b)
    : null;
  const { rival } = mySide(auction, user?.id);
  const cp = auction.current_player;
  const trail = bidTrail(auction.bid_feed, cp?.id, myCaptainSummary?.name);
  const leaderLabel = cp?.current_high_bidder
    ? (iAmCurrentLeader ? "You" : cp.current_high_bidder)
    : null;
  const showAllUpcoming = () => {
    setActivePanel("pool");
    requestAnimationFrame(() => panelTabsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }));
  };

  return (
    <div className="min-h-screen bg-brand-ground">
      <Navbar />
      <div className="bg-brand-navy text-white">
        <div className="max-w-3xl mx-auto px-4 pt-3 pb-4 flex items-center justify-between gap-2">
          <div>
            {auction.status === "active" && (
              <p className="inline-flex items-center gap-1.5 text-xs font-extrabold tracking-wider text-[#ff8a99]">
                <span className="w-2 h-2 rounded-full bg-[#ff8a99] animate-pulse" /> LIVE
              </p>
            )}
            <h1 className="font-display font-extrabold text-[30px] uppercase tracking-wide leading-none">{auction.status === "completed" ? "Auction result" : "Live auction"}</h1>
            <p className="text-sm text-white/80 mt-1">{auction.is_test ? "Practice auction" : auction.match_label || ""}</p>
          </div>
          <CountdownBadge endsAtIso={auction.status === "active" ? auction.ends_at_iso : null} />
        </div>
        <div className="max-w-3xl mx-auto px-4 pb-3 flex items-center gap-2 flex-wrap">
          <LiveStatus connection={connection} watching={auction.presence?.watching} />
          <span className="ml-auto flex items-center gap-2">
            <SoundToggle />
            <Link to={`/auction/${id}/tv`} className="min-h-[40px] px-3 rounded-xl bg-white/10 hover:bg-white/15 text-sm font-bold flex items-center gap-1.5">
              <Tv size={16} /> TV screen
            </Link>
          </span>
        </div>
      </div>
      <SoldMoment event={auction.last_event} clockOffset={clockOffset} canShare={!auction.spectator} matchLabel={auction.match_label} />
      <FloatingReactions reactions={auction.reactions} />
      <div className="max-w-3xl mx-auto px-4 py-4 space-y-3.5">
        {auction.status === "active" && <GroupProgress auction={auction} />}
        {needsMyTurn && (
          <div role="alert" className="flex items-center gap-2 bg-brand-gold text-brand-navy rounded-2xl px-4 py-3 text-[15px] font-extrabold ring-2 ring-brand-navy/20">
            <span className="relative flex shrink-0" aria-hidden="true">
              <span className="absolute inline-flex h-full w-full rounded-full bg-brand-navy opacity-40 animate-ping" />
              <Zap size={18} className="relative" />
            </span>
            {auction.current_player?.current_high_bidder
              ? `${auction.current_player.current_high_bidder} just bid ${auction.current_player.current_high_bid} on ${auction.current_player?.name} — your move!`
              : `${auction.current_player?.name} is up — bid or drop now!`}
          </div>
        )}
        {isParticipant && notifPermission === "default" && (
          <button
            type="button"
            onClick={handleEnableNotifications}
            className="flex items-center gap-1.5 text-xs font-bold text-brand-navy bg-white shadow-soft rounded-full px-3 min-h-[36px] hover:bg-brand-ground w-fit"
          >
            <Bell size={13} /> Ping me when it's my turn
          </button>
        )}
        {auction.is_test && (
          <p className="flex items-center gap-1.5 bg-[#fff3d1] text-[#7a4f00] rounded-full px-3 py-1.5 text-xs font-bold w-fit">
            <FlaskConical size={13} /> Practice — nothing real changes
          </p>
        )}
        {auction.spectator && auction.status !== "completed" && (
          <div className="flex items-center gap-2 bg-white text-brand-navy rounded-2xl px-4 py-3 text-sm font-bold shadow-soft">
            <Eye size={16} className="shrink-0" /> You're watching live. Only the two captains bid — points stay private.
          </div>
        )}
        {auction.status === "pending" && <Lobby auction={auction} me={myCaptainSummary} onSeeOrder={showAllUpcoming} />}
        {auction.status === "completed" && (
          <div className="flex items-center gap-2 bg-pitch-50 text-pitch-800 rounded-2xl px-4 py-3 text-sm font-bold">
            <Trophy size={18} /> Auction complete — final rosters below.
          </div>
        )}

        {auction.status === "active" && (
          <div className="rounded-3xl bg-white p-5 shadow-soft-lg ring-2 ring-brand-gold">
            {auction.current_player ? (
              <>
                <div className="flex items-center gap-2 flex-wrap">
                  <CategoryTag category={auction.current_player.category} full />
                  {auction.current_player.deprioritized && (
                    <span className="inline-flex items-center gap-1 text-xs font-extrabold text-[#7a4f00] bg-[#fff3d1] rounded-full px-2.5 py-1"><RotateCcw size={12} /> Unsold round</span>
                  )}
                </div>
                <h2 className="text-[30px] font-extrabold text-brand-ink leading-tight mt-2">{auction.current_player.name}</h2>
                <div className="flex items-end justify-between gap-3 border-t border-brand-line mt-3 pt-3">
                  <span className="text-sm text-brand-muted font-bold">
                    {auction.current_player.current_high_bid == null
                      ? (auction.current_player.current_high_bidder ? "Leading" : "No bid yet")
                      : auction.current_player.current_high_bidder ? `Top bid · ${auction.current_player.current_high_bidder}` : "Starting price"}
                    {/* current_high_bid is the full price (base + extra) — only the extra
                        counts against anyone's 17-pt budget, so it's spelled out here too. */}
                    {auction.current_player.current_high_bid != null && (
                      <span className="block font-normal">{(auction.current_player.current_high_bid - auction.starting_price).toFixed(1)} extra points</span>
                    )}
                  </span>
                  {auction.current_player.current_high_bid != null ? (
                    <span key={`${auction.current_player.current_high_bidder}:${auction.current_player.current_high_bid}`}
                      className="font-display font-extrabold text-5xl leading-none text-brand-navy tabular-nums animate-bid-pop">{auction.current_player.current_high_bid}</span>
                  ) : (
                    <span key={auction.current_player.current_high_bidder || "open"} className="font-display font-extrabold text-3xl leading-none text-brand-navy animate-bid-pop">
                      {auction.current_player.current_high_bidder || "Open"}
                    </span>
                  )}
                </div>
                {(trail.length > 0 || (isParticipant && rival)) && (
                  <div className="mt-2.5 space-y-1.5">
                    <BidTrail trail={trail} />
                    {isParticipant && <RivalLine rival={rival} quotas={auction.group_quotas} category={cp.category} />}
                  </div>
                )}
                {auction.countdown && (
                  <div className="border-t border-brand-line mt-3 pt-3 text-brand-navy">
                    <BidClock countdown={auction.countdown} clockOffset={clockOffset} tick={isParticipant}
                      waitingOn={auction.countdown.waiting_on === user?.id ? "you" : [auction.captain_a, auction.captain_b].find((c) => c?.captain_id === auction.countdown.waiting_on)?.name} />
                  </div>
                )}
              </>
            ) : (
              <p className="text-brand-muted text-sm font-semibold text-center py-3">Waiting for the next player to come up…</p>
            )}
          </div>
        )}

        {auction.current_player && <PlayerInsightsCard player={auction.current_player} />}

        {auction.status !== "completed" && hasQueue && <NextUpStrip upcoming={auction.upcoming} onSeeAll={showAllUpcoming} />}

        {freePickable.length > 0 && (
          <div className="card !p-4 bg-[#fff3d1]">
            <div className="flex items-center gap-2 mb-2">
              <Gift size={18} className="text-[#7a4f00]" />
              <h3 className="font-extrabold text-[#7a4f00]">Free pick available</h3>
            </div>
            <p className="text-sm text-[#7a4f00] mb-3">
              The other captain has no points left — you can take any player still left, free, up to your half of each group.
            </p>
            <div className="flex flex-wrap gap-2">
              {freePickable.map((p) => (
                <button
                  key={p.id}
                  onClick={() => freePick(p.id)}
                  disabled={freePicking === p.id}
                  className="text-sm min-h-[44px] px-3 rounded-xl bg-white text-brand-ink font-bold hover:bg-brand-ground disabled:opacity-50"
                >
                  {freePicking === p.id ? "Picking…" : `${p.name} — ${GROUP_LABELS[p.category] || p.category}`}
                </button>
              ))}
            </div>
          </div>
        )}

        {auction.status === "completed" && <AuctionSummary auction={auction} />}

        {auction.status !== "completed" && (
          <div className="flex justify-center overflow-x-auto scroll-touch"><ReactionBar onReact={sendReaction} /></div>
        )}

        <div ref={panelTabsRef} className="flex gap-1 bg-white rounded-2xl shadow-soft p-1 overflow-x-auto scroll-touch scroll-mt-20" role="tablist">
          {panels.map((p) => (
            <button key={p.key} type="button" role="tab" aria-selected={panel === p.key} onClick={() => setActivePanel(p.key)}
              className={`flex-1 shrink-0 min-h-[40px] px-3 rounded-xl text-sm font-bold transition-colors duration-150 ${
                panel === p.key ? "bg-brand-navy text-white" : "text-brand-muted hover:bg-brand-ground"}`}>
              {p.label}
            </button>
          ))}
        </div>

        {panel === "teams" && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <CaptainCard summary={auction.captain_a} isYou={auction.captain_a?.captain_id === user?.id} startingPrice={auction.starting_price}
            online={auction.status === "completed" ? null : !!auction.presence?.captain_a_online} />
          <CaptainCard summary={auction.captain_b} isYou={auction.captain_b?.captain_id === user?.id} startingPrice={auction.starting_price}
            online={auction.status === "completed" ? null : !!auction.presence?.captain_b_online} />
          </div>
        )}
        {panel === "pool" && (hasQueue
          ? <UpcomingPlayers upcoming={auction.upcoming} me={myCaptainSummary} quotas={auction.group_quotas} pending={auction.status === "pending"} />
          : <AvailablePlayersPool auction={auction} />)}
        {panel === "feed" && (
          <>
          <div className="card">
            <h3 className="font-extrabold text-brand-ink mb-3">Live feed</h3>
            <div className="space-y-2 max-h-96 overflow-y-auto">
              {(auction.bid_feed || []).length === 0 && (
                <p className="text-sm text-brand-muted">No bids yet.</p>
              )}
              {(auction.bid_feed || []).map((b, i) => (
                <div key={i} className="text-sm bg-brand-ground rounded-xl px-3 py-2">
                  <span className="font-semibold">{b.captain_name}</span>{" "}
                  {b.action === "bid" && <>bid {b.amount != null && <strong>{b.amount} </strong>}on {b.player_name}</>}
                  {b.action === "drop" && <>passed on {b.player_name}{b.auto && " (time ran out)"}</>}
                  {b.action === "void" && <>— bid{b.amount != null && <> of <strong>{b.amount}</strong></>} on {b.player_name} cancelled by admin</>}
                  {b.action === "voided_bid" && <>bid {b.amount != null && <s>{b.amount}</s>} on {b.player_name} (cancelled)</>}
                  {b.action === "leftover_free" && <>got {b.player_name} free (the other half was full)</>}
                  {b.action === "free_pick" && <>free-picked {b.player_name} (opponent's purse drained)</>}
                  {b.action === "timeout_drop" && <>{b.player_name} — no bid or drop within {auction.release_timeout_seconds || 30}s, moved to the back of the category</>}
                  <span className="text-brand-muted text-xs ml-2">{b.created_at}</span>
                </div>
              ))}
            </div>
          </div>
            {auction.status !== "pending" && <ReleaseOrderLog auctionId={id} />}
          </>
        )}
        {panel === "chat" && <AuctionChat chatFeed={auction.chat_feed} currentUserId={user?.id} onSend={sendChatMessage} sending={sendingChat} />}
        {panel === "rules" && (
          <>
            {auction.status !== "completed" && <FairnessBanner />}
            <AuctionRulesNote auction={auction} />
          </>
        )}
        {panel !== "feed" && auction.status === "completed" && <ReleaseOrderLog auctionId={id} />}

        {auction.status === "active" && auction.current_player && (
          <div className="sticky bottom-[calc(66px+env(safe-area-inset-bottom,0px))] lg:bottom-4 z-30 bg-white rounded-3xl shadow-soft-lg ring-1 ring-brand-line p-3.5">
                {canBid ? (
                  <div className="space-y-2.5">
                    {/* The player and price stay in view: on a phone this bar
                        covers the big player card above. */}
                    <div className="flex items-center gap-2 min-w-0" data-testid="bid-bar-player">
                      <CategoryTag category={cp.category} className="shrink-0 whitespace-nowrap" />
                      <span className="font-extrabold text-brand-ink truncate min-w-0">{cp.name}</span>
                      <span className="ml-auto shrink-0 text-right leading-tight">
                        <span key={`${cp.current_high_bidder}:${cp.current_high_bid}`} className="font-display font-extrabold text-2xl text-brand-navy tabular-nums animate-bid-pop">{cp.current_high_bid}</span>
                        <span className={`block text-[11px] font-bold ${iAmCurrentLeader ? "text-pitch-700" : "text-brand-muted"}`}>{leaderLabel ? `${leaderLabel} lead${leaderLabel === "You" ? "" : "s"}` : "no bid yet"}</span>
                      </span>
                    </div>
                    {trail.length > 1 && <BidTrail trail={trail} compact />}
                    {auction.countdown && (
                      <BidClock size="bar" countdown={auction.countdown} clockOffset={clockOffset}
                        waitingOn={auction.countdown.waiting_on === user?.id ? "you" : [auction.captain_a, auction.captain_b].find((c) => c?.captain_id === auction.countdown.waiting_on)?.name} />
                    )}
                    {/* Points in plain words: every player starts at the base price for
                        free, and the purse only pays for going higher. */}
                    {myRemaining != null && (
                      <div>
                        <div className="flex items-baseline justify-between text-sm">
                          <span className="text-brand-muted"><span className="font-display font-extrabold text-2xl text-brand-navy">{myRemaining}</span> of {auction.points_budget} points left</span>
                          <span className="text-brand-muted text-right">this bid uses {Math.max(0, (parseFloat(amount) || 0) - auction.starting_price).toFixed(1)}
                            {myMaxBid != null && <span className="block text-xs">you can bid up to <b className="text-brand-navy">{myMaxBid}</b></span>}
                          </span>
                        </div>
                        <div className="h-2.5 rounded-full bg-brand-ground overflow-hidden mt-1">
                          <div className="h-full rounded-full bg-brand-gold" style={{ width: `${Math.max(0, Math.min(100, (myRemaining / auction.points_budget) * 100))}%` }} />
                        </div>
                        <div className="mt-1"><RivalLine rival={rival} quotas={auction.group_quotas} category={cp.category} /></div>
                      </div>
                    )}
                    {/* Tap to raise instead of typing — native number spinners don't show on
                        most phones, and typing mid-auction is fiddly. */}
                    <div className="grid grid-cols-4 gap-2">
                      {[[-0.5, "−0.5"], [0.5, "+0.5"], [1, "+1"], [2, "+2"]].map(([d, label]) => (
                        <button key={label} type="button" onClick={() => stepAmount(d)}
                          className="min-h-[48px] rounded-xl bg-brand-ground font-display text-xl font-extrabold text-brand-navy active:bg-brand-line"
                          aria-label={d < 0 ? "Lower the bid by 0.5" : `Raise the bid by ${d}`}>
                          {label}
                        </button>
                      ))}
                    </div>
                    <div className="flex gap-2">
                      <button
                        className="flex-[2] min-h-[58px] rounded-2xl bg-brand-gold text-brand-navy text-xl font-extrabold disabled:opacity-50 active:scale-[0.98] transition-transform"
                        disabled={bidding || !amount}
                        onClick={() => placeBid(parseFloat(amount))}
                      >
                        {bidding ? "Bidding…" : `Bid ${parseFloat(amount || 0).toFixed(1)}`}
                      </button>
                      {iAmCurrentLeader ? (
                        <span className="flex-1 text-sm text-pitch-700 font-bold flex items-center gap-1"><Check size={16} strokeWidth={3} className="shrink-0" /> You're winning — you can't pass while you lead.</span>
                      ) : (
                        <button
                          className="flex-1 min-h-[58px] rounded-2xl border-2 border-brand-navy text-brand-navy bg-white text-lg font-extrabold flex items-center justify-center gap-1.5 disabled:opacity-50"
                          disabled={dropping}
                          onClick={dropCurrentPlayer}
                        >
                          <ThumbsDown size={16} /> {dropping ? "…" : "Pass"}
                        </button>
                      )}
                    </div>
                  </div>
                ) : (
                  <p className="text-sm text-brand-muted">
                    {isParticipant ? "Waiting…" : "Only the two assigned captains can bid."}
                  </p>
                )}
          </div>
        )}
      </div>
    </div>
  );
}
