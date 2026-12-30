// Small pure helpers for the live auction screens (captain, admin, TV).

// The viewer's own captain summary and the other one, or nulls for anyone
// who isn't one of the two captains.
export function mySide(auction, userId) {
  if (!auction || !userId) return { me: null, rival: null };
  if (auction.captain_a?.captain_id === userId) return { me: auction.captain_a, rival: auction.captain_b };
  if (auction.captain_b?.captain_id === userId) return { me: auction.captain_b, rival: auction.captain_a };
  return { me: null, rival: null };
}

// The back-and-forth on one player: [{ who, amount, voided, mine }] oldest
// first. `who` is "You" for the viewer's own bids.
export function bidTrail(bidFeed, playerId, myName) {
  if (!playerId) return [];
  return (bidFeed || [])
    .filter((b) => b.player_id === playerId && (b.action === "bid" || b.action === "voided_bid"))
    .map((b) => ({
      who: myName && b.captain_name === myName ? "You" : b.captain_name,
      amount: b.amount,
      voided: b.action === "voided_bid",
      mine: !!myName && b.captain_name === myName,
    }));
}

// How far through the pool the auction is: { done, total }.
export function poolProgress(auction) {
  if (!auction) return { done: 0, total: 0 };
  const done = (auction.captain_a?.roster_count || 0) + (auction.captain_b?.roster_count || 0);
  return { done, total: done + (auction.available_players || []).length };
}

