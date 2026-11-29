import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import toast from "react-hot-toast";
import api from "../../utils/api";
import Navbar from "../../components/Navbar";
import ManageHeader from "../../components/ManageHeader";
import { LoadingState } from "../../components/LoadingState";
import ConfirmDialog from "../../components/ConfirmDialog";
import DetailsForm, { EMPTY_DETAILS, detailsOf, detailsProblem } from "../../components/tournament/DetailsForm";
import TeamsPanel from "../../components/tournament/TeamsPanel";
import GroupAssigner from "../../components/tournament/GroupAssigner";
import StagesPanel from "../../components/tournament/StagesPanel";
import { useAuth } from "../../context/AuthContext";
import { canDoDestructive } from "../../utils/roles";
import { useConfirm } from "../../hooks/useConfirm";
import { formatDateDisplay } from "../../utils/formatDate";
import { Archive, CalendarDays, ChevronLeft, ChevronRight, ClipboardCheck, Plus, Trophy, Users } from "lucide-react";

const STATUS = {
  draft: ["Draft", "bg-[#fff3d1] text-[#7a4f00]"], active: ["Ongoing", "bg-pitch-50 text-pitch-800"], finished: ["Completed", "bg-gray-100 text-brand-muted"],
};
const Chip = ({ status }) => <span className={`text-xs font-extrabold rounded-full px-2.5 py-1 ${STATUS[status]?.[1]}`}>{STATUS[status]?.[0]}</span>;
const errText = (err, text) => err.response?.data?.error || text;

function Page({ children, subtitle, actions }) {
  return (
    <div className="min-h-screen bg-brand-ground">
      <Navbar />
      <ManageHeader hub="matches" sub="tournaments" subtitle={subtitle} actions={actions} />
      <div className="max-w-2xl mx-auto px-4 py-4">{children}</div>
    </div>
  );
}

export default function Tournaments() {
  const { user } = useAuth();
  const full = canDoDestructive(user);
  const [list, setList] = useState(null);
  const [archived, setArchived] = useState(false);
  useEffect(() => { api.get("/tournaments").then((r) => setList(r.data.tournaments)).catch(() => { toast.error("Couldn't load tournaments"); setList([]); }); }, []);
  if (!list) return <Page><LoadingState /></Page>;
  const current = list.find((t) => t.status === "active");
  const rest = list.filter((t) => t !== current && (archived || !t.archived));
  const Row = ({ t }) => (
    <Link to={`/manage/tournaments/${t.id}`} className="flex items-center gap-3 bg-white rounded-2xl shadow-soft px-4 min-h-[72px] py-3 mb-2">
      <span className="flex-1 min-w-0"><span className="block font-black text-brand-ink">{t.name}</span><span className="text-sm text-brand-muted">{[t.season, `${t.team_count} teams`].filter(Boolean).join(" · ")}</span></span>
      <Chip status={t.status} /><ChevronRight size={18} className="text-brand-muted" />
    </Link>
  );
  return (
    <Page subtitle="Create, run and look back at tournaments"
      actions={full && <Link to="/manage/tournaments/new" className="flex items-center gap-1.5 text-sm font-bold px-4 min-h-[44px] rounded-xl bg-brand-gold text-brand-navy"><Plus size={16} /> New tournament</Link>}>
      {current && (
        <section className="bg-white rounded-2xl shadow-soft p-4 mb-5 ring-[3px] ring-brand-gold">
          <div className="flex items-center gap-2 mb-1"><Trophy size={20} className="text-brand-navy" /><h2 className="flex-1 font-black text-brand-ink text-lg">{current.name}</h2><Chip status="active" /></div>
          <p className="text-sm text-brand-muted mb-3">{[current.season, `${current.team_count} teams`, current.start_date && `from ${formatDateDisplay(current.start_date)}`].filter(Boolean).join(" · ")}</p>
          <div className="grid grid-cols-2 gap-2">
            {[[`/manage/tournaments/${current.id}?tab=teams`, "Teams", Users], [`/manage/tournaments/${current.id}?tab=groups`, "Groups", CalendarDays], ["/manage/players/attendance", "Attendance", ClipboardCheck], [`/manage/tournaments/${current.id}?tab=stages`, "Qualified teams", Trophy]].map(([to, label, Icon]) => (
              <Link key={label} to={to} className="min-h-[56px] rounded-xl bg-brand-navy text-white font-bold flex items-center justify-center gap-2"><Icon size={18} /> {label}</Link>
            ))}
          </div>
        </section>
      )}
      {!current && <p className="bg-[#fff3d1] text-[#7a4f00] font-bold rounded-2xl p-4 mb-4">No tournament is ongoing.</p>}
      {rest.map((t) => <Row key={t.id} t={t} />)}
      {list.some((t) => t.archived) && <button type="button" className="w-full min-h-[44px] font-bold text-brand-navy" onClick={() => setArchived((v) => !v)}>{archived ? "Hide archived" : "Show archived"}</button>}
    </Page>
  );
}

export function NewTournament() {
  const navigate = useNavigate();
  const [form, setForm] = useState(EMPTY_DETAILS);
  const [busy, setBusy] = useState(false);
  const create = async () => {
    setBusy(true);
    try {
      const res = await api.post("/admin/tournaments/draft", form);
      navigate(`/manage/tournaments/${res.data.tournament.id}?setup=2`, { replace: true });
    } catch (err) { toast.error(errText(err, "Couldn't create it")); setBusy(false); }
  };
  return (
    <Page subtitle="Step 1 of 4 · Details">
      <p className="text-brand-muted mb-3">It stays a draft — nobody sees a change until you start it.</p>
      <DetailsForm value={form} onChange={setForm} disabled={busy} />
      <button type="button" className="btn-primary w-full min-h-[56px]" disabled={busy || !!detailsProblem(form)} onClick={create}>{busy ? "Saving…" : "Next: teams"}</button>
    </Page>
  );
}

const TABS = [["details", "Details"], ["teams", "Teams"], ["groups", "Groups"], ["stages", "Qualified"]];

export function TournamentPage() {
  const { id } = useParams();
  const { user } = useAuth();
  const full = canDoDestructive(user);
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  const { confirmProps, requestConfirm } = useConfirm();
  const show = useCallback((d) => { setData(d); setForm(detailsOf(d.tournament)); }, []);
  useEffect(() => { setData(null); api.get(`/tournaments/${id}`).then((r) => show(r.data)).catch((err) => setError(errText(err, "Couldn't load this tournament"))); }, [id, show]);

  if (error) return <Page><p className="bg-white rounded-2xl p-4">{error}</p></Page>;
  if (!data) return <Page><LoadingState /></Page>;
  const { tournament: t, teams } = data;
  const readOnly = t.status === "finished";
  const step = t.status === "draft" ? parseInt(params.get("setup"), 10) || 0 : 0;
  const tabs = TABS.filter(([k]) => k !== "stages" || t.format !== "league");
  const tab = step ? { 1: "details", 2: "teams", 3: "groups", 4: "review" }[step] : tabs.some(([k]) => k === params.get("tab")) ? params.get("tab") : "details";

  const run = async (call, message) => {
    setBusy(true);
    try { const res = await call(); if (res.data.tournament) show(res.data); if (message) toast.success(message); return true; }
    catch (err) { toast.error(errText(err, "Couldn't save")); return false; } finally { setBusy(false); }
  };
  const saveDetails = () => run(() => api.put(`/admin/tournaments/${id}/details`, form), "Saved");
  const start = async () => {
    setBusy(true);
    const url = `/admin/tournaments/${id}/status`;
    try {
      show((await api.put(url, { status: "ongoing" })).data);
      toast.success(`${t.name} has started`); navigate("/manage/tournaments");
    } catch (err) {
      const other = err.response?.data?.ongoing;
      if (!other) toast.error(errText(err, "Couldn't start it"));
      else requestConfirm(`${other.name} is still ongoing. Complete it and start ${t.name}? ${other.name} stays viewable but can't be changed.`, async () => {
        if (await run(() => api.put(url, { status: "ongoing", finish_current: true }), `${t.name} has started`)) navigate("/manage/tournaments");
      });
    } finally { setBusy(false); }
  };
  const go = (n) => setParams({ setup: String(n) });
  const noGroup = teams.filter((x) => !x.group).length, noCaptain = teams.filter((x) => !x.captain_id).length;
  const dirty = JSON.stringify(form) !== JSON.stringify(detailsOf(t));

  return (
    <Page subtitle={step ? `Step ${step} of 4 · ${t.name}` : t.name}>
      <div className="flex items-center gap-2 mb-3">
        <Link to="/manage/tournaments" className="flex items-center gap-1 font-bold text-brand-navy min-h-[44px]"><ChevronLeft size={18} /> All tournaments</Link>
        <span className="flex-1" /><Chip status={t.status} />
      </div>
      {readOnly && <p className="bg-gray-100 rounded-2xl p-3 mb-3 font-bold text-brand-muted">Completed — you can look, but not change it.</p>}
      {!step && (
        <div className="flex gap-2 overflow-x-auto mb-4">
          {tabs.map(([key, label]) => <button key={key} type="button" aria-pressed={tab === key} onClick={() => setParams({ tab: key })}
            className={`flex-1 px-2 min-h-[48px] rounded-2xl font-bold text-sm ${tab === key ? "bg-brand-navy text-white" : "bg-white shadow-soft text-gray-700"}`}>{label}</button>)}
        </div>
      )}
      {tab === "details" && (
        <>
          <DetailsForm value={form} onChange={setForm} disabled={readOnly || busy} />
          {!readOnly && <button type="button" className="btn-primary w-full min-h-[52px]" disabled={busy || !!detailsProblem(form) || (!dirty && !step)} onClick={async () => { if ((!dirty || await saveDetails()) && step) go(2); }}>{step ? "Next: teams" : dirty ? "Save" : "Saved"}</button>}
          {!step && full && (
            <div className="mt-6 space-y-2">
              {t.status === "draft" && <>
                <button type="button" className="btn-primary w-full min-h-[52px]" disabled={busy} onClick={start}>Start this tournament</button>
                <button type="button" className="btn-secondary w-full min-h-[48px]" onClick={() => go(2)}>Continue setting up</button>
                <button type="button" className="w-full min-h-[44px] font-bold text-[#b42318]" onClick={() => requestConfirm(`Delete the draft ${t.name}?`, async () => { if (await run(() => api.delete(`/admin/tournaments/${id}`), "Draft deleted")) navigate("/manage/tournaments"); })}>Delete draft</button>
              </>}
              {t.status === "active" && <button type="button" className="btn-secondary w-full min-h-[52px]" onClick={() => requestConfirm(`Mark ${t.name} as completed? It becomes view-only.`, () => run(() => api.put(`/admin/tournaments/${id}/status`, { status: "completed" }), "Completed"))}>Mark as completed</button>}
              {readOnly && <>
                <button type="button" className="btn-secondary w-full min-h-[48px] flex items-center justify-center gap-2" onClick={() => run(() => api.put(`/admin/tournaments/${id}/archive`, { archived: !t.archived }), t.archived ? "Back in the list" : "Archived")}><Archive size={18} /> {t.archived ? "Un-archive" : "Archive"}</button>
                <button type="button" className="w-full min-h-[44px] font-bold text-brand-navy" onClick={start}>Reopen (make it ongoing again)</button>
              </>}
            </div>
          )}
        </>
      )}
      {tab === "teams" && <TeamsPanel tournament={t} teams={teams} onChange={show} readOnly={readOnly} startWith={step && !teams.length ? "copy" : null} />}
      {tab === "groups" && <GroupAssigner tournament={t} teams={teams} onChange={show} readOnly={readOnly} />}
      {tab === "stages" && <StagesPanel tournament={t} teams={teams} onChange={show} readOnly={readOnly} canMatch={t.status === "active"} />}
      {tab === "review" && (
        <>
          <div className="bg-white rounded-2xl shadow-soft p-4 mb-3">
            <h2 className="font-black text-brand-ink text-lg">{t.name} {t.season}</h2>
            <p className="text-brand-muted mb-3">{[t.start_date && formatDateDisplay(t.start_date), t.end_date && `to ${formatDateDisplay(t.end_date)}`].filter(Boolean).join(" ") || "No dates set"}</p>
            {t.groups.map((g) => <p key={g} className="text-brand-ink mb-1"><b>Group {g}</b> · {teams.filter((x) => x.group === g).map((x) => x.name).join(", ") || "no teams"}</p>)}
          </div>
          {[teams.length < 2 && "Add at least two teams.", noGroup > 0 && `${noGroup} team${noGroup > 1 ? "s have" : " has"} no group.`, noCaptain > 0 && `${noCaptain} team${noCaptain > 1 ? "s have" : " has"} no captain (you can pick them later).`].filter(Boolean).map((w) => <p key={w} className="bg-[#fff3d1] text-[#7a4f00] font-bold rounded-xl px-3 py-2 mb-2">{w}</p>)}
          <button type="button" className="btn-primary w-full min-h-[56px] mb-2" disabled={busy || teams.length < 2} onClick={start}>Start tournament</button>
          <Link to="/manage/tournaments" className="btn-secondary w-full min-h-[52px] grid place-items-center">Keep as draft</Link>
        </>
      )}
      {step > 1 && (
        <div className="flex gap-2 mt-4">
          <button type="button" className="btn-secondary flex-1 min-h-[52px]" onClick={() => go(step - 1)}>Back</button>
          {step < 4 && <button type="button" className="btn-primary flex-1 min-h-[52px]" onClick={() => go(step + 1)}>{step === 2 ? "Next: groups" : "Next: review"}</button>}
        </div>
      )}
      <ConfirmDialog {...confirmProps} />
    </Page>
  );
}
