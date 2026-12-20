// What a tap on a fixture in Matches › Fixtures offers this viewer.
// Each action: { key, label, to?, note?, disabled? } — `note` explains why
// something is unavailable, so the sheet never shows a dead button silently.

const HORIZON_DAYS = 21; // same window as Manage › This week (routes/overview.py)

function addDays(iso, days) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

export function matchActions(f, { staff = false, captainTeamIds = [], today }) {
  const out = [];
  const played = !!f.result || (f.date && f.date < today);
  const live = f.auction_id && ["pending", "active"].includes(f.auction_status);

  if (live) out.push({ key: "watch", label: f.auction_status === "active" ? "Watch the live auction" : "Open the auction", to: `/auction/${f.auction_id}` });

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
    else players.to = `/manage/step/votes?slot=${f.match_slot_id}`;
    out.push(players);

    if (f.match_slot_id && inHorizon) out.push({ key: "thisweek", label: "Open in This week", to: `/manage?slot=${f.match_slot_id}` });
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

  const myMatch = captainTeamIds.includes(f.team1_id) || captainTeamIds.includes(f.team2_id);
  if (!staff && myMatch && !played && !f.auction_id) {
    out.push({ key: "suggest", label: "Suggest match dates", to: `/schedule?fixture=${f.id}` });
  }
  return out;
}
