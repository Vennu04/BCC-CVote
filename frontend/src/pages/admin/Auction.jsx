import { useState, useEffect, useMemo, useCallback } from "react";
import { Link, useLocation } from "react-router-dom";
import api from "../../utils/api";
import toast from "react-hot-toast";
import Navbar from "../../components/Navbar";
import { canRunAuctions } from "../../utils/roles";
import ManageHeader from "../../components/ManageHeader";
import AuctionRulesNote from "../../components/AuctionRulesNote";
import ConfirmedPlayersPanel from "../../components/ConfirmedPlayersPanel";
import { useMatchCaptains } from "../../hooks/useMatchCaptains";
import CountdownBadge from "../../components/CountdownBadge";
import PlayerInsightsCard from "../../components/PlayerInsightsCard";
import FairnessBanner from "../../components/FairnessBanner";
import ReleaseOrderLog from "../../components/ReleaseOrderLog";
import AuctionChat from "../../components/AuctionChat";
import UpcomingPlayers, { NextUpStrip } from "../../components/UpcomingPlayers";
import { useAuth } from "../../context/AuthContext";
import { useAuction } from "../../hooks/useAuction";
import { STATUS_STYLES } from "../../utils/windowStatus";
import { matchLabel, matchTeams, matchWhen } from "../../utils/matchLabel";
import { Gavel, PlayCircle, StopCircle, RefreshCw, Copy, Pause, CheckCircle2, FlaskConical, Link2, Scale, Tv, Undo2 } from "lucide-react";
import BidClock from "../../components/auction/BidClock";
import SoldMoment from "../../components/auction/SoldMoment";
import { LiveStatus, SoundToggle } from "../../components/auction/LiveBits";
import { LoadingState } from "../../components/LoadingState";

import { buildWhatsAppSummary, ACTIVE_AUCTION_KEY as STORAGE_KEY } from "../../utils/auctionShare";
import { CATEGORY_LABELS as GROUP_LABELS, CATEGORIES } from "../../utils/categories";


// Same cadence as the Voting Windows page's turnout monitoring — frequent
// enough to watch confirmations land live while deciding which slot to run,
// without the overhead the 2.5s in-auction bidding poll needs once it's live.
const SLOT_POLL_INTERVAL_MS = 5000;

// "Auction created — 24 players: 4 EP All-rounders · 6 EP Batsmen · 8 Power · 6 Classic"
export function auctionCreatedMessage(groupCounts) {
  const counts = groupCounts || {};
  const names = Object.fromEntries(Object.entries(CATEGORIES).map(([k, c]) => [k, c.name]));
  const parts = Object.keys(names).filter((k) => counts[k]).map((k) => `${counts[k]} ${names[k]}`);
  const total = Object.values(counts).reduce((a, b) => a + (Number(b) || 0), 0);
  return parts.length ? `Auction created — ${total} players: ${parts.join(" · ")}` : "Auction created";
}

// Only admins who may run auctions get the controls (the server refuses the
// rest anyway); others get a plain explanation instead of a broken page.
export default function AdminAuction() {
  const { user } = useAuth();
  if (!canRunAuctions(user)) {
    return (
      <div className="min-h-screen bg-brand-ground">
        <Navbar />
        <div className="max-w-xl mx-auto px-4 py-10">
          <div className="bg-white rounded-2xl shadow-soft p-5 text-center">
            <p className="font-black text-brand-ink text-lg">You can't run auctions</p>
            <p className="text-brand-muted text-sm mt-1">Live auctions are run by the admins who have “Can run auctions” switched on (All tools › Admins). An auction done offline can still be recorded from the match on Matches.</p>
            <Link to="/manage" className="btn-secondary inline-block mt-4">Back to This week</Link>
          </div>
        </div>
      </div>
    );
  }
  return <AdminAuctionControls />;
}

function AdminAuctionControls() {
  const location = useLocation();
  // "Practice" sub-tab = this page scrolled to the rehearsal card.
  useEffect(() => {
    if (location.hash === "#practice") {
      setTimeout(() => document.getElementById("practice")?.scrollIntoView({ behavior: "smooth", block: "start" }), 300);
    }
  }, [location.hash]);
  const { user } = useAuth();
  const [slots, setSlots] = useState([]);
  const [voteMatrix, setVoteMatrix] = useState([]);
  const [captains, setCaptains] = useState([]);
  const matchCaptains = useMatchCaptains();
  const [selectedSlotId, setSelectedSlotId] = useState("");
  const [captainAId, setCaptainAId] = useState("");
  const [captainBId, setCaptainBId] = useState("");
  const [creating, setCreating] = useState(false);
  const [practiceCaptainAId, setPracticeCaptainAId] = useState("");
  const [practiceCaptainBId, setPracticeCaptainBId] = useState("");
  const [practicePlayerIds, setPracticePlayerIds] = useState(new Set());
  const [autoPickPerCategory, setAutoPickPerCategory] = useState(5);
  const [creatingPractice, setCreatingPractice] = useState(false);
  const [starting, setStarting] = useState(false);
  const [releasing, setReleasing] = useState(null);
  const [pausing, setPausing] = useState(false);
  const [resuming, setResuming] = useState(false);
  // Proxy bid/drop -- for captains who don't want to operate the bidding UI
  // themselves. Keyed by captain_id so both teams' amount inputs are independent.
  const [proxyAmounts, setProxyAmounts] = useState({});
  const [proxying, setProxying] = useState(null); // `${captainId}:bid` | `${captainId}:drop`

  const [auctionId, setAuctionId] = useState(() => localStorage.getItem(STORAGE_KEY) || null);
  const { auction, loading, refetch, sendChatMessage, sendingChat, connection, clockOffset } = useAuction(auctionId);
  const [voiding, setVoiding] = useState(false);

  // Takes back the last bid on the player up now (fat finger / misheard).
  const handleVoidLastBid = async () => {
    const cp = auction?.current_player;
    if (!cp?.current_high_bidder) return;
    if (!window.confirm(`Cancel ${cp.current_high_bidder}'s bid of ${cp.current_high_bid} on ${cp.name}?`)) return;
    setVoiding(true);
    try {
      const res = await api.post(`/admin/auction/${auctionId}/void-last-bid`);
      toast.success(res.data.message);
      refetch();
    } catch (err) {
      toast.error(err.response?.data?.error || "Couldn't cancel the bid");
    } finally {
      setVoiding(false);
    }
  };

  // One-shot completion toast, gated by localStorage (not component state) so
  // it survives a refresh/reconnect instead of firing again — is_complete
  // itself is a stable computed value (see get_auction), so this is purely
  // about not re-toasting something admin already saw, not about detecting
  // the transition. The persistent banner below covers the case where the
  // toast was missed or dismissed.
  useEffect(() => {
    if (!auction?.is_complete || !auctionId) return;
    const key = `bcc_auction_complete_notified_${auctionId}`;
    if (localStorage.getItem(key)) return;
    localStorage.setItem(key, "1");
    toast.success("Live auction complete — every player's sold. Close it, then copy the teams for WhatsApp.", { duration: 7000, icon: "🏁" });
  }, [auction?.is_complete, auctionId]);

  // Same one-shot pattern as the completion toast above — fires once, the
  // moment BOTH captains have loaded the auction page at least once, so
  // admin isn't stuck guessing whether it's actually safe to hit Start yet.
  // The persistent readout in the pending-state card below covers the case
  // where this toast was missed, same relationship as the completion banner
  // has with its own toast.
  useEffect(() => {
    if (!auction || auction.status !== "pending" || !auctionId) return;
    if (!auction.captain_a_joined || !auction.captain_b_joined) return;
    const key = `bcc_auction_both_joined_notified_${auctionId}`;
    if (localStorage.getItem(key)) return;
    localStorage.setItem(key, "1");
    toast.success("Both captains have joined — ready to start.", { duration: 6000, icon: "🤝" });
  }, [auction, auctionId]);

  // Auctions that are live or about to start, so any admin on any device can
  // open the controls — not only the one whose browser created the auction.
  const [liveAuctions, setLiveAuctions] = useState([]);
  useEffect(() => {
    if (auctionId) return undefined;
    const load = () => api.get("/auction/live").then((r) => setLiveAuctions(r.data.auctions || [])).catch(() => {});
    load();
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, [auctionId]);
  const openLiveAuction = (id) => {
    try { localStorage.setItem(STORAGE_KEY, id); } catch { /* ignore */ }
    setAuctionId(id);
  };

  useEffect(() => {
    api.get("/admin/captains").then((res) => setCaptains(res.data || [])).catch(() => toast.error("Failed to load captains"));
  }, []);

  // Slots + turnout are polled, not fetched once — this screen is exactly
  // where admin watches confirmations land live to decide when there's
  // enough turnout to create the auction (see ConfirmedPlayersPanel below),
  // so it needs to update without a manual refresh, same as Voting Windows.
  // Pulled out of the effect (rather than an inline closure) so
  // ConfirmedPlayersPanel's mark-vote controls can trigger the same refetch
  // immediately after admin sets someone's vote here, not just on the next
  // poll tick.
  const fetchSlotsAndVotes = useCallback(async () => {
    await Promise.all([
      api.get("/admin/window").then((res) => setSlots(res.data.windows || [])).catch(() => {}),
      api.get("/admin/dashboard").then((res) => setVoteMatrix(res.data.vote_matrix || [])).catch(() => {}),
    ]);
  }, []);

  useEffect(() => {
    fetchSlotsAndVotes();
    const interval = setInterval(fetchSlotsAndVotes, SLOT_POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [fetchSlotsAndVotes]);

  // Informational only — Captain A/B can be any active captain (they're
  // running the draft, not required to be in the player pool themselves).
  const availableVoterCount = useMemo(() => {
    if (!selectedSlotId) return 0;
    return voteMatrix.filter((row) => row.votes.some((v) => v.slot_id === selectedSlotId && v.availability === "available")).length;
  }, [voteMatrix, selectedSlotId]);

  // What create_auction will actually see once captains are picked — the
  // panel below excludes them from the pool the same way the backend does,
  // so an odd category there means creation will be rejected until a
  // player's category is changed via Manage Players.
  const excludeCaptainIds = useMemo(
    () => new Set([captainAId, captainBId].filter(Boolean)),
    [captainAId, captainBId]
  );

  const [balancePreview, setBalancePreview] = useState(null);
  const [loadingBalance, setLoadingBalance] = useState(false);
  const [holdoutChoices, setHoldoutChoices] = useState({}); // category -> user_id to sit out this week

  // Same odd/even parity check create_auction() itself enforces, run early
  // (as soon as a slot + both captains are picked) so admin sees — and can
  // fix — an unbalanced pool before hitting a 400 on submit, instead of
  // discovering it by trial and error. Suggested holdouts default to
  // whoever create_auction's own release-order ranking would pick last in
  // that category anyway (see backend's _order_voters_by_release_rank), so
  // sitting them out this week costs the least.
  useEffect(() => {
    if (!selectedSlotId || !captainAId || !captainBId) {
      setBalancePreview(null);
      setHoldoutChoices({});
      return;
    }
    let cancelled = false;
    setLoadingBalance(true);
    api.get("/admin/auction/preview", { params: { slot_id: selectedSlotId, captain_a_id: captainAId, captain_b_id: captainBId } })
      .then((res) => {
        if (cancelled) return;
        setBalancePreview(res.data);
        const defaults = {};
        (res.data.groups || []).forEach((g) => {
          if (!g.is_balanced && g.suggested_holdout_id) defaults[g.category] = g.suggested_holdout_id;
        });
        setHoldoutChoices(defaults);
      })
      .catch(() => { if (!cancelled) setBalancePreview(null); })
      .finally(() => { if (!cancelled) setLoadingBalance(false); });
    return () => { cancelled = true; };
  }, [selectedSlotId, captainAId, captainBId]);

  const unbalancedGroups = useMemo(
    () => (balancePreview?.groups || []).filter((g) => !g.is_balanced),
    [balancePreview]
  );

  // Practice auctions don't need real votes/categories — any active voter
  // (captain or player) is a fair pick for a rehearsal pool, minus whoever's
  // running the draft this time.
  const practicePlayerCandidates = useMemo(
    () => voteMatrix
      .map((row) => row.captain)
      .filter((c) => c.id !== practiceCaptainAId && c.id !== practiceCaptainBId),
    [voteMatrix, practiceCaptainAId, practiceCaptainBId]
  );

  const togglePracticePlayer = (id) => {
    setPracticePlayerIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  // Saves admin from manually checking ~20 boxes every time they just want a
  // quick rehearsal — picks up to N random candidates per category (default
  // 5 x 4 = 20) straight from whoever's already loaded, no backend round
  // trip needed. Replaces the current selection outright rather than adding
  // to it, so re-clicking re-rolls a fresh mix; the checkboxes below stay
  // fully live afterward for admin to swap anyone out by hand.
  const handleAutoPickPlayers = () => {
    const byCategory = {};
    practicePlayerCandidates.forEach((p) => {
      if (!p.auction_category) return; // uncategorized players aren't auto-picked, only hand-pickable
      (byCategory[p.auction_category] = byCategory[p.auction_category] || []).push(p);
    });
    const picked = new Set();
    Object.values(byCategory).forEach((group) => {
      const shuffled = [...group].sort(() => Math.random() - 0.5);
      shuffled.slice(0, autoPickPerCategory).forEach((p) => picked.add(p.id));
    });
    if (picked.size === 0) {
      toast.error("No categorized players available to auto-pick from");
      return;
    }
    setPracticePlayerIds(picked);
    toast.success(`Auto-picked ${picked.size} players`);
  };

  // A player checked before a captain dropdown changes to that same person
  // would otherwise sit in practicePlayerIds forever, invisible (filtered out
  // of practicePlayerCandidates above) but still submitted — the backend
  // correctly rejects that as "can't also be players in their own practice
  // auction". Drop them from the selection the moment they become a captain,
  // so the checkbox list and what actually gets submitted never disagree.
  useEffect(() => {
    if (!practiceCaptainAId && !practiceCaptainBId) return;
    setPracticePlayerIds((prev) => {
      if (!prev.has(practiceCaptainAId) && !prev.has(practiceCaptainBId)) return prev;
      const next = new Set(prev);
      next.delete(practiceCaptainAId);
      next.delete(practiceCaptainBId);
      return next;
    });
  }, [practiceCaptainAId, practiceCaptainBId]);

  const handleCreate = async (e) => {
    e.preventDefault();
    if (!selectedSlotId || !captainAId || !captainBId) return;
    if (captainAId === captainBId) { toast.error("Pick two different captains"); return; }
    setCreating(true);
    try {
      const res = await api.post("/admin/auction", {
        slot_id: selectedSlotId, captain_a_id: captainAId, captain_b_id: captainBId,
        exclude_voter_ids: Object.values(holdoutChoices),
      });
      toast.success(auctionCreatedMessage(res.data.group_counts));
      localStorage.setItem(STORAGE_KEY, res.data.auction_id);
      setAuctionId(res.data.auction_id);
    } catch (err) {
      toast.error(err.response?.data?.error || "Failed to create auction");
    } finally {
      setCreating(false);
    }
  };

  const handleCreatePractice = async (e) => {
    e.preventDefault();
    if (!practiceCaptainAId || !practiceCaptainBId) return;
    if (practiceCaptainAId === practiceCaptainBId) { toast.error("Pick two different captains"); return; }
    if (practicePlayerIds.size < 2) { toast.error("Pick at least 2 players for the rehearsal"); return; }
    setCreatingPractice(true);
    try {
      const res = await api.post("/admin/auction/practice", {
        captain_a_id: practiceCaptainAId, captain_b_id: practiceCaptainBId,
        player_ids: Array.from(practicePlayerIds).filter(
          (id) => id !== practiceCaptainAId && id !== practiceCaptainBId
        ),
      });
      toast.success("Practice auction created — both captains will see \"Join Auction\" in their navbar");
      localStorage.setItem(STORAGE_KEY, res.data.auction_id);
      setAuctionId(res.data.auction_id);
    } catch (err) {
      toast.error(err.response?.data?.error || "Failed to create practice auction");
    } finally {
      setCreatingPractice(false);
    }
  };

  const handleCopyPracticeLink = async () => {
    try {
      await navigator.clipboard.writeText(`${window.location.origin}/auction/${auctionId}`);
      toast.success("Link copied — send it to the two captains");
    } catch {
      toast.error("Couldn't copy — your browser may be blocking clipboard access");
    }
  };

  const handleStart = async () => {
    setStarting(true);
    try {
      await api.post(`/admin/auction/${auctionId}/start`);
      toast.success("Auction started — the clock is running");
      refetch();
    } catch (err) {
      toast.error(err.response?.data?.error || "Failed to start auction");
    } finally {
      setStarting(false);
    }
  };

  // Admin only ever picks the CATEGORY — the backend decides which specific
  // player comes up next (by batting/bowling average), so there's no manual
  // player-name picker here for admin to play favorites with.
  const handleRelease = async (group) => {
    setReleasing(group);
    try {
      await api.post(`/admin/auction/${auctionId}/release`, { category: group });
      refetch();
    } catch (err) {
      toast.error(err.response?.data?.error || "Failed to release player");
    } finally {
      setReleasing(null);
    }
  };

  // `explicitAmount` lets the quick-increment buttons below bypass the typed
  // input entirely -- typing an exact number is the slowest part of running
  // this panel during a fast back-and-forth, so a tap on "+1 above current"
  // should need no typing at all. Falls back to whatever's in the input for
  // the plain "Bid" button (custom/odd amounts, or the opening bid).
  const handleProxyBid = async (captainId, explicitAmount) => {
    const amount = explicitAmount != null ? explicitAmount : parseFloat(proxyAmounts[captainId]);
    if (!amount && amount !== 0) {
      toast.error("Enter an amount first");
      return;
    }
    setProxying(`${captainId}:bid`);
    try {
      await api.post(`/admin/auction/${auctionId}/proxy-bid`, { captain_id: captainId, amount });
      setProxyAmounts((prev) => ({ ...prev, [captainId]: "" }));
      refetch();
    } catch (err) {
      toast.error(err.response?.data?.error || "Failed to record bid");
    } finally {
      setProxying(null);
    }
  };

  const handleProxyDrop = async (captainId) => {
    setProxying(`${captainId}:drop`);
    try {
      await api.post(`/admin/auction/${auctionId}/proxy-drop`, { captain_id: captainId });
      refetch();
    } catch (err) {
      toast.error(err.response?.data?.error || "Failed to record drop");
    } finally {
      setProxying(null);
    }
  };

  const handlePause = async () => {
    setPausing(true);
    try {
      await api.post(`/admin/auction/${auctionId}/pause`);
      refetch();
    } catch (err) {
      toast.error(err.response?.data?.error || "Failed to pause");
    } finally {
      setPausing(false);
    }
  };

  const handleResume = async () => {
    setResuming(true);
    try {
      await api.post(`/admin/auction/${auctionId}/resume`);
      refetch();
    } catch (err) {
      toast.error(err.response?.data?.error || "Failed to resume");
    } finally {
      setResuming(false);
    }
  };

  const handleClose = async () => {
    const question = auction?.is_complete
      ? "Finish the auction? Everyone has been sold."
      : "Stop the auction now? Players not sold yet are shared out free and equally. This can't be undone.";
    if (!confirm(question)) return;
    try {
      await api.post(`/admin/auction/${auctionId}/close`);
      toast.success(auction?.is_complete ? "Auction finished — now copy the teams" : "Auction stopped");
      refetch();
    } catch (err) {
      toast.error(err.response?.data?.error || "Failed to close auction");
    }
  };

  const handleCancelPending = async () => {
    if (!confirm("Cancel this auction? It hasn't started — the two captains won't see \"Join Auction\" for it anymore.")) return;
    try {
      await api.post(`/admin/auction/${auctionId}/close`);
      toast.success("Auction cancelled");
      refetch();
    } catch (err) {
      toast.error(err.response?.data?.error || "Failed to cancel auction");
    }
  };

  const handleCopyTeams = async () => {
    try {
      await navigator.clipboard.writeText(buildWhatsAppSummary(auction));
      toast.success("Copied — paste it into WhatsApp");
    } catch {
      toast.error("Couldn't copy — your browser may be blocking clipboard access");
    }
  };

  const handleNewAuction = () => {
    localStorage.removeItem(STORAGE_KEY);
    setAuctionId(null);
    setSelectedSlotId("");
    setCaptainAId("");
    setCaptainBId("");
    setPracticeCaptainAId("");
    setPracticeCaptainBId("");
    setPracticePlayerIds(new Set());
  };

  return (
    <div className="min-h-screen bg-brand-ground isolate">
      <Navbar />
      <ManageHeader hub="auction" sub={location.hash === "#practice" ? "practice" : "run"} subtitle="Set up, start and run a match's live auction — or rehearse one in Practice" />
      <div className="max-w-3xl mx-auto px-4 py-4 space-y-5">
        <div className="flex items-center justify-end flex-wrap gap-2 empty:hidden">
          <div className="flex items-center gap-3">
            {auction?.status === "active" && <CountdownBadge endsAtIso={auction.ends_at_iso} />}
            {auctionId && (
              <button onClick={handleNewAuction} className="flex items-center gap-1 text-xs text-brand-muted hover:text-pitch-600 active:text-pitch-700 min-h-[44px] px-2 -my-2 transition-colors duration-150">
                <RefreshCw size={13} /> Start a new auction
              </button>
            )}
          </div>
        </div>


        {!auctionId && liveAuctions.length > 0 && (
          <div className="space-y-2" data-testid="live-now">
            {liveAuctions.map((a) => (
              <div key={a.id} className="bg-white rounded-2xl shadow-soft p-4 ring-2 ring-[#c8102e]/30">
                <p className="flex items-center gap-2 text-xs font-extrabold tracking-wider">
                  {a.status === "active"
                    ? <><span className="w-2 h-2 rounded-full bg-[#c8102e] animate-pulse" /><span className="text-[#c8102e]">LIVE NOW</span></>
                    : <span className="text-brand-muted">NOT STARTED YET</span>}
                  {a.is_test && <span className="text-[#7a4f00] bg-[#fff3d1] rounded-full px-2 py-0.5">Practice</span>}
                </p>
                <p className="font-black text-brand-ink text-lg mt-1">{a.captain_a} vs {a.captain_b}</p>
                {a.match_label && <p className="text-sm text-brand-muted">{a.match_label}</p>}
                <button type="button" onClick={() => openLiveAuction(a.id)}
                  className="mt-3 w-full min-h-[48px] rounded-xl bg-brand-gold text-brand-navy font-extrabold flex items-center justify-center gap-2">
                  <Gavel size={18} /> {a.status === "active" ? "Open the controls" : "Open — start it from here"}
                </button>
              </div>
            ))}
          </div>
        )}

        {!auctionId && slots.length > 0 && (
          <div className="card">
            <h2 className="font-bold text-brand-ink mb-1">Compare matches</h2>
            <p className="text-xs text-brand-muted mb-3">
              How many players are in for each match, by group — pick one with enough
              in every group before setting up the auction below.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {slots.map(({ slot, window: win }) => (
                <button
                  key={slot.id}
                  type="button"
                  onClick={() => {
                    // A slot that already has a linked auction (any status —
                    // completed, or a pending/active one someone forgot to
                    // finish) should open that auction, not walk admin back
                    // through the create-new-auction form for a slot the
                    // backend would reject as a duplicate anyway.
                    if (win?.auction_id) {
                      localStorage.setItem(STORAGE_KEY, win.auction_id);
                      setAuctionId(win.auction_id);
                      return;
                    }
                    setSelectedSlotId(slot.id); setCaptainAId(""); setCaptainBId("");
                  }}
                  className={`text-left rounded-xl border-2 px-3 py-2.5 min-h-[44px] transition-all duration-150 active:scale-[0.98] ${
                    selectedSlotId === slot.id ? "border-pitch-400 bg-pitch-50" : "border-gray-200 bg-white hover:border-gray-300"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <div>
                      {matchTeams(slot) && <p className="text-sm font-bold text-brand-ink">{matchTeams(slot)}</p>}
                      <p className="text-xs font-semibold text-gray-700">{matchWhen(slot)}</p>
                    </div>
                    {win?.status && (
                      <span className={`text-[10px] font-semibold rounded-full px-2 py-0.5 whitespace-nowrap ${STATUS_STYLES[win.status]?.className || "bg-gray-100 text-brand-muted"}`}>
                        {STATUS_STYLES[win.status]?.label || win.status}
                      </span>
                    )}
                  </div>
                  {win?.closes_at && (
                    <p className="text-[11px] text-brand-muted mb-2">{win.closes_at}</p>
                  )}
                  <ConfirmedPlayersPanel voteMatrix={voteMatrix} slotId={slot.id} matchCaptains={matchCaptains[slot.id]} compact />
                </button>
              ))}
            </div>
          </div>
        )}

        {!auctionId && (
          <div className="card">
            <h2 className="font-bold text-brand-ink mb-3">Set Up Auction</h2>
            <form onSubmit={handleCreate} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">Match</label>
                <select className="input-field" value={selectedSlotId} onChange={(e) => {
                  setSelectedSlotId(e.target.value); setCaptainAId(""); setCaptainBId("");
                }} required>
                  <option value="">Pick a match…</option>
                  {slots.map(({ slot, window: win }) => (
                    <option key={slot.id} value={slot.id}>
                      {matchLabel(slot)}
                      {win?.closes_at ? ` — ${win.closes_at}` : ""}
                      {win?.status === "auction_completed" ? " — LIVE AUCTION COMPLETED" : ""}
                    </option>
                  ))}
                </select>
              </div>

              {selectedSlotId && (
                <p className="text-xs text-brand-muted">
                  {availableVoterCount} player(s) voted available for this slot — that's the pool that gets
                  auctioned. Captain A/B below can be any captain (they run the draft; they don't need to
                  have voted themselves).
                </p>
              )}

              {/* Same live per-category view as the comparison strip above, now
                  scoped to just the selected slot with the picked captains excluded
                  — exactly what create_auction will see. */}
              {selectedSlotId && (
                <ConfirmedPlayersPanel voteMatrix={voteMatrix} slotId={selectedSlotId} excludeIds={excludeCaptainIds} matchCaptains={matchCaptains[selectedSlotId]} onVoteSet={fetchSlotsAndVotes} />
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Captain A (Team)</label>
                  <select className="input-field" value={captainAId} onChange={(e) => setCaptainAId(e.target.value)} required>
                    <option value="">Select a team…</option>
                    {captains.map((c) => (
                      <option key={c.id} value={c.id} disabled={c.id === captainBId}>
                        {c.name}{c.team_name ? ` — ${c.team_name}` : ""}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Captain B (Team)</label>
                  <select className="input-field" value={captainBId} onChange={(e) => setCaptainBId(e.target.value)} required>
                    <option value="">Select a team…</option>
                    {captains.map((c) => (
                      <option key={c.id} value={c.id} disabled={c.id === captainAId}>
                        {c.name}{c.team_name ? ` — ${c.team_name}` : ""}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {loadingBalance && (
                <p className="text-xs text-brand-muted">Checking category balance…</p>
              )}

              {unbalancedGroups.length > 0 && (
                <div className="rounded-xl border-2 border-amber-300 bg-amber-50 p-3.5 space-y-3">
                  <div className="flex items-center gap-1.5">
                    <Scale size={15} className="text-amber-700 shrink-0" />
                    <p className="text-sm font-bold text-amber-900">
                      {unbalancedGroups.length === 1 ? "1 category needs" : `${unbalancedGroups.length} categories need`} an even split
                    </p>
                  </div>
                  <p className="text-xs text-amber-800">
                    Each category splits evenly between the two teams. Pick one player per category below to
                    sit out this week — pre-selected with whoever'd be released last anyway (least impact),
                    but you can choose someone else.
                  </p>
                  {unbalancedGroups.map((g) => (
                    <div key={g.category} className="flex items-center gap-2">
                      <label className="text-xs font-semibold text-amber-900 w-40 shrink-0">
                        {GROUP_LABELS[g.category]} <span className="font-normal text-amber-700">({g.count})</span>
                      </label>
                      <select
                        className="input-field text-xs py-1.5 flex-1 bg-white"
                        value={holdoutChoices[g.category] || ""}
                        onChange={(e) => setHoldoutChoices({ ...holdoutChoices, [g.category]: e.target.value })}
                      >
                        {g.players.map((p) => (
                          <option key={p.user_id} value={p.user_id}>
                            {p.name}{p.user_id === g.suggested_holdout_id ? " (suggested)" : ""}
                          </option>
                        ))}
                      </select>
                    </div>
                  ))}
                </div>
              )}

              {balancePreview && unbalancedGroups.length === 0 && (
                <p className="text-xs text-green-700 flex items-center gap-1.5">
                  <Scale size={13} /> All categories are evenly split — ready to go.
                </p>
              )}

              <button type="submit" disabled={creating} className="btn-primary text-sm py-2 px-4">
                {creating ? "Creating…" : "Create Auction"}
              </button>
            </form>
          </div>
        )}

        {!auctionId && (
          <div id="practice" className="card scroll-mt-20">
            <div className="flex items-center gap-2 mb-1">
              <FlaskConical size={18} className="text-brand-navy" />
              <h2 className="font-extrabold text-brand-ink">Practice auction (rehearsal)</h2>
            </div>
            <p className="text-xs text-brand-muted mb-3">
              Let two captains try out the live-bidding screen with any players you pick — no real votes,
              budgets, or player stats are touched. Same "Join Auction" navbar badge as a real auction, so
              captains rehearse the exact flow they'll use live — you can also copy a direct link below.
            </p>
            <form onSubmit={handleCreatePractice} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Captain A</label>
                  <select className="input-field" value={practiceCaptainAId} onChange={(e) => setPracticeCaptainAId(e.target.value)} required>
                    <option value="">Select a team…</option>
                    {captains.map((c) => (
                      <option key={c.id} value={c.id} disabled={c.id === practiceCaptainBId}>
                        {c.name}{c.team_name ? ` — ${c.team_name}` : ""}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Captain B</label>
                  <select className="input-field" value={practiceCaptainBId} onChange={(e) => setPracticeCaptainBId(e.target.value)} required>
                    <option value="">Select a team…</option>
                    {captains.map((c) => (
                      <option key={c.id} value={c.id} disabled={c.id === practiceCaptainAId}>
                        {c.name}{c.team_name ? ` — ${c.team_name}` : ""}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between flex-wrap gap-2 mb-1">
                  <label className="block text-xs font-medium text-gray-700">
                    Players ({practicePlayerIds.size} picked — pick at least 2, ideally 2+ per category for realistic bidding)
                  </label>
                  <div className="flex items-center gap-1.5">
                    <input
                      type="number"
                      min="1"
                      max="20"
                      className="input-field text-xs py-1 px-2 w-14"
                      value={autoPickPerCategory}
                      onChange={(e) => setAutoPickPerCategory(Math.max(1, Number(e.target.value) || 1))}
                      title="Players per category"
                    />
                    <button
                      type="button"
                      onClick={handleAutoPickPlayers}
                      disabled={!practiceCaptainAId || !practiceCaptainBId}
                      className="text-xs font-medium text-pitch-600 border border-pitch-300 rounded-lg px-2.5 py-1 hover:bg-pitch-50 disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
                    >
                      Auto-pick per category
                    </button>
                  </div>
                </div>
                <div className="max-h-48 overflow-y-auto border border-gray-200 rounded-lg divide-y">
                  {practicePlayerCandidates.map((p) => (
                    <label key={p.id} className="flex items-center gap-2 px-3 py-1.5 text-sm cursor-pointer hover:bg-gray-50">
                      <input
                        type="checkbox"
                        checked={practicePlayerIds.has(p.id)}
                        onChange={() => togglePracticePlayer(p.id)}
                      />
                      <span className="text-gray-800">{p.name}</span>
                      {p.auction_category && (
                        <span className="text-xs text-brand-muted">{GROUP_LABELS[p.auction_category] || p.auction_category}</span>
                      )}
                    </label>
                  ))}
                  {practicePlayerCandidates.length === 0 && (
                    <p className="text-xs text-brand-muted px-3 py-2">No other captains/players to pick from yet.</p>
                  )}
                </div>
              </div>

              <button type="submit" disabled={creatingPractice} className="btn-secondary text-sm py-2 px-4">
                {creatingPractice ? "Creating…" : "Create Practice Auction"}
              </button>
            </form>
          </div>
        )}

        {auctionId && loading && <LoadingState label="Loading auction…" />}

        {auctionId && auction && (
          <>
            {auction.is_test && (
              <div className="flex items-center justify-between gap-3 flex-wrap bg-amber-100 border-2 border-amber-400 text-amber-900 rounded-lg px-4 py-2.5 text-sm font-semibold">
                <span className="flex items-center gap-2">
                  <FlaskConical size={16} /> PRACTICE AUCTION — no real votes, budgets, or player stats are affected
                </span>
                <button
                  type="button"
                  onClick={handleCopyPracticeLink}
                  className="flex items-center gap-1.5 text-xs font-medium bg-white border border-amber-300 rounded-lg px-3 py-1.5 hover:bg-amber-50"
                >
                  <Link2 size={13} /> Copy Practice Link
                </button>
              </div>
            )}

            <AuctionRulesNote auction={auction} />

            {auction.status !== "completed" && <FairnessBanner />}

            {auction.is_complete && (
              <div className="bg-green-50 border border-green-200 text-green-900 rounded-2xl px-4 py-3">
                <p className="flex items-center gap-2 font-bold"><CheckCircle2 size={18} /> Everyone has been sold.</p>
                <button onClick={handleClose} className="btn-primary w-full mt-2 text-base">Finish auction</button>
              </div>
            )}

            {auction.status === "pending" && (
              <div className="card text-center py-6">
                <p className="text-brand-muted mb-1">Auction created — not started yet.</p>
                <p className="text-sm mb-4">
                  {auction.captain_a_joined && auction.captain_b_joined ? (
                    <span className="text-pitch-700 font-bold">Both captains have joined — ready to start.</span>
                  ) : auction.is_test ? (
                    <span className="text-amber-700">
                      Practice auctions don't show up in the navbar — use "Copy Practice Link" above and send it to both captains directly.
                    </span>
                  ) : (
                    <span className="text-brand-muted">Waiting for both captains — tell them to open the app and tap the red LIVE button.</span>
                  )}
                </p>
                <div className="flex items-center justify-center gap-5 mb-4 text-sm">
                  {[auction.captain_a, auction.captain_b].map((c, i) => {
                    const joined = i === 0 ? auction.captain_a_joined : auction.captain_b_joined;
                    return (
                      <span key={c.captain_id} className={`flex items-center gap-1.5 ${joined ? "text-green-700 font-medium" : "text-brand-muted"}`}>
                        {joined ? <CheckCircle2 size={15} /> : <span className="w-2.5 h-2.5 rounded-full border-2 border-gray-300" />}
                        {c.name}
                      </span>
                    );
                  })}
                </div>
                <div className="flex items-center justify-center gap-3">
                  <button onClick={handleStart} disabled={starting} className="btn-primary flex items-center gap-2 text-sm py-2 px-4">
                    <PlayCircle size={16} /> {starting ? "Starting…" : `Start Auction (${auction.session_minutes || 25} min clock)`}
                  </button>
                  <button onClick={handleCancelPending} className="flex items-center gap-1 text-xs text-red-600 hover:text-red-800 active:text-red-800 min-h-[44px] px-2 -my-2 transition-colors duration-150">
                    <StopCircle size={13} /> Cancel
                  </button>
                </div>
                <p className="text-xs text-brand-muted mt-3">
                  You don't have to wait — Start works either way, and releases the first player automatically.
                </p>
              </div>
            )}

            <SoldMoment event={auction.last_event} clockOffset={clockOffset} canShare matchLabel={auction.match_label} />
            {auction.status === "active" && (
              <div className="card">
                <div className="flex items-center justify-between mb-3 flex-wrap gap-2">
                  <h2 className="font-black text-brand-ink text-lg">Running the auction</h2>
                  <div className="flex items-center gap-3 flex-wrap">
                    <LiveStatus connection={connection} watching={auction.presence?.watching} dark={false} />
                    <SoundToggle dark={false} />
                    <Link to={`/auction/${auctionId}/tv`} target="_blank" rel="noopener noreferrer"
                      className="flex items-center gap-1 text-xs py-1.5 px-3 min-h-[44px] rounded-xl border border-brand-navy text-brand-navy bg-white font-bold">
                      <Tv size={15} /> TV screen
                    </Link>
                    {auction.auto_release_category && (
                      auction.is_paused ? (
                        <button
                          onClick={handleResume}
                          disabled={resuming}
                          className="flex items-center gap-1 text-xs py-1.5 px-3 min-h-[44px] rounded-xl border border-pitch-300 text-pitch-700 bg-white hover:bg-pitch-50 active:scale-[0.97] disabled:opacity-50 disabled:active:scale-100 transition-all duration-150"
                        >
                          <PlayCircle size={15} /> {resuming ? "Resuming…" : "Resume"}
                        </button>
                      ) : (
                        <button
                          onClick={handlePause}
                          disabled={pausing}
                          className="flex items-center gap-1 text-xs py-1.5 px-3 min-h-[44px] rounded-xl border border-gray-300 text-gray-700 bg-white hover:bg-gray-50 active:scale-[0.97] disabled:opacity-50 disabled:active:scale-100 transition-all duration-150"
                        >
                          <Pause size={15} /> {pausing ? "Pausing…" : "Pause"}
                        </button>
                      )
                    )}
                    {!auction.is_complete && (
                      <button onClick={handleClose} className="flex items-center gap-1 text-xs text-red-600 hover:text-red-800 active:text-red-800 min-h-[44px] px-2 -my-2 transition-colors duration-150">
                        <StopCircle size={13} /> Stop now (emergency)
                      </button>
                    )}
                  </div>
                </div>

                {auction.auto_release_category && (
                  <p className="text-xs text-brand-muted mb-3">
                    {auction.is_paused ? (
                      <>⏸ Paused on <strong>{GROUP_LABELS[auction.auto_release_category]}</strong> — no new player comes up until you press Resume.</>
                    ) : (
                      <>Now on <strong>{GROUP_LABELS[auction.auto_release_category]}</strong>. Players come up by themselves — you don't need to press anything.</>
                    )}
                  </p>
                )}

                {auction.current_player && (
                  <div className="rounded-2xl bg-brand-navy text-white px-4 py-3 mb-3">
                    <p className="text-xs font-bold text-white/60 uppercase tracking-wide">Up now</p>
                    <p className="text-2xl font-black">{auction.current_player.name}</p>
                    <p className="text-sm text-white/70">
                      {auction.current_player.deprioritized ? "Offered again — both captains passed on this player earlier. " : ""}
                      Bid {auction.current_player.current_high_bid}{auction.current_player.current_high_bidder ? ` · ${auction.current_player.current_high_bidder}` : " · nobody yet"}
                    </p>
                    {auction.countdown && (
                      <div className="mt-3">
                        <BidClock countdown={auction.countdown} clockOffset={clockOffset}
                          waitingOn={[auction.captain_a, auction.captain_b].find((c) => c?.captain_id === auction.countdown.waiting_on)?.name} />
                      </div>
                    )}
                    {auction.current_player.current_high_bidder && (
                      <button type="button" onClick={handleVoidLastBid} disabled={voiding}
                        className="mt-3 min-h-[44px] px-3 rounded-xl bg-white/10 hover:bg-white/20 text-sm font-bold flex items-center gap-1.5 disabled:opacity-50">
                        <Undo2 size={15} /> {voiding ? "Cancelling…" : `Cancel last bid (${auction.current_player.current_high_bidder} ${auction.current_player.current_high_bid})`}
                      </button>
                    )}
                  </div>
                )}

                {auction.current_player && (
                  <div className="border border-gray-200 rounded-lg p-3 mb-3 space-y-2">
                    <p className="font-black text-brand-ink">Bid for a captain</p>
                    <p className="text-xs text-brand-muted">
                      For a captain bidding out loud or on a call. Same rules as their own tap.
                    </p>
                    <p className="text-xs text-brand-muted">
                      Current bid: <strong>{auction.current_player.current_high_bid}</strong>
                      {auction.current_player.current_high_bidder
                        ? <> — {auction.current_player.current_high_bidder}</>
                        : <> (no bids yet — base price)</>}
                    </p>
                    {[auction.captain_a, auction.captain_b].map((c) => {
                      // Quick-tap increments over the current high bid -- the main point of
                      // these is skipping mental math + typing during a fast back-and-forth.
                      // A captain who already holds the high bid can't rebid over themselves
                      // (same rule the backend enforces), so their own quick buttons are inert.
                      const isCurrentLeader = c.name === auction.current_player.current_high_bidder;
                      const base = auction.current_player.current_high_bid;
                      const quickAmounts = [0.5, 1, 2].map((extra) => Math.round((base + extra) * 2) / 2);
                      return (
                        <div key={c.captain_id} className="space-y-1.5 border-t border-gray-100 pt-2 first-of-type:border-0">
                          <p className="text-sm font-bold text-gray-800 break-words">
                            {c.name}
                            {isCurrentLeader && <span className="ml-1.5 text-xs font-bold text-pitch-700">· leading</span>}
                          </p>
                          <div className="flex items-center gap-2">
                            <input
                              type="number"
                              step="0.5"
                              min={auction.starting_price}
                              placeholder={`min ${auction.starting_price}`}
                              value={proxyAmounts[c.captain_id] || ""}
                              onChange={(e) => setProxyAmounts((prev) => ({ ...prev, [c.captain_id]: e.target.value }))}
                              className="input-field flex-1 min-w-0 py-1.5 text-sm"
                            />
                            <button
                              type="button"
                              onClick={() => handleProxyBid(c.captain_id)}
                              disabled={proxying === `${c.captain_id}:bid`}
                              className="text-sm font-bold py-1.5 px-3 min-h-[44px] rounded-xl border border-pitch-300 text-pitch-700 bg-white hover:bg-pitch-50 active:scale-[0.97] disabled:opacity-50 transition-all duration-150 whitespace-nowrap"
                            >
                              {proxying === `${c.captain_id}:bid` ? "…" : "Bid"}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleProxyDrop(c.captain_id)}
                              disabled={proxying === `${c.captain_id}:drop`}
                              className="text-sm font-bold py-1.5 px-3 min-h-[44px] rounded-xl border border-red-200 text-red-700 bg-white hover:bg-red-50 active:scale-[0.97] disabled:opacity-50 transition-all duration-150 whitespace-nowrap"
                            >
                              {proxying === `${c.captain_id}:drop` ? "…" : "Pass"}
                            </button>
                          </div>
                          <div className="grid grid-cols-3 gap-1.5">
                            {quickAmounts.map((amt, i) => (
                              <button
                                key={amt}
                                type="button"
                                onClick={() => handleProxyBid(c.captain_id, amt)}
                                disabled={isCurrentLeader || proxying === `${c.captain_id}:bid`}
                                title={`Bid ${amt}`}
                                className="text-sm font-bold py-1 px-2 min-h-[44px] rounded-xl border border-gray-200 text-gray-700 bg-gray-50 hover:bg-pitch-50 hover:border-pitch-300 hover:text-pitch-700 active:scale-[0.97] disabled:opacity-40 disabled:hover:bg-gray-50 disabled:hover:border-gray-200 disabled:hover:text-brand-muted transition-all duration-150 whitespace-nowrap"
                              >
                                +{[0.5, 1, 2][i]} → {amt}
                              </button>
                            ))}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
                <details className="rounded-xl border border-gray-200 px-3 py-2 mt-1">
                  <summary className="text-sm font-semibold text-brand-muted cursor-pointer min-h-[36px] flex items-center">Release a player by hand (not needed normally)</summary>
                  <div className="pt-2">
                {Object.entries(GROUP_LABELS).map(([group, label]) => {
                  const count = (auction.available_players || []).filter((p) => p.category === group).length;
                  if (count === 0) return null;
                  return (
                    <div key={group} className="mb-3 flex items-center justify-between gap-3">
                      <p className="text-xs font-semibold text-brand-muted uppercase tracking-wide">{label} <span className="text-brand-muted normal-case font-normal">({count} left)</span></p>
                      <button
                        onClick={() => handleRelease(group)}
                        disabled={releasing === group || !!auction.current_player}
                        className="text-sm py-1.5 px-3 min-h-[44px] rounded-xl border border-pitch-300 text-pitch-700 bg-white hover:bg-pitch-50 active:scale-[0.97] disabled:opacity-50 disabled:active:scale-100 transition-all duration-150 whitespace-nowrap"
                      >
                        {releasing === group ? "Releasing…" : "Release Next"}
                      </button>
                    </div>
                  );
                })}
                  </div>
                </details>
                {(auction.available_players || []).length === 0 && (
                  <p className="text-sm text-brand-muted mt-2">All players have been sold or given out.</p>
                )}
              </div>
            )}

            {auction.current_player && <PlayerInsightsCard player={auction.current_player} />}

            {auction.status !== "completed" && Array.isArray(auction.upcoming) && auction.upcoming.length > 0 && (
              <>
                <NextUpStrip upcoming={auction.upcoming} />
                <details className="rounded-2xl bg-white shadow-soft px-3 py-2">
                  <summary className="text-sm font-bold text-pitch-700 cursor-pointer min-h-[40px] flex items-center">
                    See the full order ({auction.upcoming.length}) — same list the captains see
                  </summary>
                  <div className="pt-2">
                    <UpcomingPlayers upcoming={auction.upcoming} quotas={auction.group_quotas} pending={auction.status === "pending"} />
                  </div>
                </details>
              </>
            )}

            {auction.status === "completed" && (
              <div className="card text-center py-6 text-green-700 font-medium space-y-3">
                <p className="text-lg font-black">Auction finished ✓</p>
                <button
                  onClick={handleCopyTeams}
                  className="btn-secondary inline-flex items-center gap-2 text-sm py-2 px-4"
                >
                  <Copy size={15} /> Copy Teams for WhatsApp
                </button>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {[["Team A", auction.captain_a], ["Team B", auction.captain_b]].map(([label, c]) => {
                // Confidential once completed — backend strips prices/points from
                // the response entirely (see auction.py get_auction), so
                // points_remaining comes back null and only names are left to show.
                const pricesHidden = c.points_remaining == null;
                return (
                  <div key={c.captain_id} className="card">
                    <div className="flex items-center justify-between mb-2">
                      <div>
                        <p className="text-xs font-semibold text-brand-muted uppercase tracking-wide">{label}</p>
                        <h3 className="font-bold text-brand-ink">{c.name}</h3>
                      </div>
                      {!pricesHidden && (
                        <span className={`text-sm font-semibold ${c.is_drained ? "text-red-600" : "text-pitch-700"}`}>
                          {c.points_remaining} pts left{c.is_drained && " (drained)"}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-brand-muted mb-2">{c.roster_count} players picked</p>
                    {c.roster?.length > 0 && (
                      <div className="border-t pt-2 space-y-1">
                        {c.roster.map((p) => (
                          <div key={p.user_id} className="flex items-center justify-between text-xs">
                            <span className="text-gray-800">{p.name}</span>
                            <span className="text-brand-muted">
                              {GROUP_LABELS[p.category] || p.category}
                              {!pricesHidden && (
                                <> — {p.assigned_via === "leftover_free" || p.assigned_via === "free_pick"
                                  ? "free"
                                  // p.price is the full sold price (base + extra) — only the extra
                                  // actually comes out of the 17-pt budget, so showing just "X pts"
                                  // here reads as a budget overspend when it isn't one.
                                  : `${p.price} (${(p.price - auction.starting_price).toFixed(1)} pts used)`}</>
                              )}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            <AuctionChat chatFeed={auction.chat_feed} currentUserId={user?.id} onSend={sendChatMessage} sending={sendingChat} />

            {auction.status !== "pending" && <ReleaseOrderLog auctionId={auctionId} />}
          </>
        )}
      </div>
    </div>
  );
}
