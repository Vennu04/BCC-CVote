"""Per-match auction plan: who moves to another group, and who sits out, for
ONE match only. Stored as `auction_plan` on that match's voting window, so it
never touches a player's permanent category, is shared by every admin's phone,
and disappears by itself when the next window is opened."""

# Best to worst, the order the app releases groups in.
GROUPS = ["extra_power_allrounder", "extra_power_batsman", "power", "power_batsman", "classic"]

# How unnatural it is to lend a player between two groups (lower = closer).
_DISTANCE = {
    ("extra_power_allrounder", "power"): 1, ("extra_power_batsman", "power_batsman"): 1,
    ("extra_power_allrounder", "extra_power_batsman"): 2, ("power", "power_batsman"): 2,
    ("power", "classic"): 2, ("power_batsman", "classic"): 3,
    ("extra_power_allrounder", "power_batsman"): 3, ("extra_power_batsman", "power"): 3,
    ("extra_power_allrounder", "classic"): 5, ("extra_power_batsman", "classic"): 5,
}


def plan_for(window):
    saved = (window or {}).get("auction_plan") or {}
    return {"moves": dict(saved.get("moves") or {}), "sit_out": list(saved.get("sit_out") or []),
            "captains": list(saved.get("captains") or [])}


def effective_category(user, plan):
    """The group this person is in for this match (None = no group yet)."""
    cat = plan["moves"].get(str(user["_id"])) or user.get("auction_category")
    return cat if cat in GROUPS else None


def _best_pairing(odd):
    """(total distance, pairs) for an even-sized list of odd groups."""
    if not odd:
        return 0, []
    first, best = odd[0], None
    for other in odd[1:]:
        cost, pairs = _best_pairing([g for g in odd if g not in (first, other)])
        cost += _DISTANCE[(first, other)]
        if best is None or cost < best[0]:
            best = (cost, [(first, other)] + pairs)
    return best


def suggest_balance(by_group, uncategorised, ranked):
    """Fewest changes that make every group even.

    by_group: {group: [user_id]}; uncategorised: [user_id];
    ranked(group, ids) -> ids best first. Returns {"moves", "sit_out"} holding
    only the NEW changes. An even pool never needs anyone to sit out: two odd
    groups are fixed by lending one player from the stronger to the weaker.
    An odd pool needs exactly one person out."""
    pool = {g: list(by_group.get(g, [])) for g in GROUPS}
    moves, sit_out = {}, []
    for uid in uncategorised:
        odd_now = [g for g in GROUPS if len(pool[g]) % 2]
        target = odd_now[-1] if odd_now else "classic"
        pool[target].append(uid)
        moves[uid] = target

    odd = [g for g in GROUPS if len(pool[g]) % 2]
    best = None
    if len(odd) % 2:
        for g in reversed(odd):  # ties: the weakest group gives up a player
            cost, pairs = _best_pairing([x for x in odd if x != g])
            if best is None or cost < best[0]:
                best = (cost, pairs, g)
    else:
        cost, pairs = _best_pairing(odd)
        best = (cost, pairs, None)
    _, pairs, out_group = best

    def last_in(group):
        # Prefer not to shuffle someone who was only just given a group.
        ids = [u for u in pool[group] if u not in moves] or pool[group]
        return ranked(group, ids)[-1]

    if out_group:
        sit_out.append(last_in(out_group))
        pool[out_group].remove(sit_out[0])
        moves.pop(sit_out[0], None)
    for stronger, weaker in pairs:
        uid = last_in(stronger)
        moves[uid] = weaker
    return {"moves": moves, "sit_out": sit_out}
