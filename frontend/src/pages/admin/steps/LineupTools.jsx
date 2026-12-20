import { useState } from "react";
import { Big, Card } from "../../../components/Guided";
import QuickAddPlayer from "../../../components/QuickAddPlayer";
import { matchNames, pastedName } from "../../../utils/nameMatch";
import { UserPlus, X } from "lucide-react";

export function PasteList({ people, onFound, onAdded, onClose }) {
  const [text, setText] = useState("");
  const [result, setResult] = useState(null);
  const [adding, setAdding] = useState(null); // index of the name being added as new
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
              <p className="font-bold text-brand-ink">“{u.text}” — {u.candidates.length ? "which one?" : "not on the player list"}</p>
              <div className="flex flex-wrap gap-2 mt-1">
                {u.candidates.map((p) => <button key={p.id} type="button" onClick={() => choose(i, p)} className="min-h-[44px] px-3 rounded-xl bg-[#fff3d1] text-[#7a4f00] font-bold">{p.name} ({p.team_code})</button>)}
                {adding !== i && (
                  <button type="button" onClick={() => setAdding(i)} className="min-h-[44px] px-3 rounded-xl border-2 border-brand-navy text-brand-navy font-bold inline-flex items-center gap-1.5">
                    <UserPlus size={16} /> {u.candidates.length ? "None of these — add as new" : "Add as new player"}
                  </button>
                )}
              </div>
              {adding === i && (
                <div className="mt-2">
                  <QuickAddPlayer initialName={pastedName(u.text)} autoFocus onCancel={() => setAdding(null)} onAdded={onAdded} />
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

export function NewPlayer({ onAdded, onClose }) {
  return (
    <Card>
      <div className="flex justify-end -mb-2">
        <button type="button" onClick={onClose} aria-label="Close" className="min-w-[44px] min-h-[44px] grid place-items-center"><X size={18} /></button>
      </div>
      <QuickAddPlayer onAdded={onAdded} autoFocus />
    </Card>
  );
}
