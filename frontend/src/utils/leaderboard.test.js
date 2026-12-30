import { describe, it, expect } from "vitest";
import { condensedRows, hasAttendanceData } from "./leaderboard";

const rows = (out) => out.map((r) => (r.type === "row" ? r.index : `…${r.count}`));

describe("hasAttendanceData", () => {
  it("is false while everyone is 0/0 with no %", () => {
    expect(hasAttendanceData([{ total_matches: 0, attendance_percentage: null }, { total_matches: 0 }])).toBe(false);
    expect(hasAttendanceData(null)).toBe(false);
  });
  it("is true once a match counted or a % was set", () => {
    expect(hasAttendanceData([{ total_matches: 0 }, { total_matches: 3 }])).toBe(true);
    expect(hasAttendanceData([{ total_matches: 0, attendance_percentage: 0 }])).toBe(true);
  });
});

describe("condensedRows", () => {
  it("shows the top ten and the rows around you, with gaps between", () => {
    expect(rows(condensedRows(50, 30))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, "…18", 28, 29, 30, 31, 32, "…17"]);
  });
  it("needs no gap when you are inside or just after the top ten", () => {
    expect(rows(condensedRows(40, 3))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, "…30"]);
    expect(rows(condensedRows(40, 11))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, "…26"]);
  });
  it("copes with short boards, the last place and no 'you'", () => {
    expect(rows(condensedRows(5, -1))).toEqual([0, 1, 2, 3, 4]);
    expect(rows(condensedRows(20, 19))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, "…7", 17, 18, 19]);
    expect(rows(condensedRows(20, -1))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, "…10"]);
  });
  it("also keeps extra rows such as the knockout cut-off", () => {
    expect(rows(condensedRows(40, -1, { extra: [24] }))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, "…14", 24, "…15"]);
  });
});
