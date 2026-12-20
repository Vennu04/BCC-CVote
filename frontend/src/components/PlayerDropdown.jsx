import { useEffect, useRef, useState } from "react";
import CheckboxList from "./CheckboxList";
import { CATEGORY_ORDER } from "../utils/categories";
import { groupName } from "../utils/week";
import { ChevronDown, X } from "lucide-react";

// "Pick players ▾" — opens a list of everyone to tick, narrowed by name, by
// usual group and by what they've said. Ticks go straight to the parent.
// `startGroup` opens it on one group; onChange gets (new ticks, old ticks).
// renderNoMatch(query): offered when a typed name matches nobody.
export default function PlayerDropdown({ label, title = "Pick players", startGroup = "", compact = false, people, selected, onChange, renderExtra, views = [], viewOf, disabled, renderNoMatch }) {
  const [open, setOpen] = useState(false);
  const [group, setGroup] = useState(startGroup);
  const [view, setView] = useState("all");
  const box = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => e.key === "Escape" && setOpen(false);
    document.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden"; // the sheet scrolls, not the page behind it
    box.current?.focus();
    return () => { document.removeEventListener("keydown", onKey); document.body.style.overflow = ""; };
  }, [open]);
  const items = people.filter((p) => (!group || (p.category || "none") === group) && (view === "all" || viewOf(p) === view));
  return (
    <>
      <button type="button" disabled={disabled} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}
        className={`w-full bg-white text-brand-navy flex items-center justify-between disabled:opacity-50 ${compact ? "min-h-[48px] px-3 font-bold border-t border-brand-line" : "min-h-[56px] rounded-2xl border-2 border-brand-navy font-extrabold text-lg px-4"}`}>
        <span>{compact && "+ "}{label}</span><ChevronDown size={compact ? 18 : 22} />
      </button>
      {open && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-end sm:items-center justify-center" onClick={() => setOpen(false)}>
          <div ref={box} tabIndex={-1} role="dialog" aria-modal="true" aria-label={label} onClick={(e) => e.stopPropagation()}
            className="bg-brand-ground w-full max-w-lg rounded-t-3xl sm:rounded-3xl h-[90vh] sm:h-[80vh] flex flex-col outline-none">
            <div className="flex items-center justify-between px-4 pt-3">
              <h3 className="text-xl font-black text-brand-ink">{title}</h3>
              <button type="button" onClick={() => setOpen(false)} aria-label="Close" className="min-w-[44px] min-h-[44px] grid place-items-center"><X size={20} /></button>
            </div>
            <div className="px-4 pb-2 grid grid-cols-2 gap-2">
              <select className="input-field min-h-[48px]" aria-label="Show group" value={group} onChange={(e) => setGroup(e.target.value)}>
                <option value="">All groups</option>
                {CATEGORY_ORDER.map((c) => <option key={c} value={c}>{groupName(c)} ({people.filter((p) => p.category === c).length})</option>)}
                <option value="none">No group</option>
              </select>
              <select className="input-field min-h-[48px]" aria-label="Show answers" value={view} onChange={(e) => setView(e.target.value)}>
                <option value="all">Everyone ({people.length})</option>
                {views.map(([key, text]) => <option key={key} value={key}>{text} ({people.filter((p) => viewOf(p) === key).length})</option>)}
              </select>
            </div>
            <div className="flex-1 overflow-y-auto px-4"><CheckboxList items={items} selected={selected} onChange={(next) => onChange(next, selected)} countLabel="in" renderExtra={renderExtra} renderNoMatch={renderNoMatch} /></div>
            <div className="p-4 safe-bottom"><button type="button" onClick={() => setOpen(false)} className="w-full min-h-[56px] rounded-2xl bg-brand-gold text-brand-navy font-extrabold text-lg">Done · {selected.size} in</button></div>
          </div>
        </div>
      )}
    </>
  );
}
