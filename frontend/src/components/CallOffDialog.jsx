import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import toast from "react-hot-toast";
import { CalendarX } from "lucide-react";
import api from "../utils/api";
import { TeamsVs } from "./TeamCrest";
import { formatDateDisplay } from "../utils/formatDate";

const REASONS = ["Not enough players", "Rain", "Ground not available"];

// Call a scheduled match off (match day, not enough players…) and put it
// back in its group for a new date. See tournament.py call_off_fixture.
export default function CallOffDialog({ fixture: f, onClose, onDone }) {
  const navigate = useNavigate();
  const [reason, setReason] = useState(REASONS[0]);
  const [busy, setBusy] = useState(null); // "now" | "later"
  const input = useRef(null);
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape" && !busy) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, busy]);

  const callOff = async (pickNow) => {
    if (!reason.trim()) { input.current?.focus(); return toast.error("Say why the match is called off"); }
    setBusy(pickNow ? "now" : "later");
    try {
      const res = await api.post(`/admin/tournament/fixtures/${f.id}/call-off`, { reason: reason.trim() });
      const n = res.data.attendance_reversed;
      toast.success(`Called off${n ? ` · attendance taken back for ${n}` : ""}`);
      if (pickNow) navigate(`/manage/step/setup?fixture=${f.id}`);
      else onDone();
    } catch (err) {
      toast.error(err.response?.data?.error || "Couldn't call the match off");
      setBusy(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-brand-navy/50" onClick={() => !busy && onClose()}>
      <div role="dialog" aria-modal="true" aria-labelledby="calloff-title"
        className="w-full sm:max-w-md bg-white rounded-t-3xl sm:rounded-3xl p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))] shadow-soft-lg"
        onClick={(e) => e.stopPropagation()}>
        <h2 id="calloff-title" className="text-lg font-black text-brand-ink flex items-center gap-2">
          <CalendarX size={20} className="text-[#a1251b]" /> Call off this match?
        </h2>
        <p className="text-xs font-bold text-brand-muted mt-1">{formatDateDisplay(f.date)}{f.time ? ` · ${f.time}` : ""}</p>
        <TeamsVs a={f.team1_name} b={f.team2_name} />

        <label className="block text-sm font-bold text-gray-700 mt-2" htmlFor="calloff-reason">Why?</label>
        <div className="flex flex-wrap gap-2 my-2">
          {REASONS.map((r) => (
            <button key={r} type="button" aria-pressed={reason === r} onClick={() => setReason(r)}
              className={`min-h-[40px] px-3 rounded-full text-sm font-bold ${reason === r ? "bg-brand-navy text-white" : "bg-gray-100 text-gray-700"}`}>{r}</button>
          ))}
        </div>
        <input id="calloff-reason" ref={input} className="input-field" maxLength={200} value={reason}
          onChange={(e) => setReason(e.target.value)} placeholder="Or type the reason" />

        <ul className="text-sm text-gray-700 mt-3 space-y-1 list-disc pl-5">
          <li>Goes back to <b>Not scheduled yet</b> in the same group.</li>
          <li>Attendance marked for this day is <b>taken back</b> — it doesn't count.</li>
          <li>The new date gets <b>fresh voting and a fresh auction</b>; today's teams stay only as history.</li>
        </ul>

        <div className="grid gap-2 mt-4">
          <button type="button" disabled={!!busy} onClick={() => callOff(true)}
            className="min-h-[52px] rounded-2xl bg-brand-gold text-brand-navy font-extrabold disabled:opacity-60">
            {busy === "now" ? "Calling off…" : "Call off & pick a new date"}
          </button>
          <button type="button" disabled={!!busy} onClick={() => callOff(false)}
            className="min-h-[48px] rounded-2xl border-2 border-[#f3c6c1] text-[#a1251b] bg-white font-extrabold disabled:opacity-60">
            {busy === "later" ? "Calling off…" : "Call off — pick a date later"}
          </button>
          <button type="button" disabled={!!busy} onClick={onClose} className="min-h-[44px] rounded-2xl text-brand-muted font-bold">Keep the match</button>
        </div>
      </div>
    </div>
  );
}
