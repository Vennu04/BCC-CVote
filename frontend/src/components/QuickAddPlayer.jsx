import { useState } from "react";
import toast from "react-hot-toast";
import { UserPlus } from "lucide-react";
import api from "../utils/api";
import { CATEGORY_ORDER } from "../utils/categories";
import { groupName } from "../utils/week";
import CredentialsCard from "./CredentialsCard";

// Add a brand-new player on the spot, without leaving the screen: the name
// is filled in from what the admin typed or pasted, and one tap on their
// usual group creates them (login code made up automatically) and hands the
// new player to onAdded — the caller ticks them for the match.
export default function QuickAddPlayer({ initialName = "", onAdded, onCancel, autoFocus = false }) {
  const [name, setName] = useState(initialName);
  const [busy, setBusy] = useState(null); // the group being saved
  const [done, setDone] = useState(null);

  const add = async (category) => {
    const clean = name.trim();
    if (!clean) return toast.error("Type the player's name first");
    setBusy(category);
    try {
      const res = await api.post("/admin/players", { name: clean, auto_code: true, auction_category: category });
      const p = res.data.player;
      setDone({ name: p.name, group: category, code: p.team_code, password: (res.data.password || res.data.default_password) });
      // Also as a toast: in a search list this box disappears as soon as the
      // new player matches the search, and the login details shouldn't.
      toast.success(`${p.name} added and ticked · login ${p.team_code} · password ${res.data.password || res.data.default_password}`, { duration: 9000 });
      await onAdded?.(p);
    } catch (err) {
      toast.error(err.response?.data?.error || "Couldn't add the player");
    } finally {
      setBusy(null);
    }
  };

  if (done) {
    return (
      <CredentialsCard name={done.name} team_code={done.code} password={done.password}
        title={`✓ ${done.name} added to ${groupName(done.group)} and ticked`}
        note="Shown only now — send it to them; they choose a new password at first login. Remember to Save." />
    );
  }

  return (
    <div className="rounded-2xl border-2 border-dashed border-brand-navy/40 bg-white p-3">
      <p className="font-extrabold text-brand-ink flex items-center gap-2"><UserPlus size={18} /> Add a new player</p>
      <input className="input-field min-h-[48px] mt-2" placeholder="Player's name" aria-label="New player's name"
        value={name} onChange={(e) => setName(e.target.value)} autoFocus={autoFocus} maxLength={60} />
      <p className="text-sm text-brand-muted mt-2 mb-1.5">Tap their usual group to add and tick them:</p>
      <div className="grid grid-cols-2 gap-2" role="group" aria-label="Usual group">
        {CATEGORY_ORDER.map((c) => (
          <button key={c} type="button" disabled={!!busy || !name.trim()} onClick={() => add(c)}
            className="min-h-[48px] rounded-xl border-2 border-brand-line font-bold text-sm text-brand-ink hover:border-brand-navy disabled:opacity-50">
            {busy === c ? "Adding…" : groupName(c)}
          </button>
        ))}
      </div>
      {onCancel && <button type="button" onClick={onCancel} className="w-full min-h-[44px] mt-1 text-sm font-bold text-brand-muted">Not now</button>}
    </div>
  );
}
