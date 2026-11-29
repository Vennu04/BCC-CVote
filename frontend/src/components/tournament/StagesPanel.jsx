import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import toast from "react-hot-toast";
import api from "../../utils/api";
import CheckboxList from "../CheckboxList";
import ConfirmDialog from "../ConfirmDialog";
import { useConfirm } from "../../hooks/useConfirm";
import { formatDateDisplay } from "../../utils/formatDate";
import { groupLabel } from "../../utils/groupLabel";
import { Check, Pencil, Plus, Trash2, Trophy } from "lucide-react";

// After the group matches: tick who reached each round (quarter-final,
// semi-final, final…), then create that round's matches. Each match then goes
// through voting and the auction like any other.
export default function StagesPanel({ tournament, teams, onChange, readOnly, canMatch }) {
  const stages = tournament.stages;
  const [key, setKey] = useState(stages[0]?.key);
  const at = Math.max(0, stages.findIndex((s) => s.key === key));
  const stage = stages[at];
  const [sel, setSel] = useState(new Set(stage.team_ids));
  const [fixtures, setFixtures] = useState([]);
  const [pair, setPair] = useState({ a: "", b: "" });
  const [editing, setEditing] = useState(null);
  const [busy, setBusy] = useState(false);
  const { confirmProps, requestConfirm } = useConfirm();

  useEffect(() => { setSel(new Set(stage.team_ids)); setPair({ a: "", b: "" }); }, [stage.key, stage.team_ids]);
  const loadFixtures = useCallback(() => api.get("/tournament/fixtures", { params: { tournament_id: tournament.id } }).then((r) => setFixtures(r.data.fixtures || [])).catch(() => {}), [tournament.id]);
  useEffect(() => { loadFixtures(); }, [loadFixtures]);

  const eligible = useMemo(() => {
    const ids = at > 0 ? new Set(stages[at - 1].team_ids) : null;
    return teams.filter((t) => !ids || ids.has(t.id))
      .sort((a, b) => (a.group || "~").localeCompare(b.group || "~") || a.name.localeCompare(b.name))
      .map((t) => ({ ...t, note: [groupLabel(t.group), t.captain_name].filter(Boolean).join(" · ") }));
  }, [teams, stages, at]);
  const inStage = teams.filter((t) => stage.team_ids.includes(t.id));
  const matches = fixtures.filter((f) => f.stage_key === stage.key);
  const played = new Set(matches.flatMap((f) => [f.team1_id, f.team2_id]));
  const dirty = sel.size !== stage.team_ids.length || stage.team_ids.some((i) => !sel.has(i));

  const run = async (call, message) => {
    setBusy(true);
    try {
      const res = await call();
      if (res.data.tournament) onChange(res.data);
      toast.success(message);
      return true;
    } catch (err) { toast.error(err.response?.data?.error || "Couldn't save"); return false; } finally { setBusy(false); }
  };
  const save = () => run(() => api.put(`/admin/tournaments/${tournament.id}/stages/${stage.key}/teams`, { team_ids: [...sel] }), `${sel.size} in the ${stage.name}`);
  const addMatch = async () => {
    if (await run(() => api.post("/admin/tournament/fixtures", { stage_key: stage.key, team1_id: pair.a, team2_id: pair.b }), `${stage.name} match added`)) {
      setPair({ a: "", b: "" }); loadFixtures();
    }
  };
  const removeMatch = (f) => requestConfirm(`Remove ${f.team1_name} vs ${f.team2_name}?`, async () => {
    if (await run(() => api.delete(`/admin/tournament/fixtures/${f.id}`), "Match removed")) loadFixtures();
  });
  const saveNames = async () => {
    if (await run(() => api.put(`/admin/tournaments/${tournament.id}/stages`, { stages: editing.map(({ key: k, name }) => (k ? { key: k, name } : { name })) }), "Stages saved")) { setEditing(null); loadFixtures(); }
  };

  if (editing) {
    return (
      <div className="bg-white rounded-2xl shadow-soft p-4">
        <h3 className="font-extrabold text-brand-ink mb-2">Rounds after the group matches, in order</h3>
        {editing.map((s, i) => (
          <div key={s.key || `n${i}`} className="flex gap-2 mb-2">
            <input className="input-field flex-1 min-h-[48px]" aria-label={`Round ${i + 1}`} maxLength={30} value={s.name} onChange={(e) => setEditing(editing.map((x, n) => (n === i ? { ...x, name: e.target.value } : x)))} />
            <button type="button" className="min-w-[44px] min-h-[44px] grid place-items-center text-[#b42318] disabled:opacity-40" disabled={editing.length === 1} aria-label={`Remove ${s.name || "round"}`} onClick={() => setEditing(editing.filter((_, n) => n !== i))}><Trash2 size={18} /></button>
          </div>
        ))}
        <button type="button" className="btn-secondary w-full min-h-[48px] mb-2" disabled={editing.length >= 8} onClick={() => setEditing([...editing, { name: "" }])}>Add a round</button>
        <div className="flex gap-2">
          <button type="button" className="btn-primary flex-1 min-h-[48px]" disabled={busy || editing.some((s) => !s.name.trim())} onClick={saveNames}>Save</button>
          <button type="button" className="btn-secondary flex-1 min-h-[48px]" onClick={() => setEditing(null)}>Cancel</button>
        </div>
      </div>
    );
  }
  return (
    <div>
      <div className="flex gap-2 overflow-x-auto mb-3" role="group" aria-label="Round">
        {stages.map((s) => (
          <button key={s.key} type="button" aria-pressed={s.key === stage.key} onClick={() => setKey(s.key)}
            className={`flex-1 min-w-[7rem] px-3 min-h-[52px] rounded-2xl font-bold ${s.key === stage.key ? "bg-brand-navy text-white" : "bg-white shadow-soft text-gray-700"}`}>{s.name}<span className="block text-xs font-semibold opacity-70">{s.team_ids.length} teams</span></button>
        ))}
      </div>
      <p className="text-sm text-brand-muted mb-2">{at === 0 ? "Tick the teams that got through the group matches." : `Tick the teams that won through from the ${stages[at - 1].name}.`}</p>
      {readOnly ? (
        <ul className="bg-white rounded-2xl shadow-soft divide-y divide-brand-line">{inStage.length ? inStage.map((t) => <li key={t.id} className="p-3 font-bold text-brand-ink flex gap-2 items-center"><Trophy size={16} /> {t.name}</li>) : <li className="p-3 text-brand-muted">No teams marked.</li>}</ul>
      ) : (
        <>
          <CheckboxList items={eligible} selected={sel} onChange={setSel} countLabel={`in the ${stage.name}`} disabled={busy} emptyText={at ? `Mark the ${stages[at - 1].name} teams first.` : "Add teams first."} />
          <button type="button" className="btn-primary w-full min-h-[56px] mb-4 flex items-center justify-center gap-2" disabled={busy || !dirty} onClick={save}><Check size={20} /> {dirty ? `Save ${sel.size} teams` : "Saved"}</button>
        </>
      )}
      {(stage.team_ids.length > 1 || matches.length > 0) && (
        <div className="bg-white rounded-2xl shadow-soft p-4 mb-3">
          <h3 className="font-extrabold text-brand-ink mb-2">{stage.name} matches</h3>
          <ul className="divide-y divide-brand-line">
            {matches.map((f) => (
              <li key={f.id} className="flex items-center gap-2 py-2">
                <span className="flex-1 min-w-0"><span className="block font-bold text-brand-ink">{f.team1_name} vs {f.team2_name}</span>
                  <span className="text-sm text-brand-muted">{f.result || (f.auction_status === "completed" ? "Auction done" : f.date ? formatDateDisplay(f.date) : "No date yet")}</span></span>
                {!readOnly && !f.auction_status && <button type="button" className="min-w-[44px] min-h-[44px] grid place-items-center text-[#b42318]" aria-label={`Remove ${f.team1_name} vs ${f.team2_name}`} onClick={() => removeMatch(f)}><Trash2 size={18} /></button>}
                {f.match_slot_id ? <Link to={`/manage?slot=${f.match_slot_id}`} className="btn-secondary min-h-[44px] px-3 grid place-items-center">Open</Link>
                  : !readOnly && <Link to={`/manage/step/setup?fixture=${f.id}`} className="btn-primary min-h-[44px] px-3 grid place-items-center">Set date</Link>}
              </li>
            ))}
          </ul>
          {!readOnly && (canMatch ? (
            <div className="mt-2 space-y-2">
              {["a", "b"].map((side) => (
                <select key={side} className="input-field min-h-[48px]" aria-label={side === "a" ? "First team" : "Second team"} value={pair[side]} onChange={(e) => setPair({ ...pair, [side]: e.target.value })}>
                  <option value="">{side === "a" ? "First team…" : "Second team…"}</option>
                  {inStage.filter((t) => t.id !== pair[side === "a" ? "b" : "a"]).map((t) => <option key={t.id} value={t.id}>{t.name}{played.has(t.id) ? " (has a match)" : ""}</option>)}
                </select>
              ))}
              <button type="button" className="btn-secondary w-full min-h-[48px] flex items-center justify-center gap-2" disabled={busy || !pair.a || !pair.b} onClick={addMatch}><Plus size={18} /> Add match</button>
            </div>
          ) : <p className="text-sm text-brand-muted mt-2">Start the tournament to create its matches.</p>)}
        </div>
      )}
      {!readOnly && <button type="button" className="w-full min-h-[44px] font-bold text-brand-navy flex items-center justify-center gap-2" onClick={() => setEditing(stages.map(({ key: k, name }) => ({ key: k, name })))}><Pencil size={16} /> Change the rounds</button>}
      <ConfirmDialog {...confirmProps} />
    </div>
  );
}
