import SlotCard from "./SlotCard";
import { CheckCircle, RefreshCw, XCircle, AlertTriangle, CalendarX2 } from "lucide-react";

// Home's list of match cards + the "not playing this weekend" shortcut.
export default function VotingSlots({ voting }) {
  const {
    rows, loading, error, submitting, revoking, votedCount,
    fetchVotes, handleVote, handleRevoke, handleNotAvailableWeek,
  } = voting;

  if (loading) {
    return (
      <div className="flex items-center justify-center h-48">
        <div className="text-center">
          <p className="text-brand-muted font-semibold">Loading matches…</p>
        </div>
      </div>
    );
  }

  if (error && rows.length === 0) {
    return (
      <div className="bg-white rounded-2xl shadow-soft text-center py-10 px-4">
        <AlertTriangle className="mx-auto text-amber-500 mb-3" size={36} />
        <p className="text-brand-ink font-semibold">Couldn't load your matches</p>
        <p className="text-brand-muted text-sm mt-1 mb-4">Check your connection and try again</p>
        <button onClick={fetchVotes} className="btn-secondary inline-flex items-center gap-1.5">
          <RefreshCw size={14} /> Retry
        </button>
      </div>
    );
  }

  const openCount = rows.filter(({ window }) => window?.is_open).length;
  const allVoted = votedCount === rows.length && rows.length > 0;

  return (
    <>
      <div className="flex items-center justify-between mb-3 gap-2">
        <h2 className="text-xs font-extrabold uppercase tracking-wider text-brand-muted">Your matches</h2>
        <div className="flex items-center gap-1">
          {error && (
            <span className="flex items-center gap-1 text-xs text-amber-700" title="Showing last known data — refresh failed">
              <AlertTriangle size={13} /> Refresh failed
            </span>
          )}
          <button onClick={fetchVotes} className="icon-btn text-brand-muted hover:text-brand-navy" aria-label="Refresh matches">
            <RefreshCw size={16} />
          </button>
        </div>
      </div>

      {allVoted && (
        <div className="flex items-center gap-2 bg-pitch-50 text-pitch-800 rounded-xl px-4 py-2.5 mb-3 text-sm font-semibold">
          <CheckCircle size={17} />
          <span>You're all set — you've answered every match</span>
        </div>
      )}

      {rows.length === 0 ? (
        <div className="bg-white rounded-2xl shadow-soft text-center py-10 px-4">
          <CalendarX2 className="mx-auto text-brand-muted mb-3" size={36} />
          <p className="text-brand-ink font-bold">No match open yet</p>
          <p className="text-brand-muted text-sm mt-1">You'll see it here as soon as a match is set up</p>
        </div>
      ) : (
        <div className={`grid grid-cols-1 gap-3 ${rows.length > 1 ? "md:grid-cols-2" : ""}`}>
          {rows.map(({ slot, availability, window, available_players }) => (
            <SlotCard
              key={slot.id}
              slot={slot}
              currentVote={availability}
              onVote={handleVote}
              disabled={!window?.is_open}
              loading={submitting === slot.id}
              windowInfo={window}
              onRevoke={handleRevoke}
              revoking={revoking === slot.id}
              availablePlayers={available_players}
            />
          ))}
        </div>
      )}

      {/* With only one open match, its own "Can't play" button is the same
          thing — a second, page-level "can't" button just adds doubt. */}
      {openCount > 1 && (
        <div className="text-center mt-4">
          <button
            onClick={handleNotAvailableWeek}
            disabled={submitting === "all"}
            className="inline-flex items-center gap-1.5 text-sm font-semibold text-red-700 px-4 min-h-[44px] rounded-xl hover:bg-red-50 disabled:opacity-40"
            title="Marks every open match as 'can't play'"
          >
            <XCircle size={15} />
            {submitting === "all" ? "Submitting…" : `Can't play any of these ${openCount}`}
          </button>
        </div>
      )}
    </>
  );
}
