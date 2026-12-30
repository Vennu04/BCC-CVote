import { useEffect, useState } from "react";
import { CATEGORY_ORDER } from "../utils/categories";
import { groupName } from "../utils/week";
import { Check, ChevronDown, ChevronUp, X } from "lucide-react";

// The match's players by group. Each row has a "Move…" dropdown; tick several
// rows to change them together. `onMove(ids, group, usual)` — usual = also
// make it their usual group. extra: [[value, text]] actions besides groups.
// Even groups start folded (nothing to do there); a group that turns odd
// opens by itself unless the admin has folded or opened it by hand.
export default function GroupBoard({ players, onMove, extra = [], onExtra, disabled, allowUsual = true, showEmpty = false, renderAdd }) {
  const [ticked, setTicked] = useState(new Set());
  const [usual, setUsual] = useState(false);
  const [opened, setOpened] = useState({}); // group -> true/false once toggled by hand
  const ids = players.map((p) => p.id).join(",");
  useEffect(() => { // someone who left the list can't stay ticked
    const here = new Set(ids.split(","));
    setTicked((t) => ([...t].every((i) => here.has(i)) ? t : new Set([...t].filter((i) => here.has(i)))));
  }, [ids]);

  const count = (g) => players.filter((p) => p.group === g).length;
  const apply = (list, value) => {
    if (!value) return;
    if (CATEGORY_ORDER.includes(value)) onMove(list, value, usual && allowUsual);
    else onExtra(list, value);
    setTicked(new Set());
    setUsual(false); // never carries over to the next change by accident
  };
  const setMany = (list, on) => setTicked((t) => { const n = new Set(t); list.forEach((p) => (on ? n.add(p.id) : n.delete(p.id))); return n; });
  // What a group would become if the ticked players moved there.
  const after = (g) => count(g) + players.filter((p) => ticked.has(p.id) && p.group !== g).length;

  return (
    <div>
      {[...CATEGORY_ORDER, null].map((g) => {
        const here = players.filter((p) => (p.group || null) === g).sort((a, b) => a.name.localeCompare(b.name));
        if (!here.length && !(g && showEmpty)) return null;
        const odd = !g || here.length % 2 === 1;
        const all = here.every((p) => ticked.has(p.id));
        const key = g || "none";
        const open = here.length === 0 || (opened[key] ?? (odd || here.some((p) => ticked.has(p.id))));
        return (
          <section key={key} id={g ? `group-${g}` : undefined} className={`bg-white rounded-2xl shadow-soft mb-3 overflow-hidden scroll-mt-20 ${odd ? "ring-2 ring-amber-300" : ""}`} aria-label={g ? groupName(g) : "No group"}>
            <div className={`flex items-center gap-2 px-3 py-2 ${open ? "border-b border-brand-line" : ""}`}>
              {here.length > 0 ? (
                <button type="button" aria-expanded={open} onClick={() => setOpened((o) => ({ ...o, [key]: !open }))}
                  className="flex-1 min-w-0 flex items-center gap-1.5 min-h-[44px] text-left font-extrabold text-brand-ink">
                  {open ? <ChevronUp size={18} className="shrink-0 text-brand-muted" /> : <ChevronDown size={18} className="shrink-0 text-brand-muted" />}
                  <span>{g ? groupName(g) : "No group yet"} · {here.length}</span>
                </button>
              ) : (
                <span className="flex-1 min-h-[44px] flex items-center font-extrabold text-brand-ink">{g ? groupName(g) : "No group yet"} · 0</span>
              )}
              <span className={`text-xs font-extrabold ${odd ? "text-[#7a4f00] bg-[#fff3d1] rounded-full px-2 py-0.5" : "text-pitch-700"}`}>{!g ? "needs a group" : odd ? "odd" : "even"}</span>
              {!disabled && open && here.length > 0 && <button type="button" className="min-h-[44px] px-2 text-sm font-bold text-brand-navy" onClick={() => setMany(here, !all)}>{all ? "Untick" : "Tick all"}</button>}
            </div>
            {open && <ul className="divide-y divide-brand-line">
              {here.map((p) => {
                const on = ticked.has(p.id);
                return (
                  <li key={p.id} className={`flex items-center gap-2 pr-2 ${on ? "bg-[#eef2f8]" : ""}`}>
                    <label className="flex-1 min-w-0 flex items-center gap-3 pl-3 py-1.5 min-h-[52px] cursor-pointer">
                      <input type="checkbox" className="peer sr-only" checked={on} disabled={disabled} onChange={() => setMany([p], !on)} />
                      <span aria-hidden="true" className={`w-6 h-6 shrink-0 rounded-lg border-2 grid place-items-center peer-focus-visible:ring-2 peer-focus-visible:ring-brand-gold ${on ? "bg-brand-navy border-brand-navy text-white" : "border-gray-300"}`}>{on && <Check size={15} strokeWidth={3} />}</span>
                      <span className="min-w-0"><span className="block font-bold text-brand-ink break-words">{p.name}</span>
                        {p.home !== p.group && <span className="block text-xs font-semibold text-[#7a4f00]">{p.home ? `usually ${groupName(p.home)}` : "no usual group"}</span>}</span>
                    </label>
                    {/* The section already says which group they're in, so the
                        dropdown only needs to say what it does — that leaves
                        the row's width for the name. */}
                    <select aria-label={`Group for ${p.name}`} disabled={disabled} value="" onChange={(e) => apply([p.id], e.target.value)}
                      className="shrink-0 w-[6.5rem] min-h-[44px] rounded-xl border border-brand-line bg-white pl-2 pr-0 text-sm font-bold text-brand-navy disabled:opacity-60">
                      <option value="">{g ? "Move…" : "Pick…"}</option>
                      {CATEGORY_ORDER.filter((c) => c !== g).map((c) => <option key={c} value={c}>{groupName(c)}</option>)}
                      {extra.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
                    </select>
                  </li>
                );
              })}
            </ul>}
            {g && renderAdd && renderAdd(g)}
          </section>
        );
      })}
      {ticked.size > 0 && !disabled && (
        <div className="fixed bottom-[4.5rem] lg:bottom-4 inset-x-0 z-40 px-4 pointer-events-none">
          <div className="max-w-xl mx-auto bg-brand-navy text-white rounded-2xl shadow-soft-lg p-3 pointer-events-auto">
            <div className="flex items-center gap-2">
              <span className="font-extrabold">{ticked.size} ticked</span>
              <select aria-label="Change ticked players to" value="" onChange={(e) => apply([...ticked], e.target.value)}
                className="flex-1 min-w-0 min-h-[48px] rounded-xl bg-white text-brand-navy font-bold px-2">
                <option value="">Change to…</option>
                {CATEGORY_ORDER.map((c) => <option key={c} value={c}>{groupName(c)} (becomes {after(c)}, {after(c) % 2 ? "odd" : "even"})</option>)}
                {extra.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
              </select>
              <button type="button" aria-label="Untick everyone" onClick={() => setTicked(new Set())} className="min-w-[44px] min-h-[44px] grid place-items-center"><X size={20} /></button>
            </div>
            {allowUsual && <label className="flex items-center gap-2 min-h-[40px] text-sm font-semibold"><input type="checkbox" className="h-5 w-5" checked={usual} onChange={(e) => setUsual(e.target.checked)} /> Also make it their usual group (all future matches)</label>}
          </div>
        </div>
      )}
      {ticked.size > 0 && <div className="h-32" aria-hidden="true" />}
    </div>
  );
}
