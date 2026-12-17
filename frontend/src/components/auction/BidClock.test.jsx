import { describe, expect, it } from "vitest";
import { clockCall } from "./BidClock";

const bid = { kind: "bid", seconds: 21 };

describe("clockCall", () => {
  it("counts down like an auctioneer", () => {
    expect(clockCall(bid, 20)).toBe("Bidding open");
    expect(clockCall(bid, 12)).toBe("Going once…");
    expect(clockCall(bid, 5)).toBe("Going twice…");
    expect(clockCall(bid, 0)).toBe("SOLD!");
  });
  it("has its own words before any bid and after a lone pass", () => {
    expect(clockCall({ kind: "idle", seconds: 30 }, 10)).toBe("Who'll open the bidding?");
    expect(clockCall({ kind: "pass", seconds: 20 }, 3)).toBe("Last call…");
  });
  it("is empty with no clock", () => {
    expect(clockCall(null, 5)).toBeNull();
  });
});
