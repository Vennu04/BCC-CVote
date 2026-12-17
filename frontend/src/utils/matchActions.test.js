import { describe, expect, it } from "vitest";
import { matchActions } from "./matchActions";

const today = "2026-12-17";
const base = { id: "f1", team1_id: "t1", team2_id: "t2", group: "A" };
const keys = (list) => list.map((a) => a.key);
const byKey = (list, k) => list.find((a) => a.key === k);

describe("matchActions", () => {
  it("unscheduled match: admin can schedule; players wait for a date", () => {
    const a = matchActions(base, { staff: true, today });
    expect(byKey(a, "schedule")).toMatchObject({ label: "Schedule this match", to: "/manage/step/setup?fixture=f1" });
    expect(byKey(a, "players")).toMatchObject({ disabled: true });
    expect(byKey(a, "players").note).toMatch(/Schedule the match first/);
  });

  it("scheduled soon: admin adds players straight from the match", () => {
    const f = { ...base, date: "2026-12-19", match_slot_id: "s1" };
    const a = matchActions(f, { staff: true, today });
    expect(byKey(a, "schedule").label).toBe("Change date & time");
    expect(byKey(a, "players")).toMatchObject({ to: "/manage/step/votes?slot=s1" });
    expect(byKey(a, "thisweek").to).toBe("/manage?slot=s1");
  });

  it("scheduled far ahead: players wait until 3 weeks before", () => {
    const a = matchActions({ ...base, date: "2027-02-01", match_slot_id: "s1" }, { staff: true, today });
    expect(byKey(a, "players")).toMatchObject({ disabled: true });
    expect(keys(a)).not.toContain("thisweek");
  });

  it("auction created: schedule and players locked, auction link offered", () => {
    const f = { ...base, date: "2026-12-18", match_slot_id: "s1", auction_id: "a1", auction_status: "active" };
    const a = matchActions(f, { staff: true, today });
    expect(byKey(a, "watch").to).toBe("/auction/a1");
    expect(byKey(a, "schedule").disabled).toBe(true);
    expect(byKey(a, "players").disabled).toBe(true);
  });

  it("played match: nothing to do for admins", () => {
    expect(matchActions({ ...base, date: "2026-12-01", result: "A won" }, { staff: true, today })).toEqual([]);
  });

  it("captain of either team can suggest dates; other players get nothing", () => {
    expect(keys(matchActions(base, { captainTeamIds: ["t2"], today }))).toEqual(["suggest"]);
    expect(byKey(matchActions(base, { captainTeamIds: ["t2"], today }), "suggest").to).toBe("/schedule?fixture=f1");
    expect(matchActions(base, { captainTeamIds: ["t9"], today })).toEqual([]);
  });

  it("anyone can watch a live auction", () => {
    const f = { ...base, date: "2026-12-18", auction_id: "a1", auction_status: "active" };
    expect(keys(matchActions(f, { today }))).toEqual(["watch"]);
  });
});
