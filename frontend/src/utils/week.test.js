import { describe, it, expect } from "vitest";
import { STEP_KEYS, activeMatches, computeSteps, defaultMatch } from "./week";

const base = {
  slot_id: "s1", label: "Hawks vs Royals", kickoff: "06:15 AM", is_weekend: true,
  voting: { state: "open" }, counts: { available: 20, not_available: 3, yet_to_vote: 5 },
  odd_groups: [], attendance_credited: 0, auction: null, duty: { lead_id: null },
};
const states = (m, x) => Object.fromEntries(computeSteps(m, x).map((s) => [s.key, s.state]));

describe("This week steps", () => {
  it("while voting is open: players and groups is next, later steps locked", () => {
    const s = states(base);
    expect(s).toEqual({ setup: "done", votes: "now", attend: "locked", start: "locked", share: "locked" });
  });

  it("players can be picked even before voting opens", () => {
    expect(states({ ...base, voting: { state: "scheduled" } }).votes).toBe("now");
  });

  it("closed but odd, or someone with no group: still on players and groups", () => {
    const m = { ...base, voting: { state: "closed" }, odd_groups: ["power"] };
    expect(states(m).votes).toBe("now");
    expect(states(m).start).toBe("locked");
    expect(computeSteps(m).find((x) => x.key === "votes").detail).toContain("Power All-rounders is odd");
    expect(states({ ...m, odd_groups: [], counts: { ...m.counts, uncategorised: 1 } }).votes).toBe("now");
    expect(states({ ...m, auction: { id: "a", status: "pending" } }).votes).toBe("done");
  });

  it("closed and even: attendance, then the auction", () => {
    const m = { ...base, voting: { state: "closed" } };
    expect(states(m)).toMatchObject({ votes: "done", attend: "now", start: "open" });
    expect(states({ ...m, attendance_saved: true })).toMatchObject({ attend: "done", start: "now" });
  });

  it("has no duty step — any admin can run the auction", () => {
    expect(STEP_KEYS).not.toContain("duty");
    expect(states(base).duty).toBeUndefined();
  });

  it("a finished auction leaves only sharing, then everything is done", () => {
    const m = { ...base, voting: { state: "closed" }, auction: { id: "a1", status: "completed" }, duty: { lead_id: "x" } };
    expect(states(m).share).toBe("now");
    expect(Object.values(states(m, { shared: true })).every((v) => v === "done")).toBe(true);
  });

  it("drops a match from the list once its auction is finished", () => {
    const done = { ...base, slot_id: "d", auction: { id: "a", status: "completed" } };
    const live = { ...base, slot_id: "l", auction: { id: "b", status: "active" } };
    expect(activeMatches([done, live, base]).map((m) => m.slot_id)).toEqual(["l", "s1"]);
    expect(activeMatches(undefined)).toEqual([]);
  });

  it("opens on the first match that still has work", () => {
    const finished = { ...base, slot_id: "done", voting: { state: "closed" }, auction: { status: "completed" }, duty: { lead_id: "x" } };
    expect(defaultMatch([finished, base], (id) => (id === "done" ? { shared: true } : {})).slot_id).toBe("s1");
  });
});
