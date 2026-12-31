import { describe, expect, it } from "vitest";
import { allLoginsText, loginText } from "./credentials";

describe("login text", () => {
  it("one person", () => {
    expect(loginText({ name: "Uday", team_code: "UDAY", password: "x7Kp2mQa" }))
      .toBe("Uday — BCC-CVote login\nCode: UDAY\nPassword: x7Kp2mQa\n(You'll choose a new password the first time.)");
  });
  it("everyone made by an import, numbered", () => {
    const t = allLoginsText([{ name: "Uday", team_code: "UDAY", password: "a" }, { name: "Dp", team_code: "DP", password: "b" }]);
    expect(t.split("\n").slice(2)).toEqual(["1. Uday — Code: UDAY · Password: a", "2. Dp — Code: DP · Password: b"]);
  });
});
