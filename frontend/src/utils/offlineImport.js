// The editable preview of an offline import, kept as plain data so the rules
// are unit-tested. Each pasted player gets a `choice`:
//   a user id   → that existing player
//   "new"       → create a new player with this name
//   ""          → not decided yet (a possible match the admin must choose)
// A similar name is never linked on its own: only an exact match starts
// chosen.

export function toDraft(preview) {
  return {
    teams: (preview?.teams || []).map((t) => ({
      name: t.name || "",
      jersey: t.jersey || "",
      tournament_team_id: t.tournament_team_id || "",
      players: t.players.map((p, i) => ({
        key: `${t.label}-${i}-${p.name}`,
        name: p.name,
        captain: !!p.captain,
        status: p.status,
        candidates: p.candidates || [],
        choice: p.status === "matched" ? p.user_id : p.status === "new" ? "new" : "",
      })),
    })),
  };
}

export const setChoice = (draft, ti, pi, choice) => updatePlayer(draft, ti, pi, { choice });

export function updatePlayer(draft, ti, pi, patch) {
  return { ...draft, teams: draft.teams.map((t, i) => (i !== ti ? t : { ...t, players: t.players.map((p, j) => (j === pi ? { ...p, ...patch } : p)) })) };
}

export const updateTeam = (draft, ti, patch) => ({ ...draft, teams: draft.teams.map((t, i) => (i === ti ? { ...t, ...patch } : t)) });

export function removePlayer(draft, ti, pi) {
  return { ...draft, teams: draft.teams.map((t, i) => (i !== ti ? t : { ...t, players: t.players.filter((_, j) => j !== pi) })) };
}

// Put a player in the other team (pasted in the wrong list).
export function movePlayer(draft, ti, pi) {
  const p = draft.teams[ti].players[pi];
  return {
    ...draft,
    teams: draft.teams.map((t, i) => (i === ti ? { ...t, players: t.players.filter((_, j) => j !== pi) }
      : { ...t, players: [...t.players, { ...p, captain: false }] })),
  };
}

// Everything that stops a save, in plain words (the server checks again).
export function draftProblems(draft) {
  const out = [];
  if (draft.teams.length !== 2) out.push("Paste exactly two teams.");
  const seen = new Map();
  draft.teams.forEach((t, ti) => {
    const label = t.name.trim() || `Team ${"AB"[ti]}`;
    if (!t.name.trim()) out.push(`Team ${"AB"[ti]} needs a name.`);
    if (!t.players.length) out.push(`${label} has no players.`);
    t.players.forEach((p) => {
      if (!p.choice) out.push(`Choose who “${p.name}” is in ${label}, or pick Create new.`);
      const key = p.choice && p.choice !== "new" ? `id:${p.choice}` : `name:${p.name.trim().toLowerCase().replace(/\s+/g, " ")}`;
      if (p.choice && seen.has(key)) {
        const where = seen.get(key) === ti ? label : "both teams";
        out.push(`${p.name} is listed twice (${where}).`);
      } else if (p.choice) seen.set(key, ti);
    });
    if (t.players.filter((p) => p.captain).length > 1) out.push(`${label} has more than one captain.`);
  });
  const linked = draft.teams.map((t) => t.tournament_team_id).filter(Boolean);
  if (new Set(linked).size !== linked.length) out.push("Both teams are linked to the same fixture team.");
  return out;
}

export function draftToBody(draft) {
  return {
    teams: draft.teams.map((t) => ({
      name: t.name.trim(), jersey: t.jersey.trim(), tournament_team_id: t.tournament_team_id || null,
      players: t.players.map((p) => (p.choice === "new"
        ? { name: p.name.trim(), create: true, captain: p.captain }
        : { name: p.name.trim(), user_id: p.choice, captain: p.captain })),
    })),
  };
}

export const draftCounts = (draft) => {
  const all = draft.teams.flatMap((t) => t.players);
  return { total: all.length, newPlayers: all.filter((p) => p.choice === "new").length, undecided: all.filter((p) => !p.choice).length };
};
