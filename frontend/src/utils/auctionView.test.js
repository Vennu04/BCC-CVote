import { describe, it, expect } from "vitest";
import { mySide, bidTrail, poolProgress } from "./auctionView";

const auction = {
  captain_a: { captain_id: "a", name: "Hawks", roster_count: 3 },
  captain_b: { captain_id: "b", name: "Royals", roster_count: 2 },
  available_players: [{ id: "p1" }, { id: "p2" }],
};

describe("mySide", () => {
  it("splits me and my rival", () => {
    expect(mySide(auction, "b")).toEqual({ me: auction.captain_b, rival: auction.captain_a });
  });
  it("gives nulls to anyone else", () => {
    expect(mySide(auction, "x")).toEqual({ me: null, rival: null });
  });
});

describe("bidTrail", () => {
  const feed = [
    { player_id: "p0", action: "bid", captain_name: "Hawks", amount: 9 },
    { player_id: "p1", action: "bid", captain_name: "Royals", amount: 8.5 },
    { player_id: "p1", action: "drop", captain_name: "Hawks" },
    { player_id: "p1", action: "voided_bid", captain_name: "Hawks", amount: 9 },
    { player_id: "p1", action: "bid", captain_name: "Hawks", amount: 9.5 },
  ];
  it("keeps only this player's bids, oldest first, with You for mine", () => {
    expect(bidTrail(feed, "p1", "Hawks")).toEqual([
      { who: "Royals", amount: 8.5, voided: false, mine: false },
      { who: "You", amount: 9, voided: true, mine: true },
      { who: "You", amount: 9.5, voided: false, mine: true },
    ]);
  });
  it("is empty without a player", () => {
    expect(bidTrail(feed, null, "Hawks")).toEqual([]);
  });
});

describe("poolProgress", () => {
  it("counts sold against the whole pool", () => {
    expect(poolProgress(auction)).toEqual({ done: 5, total: 7 });
  });
});
