import { useEffect } from "react";
import { Link } from "react-router-dom";
import Navbar from "./Navbar";
import { Check, X } from "lucide-react";
import { STEP_KEYS, STEP_TITLES, computeSteps, wasShared } from "../utils/week";

// Building blocks of the guided "This week" screens (GuidedSteps.jsx and
// pages/admin/steps/*).

// `part` = [n, total] for a step that is itself several screens (Set up the
// match): without it the header said "Step 1 of 5" through five screens in a
// row and felt stuck.
export function Shell({ stepKey, match, part, children }) {
  useEffect(() => { window.scrollTo(0, 0); }, [stepKey]); // each step opens at its top
  const n = STEP_KEYS.indexOf(stepKey) + 1;
  const steps = match ? computeSteps(match, { shared: wasShared(match.slot_id) }) : [];
  const back = match ? `/manage?slot=${match.slot_id}` : "/manage";
  return (
    <div className="min-h-screen bg-brand-ground">
      <Navbar />
      <div className="bg-brand-navy text-white">
        <div className="max-w-xl mx-auto px-4 pt-3 pb-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-bold text-white/80">Step {n} of {STEP_KEYS.length}{match ? ` · ${match.label}` : ""}</span>
            <Link to={back} className="flex items-center gap-1 text-sm font-bold text-white/80 min-h-[44px] px-2 -mr-2"><X size={18} /> Close</Link>
          </div>
          <h1 className="font-display font-extrabold text-[30px] uppercase tracking-wide leading-none">{STEP_TITLES[stepKey]}</h1>
          {part && steps.length === 0 && (
            <div className="flex items-center gap-2 mt-3">
              <div className="flex gap-1 flex-1" aria-hidden="true">
                {Array.from({ length: part[1] }, (_, i) => (
                  <span key={i} className={`flex-1 h-1.5 rounded-full ${i < part[0] - 1 ? "bg-pitch-400" : i === part[0] - 1 ? "bg-brand-gold" : "bg-white/20"}`} />
                ))}
              </div>
              <span className="text-xs font-bold text-white/80 shrink-0">{part[0]} of {part[1]}</span>
            </div>
          )}
          {steps.length > 0 && (
            <div className="flex gap-1 mt-3" aria-hidden="true">
              {steps.map((s) => (
                <span key={s.key} className={`flex-1 h-1.5 rounded-full ${s.done ? "bg-pitch-400" : s.key === stepKey ? "bg-brand-gold" : "bg-white/20"}`} />
              ))}
            </div>
          )}
        </div>
      </div>
      <div className="max-w-xl mx-auto px-4 py-5">{children}</div>
    </div>
  );
}

export const Question = ({ children, hint }) => (
  <>
    <h2 className="text-2xl font-black text-brand-ink leading-tight text-balance">{children}</h2>
    {hint && <p className="text-brand-muted mt-1.5 mb-4">{hint}</p>}
    {!hint && <div className="h-4" />}
  </>
);

export function Pick({ selected, onClick, children, note }) {
  return (
    <button type="button" onClick={onClick} aria-pressed={!!selected}
      className={`w-full flex items-center gap-3 text-left rounded-2xl border-2 px-4 min-h-[56px] py-2.5 mb-2 font-bold text-brand-ink transition-colors duration-150 ${
        selected ? "border-brand-navy bg-[#eef2f8]" : "border-brand-line bg-white hover:border-gray-300"}`}>
      <span className="flex-1">{children}{note && <span className="block text-sm font-semibold text-brand-muted">{note}</span>}</span>
      {selected && <Check size={20} className="text-brand-navy" strokeWidth={3} />}
    </button>
  );
}

export function Big({ kind = "green", children, ...rest }) {
  const cls = {
    green: "bg-brand-gold text-brand-navy border-brand-gold",
    white: "bg-white text-brand-navy border-brand-navy",
    red: "bg-white text-[#a1251b] border-[#f3c4bf]",
  }[kind];
  return (
    <button type="button" {...rest}
      className={`w-full min-h-[56px] rounded-2xl border-2 font-extrabold text-lg mt-3 flex items-center justify-center gap-2 px-4 transition-transform duration-150 active:scale-[0.98] disabled:opacity-45 disabled:active:scale-100 ${cls}`}>
      {children}
    </button>
  );
}

export function BigLink({ to, kind = "green", children }) {
  const cls = kind === "green" ? "bg-brand-gold text-brand-navy border-brand-gold" : "bg-white text-brand-navy border-brand-navy";
  return (
    <Link to={to} className={`w-full min-h-[56px] rounded-2xl border-2 font-extrabold text-lg mt-3 flex items-center justify-center gap-2 px-4 ${cls}`}>
      {children}
    </Link>
  );
}

export const Card = ({ children, className = "" }) => <div className={`bg-white rounded-2xl shadow-soft p-4 mb-3 ${className}`}>{children}</div>;
