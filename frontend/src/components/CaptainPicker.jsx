import { useEffect, useMemo, useState } from "react";
import toast from "react-hot-toast";
import api from "../utils/api";
import CredentialsCard from "./CredentialsCard";
import { LoadingState } from "./LoadingState";
import { Search, X } from "lucide-react";

// Pick a captain from everyone. Choosing a player makes them a captain (their
// login stays the same), so no one has to open the People page first.
// `anyone` (vice-captains) skips the promotion; "Add a new captain" creates one.
export default function CaptainPicker({ excludeId, onPick, onCancel, onClear, anyone = false, title = "Choose a captain" }) {
  const [people, setPeople] = useState(null);
  const [q, setQ] = useState("");
  const [promote, setPromote] = useState(null);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState(null); // a captain just created, with their login
  useEffect(() => {
    api.get("/admin/players").then((r) => setPeople(r.data || [])).catch(() => { toast.error("Couldn't load the players"); setPeople([]); });
  }, []);
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (people || []).filter((p) => p.id !== excludeId && (p.role === "captain" || p.role === "player")
      && (!t || p.name.toLowerCase().includes(t) || p.team_code.toLowerCase().includes(t)))
      .sort((a, b) => (a.role !== "captain") - (b.role !== "captain") || a.name.localeCompare(b.name));
  }, [people, q, excludeId]);

  const makeCaptain = async () => {
    setBusy(true);
    try {
      await api.put(`/admin/players/${promote.id}`, { role: "captain" });
      toast.success(`${promote.name} is now a captain`);
      onPick({ ...promote, role: "captain" });
    } catch (err) {
      toast.error(err.response?.data?.error || "Couldn't make them a captain");
    } finally {
      setBusy(false);
    }
  };

  const addNew = async () => {
    setBusy(true);
    try {
      const res = await api.post("/admin/players", { name: q.trim(), auto_code: true });
      const p = res.data.player;
      if (!anyone) await api.put(`/admin/players/${p.id}`, { role: "captain" });
      setMade({ ...p, role: anyone ? "player" : "captain", password: res.data.password || res.data.default_password });
    } catch (err) {
      toast.error(err.response?.data?.error || "Couldn't add them");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-end sm:items-center justify-center" onClick={onCancel}>
      <div className="bg-white w-full max-w-md rounded-t-3xl sm:rounded-3xl p-4 max-h-[85vh] flex flex-col" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="Choose a captain">
        <div className="flex items-center justify-between">
          <h3 className="text-xl font-black text-brand-ink">{made ? `${made.name} added` : promote ? `Make ${promote.name} a captain?` : title}</h3>
          <button type="button" onClick={onCancel} aria-label="Close" className="min-w-[44px] min-h-[44px] grid place-items-center"><X size={20} /></button>
        </div>
        {made ? (
          <>
            <CredentialsCard name={made.name} team_code={made.team_code} password={made.password} className="my-3" />
            <button type="button" className="btn-primary min-h-[52px] w-full" onClick={() => onPick(made)}>Done</button>
          </>
        ) : promote ? (
          <>
            <p className="text-brand-muted my-3">They keep the same login and can bid in auctions. They can still be picked as a player in other matches.</p>
            <button type="button" className="btn-primary min-h-[52px] w-full" disabled={busy} onClick={makeCaptain}>{busy ? "Saving…" : "Yes, make captain"}</button>
            <button type="button" className="btn-secondary min-h-[52px] w-full mt-2" onClick={() => setPromote(null)}>Back</button>
          </>
        ) : (
          <>
            <div className="relative my-2">
              <Search size={18} className="absolute left-3 top-1/2 -translate-y-1/2 text-brand-muted" aria-hidden="true" />
              <input className="input-field pl-10 min-h-[48px]" placeholder="Name or code" aria-label="Find a person" value={q} onChange={(e) => setQ(e.target.value)} />
            </div>
            <ul className="overflow-y-auto divide-y divide-brand-line">
              {!people ? <LoadingState /> : shown.map((p) => (
                <li key={p.id}>
                  <button type="button" className="w-full text-left min-h-[52px] py-2 px-1" onClick={() => (anyone || p.role === "captain" ? onPick(p) : setPromote(p))}>
                    <span className="font-bold text-brand-ink">{p.name}</span>
                    <span className="text-sm text-brand-muted"> · {p.role === "captain" ? p.team_name || "Captain" : "Player"}</span>
                  </button>
                </li>
              ))}
            </ul>
            {people && q.trim().length > 1 && !people.some((p) => p.name.toLowerCase() === q.trim().toLowerCase()) && (
              <button type="button" className="btn-secondary min-h-[48px] w-full mt-2" disabled={busy} onClick={addNew}>{busy ? "Adding…" : `Add “${q.trim()}” as a new ${anyone ? "player" : "captain"}`}</button>
            )}
            {onClear && <button type="button" className="min-h-[44px] w-full mt-1 font-bold text-[#b42318]" disabled={busy} onClick={onClear}>Clear</button>}
          </>
        )}
      </div>
    </div>
  );
}
