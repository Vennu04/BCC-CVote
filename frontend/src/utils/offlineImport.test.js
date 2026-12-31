import { describe, expect, it } from "vitest";
import { draftCounts, draftProblems, draftToBody, movePlayer, removePlayer, setChoice, toDraft } from "./offlineImport";

const preview = {
  teams: [
    { label: "Team A", name: "Nirup Ninjas", jersey: "Orange 🍊", tournament_team_id: "t1", players: [
      { name: "Ravi", captain: true, status: "matched", user_id: "u1", candidates: [{ id: "u1", name: "Ravi" }] },
      { name: "Phani", captain: false, status: "possible", user_id: null, candidates: [{ id: "u2", name: "Phanikumar" }] },
    ] },
    { label: "Team B", name: "Nanda", jersey: "", tournament_team_id: "t2", players: [
      { name: "Uday", captain: false, status: "new", user_id: null, candidates: [] },
    ] },
  ],
};

describe("offline import draft", () => {
  it("only exact matches start linked; possible matches wait for the admin", () => {
    const d = toDraft(preview);
    expect(d.teams[0].players.map((p) => p.choice)).toEqual(["u1", ""]);
    expect(d.teams[1].players[0].choice).toBe("new");
    expect(draftProblems(d)).toEqual(["Choose who “Phani” is in Nirup Ninjas, or pick Create new."]);
    expect(draftCounts(d)).toEqual({ total: 3, newPlayers: 1, undecided: 1 });
  });

  it("builds the save body once everyone is decided", () => {
    const d = setChoice(toDraft(preview), 0, 1, "u2");
    expect(draftProblems(d)).toEqual([]);
    expect(draftToBody(d)).toEqual({ teams: [
      { name: "Nirup Ninjas", jersey: "Orange 🍊", tournament_team_id: "t1", players: [
        { name: "Ravi", user_id: "u1", captain: true }, { name: "Phani", user_id: "u2", captain: false }] },
      { name: "Nanda", jersey: "", tournament_team_id: "t2", players: [{ name: "Uday", create: true, captain: false }] },
    ] });
  });

  it("catches the same person twice, within or across teams", () => {
    let d = setChoice(toDraft(preview), 0, 1, "u1");
    expect(draftProblems(d)).toContain("Phani is listed twice (Nirup Ninjas).");
    d = setChoice(setChoice(toDraft(preview), 0, 1, "u2"), 1, 0, "u2");
    expect(draftProblems(d)).toContain("Uday is listed twice (both teams).");
  });

  it("moves or removes a player", () => {
    const moved = movePlayer(setChoice(toDraft(preview), 0, 1, "u2"), 0, 0);
    expect(moved.teams[1].players.map((p) => [p.name, p.captain])).toEqual([["Uday", false], ["Ravi", false]]);
    expect(removePlayer(toDraft(preview), 0, 1).teams[0].players).toHaveLength(1);
  });
});
