import { groupLabel } from "../../utils/groupLabel";
import { useState, useEffect, useMemo } from "react";
import { Link, useLocation } from "react-router-dom";
import api from "../../utils/api";
import toast from "react-hot-toast";
import Navbar from "../../components/Navbar";
import ManageHeader from "../../components/ManageHeader";
import WeatherForecast from "../../components/WeatherForecast";
import ConfirmedPlayersPanel from "../../components/ConfirmedPlayersPanel";
import { useMatchCaptains } from "../../hooks/useMatchCaptains";
import { LoadingState } from "../../components/LoadingState";
import ConfirmDialog from "../../components/ConfirmDialog";
import { useConfirm } from "../../hooks/useConfirm";
import { formatDateDisplay } from "../../utils/formatDate";
import { matchTeams, matchWhen } from "../../utils/matchLabel";
import MatchStartCountdown from "../../components/MatchStartCountdown";
import { STATUS_STYLES } from "../../utils/windowStatus";
import { Calendar, Clock, Save, XCircle, CalendarPlus, Trash2, Pencil, RotateCcw, Ban } from "lucide-react";

const EMPTY_NEW_SLOT = { match_date: "", day: "", time_of_day: "Morning", start_time: "", end_time: "", description: "" };

// Confirmed-players turnout needs to update as votes come in without a manual
// refresh — 5s is frequent enough for admin to watch it live while deciding
// whether to start an auction, without hammering the server the way the
// 2.5s in-auction bidding poll needs to (that's live bidding; this is just
// pre-auction monitoring).
const POLL_INTERVAL_MS = 5000;

export default function VotingWindow() {
  const [windows, setWindows] = useState([]);
  const [voteMatrix, setVoteMatrix] = useState([]);
  const matchCaptains = useMatchCaptains();
  const [forms, setForms] = useState({}); // slot_id -> { opens_at, closes_at }
  const [loading, setLoading] = useState(true);
  const [savingSlot, setSavingSlot] = useState(null);
  const [newSlot, setNewSlot] = useState(EMPTY_NEW_SLOT);
  // The extra-match form is rarely needed, so it stays folded behind a
  // button — opened straight away when arriving from All tools › Extra match.
  const location = useLocation();
  const [showExtra, setShowExtra] = useState(location.hash === "#extra");
  useEffect(() => {
    if (location.hash === "#extra") {
      setShowExtra(true);
      setTimeout(() => document.getElementById("extra")?.scrollIntoView({ behavior: "smooth", block: "start" }), 300);
    }
  }, [location.hash]);
  const [addingSlot, setAddingSlot] = useState(false);
  const [editingDateSlot, setEditingDateSlot] = useState(null); // slot_id currently showing the date-override input
  const [dateEdits, setDateEdits] = useState({}); // slot_id -> pending date value
  const [savingDateSlot, setSavingDateSlot] = useState(null);
  const [cancelingSlot, setCancelingSlot] = useState(null); // slot_id currently showing the cancel-reason input
  const [cancelReasons, setCancelReasons] = useState({}); // slot_id -> pending reason
  const [savingCancelSlot, setSavingCancelSlot] = useState(null);
  const { confirmProps, requestConfirm } = useConfirm();

  // This page is where admin manages what's still actionable -- a match with
  // no window yet (needs one set), or one currently open/about to open. Once
  // voting has closed, the match is cancelled, or its auction is done, there's
  // nothing left to do here -- surfacing it just makes the actionable ones
  // harder to find in the list. Deliberately filtered here (client-side, this
  // page only) rather than on the shared GET /admin/window response itself --
  // the Auction page's "Compare Available Slots"/slot picker reads that same
  // endpoint and specifically needs closed-but-unauctioned windows to still
  // show up there, since that's exactly the state it exists to resolve.
  const VISIBLE_STATUSES = new Set(["open", "scheduled"]);
  const isVisible = (win) => !win || VISIBLE_STATUSES.has(win.status);

  const fetchWindows = async () => {
    try {
      const res = await api.get("/admin/window");
      const list = (res.data.windows || []).filter(({ window: win }) => isVisible(win));
      setWindows(list);
      setForms((prev) => {
        const next = { ...prev };
        list.forEach(({ slot, suggested }) => {
          if (!next[slot.id] && suggested) {
            next[slot.id] = { opens_at: suggested.opens_at_iso, closes_at: suggested.closes_at_iso };
          }
        });
        return next;
      });
    } catch {
      toast.error("Failed to load voting windows");
    } finally {
      setLoading(false);
    }
  };

  // vote_matrix already has every voter's role/category alongside their vote
  // per slot — the same data admin/Auction.jsx already uses to preview
  // quotas, computed client-side rather than adding a parallel backend route.
  const fetchVoteMatrix = async () => {
    try {
      const res = await api.get("/admin/dashboard");
      setVoteMatrix(res.data.vote_matrix || []);
    } catch {
      // Silent — the confirmed-players panel just won't show counts this tick;
      // window controls above it don't depend on this and shouldn't error out.
    }
  };

  useEffect(() => { fetchWindows(); fetchVoteMatrix(); }, []);

  useEffect(() => {
    const interval = setInterval(() => { fetchWindows(); fetchVoteMatrix(); }, POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, []);

  // Ad-hoc slots sharing a match_date are candidate options for the same match
  // day (e.g. two alternate Saturday slots) — grouped side by side so admin can
  // compare turnout at a glance. Everything else (the 4 fixed recurring slots,
  // or an ad-hoc slot with a date no one else shares) keeps its own row, same
  // as before.
  const dayGroups = useMemo(() => {
    const groups = new Map();
    windows.forEach((w) => {
      const key = w.slot.is_adhoc && w.slot.match_date ? w.slot.match_date : w.slot.id;
      if (!groups.has(key)) groups.set(key, { key, label: w.slot.is_adhoc ? w.slot.match_date : null, items: [] });
      groups.get(key).items.push(w);
    });
    return Array.from(groups.values());
  }, [windows]);

  const handleSave = async (slotId, e) => {
    e.preventDefault();
    const form = forms[slotId];
    if (!form?.opens_at || !form?.closes_at) return;
    setSavingSlot(slotId);
    try {
      await api.post("/admin/window", { slot_id: slotId, ...form });
      toast.success("Voting window updated! ✅");
      await fetchWindows();
    } catch (err) {
      toast.error(err.response?.data?.error || "Failed to save window");
    } finally {
      setSavingSlot(null);
    }
  };

  const handleCloseEarly = (slotId) => {
    requestConfirm("Close this match's voting window early? Voters won't be able to vote on it anymore.", async () => {
      try {
        await api.post("/admin/window/close", { slot_id: slotId });
        toast.success("Window closed early");
        fetchWindows();
      } catch {
        toast.error("Failed to close window");
      }
    });
  };

  const handleCancelMatch = async (slotId) => {
    const reason = (cancelReasons[slotId] || "").trim();
    if (!reason) {
      toast.error("A cancellation reason is required");
      return;
    }
    setSavingCancelSlot(slotId);
    try {
      await api.post("/admin/window/cancel", { slot_id: slotId, reason });
      toast.success("Match cancelled");
      setCancelingSlot(null);
      fetchWindows();
    } catch (err) {
      toast.error(err.response?.data?.error || "Failed to cancel match");
    } finally {
      setSavingCancelSlot(null);
    }
  };

  const handleAddSlot = async (e) => {
    e.preventDefault();
    if (!newSlot.match_date || !newSlot.day) return;
    setAddingSlot(true);
    try {
      await api.post("/admin/slots", newSlot);
      toast.success("Ad-hoc match added — set its voting window below ✅");
      setNewSlot(EMPTY_NEW_SLOT);
      await fetchWindows();
    } catch (err) {
      toast.error(err.response?.data?.error || "Failed to add match");
    } finally {
      setAddingSlot(false);
    }
  };

  const handleRemoveSlot = (slotId) => {
    requestConfirm("Remove this ad-hoc match? Its voting history stays on record, but it will disappear from the voting list.", async () => {
      try {
        await api.delete(`/admin/slots/${slotId}`);
        toast.success("Match removed");
        fetchWindows();
      } catch (err) {
        toast.error(err.response?.data?.error || "Failed to remove match");
      }
    });
  };

  const handleSaveDateOverride = async (slotId) => {
    const match_date = dateEdits[slotId];
    if (!match_date) return;
    setSavingDateSlot(slotId);
    try {
      await api.post(`/admin/slots/${slotId}/date`, { match_date });
      toast.success("Match date updated ✅");
      setEditingDateSlot(null);
      await fetchWindows();
    } catch (err) {
      toast.error(err.response?.data?.error || "Failed to update date");
    } finally {
      setSavingDateSlot(null);
    }
  };

  const handleResetDateOverride = async (slotId) => {
    setSavingDateSlot(slotId);
    try {
      await api.post(`/admin/slots/${slotId}/date`, { match_date: null });
      toast.success("Date override cleared");
      await fetchWindows();
    } catch (err) {
      toast.error(err.response?.data?.error || "Failed to clear date override");
    } finally {
      setSavingDateSlot(null);
    }
  };

  return (
    <div className="min-h-screen bg-brand-ground isolate">
      <Navbar />
      <ManageHeader hub="matches" sub="windows" subtitle="Each match has its own voting time — open it, close it early or cancel the match here" />
      <div className="max-w-3xl mx-auto px-4 py-4">

        {!showExtra ? (
          <button type="button" onClick={() => setShowExtra(true)}
            className="w-full mb-5 flex items-center justify-center gap-2 min-h-[52px] rounded-2xl border-2 border-dashed border-gray-300 bg-white text-brand-navy font-bold">
            <CalendarPlus size={18} /> Add an extra match (any date)
          </button>
        ) : (
        <div id="extra" className="card mb-6 scroll-mt-20">
          <div className="flex items-center gap-2 mb-3">
            <CalendarPlus size={18} className="text-pitch-600" />
            <h2 className="font-bold text-brand-ink flex-1">Add an extra match</h2>
            <button type="button" onClick={() => setShowExtra(false)} className="text-sm font-semibold text-brand-muted min-h-[44px] px-2">Close</button>
          </div>
          <p className="text-xs text-brand-muted mb-3">
            For a rain day or a public holiday — any date, not just the usual weekend matches.
          </p>
          <form onSubmit={handleAddSlot} className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Match Date</label>
              <input
                type="date"
                className="input-field"
                value={newSlot.match_date}
                onChange={(e) => setNewSlot({ ...newSlot, match_date: e.target.value })}
                required
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Time of Day</label>
              <select
                className="input-field"
                value={newSlot.time_of_day}
                onChange={(e) => setNewSlot({ ...newSlot, time_of_day: e.target.value })}
              >
                <option value="Morning">Morning</option>
                <option value="Evening">Evening</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Day Label</label>
              <input
                type="text"
                className="input-field"
                placeholder="e.g. Independence Day"
                value={newSlot.day}
                onChange={(e) => setNewSlot({ ...newSlot, day: e.target.value })}
                required
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Start Time (optional)</label>
              <input
                type="time"
                className="input-field"
                value={newSlot.start_time}
                onChange={(e) => setNewSlot({ ...newSlot, start_time: e.target.value })}
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">End Time (optional)</label>
              <input
                type="time"
                className="input-field"
                value={newSlot.end_time}
                onChange={(e) => setNewSlot({ ...newSlot, end_time: e.target.value })}
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Description (optional)</label>
              <input
                type="text"
                className="input-field"
                placeholder="e.g. Independence Day Match — only shown if no start time is set"
                value={newSlot.description}
                onChange={(e) => setNewSlot({ ...newSlot, description: e.target.value })}
              />
            </div>
            <div className="sm:col-span-2">
              <button type="submit" disabled={addingSlot} className="btn-primary flex items-center gap-2 text-sm py-2 px-4">
                <CalendarPlus size={14} /> {addingSlot ? "Adding…" : "Add Match"}
              </button>
            </div>
          </form>
        </div>
        )}

        {loading ? (
          <LoadingState />
        ) : (
          <div className="space-y-5">
            {dayGroups.map((group) => (
              <div key={group.key}>
                {group.items.length > 1 && (
                  <p className="text-xs font-semibold text-brand-muted uppercase tracking-wide mb-2">
                    {formatDateDisplay(group.label)} — {group.items.length} candidate slots, compare turnout below
                  </p>
                )}
                <div className={group.items.length > 1 ? "grid grid-cols-1 sm:grid-cols-2 gap-5" : ""}>
                  {group.items.map(({ slot, window: win, suggested }) => {
                    const form = forms[slot.id] || {};
                    return (
                      <div key={slot.id} className="card">
                        <div className="flex items-center justify-between mb-3 flex-wrap gap-2">
                          <div>
                            {matchTeams(slot) ? (
                              <>
                                <p className="text-xs font-semibold text-brand-muted uppercase tracking-wide">
                                  {slot.group ? `${groupLabel(slot.group)} · ` : ""}{matchWhen(slot)}
                                </p>
                                <h2 className="font-bold text-brand-ink">{matchTeams(slot)}</h2>
                              </>
                            ) : (
                              <>
                                <p className="text-xs font-semibold text-brand-muted uppercase tracking-wide">{slot.day}</p>
                                <h2 className="font-bold text-brand-ink">{slot.match_time || slot.time_of_day} — {slot.time_of_day} Match</h2>
                              </>
                            )}
                            {!slot.is_adhoc && (
                              <div className="mt-1">
                                {editingDateSlot === slot.id ? (
                                  <div className="flex items-center gap-2">
                                    <input
                                      type="date"
                                      className="input-field text-sm py-1"
                                      value={dateEdits[slot.id] ?? slot.resolved_match_date ?? ""}
                                      onChange={(e) => setDateEdits({ ...dateEdits, [slot.id]: e.target.value })}
                                    />
                                    <button
                                      type="button"
                                      onClick={() => handleSaveDateOverride(slot.id)}
                                      disabled={savingDateSlot === slot.id}
                                      className="text-xs font-medium text-pitch-600 hover:text-pitch-700 min-h-[44px] px-2 -my-2 transition-colors duration-150"
                                    >
                                      {savingDateSlot === slot.id ? "Saving…" : "Save"}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setEditingDateSlot(null)}
                                      className="text-xs text-brand-muted hover:text-gray-700 min-h-[44px] px-2 -my-2 transition-colors duration-150"
                                    >
                                      Cancel
                                    </button>
                                  </div>
                                ) : (
                                  <div className="flex items-center gap-2 text-sm text-brand-muted">
                                    <span>{formatDateDisplay(slot.resolved_match_date)}</span>
                                    {slot.date_override && (
                                      <span className="text-xs font-medium text-amber-700 bg-amber-100 rounded-full px-2 py-0.5">overridden</span>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => setEditingDateSlot(slot.id)}
                                      title="Change date for this week"
                                      className="text-brand-muted hover:text-pitch-600 active:text-pitch-700 min-h-[44px] min-w-[44px] flex items-center justify-center -my-2 transition-colors duration-150"
                                    >
                                      <Pencil size={12} />
                                    </button>
                                    {slot.date_override && (
                                      <button
                                        type="button"
                                        onClick={() => handleResetDateOverride(slot.id)}
                                        disabled={savingDateSlot === slot.id}
                                        title="Reset to natural weekend date"
                                        className="text-brand-muted hover:text-red-600 active:text-red-700 min-h-[44px] min-w-[44px] flex items-center justify-center -my-2 transition-colors duration-150"
                                      >
                                        <RotateCcw size={12} />
                                      </button>
                                    )}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                          <div className="flex flex-col items-end gap-1.5">
                            {win?.status && win.status === "auction_completed" && win.auction_id ? (
                              <Link
                                to={`/auction/${win.auction_id}`}
                                className={`text-xs font-semibold rounded-full px-3 py-1 flex items-center gap-1 hover:opacity-80 ${STATUS_STYLES[win.status]?.className}`}
                                title="View the completed auction's teams"
                              >
                                <Clock size={12} />
                                {STATUS_STYLES[win.status]?.label} — {win.opens_at} to {win.closes_at}
                              </Link>
                            ) : win?.status && (
                              <span className={`text-xs font-semibold rounded-full px-3 py-1 flex items-center gap-1 ${STATUS_STYLES[win.status]?.className || "bg-gray-100 text-brand-muted"}`}>
                                <Clock size={12} />
                                {STATUS_STYLES[win.status]?.label || win.status} — {win.opens_at} to {win.closes_at}
                              </span>
                            )}
                            <MatchStartCountdown startsAtIso={slot.match_starts_at_iso} />
                          </div>
                        </div>

                        {win?.is_cancelled && (
                          <div className="mb-3 flex items-center gap-2 text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
                            <Ban size={14} />
                            <span>Cancelled — {win.cancel_reason}</span>
                          </div>
                        )}

                        {suggested && (
                          <p className="text-xs text-brand-muted mb-3">
                            Suggested: <strong>{suggested.opens_at}</strong> → <strong>{suggested.closes_at}</strong>
                          </p>
                        )}

                        <WeatherForecast weather={slot.weather} />

                        {win && (
                          <div className="mb-4">
                            <ConfirmedPlayersPanel voteMatrix={voteMatrix} slotId={slot.id} matchCaptains={matchCaptains[slot.id]} onVoteSet={fetchVoteMatrix} />
                          </div>
                        )}

                        <form onSubmit={(e) => handleSave(slot.id, e)} className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                          <div>
                            <label className="block text-xs font-medium text-gray-700 mb-1">Opens At (IST)</label>
                            <input
                              type="datetime-local"
                              className="input-field"
                              value={form.opens_at || ""}
                              onChange={(e) => setForms({ ...forms, [slot.id]: { ...form, opens_at: e.target.value } })}
                              required
                            />
                          </div>
                          <div>
                            <label className="block text-xs font-medium text-gray-700 mb-1">Closes At (IST)</label>
                            <input
                              type="datetime-local"
                              className="input-field"
                              value={form.closes_at || ""}
                              onChange={(e) => setForms({ ...forms, [slot.id]: { ...form, closes_at: e.target.value } })}
                              required
                            />
                          </div>
                          <div className="sm:col-span-2 flex flex-wrap gap-3">
                            <button type="submit" disabled={savingSlot === slot.id} className="btn-primary flex items-center gap-2 text-sm py-2 px-4">
                              <Save size={14} /> {savingSlot === slot.id ? "Saving…" : "Save Window"}
                            </button>
                            {win?.is_open && (
                              <button
                                type="button"
                                onClick={() => handleCloseEarly(slot.id)}
                                className="flex items-center gap-2 text-sm py-2.5 px-4 min-h-[44px] rounded-xl border-2 border-red-200 text-red-700 bg-white hover:bg-red-50 active:scale-[0.97] font-medium transition-all duration-150"
                              >
                                <XCircle size={14} /> Close Early
                              </button>
                            )}
                            {win && !win.is_cancelled && (
                              <button
                                type="button"
                                onClick={() => setCancelingSlot(cancelingSlot === slot.id ? null : slot.id)}
                                className="flex items-center gap-2 text-sm py-2.5 px-4 min-h-[44px] rounded-xl border-2 border-red-200 text-red-700 bg-white hover:bg-red-50 active:scale-[0.97] font-medium transition-all duration-150"
                              >
                                <Ban size={14} /> Cancel Match
                              </button>
                            )}
                            {slot.is_adhoc && (
                              <button
                                type="button"
                                onClick={() => handleRemoveSlot(slot.id)}
                                className="flex items-center gap-2 text-sm py-2.5 px-4 min-h-[44px] rounded-xl border-2 border-red-200 text-red-700 bg-white hover:bg-red-50 active:scale-[0.97] font-medium transition-all duration-150"
                              >
                                <Trash2 size={14} /> Remove
                              </button>
                            )}
                          </div>
                        </form>

                        {cancelingSlot === slot.id && (
                          <div className="mt-3 pt-3 border-t border-gray-100 flex items-center gap-2 flex-wrap">
                            <input
                              type="text"
                              className="input-field flex-1 text-sm"
                              placeholder="Reason, e.g. Not enough players"
                              value={cancelReasons[slot.id] || ""}
                              onChange={(e) => setCancelReasons({ ...cancelReasons, [slot.id]: e.target.value })}
                            />
                            <button
                              type="button"
                              onClick={() => handleCancelMatch(slot.id)}
                              disabled={savingCancelSlot === slot.id}
                              className="btn-danger text-sm py-2.5 px-4"
                            >
                              {savingCancelSlot === slot.id ? "Cancelling…" : "Confirm Cancel"}
                            </button>
                            <button
                              type="button"
                              onClick={() => setCancelingSlot(null)}
                              className="btn-ghost text-sm py-2.5 px-4"
                            >
                              Dismiss
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <ConfirmDialog {...confirmProps} />
    </div>
  );
}
