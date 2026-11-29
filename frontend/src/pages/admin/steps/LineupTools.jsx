import { useState } from "react";
import toast from "react-hot-toast";
import api from "../../../utils/api";
import { Big, Card } from "../../../components/Guided";
import { CATEGORY_ORDER } from "../../../utils/categories";
import { groupName } from "../../../utils/week";
import { matchNames } from "../../../utils/nameMatch";
import { X } from "lucide-react";

export function PasteList({ people, onFound, onClose }) {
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
          <p className="font-bold text-pitch-700">{result.found.length} ticked — check the groups below.</p>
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

export function NewPlayer({ onAdded, onClose }) {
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
