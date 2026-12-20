import { useEffect, useRef } from "react";
import { Link } from "react-router-dom";
import { CalendarDays, ChevronRight, Eye, LayoutList, UserPlus, X, CalendarPlus, CalendarX, Trophy } from "lucide-react";
import { TeamsVs } from "./TeamCrest";
import { groupLabel } from "../utils/groupLabel";
import { formatDateDisplay } from "../utils/formatDate";

const ICONS = { schedule: CalendarDays, players: UserPlus, thisweek: LayoutList, watch: Eye, suggest: CalendarPlus, calloff: CalendarX, close: Trophy };

// Bottom sheet (centred on laptops) with what you can do for one match.
// Actions without a `to` (e.g. call off) are handed to onAction(key).
export default function MatchActionsSheet({ fixture: f, actions, onClose, onAction }) {
  const first = useRef(null);
  useEffect(() => {
    first.current?.focus();
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-brand-navy/50" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label={`${f.team1_name} vs ${f.team2_name}`}
        className="w-full sm:max-w-md bg-white rounded-t-3xl sm:rounded-3xl p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))] shadow-soft-lg"
        onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-2">
          <p className="text-xs font-bold text-brand-muted">
            {groupLabel(f.group)} · Match {f.match_number}
            {f.date ? ` · ${formatDateDisplay(f.date)}${f.time ? ` · ${f.time}` : ""}` : " · not scheduled yet"}
          </p>
          <button type="button" onClick={onClose} aria-label="Close" className="-mt-1 -mr-1 w-10 h-10 grid place-items-center rounded-full hover:bg-brand-ground">
            <X size={18} />
          </button>
        </div>
        <TeamsVs a={f.team1_name} b={f.team2_name} />
        <div className="mt-3 space-y-2">
          {actions.map((a, i) => {
            const Icon = ICONS[a.key] || ChevronRight;
            const inner = (
              <>
                <span className={`w-10 h-10 shrink-0 rounded-full grid place-items-center ${a.disabled ? "bg-gray-100 text-gray-400" : a.danger ? "bg-[#fce8e6] text-[#a1251b]" : "bg-brand-gold text-brand-navy"}`}><Icon size={18} /></span>
                <span className="flex-1 min-w-0">
                  <span className={`block font-extrabold ${a.disabled ? "text-gray-400" : a.danger ? "text-[#a1251b]" : "text-brand-ink"}`}>{a.label}</span>
                  {a.note && <span className="block text-xs text-brand-muted">{a.note}</span>}
                </span>
                {!a.disabled && <ChevronRight size={18} className="text-brand-muted shrink-0" />}
              </>
            );
            const cls = "w-full flex items-center gap-3 text-left rounded-2xl border border-brand-line px-3 min-h-[60px] py-2";
            if (a.disabled) return <div key={a.key} className={`${cls} bg-gray-50`} aria-disabled="true">{inner}</div>;
            if (!a.to) {
              return (
                <button key={a.key} ref={i === 0 ? first : undefined} type="button" onClick={() => onAction?.(a.key)}
                  className={`${cls} ${a.danger ? "hover:bg-[#fdf3f2]" : "hover:bg-brand-ground"}`}>{inner}</button>
              );
            }
            return (
              <Link key={a.key} ref={i === 0 ? first : undefined} to={a.to} onClick={onClose} className={`${cls} hover:bg-brand-ground`}>{inner}</Link>
            );
          })}
        </div>
      </div>
    </div>
  );
}
