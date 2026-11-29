import { useCallback, useEffect, useState } from "react";
import toast from "react-hot-toast";
import api from "../../../utils/api";
import CaptainPicker from "../../../components/CaptainPicker";
import GroupBoard from "../../../components/GroupBoard";
import CategoryTag from "../../../components/CategoryTag";
import { LoadingState } from "../../../components/LoadingState";
import { Shell, Question, Big, BigLink, Card } from "../../../components/Guided";
import { CATEGORY_ORDER } from "../../../utils/categories";
import { groupName } from "../../../utils/week";
import { AlertTriangle, Check, Wand2 } from "lucide-react";

const whereTo = (to) => (to === "sit_out" ? "sits out" : groupName(to));

// Step 5: the groups for THIS match. One tap suggests the fewest changes that
// make every group even; or use the group dropdowns, for one player or several.
// A player's usual group only changes if the admin asks for that.
export default function PoolStep({ match, reload }) {
  const [board, setBoard] = useState(null);
  const [error, setError] = useState(null);
  const [suggestion, setSuggestion] = useState(null);
  const [picking, setPicking] = useState(null); // null | { chosen: [] }
  const [busy, setBusy] = useState(false);
  const url = `/admin/match/${match.slot_id}/pool`;

  const load = useCallback(() => api.get(url).then((r) => { setBoard(r.data); setError(null); })
    .catch((err) => setError(err.response?.data?.error || "Couldn't load the players")), [url]);
  useEffect(() => { load(); }, [load]);

  const run = async (call, message) => {
    setBusy(true);
    try {
      const res = await call();
      setBoard(res.data); setSuggestion(null);
      if (message) toast.success(message);
      reload();
    } catch (err) {
      toast.error(err.response?.data?.error || "Couldn't save");
      if (err.response?.status === 409) { setSuggestion(null); load(); }
    } finally {
      setBusy(false);
    }
  };
  const savePlan = (plan, message) => run(() => api.put(url, { moves: plan.moves, sit_out: plan.sit_out }), message);
  const suggest = async () => {
    setBusy(true);
    try {
      setSuggestion((await api.get(`${url}/suggest`)).data);
    } catch (err) {
      toast.error(err.response?.data?.error || "Couldn't work out a suggestion");
    } finally {
      setBusy(false);
    }
  };
  const who = (ids) => (ids.length === 1 ? board.players.find((p) => p.id === ids[0])?.name : `${ids.length} players`);
  // ids -> a group, "sit_out" or "usual" (back to their usual group).
  const place = (ids, to, forGood = false) => {
    const moves = { ...board.plan.moves };
    ids.forEach((id) => { delete moves[id]; });
    const sit_out = board.plan.sit_out.filter((id) => !ids.includes(id));
    if (to === "sit_out") sit_out.push(...ids);
    else if (to !== "usual") ids.forEach((id) => { moves[id] = to; });
    const usual = forGood ? Object.fromEntries(ids.map((id) => [id, to])) : {};
    return run(() => api.put(url, { moves, sit_out, usual }), `${who(ids)}: ${to === "usual" ? "usual group" : whereTo(to)}`);
  };
  const pickCaptain = (person) => {
    const chosen = [...picking.chosen, person.id];
    if (chosen.length < 2) return setPicking({ chosen, first: person.name });
    setPicking(null);
    return run(() => api.put(`/admin/match/${match.slot_id}/captains`, { captain_ids: chosen }), "Captains saved");
  };

  if (error && !board) return <Shell stepKey="odd" match={match}><Card>{error}</Card></Shell>;
  if (!board) return <Shell stepKey="odd" match={match}><LoadingState /></Shell>;
  const needsFix = board.odd_groups.length > 0 || board.missing.length > 0;
  const changed = Object.keys(board.plan.moves).length + board.plan.sit_out.length;
  const inMatch = board.players.filter((p) => !p.sitting_out);
  const out = board.players.filter((p) => p.sitting_out);

  return (
    <Shell stepKey="odd" match={match}>
      <Question hint="Each team gets half of every group, so every group must be even. Changes are for this match only.">
        {needsFix ? "Make the groups even" : "All groups are even ✓"}
      </Question>

      <Card className={board.captains.length === 2 ? "" : "ring-2 ring-amber-200"}>
        <div className="flex items-center gap-2">
          <p className="flex-1 text-brand-ink">
            {board.captains.length === 2
              ? <><b>{board.captains.map((c) => c.name).join(" and ")}</b> are the captains, so they're not in any group.</>
              : <><b>Pick the two captains first</b> — they're never in a group.{board.captains.length === 1 && ` Only ${board.captains[0].name} is known.`}</>}
          </p>
          {!board.locked && <button type="button" disabled={busy} className="min-h-[44px] px-3 rounded-xl border-2 border-brand-line font-bold" onClick={() => setPicking({ chosen: [] })}>{board.captains.length === 2 ? "Change" : "Pick"}</button>}
        </div>
      </Card>

      <div className="grid grid-cols-5 gap-1.5 mb-3">
        {CATEGORY_ORDER.map((g) => {
          const odd = board.counts[g] % 2 === 1;
          return (
            <div key={g} className={`bg-white rounded-2xl shadow-soft py-2 text-center ${odd ? "ring-2 ring-red-500" : ""}`}>
              <span className="block font-display font-extrabold text-3xl leading-none tabular-nums text-brand-navy">{board.counts[g]}</span>
              <span className="block mt-1"><CategoryTag category={g} /></span>
              <span className={`block text-xs font-extrabold ${odd ? "text-[#b42318]" : "text-pitch-700"}`}>{odd ? "odd" : "even"}</span>
            </div>
          );
        })}
      </div>
      <p className="text-center font-bold text-brand-ink mb-3">{board.total} players · {Math.floor(board.total / 2)} a side</p>
      {board.warnings.map((w) => <p key={w} className="flex items-center gap-2 font-bold text-[#7a4f00] bg-[#fff3d1] rounded-xl px-3 py-2 mb-3"><AlertTriangle size={18} /> {w}</p>)}

      {board.locked && <Card>The auction has been created, so the groups can't change now.</Card>}
      {needsFix && !board.locked && !suggestion && <Big onClick={suggest} disabled={busy || board.captains.length < 2}><Wand2 size={20} /> Make it even for me</Big>}
      {suggestion && (
        <Card className="ring-2 ring-brand-gold mt-3">
          <h3 className="font-black text-brand-ink mb-1">Suggested — {suggestion.changes.length} change{suggestion.changes.length === 1 ? "" : "s"}</h3>
          <ul className="space-y-1 mb-1">
            {suggestion.changes.map((c) => <li key={c.id} className="text-brand-ink"><b>{c.name}</b> {c.to === "sit_out" ? "sits out this match" : <>→ {groupName(c.to)}{c.from && <span className="text-brand-muted"> (from {groupName(c.from)})</span>}</>}</li>)}
          </ul>
          <Big onClick={() => savePlan(suggestion.plan, "Groups are even")} disabled={busy}><Check size={20} /> Use this</Big>
          <Big kind="white" onClick={() => setSuggestion(null)}>No, I'll choose</Big>
        </Card>
      )}

      <p className="text-sm text-brand-muted mt-4 mb-2">Use the dropdown to change one player, or tick several and change them together.</p>
      <GroupBoard players={inMatch} disabled={busy || board.locked} onMove={place} onExtra={place}
        extra={[["sit_out", "Sits out this match"], ["usual", "Back to usual group"]]} />
      {out.length > 0 && (
        <Card>
          <h3 className="font-black text-brand-ink mb-2">Sitting out this match · {out.length}</h3>
          <div className="flex flex-wrap gap-2">
            {out.map((p) => <button key={p.id} type="button" disabled={busy || board.locked} onClick={() => place([p.id], "usual")} className="min-h-[44px] px-3 rounded-xl bg-gray-100 text-brand-ink font-bold">{p.name} <span className="text-brand-muted font-semibold">· bring back</span></button>)}
          </div>
        </Card>
      )}
      {changed > 0 && !board.locked && <Big kind="white" disabled={busy} onClick={() => savePlan({ moves: {}, sit_out: [] }, "Everyone is back in their usual group")}>Put everyone back ({changed})</Big>}
      <BigLink to={`/manage?slot=${match.slot_id}`} kind={needsFix ? "white" : "green"}>{needsFix ? "Back to This week" : "Done"}</BigLink>

      {picking && <CaptainPicker key={picking.chosen.length} excludeId={picking.chosen[0]} onPick={pickCaptain} onCancel={() => setPicking(null)} />}
    </Shell>
  );
}
