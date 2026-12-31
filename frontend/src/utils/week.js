import { CATEGORIES } from "./categories";
// "This week" checklist — the guided steps an admin walks through for one
// match, worked out from /admin/overview plus one thing only this browser
// knows (whether the teams were already copied for WhatsApp). Pure functions so the rules are unit-tested.

export const STEP_KEYS = ["setup", "votes", "attend", "start", "share"];

export const STEP_TITLES = {
  setup: "Set up the match",
  votes: "Players and groups",
  attend: "Mark attendance",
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
  const credited = auction === "completed" || match.attendance_saved || !!match.offline?.teams_saved || (c.available > 0 && match.attendance_credited >= c.available);

  // Auction done offline: pasting the two teams is the auction step and also
  // marks attendance; sharing works from the pasted teams.
  const offline = !!match.offline && !match.auction;
  const offlineSaved = offline && !!match.offline.teams_saved;
  const teamsFinal = auction === "completed" || offlineSaved;

  const steps = {
    setup: { done: true, detail: `${match.label} · ${match.kickoff || ""}`.trim() },
    // Captains, players, groups and closing are one screen (LineupStep).
    // Auction done offline: no player list or groups needed — the pasted teams say who played.
    votes: offline ? { done: true, detail: "Not needed — auction done offline" } : {
      done: closed && (!!auction || (odd.length === 0 && !c.uncategorised)),
      detail: odd.length ? `${c.available ?? 0} playing · ${odd.map(groupName).join(", ")} ${odd.length > 1 ? "are" : "is"} odd`
        : closed ? `${c.available ?? 0} playing · list closed` : `${c.available ?? 0} playing · ${c.yet_to_vote ?? 0} haven't said · not closed yet`,
    },
    attend: {
      done: credited,
      detail: credited ? `${match.attendance_credited} players credited` : `Tick who turned up · ${c.available ?? 0} playing`,
      lock: closed || offline ? null : "Close the list first",
    },
    start: offline ? {
      done: offlineSaved,
      detail: offlineSaved ? `Teams saved · ${match.attendance_credited ?? 0} players attended` : "Paste the two teams",
      to: `/manage/match/${match.slot_id}/offline`,
    } : {
      done: auction === "completed",
      detail: { null: "Share the player list, start", pending: "Waiting for the captains · player list ready", active: "The auction is live", completed: "Auction finished" }[auction],
      lock: !closed ? "Close the list first" : odd.length ? "Make the groups even first" : null,
    },
    share: {
      done: teamsFinal && shared,
      detail: shared ? "Teams copied for WhatsApp" : "Copy both teams to the group",
      lock: teamsFinal ? null : offline ? "Paste the offline teams first" : "Finish the auction first",
    },
  };

  const list = STEP_KEYS.map((key, i) => ({ key, n: i + 1, title: stepTitle(key, match), ...steps[key] }));
  const next = list.find((s) => !s.done && !s.lock);
  return list.map((s) => ({ ...s, state: s.done ? "done" : s === next ? "now" : s.lock ? "locked" : "open" }));
}

// This week only lists matches still being worked on — once a match's
// auction is finished it drops off (its teams can still be copied from the
// auction screen).
export const activeMatches = (matches = []) => matches.filter((m) => m.auction?.status !== "completed");

export const stepTitle = (key, match) => (key === "start" && match?.offline && !match.auction ? "Auction done offline" : STEP_TITLES[key]);

// The match to show first: the soonest one that still has work left.
export function defaultMatch(matches, extras = () => ({})) {
  return matches.find((m) => computeSteps(m, extras(m.slot_id)).some((s) => !s.done)) || matches[0] || null;
}
