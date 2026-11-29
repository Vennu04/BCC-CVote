import { CATEGORIES } from "./categories";
// "This week" checklist — the 7 guided steps an admin walks through for one
// match, worked out from /admin/overview plus one thing only this browser
// knows (whether the teams were already copied for WhatsApp). Pure functions so the rules are unit-tested.

export const STEP_KEYS = ["setup", "votes", "close", "attend", "odd", "start", "share"];

export const STEP_TITLES = {
  setup: "Set up the match",
  votes: "Who's playing",
  close: "Close voting",
  attend: "Mark attendance",
  odd: "Make groups even",
  start: "Start the auction",
  share: "Share the teams",
};

export const groupName = (g) => CATEGORIES[g]?.name || g;

// Per-browser memory, keyed by match.
const sharedKey = (slotId) => `bcc_teams_shared_${slotId}`;
const read = (k, fallback) => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : fallback; } catch { return fallback; } };
const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode: step just won't remember */ } };

export const wasShared = (slotId) => read(sharedKey(slotId), false) === true;
export const markShared = (slotId) => write(sharedKey(slotId), true);

// Voting state helpers from /admin/overview's match.voting.state.
const votingClosed = (m) => m.voting?.state === "closed" || !!m.auction;

export function computeSteps(match, { shared = false } = {}) {
  const c = match.counts || {};
  const auction = match.auction?.status || null;
  const closed = votingClosed(match);
  const odd = match.odd_groups || [];
  const credited = auction === "completed" || match.attendance_saved || (c.available > 0 && match.attendance_credited >= c.available);

  const steps = {
    setup: { done: true, detail: `${match.label} · ${match.kickoff || ""}`.trim() },
    votes: {
      done: closed || c.yet_to_vote === 0,
      detail: `${c.available ?? 0} playing · ${c.not_available ?? 0} not · ${c.yet_to_vote ?? 0} haven't said`,
      lock: match.voting?.state === "scheduled" ? "Voting hasn't opened yet" : null,
    },
    close: {
      done: closed,
      detail: closed ? "Voting closed" : "Do this before the auction evening",
      lock: match.voting?.state === "scheduled" ? "Voting hasn't opened yet" : null,
    },
    attend: {
      done: credited,
      detail: credited ? `${match.attendance_credited} players credited` : `Tick who turned up · ${c.available ?? 0} playing`,
      lock: closed ? null : "Close voting first",
    },
    odd: {
      done: closed && odd.length === 0,
      detail: odd.length ? `${odd.map(groupName).join(", ")} ${odd.length > 1 ? "are" : "is"} odd` : "All groups even",
      lock: match.voting?.state === "scheduled" ? "Voting hasn't opened yet" : null,
    },
    start: {
      done: auction === "completed",
      detail: { null: "Pick captains, share the player list, start", pending: "Waiting for the captains · player list ready", active: "The auction is live", completed: "Auction finished" }[auction],
      lock: !closed ? "Close voting first" : odd.length ? "Make the groups even first" : null,
    },
    share: {
      done: auction === "completed" && shared,
      detail: shared ? "Teams copied for WhatsApp" : "Copy both teams to the group",
      lock: auction === "completed" ? null : "Finish the auction first",
    },
  };

  const list = STEP_KEYS.map((key, i) => ({ key, n: i + 1, title: STEP_TITLES[key], ...steps[key] }));
  const next = list.find((s) => !s.done && !s.lock);
  return list.map((s) => ({ ...s, state: s.done ? "done" : s === next ? "now" : s.lock ? "locked" : "open" }));
}

// This week only lists matches still being worked on — once a match's
// auction is finished it drops off (its teams can still be copied from the
// auction screen).
export const activeMatches = (matches = []) => matches.filter((m) => m.auction?.status !== "completed");

// The match to show first: the soonest one that still has work left.
export function defaultMatch(matches, extras = () => ({})) {
  return matches.find((m) => computeSteps(m, extras(m.slot_id)).some((s) => !s.done)) || matches[0] || null;
}
