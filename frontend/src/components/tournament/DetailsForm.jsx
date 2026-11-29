// Name, season, dates and format — used when creating and when editing.
export const EMPTY_DETAILS = { name: "", season: "", start_date: "", end_date: "", format: "group_knockout" };
export const detailsOf = (t) => ({ name: t.name || "", season: t.season || "", start_date: t.start_date || "", end_date: t.end_date || "", format: t.format || "group_knockout" });
export const detailsProblem = (f) => (!f.name.trim() ? "Give it a name" : f.start_date && f.end_date && f.end_date < f.start_date ? "The end date is before the start date" : null);

export default function DetailsForm({ value, onChange, disabled }) {
  const set = (k) => (e) => onChange({ ...value, [k]: e.target.value });
  const L = "block text-sm font-bold text-gray-700 mb-3";
  return (
    <fieldset disabled={disabled} className="bg-white rounded-2xl shadow-soft p-4 mb-3">
      <label className={L}>Tournament name
        <input className="input-field mt-1 min-h-[48px]" value={value.name} maxLength={60} placeholder="e.g. BCC Winter Cup" onChange={set("name")} />
      </label>
      <label className={L}>Season or year
        <input className="input-field mt-1 min-h-[48px]" value={value.season} maxLength={20} placeholder="e.g. 2027" onChange={set("season")} />
      </label>
      <div className="grid grid-cols-2 gap-3">
        <label className={L}>Starts<input type="date" className="input-field mt-1 min-h-[48px]" value={value.start_date} onChange={set("start_date")} /></label>
        <label className={L}>Ends<input type="date" className="input-field mt-1 min-h-[48px]" value={value.end_date} onChange={set("end_date")} /></label>
      </div>
      <label className="block text-sm font-bold text-gray-700">Format
        <select className="input-field mt-1 min-h-[48px]" value={value.format} onChange={set("format")}>
          <option value="group_knockout">Group matches, then knockout</option>
          <option value="league">League only</option>
        </select>
      </label>
      {detailsProblem(value) && value.name && <p className="text-sm font-bold text-[#b42318] mt-2">{detailsProblem(value)}</p>}
    </fieldset>
  );
}
