import { useState } from "react";
import toast from "react-hot-toast";
import api from "../../utils/api";
import { Plus, X } from "lucide-react";

export const nextGroupName = (groups) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").find((c) => !groups.includes(c)) || `G${groups.length + 1}`;

// "+ Group" wherever groups are listed. Suggests the next letter; any name works.
export default function AddGroup({ tournamentId, groups, onAdded, className = "" }) {
  const [name, setName] = useState(null); // null = closed
  const [busy, setBusy] = useState(false);
  const add = async () => {
    setBusy(true);
    try {
      const res = await api.post(`/admin/tournaments/${tournamentId}/groups`, { name });
      toast.success(`Group ${res.data.group} added`);
      setName(null);
      onAdded(res.data.group, res.data);
    } catch (err) {
      toast.error(err.response?.data?.error || "Couldn't add the group");
    } finally {
      setBusy(false);
    }
  };
  if (name === null) {
    return (
      <button type="button" onClick={() => setName(nextGroupName(groups))}
        className={`shrink-0 px-4 min-h-[48px] rounded-xl border-2 border-dashed border-brand-navy text-brand-navy bg-white font-bold text-sm inline-flex items-center justify-center gap-1 ${className}`}>
        <Plus size={16} /> Group
      </button>
    );
  }
  return (
    <span className={`shrink-0 inline-flex items-center gap-1 ${className}`}>
      <input className="input-field w-28 min-h-[48px]" aria-label="New group's name" value={name} maxLength={12}
        onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); if (name.trim() && !busy) add(); } }} />
      <button type="button" className="btn-primary min-h-[48px] px-3" disabled={busy || !name.trim()} onClick={add}>{busy ? "…" : "Add"}</button>
      <button type="button" className="min-w-[44px] min-h-[44px] grid place-items-center" aria-label="Cancel adding a group" onClick={() => setName(null)}><X size={18} /></button>
    </span>
  );
}
