import { useCallback, useEffect, useMemo, useState } from "react";
import toast from "react-hot-toast";
import api from "../../../utils/api";
import CheckboxList from "../../../components/CheckboxList";
import CategoryTag from "../../../components/CategoryTag";
import { LoadingState } from "../../../components/LoadingState";
import { Shell, Question, Big, BigLink, Card } from "../../../components/Guided";
import { CATEGORY_ORDER } from "../../../utils/categories";
import { groupName } from "../../../utils/week";
import { matchNames } from "../../../utils/nameMatch";
import { ClipboardPaste, UserPlus, X } from "lucide-react";

const VIEWS = [["all", "Everyone"], ["available", "In"], ["none", "No answer"], ["not_available", "Out"]];

// Step 2: one tick list for the whole squad. Only the admin's own changes are
// kept in `draft` (id -> answer), so votes arriving meanwhile still show.
export default function PlayingStep({ match, reload }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [draft, setDraft] = useState({});
  const [view, setView] = useState("all");
  const [panel, setPanel] = useState(null); // null | "paste" | "new"
  const [saving, setSaving] = useState(false);
  const url = `/admin/match/${match.slot_id}/playing`;

  const load = useCallback(() => api.get(url).then((r) => { setData(r.data); setError(null); })
    .catch((err) => setError(err.response?.data?.error || "Couldn't load the players")), [url]);
  useEffect(() => { load(); const t = setInterval(load, 15000); return () => clearInterval(t); }, [load]);

  const people = useMemo(() => (data?.people || []).filter((p) => !p.is_captain), [data]);
  const answerOf = useCallback((p) => (p.id in draft ? draft[p.id] : p.answer), [draft]);
  const changes = people.filter((p) => p.id in draft && draft[p.id] !== p.answer);
  const setAnswer = (id, answer) => setDraft((d) => ({ ...d, [id]: answer }));
  useEffect(() => {
    if (!changes.length) return undefined;
    const warn = (e) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [changes.length]);

  const inPool = people.filter((p) => answerOf(p) === "available");
  const items = people.filter((p) => view === "all" || (answerOf(p) || "none") === view)
    .map((p) => ({ ...p, note: p.category ? groupName(p.category) : "No group yet" }));
  const selected = useMemo(() => new Set(people.filter((p) => answerOf(p) === "available").map((p) => p.id)), [people, answerOf]);
  const onTicks = (next) => setDraft((d) => {
    const out = { ...d };
    people.forEach((p) => {
      const was = selected.has(p.id), now = next.has(p.id);
      // Unticking clears the answer (unless they had said Out to begin with).
      if (was !== now) out[p.id] = now ? "available" : p.answer === "not_available" ? "not_available" : null;
    });
    return out;
  });

  const save = async () => {
    setSaving(true);
    try {
      const res = await api.put(url, { changes: changes.map((p) => ({ user_id: p.id, availability: draft[p.id] })) });
      toast.success(res.data.message);
      setDraft({});
      await load(); reload();
    } catch (err) {
      toast.error(err.response?.data?.error || "Couldn't save — your ticks are still here, try again");
    } finally {
      setSaving(false);
    }
  };

  if (error && !data) return <Shell stepKey="votes" match={match}><Card>{error}</Card></Shell>;
  if (!data) return <Shell stepKey="votes" match={match}><LoadingState /></Shell>;
  const locked = data.locked;

  return (
    <Shell stepKey="votes" match={match}>
      <Question hint={locked ? "The auction has been created, so this list can't change." : "Tick everyone who's playing, then Save once. Players' own votes show up here by themselves."}>Who's playing?</Question>
      {data.captains.length > 0 && (
        <p className="text-sm text-brand-muted mb-3">Captains (not ticked here): <b className="text-brand-ink">{data.captains.map((c) => c.name).join(" and ")}</b></p>
      )}

      <div className="flex flex-wrap gap-1.5 mb-3" aria-label="Players in each group">
        {[...CATEGORY_ORDER, null].map((cat) => {
          const n = inPool.filter((p) => (p.category || null) === cat).length;
          if (!n) return null;
          return <span key={cat || "none"} className="inline-flex items-center gap-1.5 bg-white rounded-full shadow-soft px-2.5 py-1 text-sm font-extrabold">
            <CategoryTag category={cat} /> {n}{(n % 2 === 1 || !cat) && <span className="text-[#7a4f00]">{cat ? "odd" : "no group"}</span>}
          </span>;
        })}
      </div>

      {!locked && (
        <div className="grid grid-cols-2 gap-2 mb-3">
          <button type="button" className="min-h-[52px] rounded-2xl bg-white shadow-soft font-bold text-brand-navy flex items-center justify-center gap-2" onClick={() => setPanel(panel === "paste" ? null : "paste")}><ClipboardPaste size={18} /> Paste a list</button>
          <button type="button" className="min-h-[52px] rounded-2xl bg-white shadow-soft font-bold text-brand-navy flex items-center justify-center gap-2" onClick={() => setPanel(panel === "new" ? null : "new")}><UserPlus size={18} /> New player</button>
        </div>
      )}
      {panel === "paste" && <PasteList people={people} onFound={(list) => setDraft((d) => ({ ...d, ...Object.fromEntries(list.map((p) => [p.id, "available"])) }))} onClose={() => setPanel(null)} />}
      {panel === "new" && <NewPlayer onClose={() => setPanel(null)} onAdded={async (p) => { await load(); setAnswer(p.id, "available"); }} />}

      <div className="flex gap-2 mb-3 overflow-x-auto" role="group" aria-label="Show">
        {VIEWS.map(([key, label]) => {
          const n = key === "all" ? people.length : people.filter((p) => (answerOf(p) || "none") === key).length;
          return <button key={key} type="button" aria-pressed={view === key} onClick={() => setView(key)}
            className={`flex-1 min-w-[5rem] min-h-[44px] px-2 rounded-xl font-bold text-sm ${view === key ? "bg-brand-navy text-white" : "bg-white text-gray-700 shadow-soft"}`}>{label} {n}</button>;
        })}
      </div>

      <CheckboxList items={items} selected={selected} onChange={onTicks} countLabel="in" disabled={saving || locked}
        renderExtra={(p) => {
          const out = answerOf(p) === "not_available";
          return <button type="button" disabled={saving || locked} aria-pressed={out} onClick={() => setAnswer(p.id, out ? null : "not_available")}
            className={`min-h-[44px] px-3 rounded-xl font-bold ${out ? "bg-[#fce8e6] text-[#a1251b]" : "bg-gray-100 text-brand-muted"}`}>Out</button>;
        }} />

      {!locked && changes.length > 0 ? (
        <div className="sticky bottom-20 lg:bottom-4 z-10">
          <Big onClick={save} disabled={saving}>{saving ? "Saving…" : `Save ${changes.length} change${changes.length > 1 ? "s" : ""} · ${inPool.length} in`}</Big>
        </div>
      ) : <BigLink to={`/manage?slot=${match.slot_id}`}>Done</BigLink>}
    </Shell>
  );
}

function PasteList({ people, onFound, onClose }) {
  const [text, setText] = useState("");
  const [result, setResult] = useState(null);
  const find = () => { const r = matchNames(text, people); onFound(r.found); setResult(r); };
  const choose = (i, p) => { onFound([p]); setResult((r) => ({ found: [...r.found, p], unsure: r.unsure.filter((_, n) => n !== i) })); };
  return (
    <Card>
      <div className="flex items-center justify-between mb-2">
        <h3 className="font-extrabold text-brand-ink">Paste the names from WhatsApp</h3>
        <button type="button" onClick={onClose} aria-label="Close" className="min-w-[44px] min-h-[44px] grid place-items-center"><X size={18} /></button>
      </div>
      <textarea className="input-field min-h-[120px]" placeholder={"1. Srikanth\n2. Ravi\n3. Mahesh"} aria-label="Names, one per line" value={text} onChange={(e) => setText(e.target.value)} />
      <Big onClick={find} disabled={!text.trim()}>Find and tick them</Big>
      {result && (
        <div className="mt-3">
          <p className="font-bold text-pitch-700">{result.found.length} ticked — check the list below, then Save.</p>
          {result.unsure.map((u, i) => (
            <div key={`${u.text}-${i}`} className="mt-3">
              <p className="font-bold text-brand-ink">“{u.text}” — {u.candidates.length ? "which one?" : "not on the player list (use New player)"}</p>
              <div className="flex flex-wrap gap-2 mt-1">
                {u.candidates.map((p) => <button key={p.id} type="button" onClick={() => choose(i, p)} className="min-h-[44px] px-3 rounded-xl bg-[#fff3d1] text-[#7a4f00] font-bold">{p.name} ({p.team_code})</button>)}
              </div>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

function NewPlayer({ onAdded, onClose }) {
  const [name, setName] = useState("");
  const [category, setCategory] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(null);
  const add = async () => {
    setBusy(true);
    try {
      const res = await api.post("/admin/players", { name, auto_code: true, auction_category: category });
      setDone({ name: res.data.player.name, code: res.data.player.team_code, password: res.data.default_password });
      setName(""); setCategory("");
      await onAdded(res.data.player);
    } catch (err) {
      toast.error(err.response?.data?.error || "Couldn't add the player");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card>
      <div className="flex items-center justify-between mb-2">
        <h3 className="font-extrabold text-brand-ink">Add a new player</h3>
        <button type="button" onClick={onClose} aria-label="Close" className="min-w-[44px] min-h-[44px] grid place-items-center"><X size={18} /></button>
      </div>
      <input className="input-field min-h-[48px] mb-3" placeholder="Player's name" aria-label="Player's name" value={name} onChange={(e) => setName(e.target.value)} />
      <div className="grid grid-cols-2 gap-2" role="group" aria-label="Usual group">
        {CATEGORY_ORDER.map((c) => <button key={c} type="button" aria-pressed={category === c} onClick={() => setCategory(c)}
          className={`min-h-[48px] rounded-xl border-2 font-bold text-sm ${category === c ? "border-brand-navy bg-[#eef2f8]" : "border-brand-line"}`}>{groupName(c)}</button>)}
      </div>
      <Big onClick={add} disabled={busy || !name.trim() || !category}>{busy ? "Adding…" : "Add and tick"}</Big>
      {done && <p className="mt-3 font-bold text-pitch-700">{done.name} added and ticked — remember to Save. Login {done.code}, password {done.password} (they choose a new one at first login).</p>}
    </Card>
  );
}
