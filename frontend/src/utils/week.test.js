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

describe("This week — auction done offline", () => {
  const offline = { ...base, offline: { reason: "Auction done in offline", by: "Admin", teams_saved: false } };
  it("pasting the teams is the auction step, with its own title and link; share waits for it", () => {
    const steps = computeSteps(offline);
    const start = steps.find((s) => s.key === "start");
    expect(start).toMatchObject({ title: "Auction done offline", to: "/manage/match/s1/offline", done: false });
    expect(steps.find((s) => s.key === "share").lock).toBe("Paste the offline teams first");
    expect(steps.find((s) => s.key === "attend").lock).toBeNull();
    expect(steps.find((s) => s.key === "votes")).toMatchObject({ done: true, detail: "Not needed — auction done offline" });
    expect(start.detail).toBe("Paste the two teams");
    expect(steps.find((s) => s.state === "now").key).toBe("attend");
  });
  it("saved teams count as the auction and the attendance", () => {
    const m = { ...offline, offline: { ...offline.offline, teams_saved: true }, attendance_credited: 24 };
    const st = states(m);
    expect([st.votes, st.attend, st.start, st.share]).toEqual(["done", "done", "done", "now"]);
    expect(computeSteps(m).find((s) => s.key === "start").detail).toBe("Teams saved · 24 players attended");
  });
});

