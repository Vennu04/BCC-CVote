import { useCallback, useEffect, useMemo, useState } from "react";
import toast from "react-hot-toast";
import api from "../utils/api";
import CheckboxList from "./CheckboxList";
import { LoadingState } from "./LoadingState";
import { Check, Plus } from "lucide-react";

// Tick who turned up for one match, one Save. After an auction it can be
// narrowed to either captain's team; before one it lists who said they'd play.
export default function AttendanceTaker({ windowId, onSaved }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [selected, setSelected] = useState(new Set());
  const [original, setOriginal] = useState(new Set());
  const [guests, setGuests] = useState([]);
  const [team, setTeam] = useState("all");
  const [saving, setSaving] = useState(false);

  const show = useCallback((d) => {
    const now = new Set(d.people.filter((p) => p.present).map((p) => p.id));
    setData(d); setSelected(now); setOriginal(now); setGuests([]);
  }, []);
  useEffect(() => {
    let alive = true;
    setData(null); setError(null); setTeam("all");
    api.get("/admin/attendance/match", { params: { window_id: windowId } })
      .then((r) => alive && show(r.data))
      .catch((err) => alive && setError(err.response?.data?.error || "Couldn't load this match"));
    return () => { alive = false; };
  }, [windowId, show]);

  const everyone = useMemo(() => (data ? [...data.people, ...guests] : [])
    .map((p) => ({ ...p, note: p.is_captain ? "Captain" : p.guest || p.added ? "Added" : null })), [data, guests]);
  const items = team === "all" ? everyone : everyone.filter((p) => p.team === team || p.guest);
  const dirty = selected.size !== original.size || [...selected].some((id) => !original.has(id));
  useEffect(() => {
    if (!dirty) return undefined;
    const warn = (e) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const addGuest = (id) => {
    const p = data.others.find((o) => o.id === id);
    if (!p) return;
    setGuests((g) => [...g, { ...p, guest: true }]);
    setSelected((s) => new Set(s).add(id));
  };
  const save = async () => {
    setSaving(true);
    try {
      const ids = everyone.map((p) => p.id);
      const res = await api.put("/admin/attendance/match", {
        window_id: windowId,
        present: ids.filter((i) => selected.has(i)),
        // Someone added by hand and then unticked was simply never here; only
        // people on the match's own list count as absent.
        absent: everyone.filter((p) => !selected.has(p.id) && !p.guest && !p.added).map((p) => p.id),
        removed: everyone.filter((p) => !selected.has(p.id) && p.added).map((p) => p.id),
      });
      toast.success(res.data.message);
      show(res.data.attendance);
      onSaved?.();
    } catch (err) {
      toast.error(err.response?.data?.error || "Couldn't save — nothing was lost, try again");
    } finally {
      setSaving(false);
    }
  };

  if (error) return <div className="bg-white rounded-2xl shadow-soft p-4 mb-3">{error}</div>;
  if (!data) return <LoadingState />;
  const guestIds = new Set(guests.map((g) => g.id));
  return (
    <div>
      {data.saved && <p className="text-sm font-bold text-pitch-700 mb-2">Saved before — change it and save again any time.</p>}
      {data.teams.length > 0 && (
        <div className="flex gap-2 mb-3 overflow-x-auto" role="group" aria-label="Team">
          {[{ key: "all", name: "Everyone" }, ...data.teams].map((t) => (
            <button key={t.key} type="button" aria-pressed={team === t.key} onClick={() => setTeam(t.key)}
              className={`flex-1 min-w-[6rem] min-h-[48px] px-3 rounded-2xl font-bold ${team === t.key ? "bg-brand-navy text-white" : "bg-white text-gray-700 shadow-soft"}`}>{t.name}</button>
          ))}
        </div>
      )}
      <CheckboxList items={items} selected={selected} onChange={setSelected} countLabel="present" disabled={saving}
        emptyText="Nobody is down to play this match yet. Add people below." />
      <label className="flex items-center gap-2 bg-white rounded-2xl shadow-soft px-4 mb-3">
        <Plus size={18} className="text-brand-navy shrink-0" aria-hidden="true" />
        <select className="flex-1 min-h-[52px] bg-transparent font-bold text-brand-navy" value="" aria-label="Add someone who isn't listed" onChange={(e) => addGuest(e.target.value)}>
          <option value="">Add someone who isn't listed…</option>
          {data.others.filter((o) => !guestIds.has(o.id)).map((o) => <option key={o.id} value={o.id}>{o.name} ({o.team_code})</option>)}
        </select>
      </label>
      <div className="sticky bottom-20 lg:bottom-4 z-10">
        <button type="button" onClick={save} disabled={saving || (!dirty && data.saved)}
          className="w-full min-h-[56px] rounded-2xl bg-brand-gold text-brand-navy font-extrabold text-lg flex items-center justify-center gap-2 shadow-soft-lg disabled:bg-[#e6e9ee] disabled:text-brand-muted">
          <Check size={20} /> {saving ? "Saving…" : !dirty && data.saved ? "Saved ✓" : `Save · ${selected.size} present, ${everyone.filter((p) => !selected.has(p.id) && !p.guest && !p.added).length} absent`}
        </button>
      </div>
    </div>
  );
}
