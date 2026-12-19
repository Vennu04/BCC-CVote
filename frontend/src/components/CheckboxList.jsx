import { useMemo, useState } from "react";
import { Check, Search } from "lucide-react";

// Big-tap tick list used everywhere people are marked in bulk. `selected` is
// a Set of ids kept by the parent, so filtering never loses a tick.
// renderNoMatch(query): what to offer when a typed name matches nobody
// (e.g. adding that person as a new player).
export default function CheckboxList({ items, selected, onChange, countLabel = "ticked", renderExtra, disabled, emptyText = "Nobody here.", renderNoMatch }) {
  const [filter, setFilter] = useState("");
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? items.filter((i) => i.name.toLowerCase().includes(q) || (i.team_code || "").toLowerCase().includes(q)) : items;
  }, [items, filter]);
  const count = items.filter((i) => selected.has(i.id)).length;

  const setMany = (list, on) => {
    const next = new Set(selected);
    list.forEach((i) => (on ? next.add(i.id) : next.delete(i.id)));
    onChange(next);
  };
  const toggle = (id) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id); else next.add(id);
    onChange(next);
  };
  const TOOL = "min-h-[44px] px-3 rounded-xl border border-brand-line bg-white font-bold text-brand-navy text-sm disabled:opacity-50";

  return (
    <div className="bg-white rounded-2xl shadow-soft overflow-hidden mb-3">
      <div className="p-3 border-b border-brand-line space-y-2">
        <div className="relative">
          <Search size={18} className="absolute left-3 top-1/2 -translate-y-1/2 text-brand-muted" aria-hidden="true" />
          <input className="input-field pl-10 min-h-[48px]" placeholder="Type a name to narrow the list" aria-label="Filter names"
            value={filter} onChange={(e) => setFilter(e.target.value)} />
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <span className="flex-1 font-extrabold text-brand-ink tabular-nums" aria-live="polite">{count} / {items.length} {countLabel}</span>
          <button type="button" className={TOOL} disabled={disabled || !shown.length} onClick={() => setMany(shown, true)}>{filter.trim() ? "Select shown" : "Select all"}</button>
          <button type="button" className={TOOL} disabled={disabled || !shown.length} onClick={() => setMany(shown, false)}>{filter.trim() ? "Clear shown" : "Clear all"}</button>
        </div>
      </div>
      {shown.length === 0 ? (
        <div className="p-4">
          <p className="text-brand-muted">{filter.trim() ? `No one matches “${filter.trim()}”.` : emptyText}</p>
          {filter.trim() && renderNoMatch && <div className="mt-3">{renderNoMatch(filter.trim())}</div>}
        </div>
      ) : (
        <ul className="divide-y divide-brand-line">
          {shown.map((i) => {
            const on = selected.has(i.id);
            return (
              <li key={i.id} className={`flex items-center ${on ? "bg-pitch-50" : ""}`}>
                <label className="flex-1 min-w-0 flex items-center gap-3 px-4 py-2 min-h-[56px] cursor-pointer">
                  <input type="checkbox" className="peer sr-only" checked={on} disabled={disabled} onChange={() => toggle(i.id)} />
                  <span className={`w-7 h-7 shrink-0 rounded-lg border-2 grid place-items-center peer-focus-visible:ring-2 peer-focus-visible:ring-brand-gold ${on ? "bg-pitch-600 border-pitch-600 text-white" : "border-gray-300 bg-white"}`} aria-hidden="true">
                    {on && <Check size={18} strokeWidth={3} />}
                  </span>
                  <span className="min-w-0">
                    <span className="block font-bold text-brand-ink truncate">{i.name}</span>
                    {i.note && <span className="block text-sm text-brand-muted">{i.note}</span>}
                  </span>
                </label>
                {renderExtra && <span className="pr-3">{renderExtra(i)}</span>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
