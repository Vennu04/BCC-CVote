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

  it("closed match: admin can only change the result or reopen it", () => {
    const a = matchActions({ ...base, date: "2026-12-01", result: "A won", match_slot_id: "s1" }, { staff: true, today });
    expect(keys(a)).toEqual(["offline", "close"]);
    expect(byKey(a, "close")).toMatchObject({ label: "Change result or reopen", note: "A won" });
    expect(matchActions({ ...base, date: "2026-12-01", result: "A won" }, { today })).toEqual([]);
  });

  it("match day after the auction: admin can close it with the result", () => {
    const f = { ...base, date: today, match_slot_id: "s1", auction_id: "a1", auction_status: "completed" };
    expect(byKey(matchActions(f, { staff: true, today }), "close")).toMatchObject({ label: "Close match — add the result" });
  });

  it("no close before match day, while the auction runs, or for players", () => {
    expect(keys(matchActions({ ...base, date: "2026-12-19", match_slot_id: "s1" }, { staff: true, today }))).not.toContain("close");
    const live = { ...base, date: today, match_slot_id: "s1", auction_id: "a1", auction_status: "active" };
    expect(keys(matchActions(live, { staff: true, today }))).not.toContain("close");
    expect(keys(matchActions({ ...base, date: today, match_slot_id: "s1" }, { today }))).not.toContain("close");
  });

  it("match day after the auction: admin can call it off and reschedule", () => {
    const f = { ...base, date: today, match_slot_id: "s1", auction_id: "a1", auction_status: "completed" };
    expect(byKey(matchActions(f, { staff: true, today }), "calloff")).toMatchObject({ label: "Call off & reschedule" });
  });

  it("past match without a result: see the teams, call off or close — nothing else", () => {
    const f = { ...base, date: "2026-12-10", match_slot_id: "s1", auction_id: "a1", auction_status: "completed" };
    expect(keys(matchActions(f, { staff: true, today }))).toEqual(["teams", "calloff", "close"]);
  });

  it("no call-off while the auction is running, and never for players", () => {
    const live = { ...base, date: today, match_slot_id: "s1", auction_id: "a1", auction_status: "active" };
    expect(keys(matchActions(live, { staff: true, today }))).not.toContain("calloff");
    expect(keys(matchActions({ ...base, date: today, match_slot_id: "s1" }, { today }))).not.toContain("calloff");
  });

  it("captain of either team can suggest dates; other players get nothing", () => {
    expect(keys(matchActions(base, { captainTeamIds: ["t2"], today }))).toEqual(["suggest"]);
    expect(byKey(matchActions(base, { captainTeamIds: ["t2"], today }), "suggest").to).toBe("/schedule?fixture=f1");
    expect(matchActions(base, { captainTeamIds: ["t9"], today })).toEqual([]);
  });

  it("auction done offline: mark it, then paste/correct teams or undo — never once a live auction exists", () => {
    const f = { ...base, date: "2026-12-19", match_slot_id: "s1" };
    expect(byKey(matchActions(f, { staff: true, today }), "offline")).toMatchObject({ label: "Auction done offline" });
    expect(keys(matchActions({ ...f, auction_id: "a1", auction_status: "pending" }, { staff: true, today }))).not.toContain("offline");
    expect(keys(matchActions(f, { today }))).not.toContain("offline");
    const off = matchActions({ ...f, auction_offline: true }, { staff: true, today });
    expect(byKey(off, "offline_teams")).toMatchObject({ label: "Paste the offline teams", to: "/manage/match/s1/offline" });
    expect(byKey(off, "offline_undo")).toMatchObject({ danger: true });
    expect(byKey(off, "players").disabled).toBe(true);
    const saved = matchActions({ ...f, auction_offline: true, offline_teams_saved: true }, { today });
    expect(byKey(saved, "teams").to).toBe("/matches/s1/teams");
  });

  it("live auction: only auction admins and the match's captains get Watch", () => {
    const f = { ...base, date: "2026-12-19", match_slot_id: "s1", auction_id: "a1", auction_status: "active" };
    expect(keys(matchActions(f, { today }))).not.toContain("watch");
    expect(keys(matchActions(f, { staff: true, canWatch: false, today }))).not.toContain("watch");
    expect(keys(matchActions(f, { captainTeamIds: ["t2"], today }))).toContain("watch");
    expect(byKey(matchActions({ ...f, auction_status: "completed" }, { today }), "teams").to).toBe("/matches/s1/teams");
  });

  it("a closed match can still be marked offline, and its teams pasted or corrected", () => {
    const closed = { ...base, date: "2026-12-01", result: "A won", match_slot_id: "s1" };
    expect(keys(matchActions(closed, { staff: true, today }))).toEqual(["offline", "close"]);
    const saved = matchActions({ ...closed, auction_offline: true, offline_teams_saved: true }, { staff: true, today });
    expect(keys(saved)).toEqual(["teams", "offline_teams", "offline_undo", "close"]);
    expect(byKey(saved, "offline_teams").label).toBe("Correct the offline teams");
  });
});

