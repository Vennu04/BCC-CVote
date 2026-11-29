import { CATEGORY_ORDER } from "./categories";
import { groupName } from "./week";

// The rules of the "Players & groups" screen, kept apart from React so they
// can be tested. A draft holds only the admin's own unsaved changes:
//   answers {id: "available"|"not_available"|null}, groups {id: {to, usual}},
//   sits {id: bool}, captains [a, b] (or null = as saved).
export const EMPTY_DRAFT = { answers: {}, groups: {}, sits: {}, captains: null };

export function savedCaptains(data) {
  const c = data.captains || [];
  if (c.length === 2) return c.map((x) => x.id);
  // Only one known: put it beside its own team.
  return (data.teams || ["", ""]).map((t) => c.find((x) => x.team_name && x.team_name === t)?.id || "");
}

export function lineupView(data, draft) {
  const captains = draft.captains || savedCaptains(data);
  const everyone = data.people.filter((p) => !captains.includes(p.id)).map((p) => {
    const answer = p.id in draft.answers ? draft.answers[p.id] : p.answer;
    const inMatch = answer === "available";
    return { ...p, answer, saved: p, group: draft.groups[p.id]?.to || p.category || null,
      inMatch, sitsOut: inMatch && (p.id in draft.sits ? draft.sits[p.id] : !!p.sits_out) };
  });
  const playing = everyone.filter((p) => p.inMatch && !p.sitsOut);
  const counts = Object.fromEntries(CATEGORY_ORDER.map((g) => [g, playing.filter((p) => p.group === g).length]));
  const odd = CATEGORY_ORDER.filter((g) => counts[g] % 2);
  const noGroup = playing.filter((p) => !p.group);
  const { min_pool_size: min = 0, max_per_side: max = Infinity } = data.rules || {};
  const todo = [];
  if (!(captains[0] && captains[1])) todo.push("Pick both captains");
  if (!playing.length) todo.push("Pick the players");
  else if (playing.length < min) todo.push(`Only ${playing.length} player${playing.length === 1 ? "" : "s"} — an auction needs ${min}`);
  if (playing.length > 2 * max) todo.push(`${playing.length} players is more than ${max} a side`);
  if (noGroup.length) todo.push(`${noGroup.map((p) => p.name).join(", ")}: no group yet`);
  if (odd.length) todo.push(`Odd: ${odd.map((g) => `${groupName(g)} (${counts[g]})`).join(", ")}`);
  return { captains, everyone, playing, sitting: everyone.filter((p) => p.sitsOut), counts, odd, noGroup, todo, ready: !todo.length };
}

// What to send to PUT /playing, and how many changes that is.
export function lineupChanges(data, draft) {
  const { everyone } = lineupView(data, draft);
  const changes = everyone.filter((p) => p.answer !== p.saved.answer).map((p) => ({ user_id: p.id, availability: p.answer }));
  const moved = everyone.filter((p) => p.inMatch && draft.groups[p.id]?.to
    && (draft.groups[p.id].usual ? p.home !== draft.groups[p.id].to : p.saved.category !== draft.groups[p.id].to));
  const pick = (usual) => Object.fromEntries(moved.filter((p) => !!draft.groups[p.id].usual === usual).map((p) => [p.id, draft.groups[p.id].to]));
  const sit = everyone.filter((p) => p.inMatch && p.id in draft.sits && draft.sits[p.id] !== !!p.sits_out);
  const body = { changes, groups: pick(false), usual: pick(true), sit_out: Object.fromEntries(sit.map((p) => [p.id, draft.sits[p.id]])) };
  const caps = draft.captains;
  if (caps?.[0] && caps[1] && caps.join() !== savedCaptains(data).join()) body.captains = caps;
  const touched = new Set([...changes.map((c) => c.user_id), ...[...moved, ...sit].map((p) => p.id)]);
  return { body, count: touched.size + (body.captains ? 1 : 0) };
}

// One dropdown value per player: "" no answer · "out" · "sit" · a group ·
// "in" (playing, no group yet). Returns the draft with that choice made.
export const choiceOf = (p) => (p.answer === "not_available" ? "out" : !p.inMatch ? "" : p.sitsOut ? "sit" : p.group || "in");

export function choose(draft, people, value, usual = false) {
  const d = { ...draft, answers: { ...draft.answers }, groups: { ...draft.groups }, sits: { ...draft.sits } };
  people.forEach((p) => {
    if (value === "out" || value === "") { d.answers[p.id] = value === "out" ? "not_available" : null; delete d.sits[p.id]; delete d.groups[p.id]; return; }
    d.answers[p.id] = "available";
    d.sits[p.id] = value === "sit";
    if (value === "usual") { if (p.home) d.groups[p.id] = { to: p.home, usual: false }; else delete d.groups[p.id]; }
    else if (CATEGORY_ORDER.includes(value)) d.groups[p.id] = { to: value, usual };
  });
  return d;
}
