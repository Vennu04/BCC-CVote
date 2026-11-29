import { useState } from "react";
import toast from "react-hot-toast";
import api from "../../utils/api";
import CheckboxList from "../CheckboxList";
import ConfirmDialog from "../ConfirmDialog";
import { useConfirm } from "../../hooks/useConfirm";
import { groupLabel } from "../../utils/groupLabel";
import { Pencil, Plus, Shuffle, X } from "lucide-react";

// Tick teams, tap a group: they all move there. Plus shuffle, add, rename, remove.
export default function GroupAssigner({ tournament, teams, onChange, readOnly }) {
  const [sel, setSel] = useState(new Set());
  const [show, setShow] = useState("all");
  const [count, setCount] = useState(tournament.groups.length);
  const [rename, setRename] = useState(null); // {from, to}
  const [busy, setBusy] = useState(false);
  const { confirmProps, requestConfirm } = useConfirm();
  const base = `/admin/tournaments/${tournament.id}`;
  const groups = tournament.groups;

  const run = async (call, message) => {
    setBusy(true);
    try {
      const res = await call();
      onChange(res.data); setSel(new Set());
      if (message) toast.success(message);
      return true;
    } catch (err) { toast.error(err.response?.data?.error || "Couldn't save"); return false; } finally { setBusy(false); }
  };
  const assign = (group) => run(() => api.post(`${base}/groups/assign`, { assignments: Object.fromEntries([...sel].map((id) => [id, group])) }), `${sel.size} moved to ${groupLabel(group)}`);
  const shuffle = () => requestConfirm(`Shuffle all ${teams.length} teams evenly into ${count} group${count === 1 ? "" : "s"}? Their current groups will change.`,
    () => run(() => api.post(`${base}/groups/auto`, { count }), "Teams shuffled into groups"));
  const nextName = () => "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").find((c) => !groups.includes(c)) || `G${groups.length + 1}`;
  const items = [...teams].filter((t) => show === "all" || (t.group || "none") === show)
    .sort((a, b) => (a.group || "~").localeCompare(b.group || "~") || a.name.localeCompare(b.name))
    .map((t) => ({ ...t, note: groupLabel(t.group) }));
  const unassigned = teams.filter((t) => !t.group).length;

  return (
    <div>
      <div className="flex gap-2 overflow-x-auto mb-3">
        {[["all", `All ${teams.length}`], ...groups.map((g) => [g, `${groupLabel(g)} · ${teams.filter((t) => t.group === g).length}`]), ...(unassigned ? [["none", `No group · ${unassigned}`]] : [])].map(([key, label]) => (
          <button key={key} type="button" aria-pressed={show === key} onClick={() => setShow(key)}
            className={`shrink-0 px-4 min-h-[44px] rounded-xl font-bold text-sm ${show === key ? "bg-brand-navy text-white" : "bg-white shadow-soft text-gray-700"}`}>{label}</button>
        ))}
      </div>
      {readOnly ? (
        <ul className="bg-white rounded-2xl shadow-soft divide-y divide-brand-line">{items.map((t) => <li key={t.id} className="p-3 font-bold text-brand-ink">{t.name} <span className="font-semibold text-brand-muted">· {t.note}</span></li>)}</ul>
      ) : (
        <>
          <CheckboxList items={items} selected={sel} onChange={setSel} disabled={busy} emptyText="No teams here." />
          {sel.size > 0 && (
            <div className="sticky bottom-20 lg:bottom-4 z-10 bg-white rounded-2xl shadow-soft-lg p-3 mb-3">
              <p className="font-extrabold text-brand-ink mb-2">Move {sel.size} to…</p>
              <div className="flex flex-wrap gap-2">
                {groups.map((g) => <button key={g} type="button" disabled={busy} onClick={() => assign(g)} className="btn-primary min-h-[48px] px-4">{groupLabel(g)}</button>)}
                <button type="button" disabled={busy} onClick={() => assign(null)} className="btn-secondary min-h-[48px] px-4">No group</button>
              </div>
            </div>
          )}
          <div className="bg-white rounded-2xl shadow-soft p-4 mb-3">
            <h3 className="font-extrabold text-brand-ink mb-2">Shuffle evenly</h3>
            <div className="flex gap-2">
              <label className="flex items-center gap-2 font-bold text-gray-700">Groups
                <input type="number" min={1} max={26} className="input-field w-20 min-h-[48px]" value={count} onChange={(e) => setCount(Math.max(1, Math.min(26, parseInt(e.target.value, 10) || 1)))} /></label>
              <button type="button" className="btn-secondary flex-1 min-h-[48px] flex items-center justify-center gap-2" disabled={busy || teams.length < count} onClick={shuffle}><Shuffle size={18} /> Shuffle teams</button>
            </div>
          </div>
          <div className="bg-white rounded-2xl shadow-soft p-4">
            <h3 className="font-extrabold text-brand-ink mb-2">Groups</h3>
            <ul className="divide-y divide-brand-line">
              {groups.map((g) => (
                <li key={g} className="flex items-center gap-2 py-1.5">
                  {rename?.from === g ? (
                    <>
                      <input className="input-field flex-1 min-h-[44px]" aria-label="New group name" value={rename.to} maxLength={12} onChange={(e) => setRename({ ...rename, to: e.target.value })} />
                      <button type="button" className="btn-primary min-h-[44px] px-3" disabled={busy || !rename.to.trim()} onClick={async () => { if (await run(() => api.put(`${base}/groups/rename`, rename), "Group renamed")) { setRename(null); setShow("all"); } }}>Save</button>
                      <button type="button" className="min-w-[44px] min-h-[44px] grid place-items-center" aria-label="Cancel" onClick={() => setRename(null)}><X size={18} /></button>
                    </>
                  ) : (
                    <>
                      <span className="flex-1 font-bold text-brand-ink">{groupLabel(g)}</span>
                      <button type="button" className="min-w-[44px] min-h-[44px] grid place-items-center text-brand-navy" aria-label={`Rename ${groupLabel(g)}`} onClick={() => setRename({ from: g, to: g })}><Pencil size={17} /></button>
                      <button type="button" className="min-h-[44px] px-2 font-bold text-[#b42318] disabled:opacity-40" disabled={busy || groups.length === 1}
                        onClick={() => requestConfirm(`Remove ${groupLabel(g)}? It must be empty.`, () => run(() => api.put(`${base}/details`, { groups: groups.filter((x) => x !== g) }), "Group removed"))}>Remove</button>
                    </>
                  )}
                </li>
              ))}
            </ul>
            <button type="button" className="btn-secondary w-full min-h-[48px] mt-2 flex items-center justify-center gap-2" disabled={busy} onClick={() => run(() => api.put(`${base}/details`, { groups: [...groups, nextName()] }), "Group added")}><Plus size={18} /> Add Group {nextName()}</button>
          </div>
        </>
      )}
      <ConfirmDialog {...confirmProps} />
    </div>
  );
}
