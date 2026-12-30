import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import toast from "react-hot-toast";
import api from "../../../utils/api";
import CaptainPicker from "../../../components/CaptainPicker";
import GroupBoard from "../../../components/GroupBoard";
import PlayerDropdown from "../../../components/PlayerDropdown";
import { LoadingState } from "../../../components/LoadingState";
import { Shell, Question, Big, BigLink, Card } from "../../../components/Guided";
import { CATEGORY_ORDER } from "../../../utils/categories";
import { groupName } from "../../../utils/week";
import { EMPTY_DRAFT, choiceOf, choose, lineupChanges, lineupView } from "../../../utils/lineup";
import { PasteList, NewPlayer } from "./LineupTools";
import QuickAddPlayer from "../../../components/QuickAddPlayer";
import { AlertTriangle, Check, ClipboardPaste, Gavel, UserPlus, Wand2 } from "lucide-react";

const VIEWS = [["available", "In"], ["none", "No answer"], ["not_available", "Out"]];
const FIELD = "w-full min-h-[52px] rounded-xl border border-brand-line bg-white px-3 font-bold text-brand-navy disabled:opacity-60";

const BAR = "flex-1 min-h-[52px] rounded-xl border-2 font-extrabold px-2 disabled:opacity-45";

// Everything between setting up a match and its auction, on one screen: the two
// captains, the players, their groups, then close. Nothing is sent until Save
// or Close, and only the admin's own changes (utils/lineup.js) are, so answers
// arriving meanwhile still show.
export default function LineupStep({ match, reload }) {
  const navigate = useNavigate();
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [captainList, setCaptainList] = useState([]);
  const [pickingCaptain, setPickingCaptain] = useState(null); // null | 0 | 1
  const [panel, setPanel] = useState(null); // null | "paste" | "new"
  const [suggestion, setSuggestion] = useState(null);
  const [confirm, setConfirm] = useState(false);
  const [present, setPresent] = useState(false);
  const [busy, setBusy] = useState(false);
  const closeBox = useRef(null);
  const url = `/admin/match/${match.slot_id}`;

  const load = useCallback(() => api.get(`${url}/playing`).then((r) => { setData(r.data); setError(null); })
    .catch((err) => setError(err.response?.data?.error || "Couldn't load the players")), [url]);
  useEffect(() => { load(); const t = setInterval(load, 15000); return () => clearInterval(t); }, [load]);
  useEffect(() => { api.get("/admin/captains").then((r) => setCaptainList(r.data || [])).catch(() => toast.error("Couldn't load the captains")); }, []);

  const view = useMemo(() => data && lineupView(data, draft), [data, draft]);
  const pending = useMemo(() => (data ? lineupChanges(data, draft) : { count: 0 }), [data, draft]);
  useEffect(() => {
    if (!pending.count) return undefined;
    const warn = (e) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [pending.count]);

  if (error && !data) return <Shell stepKey="votes" match={match}><Card>{error}</Card></Shell>;
  if (!data) return <Shell stepKey="votes" match={match}><LoadingState /></Shell>;

  const { locked } = data;
  const { captains, everyone, playing, sitting, counts, odd, noGroup, todo, ready } = view;
  const off = busy || locked;
  // Any edit makes an open suggestion or confirm out of date.
  const edit = (fn) => { setDraft(fn); setSuggestion(null); setConfirm(false); };
  // A brand-new player added on the spot (search, paste or New player): reload, then tick them.
  const addedNew = async (p) => { await load(); edit((d) => ({ ...d, answers: { ...d.answers, [p.id]: "available" } })); };
  const byId = (ids) => everyone.filter((p) => ids.includes(p.id));
  const place = (ids, value, usual) => edit((d) => choose(d, byId(ids), value === "remove" ? "" : value, usual));
  const setCaptain = (i, id) => edit((d) => ({ ...d, captains: captains.map((c, n) => (n === i ? id : c === id ? "" : c)) }));
  const tick = (value) => (next, was) => edit((d) => {
    const on = everyone.filter((p) => next.has(p.id) && !was.has(p.id));
    const gone = everyone.filter((p) => was.has(p.id) && !next.has(p.id));
    // Unticked in a group's own list: back where they were, if that was
    // another group; otherwise out of this match.
    const undo = (x) => (value && x.saved.answer === "available" && x.saved.category && x.saved.category !== value ? x.saved.category
      : x.saved.answer === "not_available" ? "out" : "");
    let out = value ? choose(d, on, value) : { ...d, answers: { ...d.answers, ...Object.fromEntries(on.map((p) => [p.id, "available"])) } };
    gone.forEach((p) => { out = choose(out, [p], undo(p)); });
    return out;
  });
  const items = everyone.map((p) => ({ ...p, category: p.group, note: p.group ? groupName(p.group) : "No group yet" }));
  const rowDropdown = (p) => (
    <select aria-label={`${p.name}: playing and group`} value={choiceOf(p)} disabled={off}
      onChange={(e) => place([p.id], e.target.value)}
      className="w-[9.75rem] min-h-[44px] rounded-xl border border-brand-line bg-white pl-2 text-sm font-bold text-brand-navy">
      <option value="">No answer</option>
      {choiceOf(p) === "in" && <option value="in">In — pick group</option>}
      {CATEGORY_ORDER.map((c) => <option key={c} value={c}>{groupName(c)}</option>)}
      <option value="sit">Sits out</option>
      <option value="out">Out</option>
    </select>
  );

  const suggest = async () => {
    setBusy(true);
    try {
      const players = Object.fromEntries(playing.map((p) => [p.id, p.group]));
      setSuggestion((await api.post(`${url}/pool/suggest`, { players })).data);
    } catch (err) {
      toast.error(err.response?.data?.error || "Couldn't work out a suggestion");
    } finally { setBusy(false); }
  };
  const applySuggestion = () => {
    const list = suggestion.changes;
    edit((d) => list.reduce((out, c) => choose(out, byId([c.id]), c.to === "sit_out" ? "sit" : c.to), d));
  };
  const save = async (close) => {
    setBusy(true);
    try {
      const body = { ...pending.body, ...(close ? { captains, close: true, mark_present: present } : {}) };
      const res = await api.put(`${url}/playing`, body);
      toast.success(res.data.message);
      setDraft(EMPTY_DRAFT); setConfirm(false);
      await Promise.all([load(), reload()]);
      if (close) navigate(`/manage/step/start?slot=${match.slot_id}`, { state: { captainsSet: true } });
    } catch (err) {
      toast.error(err.response?.data?.error || "Couldn't save — your choices are still here, try again");
      setConfirm(false);
      if (err.response?.status === 409) load();
    } finally { setBusy(false); }
  };

  const captainChoices = [...captainList];
  data.captains.forEach((c) => { if (!captainChoices.some((x) => x.id === c.id)) captainChoices.push(c); });
  const mayClose = data.can_close || data.closed;
  const askClose = () => { setConfirm(true); setTimeout(() => closeBox.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 50); };
  const goText = data.closed ? "Go to the auction" : "Close the list and go to the auction";

  return (
    <Shell stepKey="votes" match={match}>
      <Question hint={locked ? "The auction has been created, so the captains, players and groups can't change." : "Pick from the dropdowns until every group is even, then close. Group changes are for this match only."}>Who's playing, in which group?</Question>

      <Card className={captains[0] && captains[1] ? "" : "ring-2 ring-amber-300"}>
        <h3 className="font-black text-brand-ink mb-2">1 · Captains</h3>
        <div className="grid sm:grid-cols-2 gap-2">
          {[0, 1].map((i) => (
            <label key={i} className="block">
              <span className="block text-sm font-bold text-brand-muted mb-1">{data.teams[i] || `Captain ${i ? "B" : "A"}`}</span>
              <select className={FIELD} disabled={off} value={captains[i] || ""} onChange={(e) => (e.target.value === "+" ? setPickingCaptain(i) : setCaptain(i, e.target.value))}>
                <option value="">Pick a captain…</option>
                {captainChoices.map((c) => <option key={c.id} value={c.id}>{c.name}{c.team_name ? ` · ${c.team_name}` : ""}</option>)}
                <option value="+">Someone else…</option>
              </select>
            </label>
          ))}
        </div>
      </Card>

      <h3 className="font-black text-brand-ink mb-2">2 · Players</h3>
      <div className="mb-3">
        <PlayerDropdown label={`Pick players · ${playing.length + sitting.length} in`} people={items} disabled={off}
          selected={new Set(everyone.filter((p) => p.inMatch).map((p) => p.id))} onChange={tick(null)}
          views={VIEWS} viewOf={(p) => p.answer || "none"} renderExtra={rowDropdown}
          renderNoMatch={locked ? undefined : (q) => <QuickAddPlayer key={q} initialName={q} onAdded={addedNew} />} />
      </div>
      {!locked && (
        <div className="grid grid-cols-2 gap-2 mb-3">
          {[["paste", "Paste a list", ClipboardPaste], ["new", "New player", UserPlus]].map(([key, text, Icon]) => (
            <button key={key} type="button" aria-expanded={panel === key} className="min-h-[52px] rounded-2xl bg-white shadow-soft font-bold text-brand-navy flex items-center justify-center gap-2" onClick={() => setPanel(panel === key ? null : key)}><Icon size={18} /> {text}</button>
          ))}
        </div>
      )}
      {panel === "paste" && <PasteList people={everyone} onFound={(list) => edit((d) => ({ ...d, answers: { ...d.answers, ...Object.fromEntries(list.map((p) => [p.id, "available"])) } }))} onAdded={addedNew} onClose={() => setPanel(null)} />}
      {panel === "new" && <NewPlayer onClose={() => setPanel(null)} onAdded={addedNew} />}

      <h3 className="font-black text-brand-ink mb-2">3 · Groups</h3>
      <div className="grid grid-cols-5 gap-1.5 mb-2" aria-label="Players in each group" aria-live="polite">
        {CATEGORY_ORDER.map((g) => (
          // Tap a count to jump to that group's list below.
          <a key={g} href={`#group-${g}`} onClick={(e) => { e.preventDefault(); document.getElementById(`group-${g}`)?.scrollIntoView({ behavior: "smooth", block: "start" }); }}
            className={`bg-white rounded-2xl shadow-soft py-2 px-0.5 text-center ${counts[g] % 2 ? "ring-2 ring-red-500" : ""}`}>
            <span className="block font-display font-extrabold text-3xl leading-none tabular-nums text-brand-navy">{counts[g]}</span>
            <span className="block mt-1 text-[11px] font-bold leading-tight text-brand-ink">{groupName(g)}</span>
            <span className={`block text-xs font-extrabold ${counts[g] % 2 ? "text-[#b42318]" : "text-pitch-700"}`}>{counts[g] % 2 ? "odd" : "even"}</span>
          </a>
        ))}
      </div>
      <p className="text-center font-bold text-brand-ink mb-3">{playing.length} players{playing.length % 2 ? "" : ` · ${playing.length / 2} a side`}</p>

      {!locked && (odd.length > 0 || noGroup.length > 0) && !suggestion && <div className="mb-3"><Big kind="white" onClick={suggest} disabled={busy}><Wand2 size={20} /> Make it even for me</Big></div>}
      {suggestion && (
        <Card className="ring-2 ring-brand-gold">
          <h3 className="font-black text-brand-ink mb-1">Suggested — {suggestion.changes.length} change{suggestion.changes.length === 1 ? "" : "s"}</h3>
          <ul className="space-y-1 mb-1">
            {suggestion.changes.map((c) => <li key={c.id} className="text-brand-ink"><b>{c.name}</b> {c.to === "sit_out" ? "sits out this match" : <>→ {groupName(c.to)}{c.from && <span className="text-brand-muted"> (from {groupName(c.from)})</span>}</>}</li>)}
          </ul>
          <Big onClick={applySuggestion}><Check size={20} /> Use this</Big>
          <Big kind="white" onClick={() => setSuggestion(null)}>No, I'll choose</Big>
        </Card>
      )}

      <GroupBoard players={playing} disabled={off} showEmpty onMove={place} onExtra={place}
        extra={[["sit", "Sits out this match"], ["usual", "Back to usual group"], ["out", "Not playing (Out)"], ["remove", "Remove from this match"]]}
        renderAdd={locked ? null : (g) => (
          <PlayerDropdown compact label={`Add to ${groupName(g)}`} title={`Players in ${groupName(g)}`} startGroup={g} people={items} disabled={off}
            selected={new Set(playing.filter((p) => p.group === g).map((p) => p.id))} onChange={tick(g)}
            views={VIEWS} viewOf={(p) => p.answer || "none"}
            renderNoMatch={(q) => <QuickAddPlayer key={q} initialName={q} onAdded={addedNew} />} />
        )} />
      {sitting.length > 0 && (
        <Card>
          <h3 className="font-black text-brand-ink mb-2">Sitting out this match · {sitting.length}</h3>
          <div className="flex flex-wrap gap-2">
            {sitting.map((p) => <button key={p.id} type="button" disabled={off} onClick={() => edit((d) => ({ ...d, sits: { ...d.sits, [p.id]: false } }))} className="min-h-[44px] px-3 rounded-xl bg-gray-100 text-brand-ink font-bold">{p.name} <span className="text-brand-muted font-semibold">· bring back</span></button>)}
          </div>
        </Card>
      )}

      {locked ? <BigLink to={`/manage/step/start?slot=${match.slot_id}`}>Go to the auction</BigLink> : (
        <div ref={closeBox} className="scroll-mt-20"><Card className={ready ? "ring-2 ring-pitch-200" : ""}>
          <h3 className="font-black text-brand-ink mb-1">4 · {data.closed ? "Auction" : "Close the list"}</h3>
          {ready ? <p className="font-bold text-pitch-700 flex items-center gap-2"><Check size={18} strokeWidth={3} /> Ready — every group is even</p> : (
            <ul className="space-y-1">{todo.map((t) => <li key={t} className="flex items-start gap-2 font-bold text-[#7a4f00]"><AlertTriangle size={18} className="shrink-0 mt-0.5" /> {t}</li>)}</ul>
          )}
          {!mayClose ? (
            <p className="text-brand-muted mt-2">A full admin closes the list. Save your changes for them.</p>
          ) : !confirm ? (
            <Big disabled={!ready || busy} onClick={askClose}><Gavel size={20} /> {goText}</Big>
          ) : (
            <div className="mt-3" role="group" aria-label="Confirm">
              <p className="text-brand-ink"><b>{playing.length} players</b> go into the auction.{!data.closed && " Nobody else can answer after this; you can still change the list until the auction is created."}</p>
              {data.can_close && !data.attendance_saved && (
                <label className="flex items-center gap-3 min-h-[48px] font-bold text-brand-ink"><input type="checkbox" className="h-6 w-6 shrink-0" checked={present} onChange={(e) => setPresent(e.target.checked)} /> Also mark attendance: these {playing.length} present (not the captains)</label>
              )}
              <Big onClick={() => save(true)} disabled={busy}>{busy ? "Saving…" : data.closed ? "Yes, go to the auction" : "Yes, close the list"}</Big>
              <Big kind="white" onClick={() => setConfirm(false)} disabled={busy}>Not yet</Big>
            </div>
          )}
        </Card></div>
      )}

      {!locked && !confirm && (
        <div className="sticky bottom-20 lg:bottom-4 z-10 bg-white rounded-2xl shadow-soft-lg border border-brand-line p-3 mb-3">
          <p className={`text-sm font-bold ${ready ? "text-pitch-700" : "text-[#7a4f00]"}`} aria-live="polite">
            {playing.length} in · {ready ? "ready, every group is even" : todo[todo.length - 1]}
          </p>
          {(pending.count > 0 || (ready && mayClose)) && (
            <div className="flex gap-2 mt-2">
              {pending.count > 0 && <button type="button" disabled={busy} onClick={() => save(false)} className={`${BAR} bg-white text-brand-navy border-brand-navy`}>{busy ? "Saving…" : `Save ${pending.count}`}</button>}
              {ready && mayClose && <button type="button" disabled={busy} onClick={askClose} className={`${BAR} bg-brand-gold text-brand-navy border-brand-gold`}>{data.closed ? "To the auction" : "Close the list"}</button>}
            </div>
          )}
        </div>
      )}
      {!pending.count && <BigLink to={`/manage?slot=${match.slot_id}`} kind="white">Back to This week</BigLink>}

      {pickingCaptain !== null && <CaptainPicker excludeId={captains[1 - pickingCaptain]} onCancel={() => setPickingCaptain(null)}
        onPick={(p) => { setCaptainList((l) => (l.some((x) => x.id === p.id) ? l : [...l, p])); setCaptain(pickingCaptain, p.id); setPickingCaptain(null); }} />}
    </Shell>
  );
}
