import { useEffect, useState } from "react";
import toast from "react-hot-toast";
import { Trophy } from "lucide-react";
import api from "../utils/api";
import { TeamsVs } from "./TeamCrest";
import { formatDateDisplay } from "../utils/formatDate";

// The match was played: close it with its result (who won, or tied / no
// result, plus an optional score). On a closed match it changes the result
// or reopens it. See tournament.py close_fixture / reopen_fixture.
export default function CloseMatchDialog({ fixture: f, onClose, onDone }) {
  const closed = !!f.result;
  const [outcome, setOutcome] = useState(f.result_outcome || null);
  const [note, setNote] = useState(f.result_note || "");
  const [busy, setBusy] = useState(null); // "close" | "reopen"
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape" && !busy) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, busy]);

  const options = [
    { key: "team1", label: `${f.team1_name} won` },
    { key: "team2", label: `${f.team2_name} won` },
    { key: "tie", label: "Tied" },
    { key: "no_result", label: "No result" },
  ];

  const save = async () => {
    if (!outcome) return toast.error("Pick who won — or tied / no result");
    setBusy("close");
    try {
      const res = await api.post(`/admin/tournament/fixtures/${f.id}/close`, { outcome, note: note.trim() });
      toast.success(`${closed ? "Result changed" : "Match closed"} · ${res.data.result}`);
      onDone();
    } catch (err) {
      toast.error(err.response?.data?.error || "Couldn't close the match");
      setBusy(null);
    }
  };

  const reopen = async () => {
    setBusy("reopen");
    try {
      await api.post(`/admin/tournament/fixtures/${f.id}/reopen`);
      toast.success("Match reopened");
      onDone();
    } catch (err) {
      toast.error(err.response?.data?.error || "Couldn't reopen the match");
      setBusy(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-brand-navy/50" onClick={() => !busy && onClose()}>
      <div role="dialog" aria-modal="true" aria-labelledby="close-match-title"
        className="w-full sm:max-w-md bg-white rounded-t-3xl sm:rounded-3xl p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))] shadow-soft-lg"
        onClick={(e) => e.stopPropagation()}>
        <h2 id="close-match-title" className="text-lg font-black text-brand-ink flex items-center gap-2">
          <Trophy size={20} className="text-brand-gold" /> {closed ? "Change the result" : "Close this match"}
        </h2>
        <p className="text-xs font-bold text-brand-muted mt-1">{formatDateDisplay(f.date)}{f.time ? ` · ${f.time}` : ""}</p>
        <TeamsVs a={f.team1_name} b={f.team2_name} />
        {closed && <p className="text-sm text-gray-700 mt-1">Now: <b className="text-pitch-700">{f.result}</b></p>}

        <p className="block text-sm font-bold text-gray-700 mt-2" id="close-outcome">Result</p>
        <div className="grid grid-cols-2 gap-2 my-2" role="radiogroup" aria-labelledby="close-outcome">
          {options.map((o) => (
            <button key={o.key} type="button" role="radio" aria-checked={outcome === o.key} onClick={() => setOutcome(o.key)}
              className={`min-h-[48px] px-3 rounded-2xl text-sm font-bold break-words ${outcome === o.key ? "bg-brand-navy text-white" : "bg-gray-100 text-gray-700"}`}>
              {o.label}
            </button>
          ))}
        </div>
        <label className="block text-sm font-bold text-gray-700 mt-2" htmlFor="close-note">Score <span className="font-normal text-brand-muted">(optional)</span></label>
        <input id="close-note" className="input-field mt-1" maxLength={100} value={note}
          onChange={(e) => setNote(e.target.value)} placeholder="e.g. by 20 runs · by 3 wickets" />

        <ul className="text-sm text-gray-700 mt-3 space-y-1 list-disc pl-5">
          <li>Moves to <b>Results</b> and counts as played in its group.</li>
          <li>Attendance and the auction teams <b>stay as they are</b>.</li>
        </ul>

        <div className="grid gap-2 mt-4">
          <button type="button" disabled={!!busy} onClick={save}
            className="min-h-[52px] rounded-2xl bg-brand-gold text-brand-navy font-extrabold disabled:opacity-60">
            {busy === "close" ? "Saving…" : closed ? "Save the new result" : "Close match"}
          </button>
          {closed && (
            <button type="button" disabled={!!busy} onClick={reopen}
              className="min-h-[48px] rounded-2xl border-2 border-brand-line text-brand-ink bg-white font-extrabold disabled:opacity-60">
              {busy === "reopen" ? "Reopening…" : "Reopen — clear the result"}
            </button>
          )}
          <button type="button" disabled={!!busy} onClick={onClose} className="min-h-[44px] rounded-2xl text-brand-muted font-bold">Cancel</button>
        </div>
      </div>
    </div>
  );
}
