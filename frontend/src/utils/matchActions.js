// What a tap on a fixture in Matches › Fixtures offers this viewer.
// Each action: { key, label, to?, note?, disabled? } — `note` explains why
// something is unavailable, so the sheet never shows a dead button silently.

const HORIZON_DAYS = 21; // same window as Manage › This week (routes/overview.py)

function addDays(iso, days) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

export function matchActions(f, { staff = false, canWatch, captainTeamIds = [], today }) {
  const out = [];
  const played = !!f.result || (f.date && f.date < today);
  const live = f.auction_id && ["pending", "active"].includes(f.auction_status);
  const offline = !!f.auction_offline;
  const myMatch = captainTeamIds.includes(f.team1_id) || captainTeamIds.includes(f.team2_id);
  // A live auction is only for the two captains and admins who run auctions
  // (the server refuses everyone else); the final teams are for everyone.
  const mayWatch = canWatch ?? staff;

  if (live && (mayWatch || myMatch)) {
    out.push({ key: "watch", label: f.auction_status === "active" ? "Watch the live auction" : "Open the auction", to: `/auction/${f.auction_id}` });
  }
  if (f.match_slot_id && (f.auction_status === "completed" || (offline && f.offline_teams_saved))) {
    out.push({ key: "teams", label: "See the teams", to: `/matches/${f.match_slot_id}/teams` });
  }

  if (staff && !played) {
    out.push({
      key: "schedule",
      label: f.date ? "Change date & time" : "Schedule this match",
      to: `/manage/step/setup?fixture=${f.id}`,
      ...(f.auction_id ? { disabled: true, note: "The auction has been created — the date can't change now." } : {}),
    });

    const inHorizon = f.date && f.date >= today && f.date <= addDays(today, HORIZON_DAYS);
    const players = { key: "players", label: "Add players for the live auction" };
    if (!f.match_slot_id || !f.date) Object.assign(players, { disabled: true, note: "Schedule the match first, then add its players." });
    else if (!inHorizon) Object.assign(players, { disabled: true, note: `Opens ${HORIZON_DAYS} days before the match.` });
    else if (f.auction_id) Object.assign(players, { disabled: true, note: "The auction has been created — the list is locked." });
    else if (offline) Object.assign(players, { disabled: true, note: "The auction was done offline — the pasted teams say who played." });
    else players.to = `/manage/step/votes?slot=${f.match_slot_id}`;
    out.push(players);

    if (f.match_slot_id && inHorizon) out.push({ key: "thisweek", label: "Open in This week", to: `/manage?slot=${f.match_slot_id}` });
  }

  // Auction done offline: record it, paste the two teams (marks attendance),
  // correct them, or undo it. Not once a live auction exists.
  if (staff && f.match_slot_id && f.date) {
    if (offline) {
      out.push({ key: "offline_teams", label: f.offline_teams_saved ? "Correct the offline teams" : "Paste the offline teams",
        to: `/manage/match/${f.match_slot_id}/offline`, note: "Saving marks everyone listed as attended." });
      out.push({ key: "offline_undo", label: "Undo “Auction done offline”", danger: true,
        note: "Removes its teams and their attendance. New player accounts stay." });
    } else if (!f.auction_id) {
      out.push({ key: "offline", label: "Auction done offline", to: `/manage/match/${f.match_slot_id}/offline`,
        note: "Done without the app? Paste the two teams to mark attendance." });
    }
  }

  // Match day and not enough players (or rain): call it off and play it
  // another day. Also for a past match with no result yet. Not while its
  // auction is still running.
  if (staff && f.date && !f.result && f.match_slot_id && !live) {
    out.push({ key: "calloff", label: "Call off & reschedule", danger: true,
      note: "Couldn't play? Put it back in its group for a new date." });
  }

  // Played: close it with its result. From match day on, once the auction is
  // done (or there never was one). A closed match can have its result
  // changed or be reopened.
  if (staff && f.result) {
    out.push({ key: "close", label: "Change result or reopen", note: f.result });
  } else if (staff && f.date && f.date <= today && !live) {
    out.push({ key: "close", label: "Close match — add the result",
      note: "Played? Record who won and move it to Results." });
  }

  if (!staff && myMatch && !played && !f.auction_id) {
    out.push({ key: "suggest", label: "Suggest match dates", to: `/schedule?fixture=${f.id}` });
  }
  return out;
}
