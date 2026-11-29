import { describe, it, expect } from "vitest";
import { EMPTY_DRAFT, choiceOf, choose, lineupChanges, lineupView, savedCaptains } from "./lineup";

const P = "power", C = "classic";
const man = (id, x = {}) => ({ id, name: id, category: P, home: P, answer: null, is_captain: false, sits_out: false, ...x });
const data = (people, x = {}) => ({ people, captains: [], teams: ["Hawks", "Lions"], rules: { min_pool_size: 2, max_per_side: 14 }, ...x });
const run = (d, list, start = EMPTY_DRAFT) => list.reduce((dr, [ids, v, usual]) => choose(dr, lineupView(d, dr).everyone.filter((p) => ids.includes(p.id)), v, usual), start);

describe("line-up", () => {
  const d = data([man("a"), man("b"), man("c", { answer: "available", category: C, home: C }), man("x"), man("y")]);

  it("one dropdown puts a player in with a group, and lists what is left to do", () => {
    const dr = run(d, [[["a"], P], [["b"], C]]);
    const v = lineupView(d, dr);
    expect(v.counts).toMatchObject({ power: 1, classic: 2 });
    expect(v.todo).toEqual(["Pick both captains", "Odd: Power All-rounders (1)"]);
    const ok = lineupView(d, { ...run(d, [[["b"], C]]), captains: ["x", "y"] });
    expect(ok.ready).toBe(true);
  });

  it("sends only what changed", () => {
    const { body, count } = lineupChanges(d, run(d, [[["a"], P], [["b"], C], [["c"], "sit"]]));
    expect(body).toEqual({ changes: [{ user_id: "a", availability: "available" }, { user_id: "b", availability: "available" }], groups: { b: C }, usual: {}, sit_out: { c: true } });
    expect(count).toBe(3);
    expect(lineupChanges(d, run(d, [[["a"], C], [["a"], ""], [["c"], "sit"], [["c"], C]])).count).toBe(0);
    expect(lineupChanges(d, run(d, [[["a"], C, true]])).body.usual).toEqual({ a: C });
  });

  it("a captain is never a player, whatever was picked before", () => {
    const dr = { ...run(d, [[["x"], P], [["a"], P]]), captains: ["x", "y"] };
    expect(lineupView(d, dr).playing.map((p) => p.id)).toEqual(["a", "c"]);
    expect(lineupChanges(d, dr).body.changes.map((c) => c.user_id)).toEqual(["a"]);
  });

  it("captains are only sent when both are picked and different from before", () => {
    const two = data(d.people, { captains: [{ id: "x" }, { id: "y" }] });
    expect(lineupChanges(two, { ...EMPTY_DRAFT, captains: ["x", "y"] }).body.captains).toBeUndefined();
    expect(lineupChanges(two, { ...EMPTY_DRAFT, captains: ["y", "x"] }).body.captains).toEqual(["y", "x"]);
    expect(lineupChanges(two, { ...EMPTY_DRAFT, captains: ["x", ""] }).body.captains).toBeUndefined();
    expect(savedCaptains(data([], { captains: [{ id: "q", team_name: "Lions" }] }))).toEqual(["", "q"]);
  });

  it("the dropdown shows where each player is", () => {
    const at = (dr) => Object.fromEntries(lineupView(d, dr).everyone.map((p) => [p.id, choiceOf(p)]));
    expect(at(EMPTY_DRAFT)).toMatchObject({ a: "", c: C });
    expect(at(run(d, [[["a"], "out"], [["b"], "sit"], [["c"], P]]))).toMatchObject({ a: "out", b: "sit", c: P });
    expect(at(run(d, [[["c"], P], [["c"], "usual"]])).c).toBe(C);
  });

  it("players with no group, too few and too many are all called out", () => {
    const none = data([man("a", { answer: "available", category: null, home: null })], { captains: [{ id: "x" }, { id: "y" }], rules: { min_pool_size: 20, max_per_side: 14 } });
    expect(lineupView(none, EMPTY_DRAFT).todo).toEqual(["Only 1 player — an auction needs 20", "a: no group yet"]);
    const many = data(Array.from({ length: 4 }, (_, i) => man(`m${i}`, { answer: "available" })), { captains: [{ id: "x" }, { id: "y" }], rules: { min_pool_size: 2, max_per_side: 1 } });
    expect(lineupView(many, EMPTY_DRAFT).todo).toEqual(["4 players is more than 1 a side"]);
  });
});
