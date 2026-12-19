import { describe, it, expect } from "vitest";
import { matchNames } from "./nameMatch";

const P = (id, name, team_code) => ({ id, name, team_code });
const people = [P("1", "Srikanth K", "SRKK"), P("2", "Ravi Teja", "RAVI"), P("3", "Ravi Kumar", "RVK"), P("4", "Mahesh", "MAHESH"), P("5", "Praveen Reddy", "PREDY")];
const ids = (r) => r.found.map((p) => p.id);

describe("matching a pasted WhatsApp list", () => {
  it("handles numbers, bullets, ticks and notes", () => {
    expect(ids(matchNames("1. Srikanth ✅\n2) mahesh (late)\n• PRAVEEN reddy", people))).toEqual(["1", "4", "5"]);
  });
  it("uses a login code exactly, even when the first name is shared", () => {
    expect(ids(matchNames("RAVI", people))).toEqual(["2"]);
    expect(ids(matchNames("rvk", people))).toEqual(["3"]);
  });
  it("never guesses between two people", () => {
    const twins = [P("1", "Shashi A", "SH1"), P("2", "Shashi B", "SH2")];
    const r = matchNames("Shashi", twins);
    expect(r.found).toEqual([]);
    expect(r.unsure[0].candidates.map((p) => p.id)).toEqual(["1", "2"]);
  });
  it("reports unknown names and ignores blanks and repeats", () => {
    const r = matchNames("Mahesh\n\nmahesh\n Zorro ,", people);
    expect(ids(r)).toEqual(["4"]);
    expect(r.unsure).toEqual([{ text: "Zorro", candidates: [] }]);
  });
});

import { pastedName } from "./nameMatch";

describe("pastedName", () => {
  it("keeps the name, drops numbering, notes and emoji", () => {
    expect(pastedName("2) Pant (late) ✅")).toBe("Pant");
    expect(pastedName("10. Kiran Kumar")).toBe("Kiran Kumar");
    expect(pastedName("• D'Souza 🏏")).toBe("D'Souza");
  });
});
