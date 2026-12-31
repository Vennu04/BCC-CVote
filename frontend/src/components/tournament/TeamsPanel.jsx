import { useEffect, useMemo, useState } from "react";
import toast from "react-hot-toast";
import api from "../../utils/api";
import AddGroup from "./AddGroup";
import CaptainPicker from "../CaptainPicker";
import CheckboxList from "../CheckboxList";
import ConfirmDialog from "../ConfirmDialog";
import { useConfirm } from "../../hooks/useConfirm";
import { groupLabel } from "../../utils/groupLabel";
import { Copy, ListChecks, Plus, Trash2 } from "lucide-react";

const fail = (err, text) => toast.error(err.response?.data?.error || text);

// Teams of one tournament with their captains. Three ways to add: new, tick
// from past teams, or copy from another tournament.
export default function TeamsPanel({ tournament, teams, onChange, readOnly, startWith = null }) {
  const [adding, setAdding] = useState(startWith); // null | new | tick | copy
  const [picking, setPicking] = useState(null); // {team, field}
  const [busy, setBusy] = useState(false);
  const { confirmProps, requestConfirm } = useConfirm();
  const base = `/admin/tournaments/${tournament.id}`;
  const reload = () => api.get(`/tournaments/${tournament.id}`).then((r) => onChange(r.data));

  const setPerson = async (team, field, id) => {
    setBusy(true);
    try {
      await api.put(`/admin/tournament/teams/${team.id}`, { [field]: id });
      await reload();
    } catch (err) { fail(err, "Couldn't save"); } finally { setBusy(false); setPicking(null); }
  };
  const remove = (team) => requestConfirm(`Take ${team.name} out of this tournament?`, async () => {
    try {
      await api.delete(`/admin/tournament/teams/${team.id}`);
      await reload();
    } catch (err) { fail(err, "Couldn't remove the team"); }
  });
  const done = (data, message) => { onChange(data); toast.success(message); };
  const sorted = [...teams].sort((a, b) => a.name.localeCompare(b.name));

  return (
    <div>
      {!readOnly && (
        <div className="grid grid-cols-3 gap-2 mb-3">
          {[["new", "New team", Plus], ["tick", "Past teams", ListChecks], ["copy", "Copy", Copy]].map(([key, label, Icon]) => (
            <button key={key} type="button" aria-pressed={adding === key} onClick={() => setAdding(adding === key ? null : key)}
              className={`min-h-[60px] rounded-2xl font-bold text-sm flex flex-col items-center justify-center gap-1 ${adding === key ? "bg-brand-navy text-white" : "bg-white shadow-soft text-brand-navy"}`}><Icon size={18} /> {label}</button>
          ))}
        </div>
      )}
      {adding === "new" && <NewTeam base={base} tournament={tournament} onChange={onChange} onDone={done} />}
      {adding === "tick" && <PastTeams base={base} teams={teams} onDone={(d, m) => { done(d, m); setAdding(null); }} />}
      {adding === "copy" && <CopyTeams base={base} tournament={tournament} onDone={(d, m) => { done(d, m); setAdding(null); }} />}

      <h3 className="font-extrabold text-brand-ink mb-2">{teams.length} team{teams.length === 1 ? "" : "s"}
        {teams.length > 0 && <span className="font-semibold text-brand-muted"> · {teams.filter((t) => t.captain_id).length} with a captain</span>}</h3>
      {teams.length === 0 ? <p className="bg-white rounded-2xl shadow-soft p-4 text-brand-muted">No teams yet. Add some above.</p> : (
        <ul className="bg-white rounded-2xl shadow-soft divide-y divide-brand-line mb-3">
          {sorted.map((t) => (
            <li key={t.id} className="p-3">
              <div className="flex items-center gap-2">
                <span className="flex-1 min-w-0"><span className="block font-black text-brand-ink truncate">{t.name}</span><span className="text-sm text-brand-muted">{groupLabel(t.group)}</span></span>
                {!readOnly && <button type="button" onClick={() => remove(t)} aria-label={`Remove ${t.name}`} className="min-w-[44px] min-h-[44px] grid place-items-center text-[#b42318]"><Trash2 size={18} /></button>}
              </div>
              <div className="grid grid-cols-2 gap-2 mt-1">
                {[["captain_id", "captain_name", "Captain"], ["vice_captain_id", "vice_captain_name", "Vice-captain"]].map(([field, nameKey, label]) => (
                  <button key={field} type="button" disabled={readOnly || busy} onClick={() => setPicking({ team: t, field })}
                    className={`min-h-[48px] rounded-xl px-3 text-left text-sm ${t[nameKey] || field !== "captain_id" ? "bg-gray-100 text-brand-ink" : "bg-[#fff3d1] text-[#7a4f00]"}`}>
                    <span className="block text-xs font-bold opacity-70">{label}</span><span className="font-bold">{t[nameKey] || (readOnly ? "—" : field === "captain_id" ? "Pick…" : "Optional")}</span>
                  </button>
                ))}
              </div>
              <JerseyField team={t} readOnly={readOnly} onSave={(jersey) => setPerson(t, "jersey", jersey)} />
            </li>
          ))}
        </ul>
      )}
      {picking && <CaptainPicker anyone={picking.field === "vice_captain_id"} title={picking.field === "vice_captain_id" ? "Choose a vice-captain" : "Choose a captain"}
        excludeId={picking.field === "vice_captain_id" ? picking.team.captain_id : picking.team.vice_captain_id}
        onPick={(p) => setPerson(picking.team, picking.field, p.id)} onClear={picking.team[picking.field] ? () => setPerson(picking.team, picking.field, null) : null} onCancel={() => setPicking(null)} />}
      <ConfirmDialog {...confirmProps} />
    </div>
  );
}

function NewTeam({ base, tournament, onChange, onDone }) {
  const [name, setName] = useState("");
  const groups = tournament.groups;
  const [group, setGroup] = useState("");
  const [captain, setCaptain] = useState(null);
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const add = async () => {
    setBusy(true);
    try {
      const res = await api.post(`${base}/teams`, { name, group: group || null, captain_id: captain?.id || null });
      onDone(res.data, `${name.trim()} added`);
      setName(""); setCaptain(null);
    } catch (err) { fail(err, "Couldn't add the team"); } finally { setBusy(false); }
  };
  return (
    <div className="bg-white rounded-2xl shadow-soft p-4 mb-3 space-y-2">
      <input className="input-field min-h-[48px]" placeholder="Team name" aria-label="Team name" value={name} onChange={(e) => setName(e.target.value)} />
      <div className="grid grid-cols-2 gap-2">
        <button type="button" onClick={() => setPicking(true)} className="min-h-[48px] rounded-xl bg-gray-100 font-bold text-brand-ink px-2">{captain ? captain.name : "Captain (optional)"}</button>
        <select className="input-field min-h-[48px]" aria-label="Group" value={group} onChange={(e) => setGroup(e.target.value)}>
          <option value="">No group yet</option>
          {groups.map((g) => <option key={g} value={g}>Group {g}</option>)}
        </select>
      </div>
      <AddGroup tournamentId={tournament.id} groups={groups} onAdded={(g, data) => { onChange(data); setGroup(g); }} />
      <button type="button" className="btn-primary w-full min-h-[48px]" disabled={busy || !name.trim()} onClick={add}>{busy ? "Adding…" : "Add team"}</button>
      {picking && <CaptainPicker onPick={(p) => { setCaptain(p); setPicking(false); }} onCancel={() => setPicking(false)} />}
    </div>
  );
}

function PastTeams({ base, teams, onDone }) {
  const [master, setMaster] = useState(null);
  const [sel, setSel] = useState(new Set());
  const [busy, setBusy] = useState(false);
  useEffect(() => { api.get("/admin/teams").then((r) => setMaster(r.data.teams)).catch(() => { toast.error("Couldn't load past teams"); setMaster([]); }); }, []);
  const items = useMemo(() => { const here = new Set(teams.map((t) => t.team_id)); return (master || []).filter((m) => !here.has(m.id)); }, [master, teams]);
  const add = async () => {
    setBusy(true);
    try {
      const res = await api.post(`${base}/teams/bulk`, { team_ids: [...sel] });
      onDone(res.data, `${sel.size} team${sel.size === 1 ? "" : "s"} added`);
    } catch (err) { fail(err, "Couldn't add the teams"); } finally { setBusy(false); }
  };
  if (!master) return <p className="p-4 text-brand-muted">Loading…</p>;
  return (
    <>
      <CheckboxList items={items} selected={sel} onChange={setSel} disabled={busy} emptyText="Every past team is already here." />
      <button type="button" className="btn-primary w-full min-h-[52px] mb-4" disabled={busy || !sel.size} onClick={add}>{busy ? "Adding…" : `Add ${sel.size} team${sel.size === 1 ? "" : "s"}`}</button>
    </>
  );
}

function CopyTeams({ base, tournament, onDone }) {
  const [list, setList] = useState(null);
  const [sourceId, setSourceId] = useState("");
  const [source, setSource] = useState(null);
  const [mode, setMode] = useState("qualified");
  const [stage, setStage] = useState("");
  const [sel, setSel] = useState(new Set());
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.get("/tournaments").then((r) => {
      const others = r.data.tournaments.filter((t) => t.id !== tournament.id && t.team_count > 0);
      setList(others);
      if (others[0]) setSourceId(others[0].id);
    }).catch(() => setList([]));
  }, [tournament.id]);
  useEffect(() => {
    if (!sourceId) return;
    setSource(null); setSel(new Set());
    api.get(`/tournaments/${sourceId}`).then((r) => {
      setSource(r.data);
      const reached = r.data.tournament.stages.filter((s) => s.team_ids.length);
      setStage(reached[0]?.key || "");
      setMode(reached.length ? "qualified" : "all");
    }).catch(() => toast.error("Couldn't load that tournament"));
  }, [sourceId]);
  if (!list) return <p className="p-4 text-brand-muted">Loading…</p>;
  if (!list.length) return <p className="bg-white rounded-2xl shadow-soft p-4 mb-3 text-brand-muted">No other tournament has teams yet.</p>;
  const reached = source?.tournament.stages.filter((s) => s.team_ids.length) || [];
  const count = !source ? 0 : mode === "all" ? source.teams.length : mode === "selected" ? sel.size : reached.find((s) => s.key === stage)?.team_ids.length || 0;
  const copy = async () => {
    setBusy(true);
    try {
      const res = await api.post(`${base}/clone`, { source_tournament_id: sourceId, mode, stage: mode === "qualified" ? stage : null, team_ids: [...sel] });
      onDone(res.data, `${res.data.copied} team${res.data.copied === 1 ? "" : "s"} copied${res.data.skipped ? `, ${res.data.skipped} already here` : ""}`);
    } catch (err) { fail(err, "Couldn't copy the teams"); } finally { setBusy(false); }
  };
  return (
    <div className="bg-white rounded-2xl shadow-soft p-4 mb-3">
      <label className="block text-sm font-bold text-gray-700 mb-3">From
        <select className="input-field mt-1 min-h-[48px]" value={sourceId} onChange={(e) => setSourceId(e.target.value)}>
          {list.map((t) => <option key={t.id} value={t.id}>{t.name}{t.season ? ` ${t.season}` : ""}</option>)}
        </select>
      </label>
      {!source ? <p className="text-brand-muted">Loading…</p> : (
        <>
          {[["qualified", "Only teams that qualified", !reached.length], ["all", `All ${source.teams.length} teams`], ["selected", "Let me tick them"]].map(([key, label, off]) => (
            <label key={key} className={`flex items-center gap-3 min-h-[48px] font-bold ${off ? "text-gray-400" : "text-brand-ink"}`}>
              <input type="radio" name="copy-mode" className="h-5 w-5" checked={mode === key} disabled={off} onChange={() => setMode(key)} /> {label}{off && " (none marked)"}
            </label>
          ))}
          {mode === "qualified" && reached.length > 0 && (
            <select className="input-field min-h-[48px] my-2" aria-label="Stage" value={stage} onChange={(e) => setStage(e.target.value)}>
              {reached.map((s) => <option key={s.key} value={s.key}>Reached {s.name} ({s.team_ids.length})</option>)}
            </select>
          )}
          {mode === "selected" && <CheckboxList items={source.teams.map((t) => ({ ...t, note: t.captain_name }))} selected={sel} onChange={setSel} />}
          <p className="text-sm text-brand-muted my-2">Captains come along; you can change them after.</p>
          <button type="button" className="btn-primary w-full min-h-[52px]" disabled={busy || !count} onClick={copy}>{busy ? "Copying…" : `Copy ${count} team${count === 1 ? "" : "s"}`}</button>
        </>
      )}
    </div>
  );
}

// The team's jersey colour (e.g. "Orange 🍊"). Added to the teams copied for
// WhatsApp after an auction; an offline import fills it in from the paste.
function JerseyField({ team, readOnly, onSave }) {
  const [value, setValue] = useState(team.jersey || "");
  useEffect(() => setValue(team.jersey || ""), [team.jersey]);
  if (readOnly) return team.jersey ? <p className="text-sm text-brand-muted mt-1">Jersey: <b className="text-brand-ink">{team.jersey}</b></p> : null;
  const changed = value.trim() !== (team.jersey || "");
  return (
    <form className="flex gap-2 mt-2" onSubmit={(e) => { e.preventDefault(); if (changed) onSave(value.trim()); }}>
      <input className="input-field min-h-[44px] flex-1" placeholder="Jersey colour (optional)" aria-label={`${team.name} jersey colour`}
        value={value} maxLength={40} onChange={(e) => setValue(e.target.value)} />
      {changed && <button type="submit" className="btn-primary min-h-[44px] px-4 text-sm">Save</button>}
    </form>
  );
}
