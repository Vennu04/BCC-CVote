// Helpers for the attendance leaderboard (Stats tab and the Home rank tile).

// A rank only means something once at least one match has been counted.
// Before that everyone is 0/0 and the "rank" is just the order names come in.
export function hasAttendanceData(board) {
  return (board || []).some((e) => (e.total_matches || 0) > 0 || e.attendance_percentage != null);
}

// The short view of a long board: the top `top`, then a few rows either side
// of you (and any `extra` rows, such as the knockout cut-off), with the
// skipped stretches as gaps.
// Returns [{ type: "row", index }, { type: "gap", count }, ...].
export function condensedRows(length, meIndex, { top = 10, around = 2, extra = [] } = {}) {
  const keep = new Set(extra.filter((i) => i >= 0 && i < length));
  for (let i = 0; i < Math.min(top, length); i++) keep.add(i);
  if (meIndex >= 0) {
    for (let i = Math.max(0, meIndex - around); i <= Math.min(length - 1, meIndex + around); i++) keep.add(i);
  }
  const out = [];
  let last = -1;
  [...keep].sort((a, b) => a - b).forEach((i) => {
    if (i > last + 1) out.push({ type: "gap", count: i - last - 1 });
    out.push({ type: "row", index: i });
    last = i;
  });
  if (last < length - 1) out.push({ type: "gap", count: length - 1 - last });
  return out;
}
