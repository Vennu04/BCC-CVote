import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import toast from "react-hot-toast";
import { ArrowLeftRight, Check, ClipboardPaste, Copy, Shirt, Undo2, X } from "lucide-react";
import api from "../../utils/api";
import Navbar from "../../components/Navbar";
import ManageHeader from "../../components/ManageHeader";
import { LoadingState } from "../../components/LoadingState";
import ConfirmDialog from "../../components/ConfirmDialog";
import CredentialsCard from "../../components/CredentialsCard";
import CloseMatchDialog from "../../components/CloseMatchDialog";
import { todayIst } from "../../utils/formatDate";
import { useConfirm } from "../../hooks/useConfirm";
import { formatDateDisplay } from "../../utils/formatDate";
import { allLoginsText, copyText } from "../../utils/credentials";
import {
  draftCounts, draftProblems, draftToBody, movePlayer, removePlayer, setChoice, toDraft, updatePlayer, updateTeam,
} from "../../utils/offlineImport";

const STATUS = {
  matched: { label: "Matched", cls: "bg-pitch-50 text-pitch-800" },
  possible: { label: "Possible match", cls: "bg-[#fff3d1] text-[#7a4f00]" },
  new: { label: "New", cls: "bg-blue-50 text-blue-800" },
};

const fail = (err, text) => toast.error(err.response?.data?.error || text);

// Auction done offline: mark the match, paste both teams, check every name,
// save. Saving records the teams (and jerseys), creates the new players and
// marks everyone listed as attended — all or nothing. Opening it again
// corrects the teams; Undo takes the teams and attendance back out.
export default function OfflineAuction() {
  const { slotId } = useParams();
  const [state, setState] = useState(null);
  const [text, setText] = useState("");
  const [preview, setPreview] = useState(null); // server preview (errors, people)
  const [draft, setDraft] = useState(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null); // after a save: { attended, new_players, message }
  const [closing, setClosing] = useState(false); // the Close match dialog
  const { confirmProps, requestConfirm } = useConfirm();

  const load = useCallback(() => api.get(`/admin/match/${slotId}/offline`).then((r) => {
    setState(r.data);
    setText((t) => t || r.data.text || "");
  }).catch((err) => { fail(err, "Couldn't load the match"); setState({ error: true }); }), [slotId]);
  useEffect(() => { load(); }, [load]);

  const mark = async () => {
    setBusy(true);
    try { const r = await api.post(`/admin/match/${slotId}/offline`); setState(r.data); toast.success(r.data.message); }
    catch (err) { fail(err, "Couldn't mark it"); } finally { setBusy(false); }
  };
  const undo = () => requestConfirm(
    "Undo “Auction done offline”? The saved teams and the attendance they marked are taken back out. Player accounts made by the import stay. The match can then have a live auction.",
    async () => {
      try { const r = await api.delete(`/admin/match/${slotId}/offline`); toast.success(r.data.message); setPreview(null); setDraft(null); setResult(null); setText(""); setState(r.data); }
      catch (err) { fail(err, "Couldn't undo"); }
    });
  const check = async () => {
    setBusy(true);
    try {
      const r = await api.post(`/admin/match/${slotId}/offline/preview`, { text });
      setPreview(r.data); setDraft(r.data.errors.length ? null : toDraft(r.data)); setResult(null);
    } catch (err) { fail(err, "Couldn't read the teams"); } finally { setBusy(false); }
  };
  const problems = useMemo(() => (draft ? draftProblems(draft) : []), [draft]);
  const save = async () => {
    setBusy(true);
    try {
      const r = await api.put(`/admin/match/${slotId}/offline/teams`, draftToBody(draft));
      setResult(r.data); setState(r.data); setDraft(null); setPreview(null); setText(r.data.text || text);
      toast.success(r.data.message);
      window.scrollTo?.({ top: 0, behavior: "smooth" });
    } catch (err) { fail(err, "Couldn't save the teams"); } finally { setBusy(false); }
  };

  const header = <ManageHeader hub="control" title="Auction done offline" subtitle={state?.label ? `${state.label}${state.match_date ? ` · ${formatDateDisplay(state.match_date)}` : ""}` : undefined} />;
  if (!state) return <Page header={header}><LoadingState /></Page>;
  if (state.error) return <Page header={header}><Card>Couldn't load this match. <Link className="underline font-bold" to="/matches">Back to Matches</Link></Card></Page>;

  // A real auction exists → nothing to do here.
  if (state.auction && !state.offline) {
    const st = state.auction.status;
    return (
      <Page header={header}>
        <Card>
          <p className="font-black text-brand-ink">{st === "completed" ? "This match's live auction has already been completed." : st === "active" ? "This match's live auction is running right now." : "A live auction has already been created for this match."}</p>
          <p className="text-sm text-brand-muted mt-1">An auction done offline can only be recorded for a match with no live auction{st === "pending" ? " — cancel the waiting auction first" : ""}.</p>
        </Card>
      </Page>
    );
  }

  if (!state.offline) {
    return (
      <Page header={header}>
        <Card>
          <p className="font-black text-brand-ink text-lg">Was this match's auction done without the app?</p>
          <p className="text-sm text-brand-muted mt-1">The match leaves the auction list (marked “Auction done in offline”, with your name and the time) but stays in the fixtures and history. Next you paste the two teams — that marks everyone listed as attended.</p>
          <button type="button" className="btn-primary w-full min-h-[52px] mt-4" disabled={busy} onClick={mark}>{busy ? "Saving…" : "Yes — auction done offline"}</button>
          <Link to="/matches" className="btn-secondary w-full min-h-[48px] mt-2 inline-flex items-center justify-center">Cancel</Link>
        </Card>
      </Page>
    );
  }

  const saved = state.teams?.length > 0;
  return (
    <Page header={header}>
      <Card className="flex items-start gap-3">
        <span className="flex-1 text-sm">
          <b className="text-brand-ink">{state.offline.reason}</b>
          <span className="block text-brand-muted">Marked by {state.offline.by || "an admin"}{state.offline.at ? ` · ${new Date(state.offline.at).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}` : ""}
            {saved ? ` · teams saved${state.saved_at ? ` ${new Date(state.saved_at).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}` : ""}` : " · teams not pasted yet"}</span>
        </span>
        <button type="button" onClick={undo} className="min-h-[44px] px-3 rounded-xl bg-red-50 text-red-700 font-bold text-sm inline-flex items-center gap-1.5 shrink-0"><Undo2 size={16} /> Undo</button>
      </Card>

      {result && <SaveSummary result={result} slotId={slotId} />}

      {saved && !draft && <CloseMatchCard fixture={state.fixture} onClose={() => setClosing(true)} />}
      {closing && state.fixture && <CloseMatchDialog fixture={state.fixture} onClose={() => setClosing(false)}
        onDone={() => { setClosing(false); load(); }} />}

      {saved && !draft && !result && <SavedTeams teams={state.teams} />}

      {!draft && (
        <Card>
          <label htmlFor="paste" className="font-black text-brand-ink flex items-center gap-2"><ClipboardPaste size={18} /> {saved ? "Correct the teams" : "Paste both teams"}</label>
          <p className="text-sm text-brand-muted mt-1 mb-2">As posted on WhatsApp: “Team A : name”, an optional “Jersey: colour” line, then the numbered players. Emojis and extra spaces are fine.</p>
          <textarea id="paste" className="input-field font-mono text-sm min-h-[16rem]" value={text} onChange={(e) => setText(e.target.value)}
            placeholder={"Team A : Nirup Ninjas\nJersey: Orange 🍊\n1. Ravi\n2. Kiran\n…\nTeam B : …\nJersey: Blue 💙\n1. …"} spellCheck={false} />
          <button type="button" className="btn-primary w-full min-h-[52px] mt-3" disabled={busy || !text.trim()} onClick={check}>{busy ? "Checking…" : "Check the names"}</button>
          {preview?.errors?.length > 0 && <Problems title="Fix these in the text, then check again" items={preview.errors} />}
        </Card>
      )}

      {draft && (
        <>
          {preview?.warnings?.length > 0 && <Problems title="Note" items={preview.warnings} tone="note" />}
          <Counts draft={draft} />
          {draft.teams.map((t, ti) => (
            <TeamEditor key={ti} ti={ti} team={t} other={draft.teams[1 - ti]} fixtureTeams={state.fixture_teams || []} people={preview?.people || []}
              onTeam={(patch) => setDraft((d) => updateTeam(d, ti, patch))}
              onChoice={(pi, choice) => setDraft((d) => setChoice(d, ti, pi, choice))}
              onCaptain={(pi) => setDraft((d) => ({ ...d, teams: d.teams.map((x, i) => (i !== ti ? x : { ...x, players: x.players.map((p, j) => ({ ...p, captain: j === pi ? !p.captain : false })) })) }))}
              onRename={(pi, name) => setDraft((d) => updatePlayer(d, ti, pi, { name }))}
              onMove={(pi) => setDraft((d) => movePlayer(d, ti, pi))}
              onRemove={(pi) => setDraft((d) => removePlayer(d, ti, pi))} />
          ))}
          {problems.length > 0 && <Problems title="Before you can save" items={problems} />}
          <div className="sticky bottom-20 lg:bottom-4 z-10 bg-brand-ground py-2 space-y-2 shadow-[0_-8px_12px_-8px_rgba(15,37,71,0.15)]">
            <button type="button" className="btn-primary w-full min-h-[56px] text-base" disabled={busy || problems.length > 0} onClick={save}>
              {busy ? "Saving…" : `Save teams · mark ${draftCounts(draft).total} attended`}
            </button>
            <button type="button" className="btn-secondary w-full min-h-[44px]" disabled={busy} onClick={() => { setDraft(null); setPreview(null); }}>Back to the text</button>
          </div>
        </>
      )}
      <ConfirmDialog {...confirmProps} />
    </Page>
  );
}

function Page({ header, children }) {
  return (
    <div className="min-h-screen bg-brand-ground">
      <Navbar />
      {header}
      <div className="max-w-3xl mx-auto px-4 py-4 space-y-3 pb-28">{children}</div>
    </div>
  );
}

const Card = ({ children, className = "" }) => <div className={`bg-white rounded-2xl shadow-soft p-4 ${className}`}>{children}</div>;

function Problems({ title, items, tone = "error" }) {
  return (
    <div role={tone === "error" ? "alert" : "status"} className={`rounded-2xl p-3 text-sm mt-3 ${tone === "error" ? "bg-red-50 text-red-800" : "bg-amber-50 text-amber-900"}`}>
      <p className="font-extrabold">{title}</p>
      <ul className="list-disc pl-5 mt-1 space-y-0.5">{items.map((e) => <li key={e}>{e}</li>)}</ul>
    </div>
  );
}

function Counts({ draft }) {
  const c = draftCounts(draft);
  return (
    <Card className="text-sm">
      <b className="text-brand-ink">{draft.teams.map((t) => `${t.name || "?"} ${t.players.length}`).join(" · ")}</b>
      <span className="block text-brand-muted">{c.total} players will be marked attended{c.newPlayers ? ` · ${c.newPlayers} new player${c.newPlayers === 1 ? "" : "s"} will be created` : ""}{c.undecided ? ` · ${c.undecided} still to choose` : ""}</span>
    </Card>
  );
}

function TeamEditor({ ti, team, other, fixtureTeams, people, onTeam, onChoice, onCaptain, onRename, onMove, onRemove }) {
  return (
    <Card>
      <p className="text-xs font-black uppercase tracking-wider text-brand-muted">Team {"AB"[ti]}</p>
      <div className="grid sm:grid-cols-2 gap-2 mt-1">
        <input className="input-field min-h-[48px] font-bold" aria-label={`Team ${"AB"[ti]} name`} value={team.name} onChange={(e) => onTeam({ name: e.target.value })} />
        <label className="relative">
          <Shirt size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-brand-muted" />
          <input className="input-field min-h-[48px] pl-9" placeholder="Jersey (optional)" aria-label={`Team ${"AB"[ti]} jersey`} maxLength={40}
            value={team.jersey} onChange={(e) => onTeam({ jersey: e.target.value })} />
        </label>
      </div>
      {fixtureTeams.length > 0 && (
        <select className="input-field min-h-[44px] mt-2 text-sm" aria-label={`Team ${"AB"[ti]} is which fixture team`} value={team.tournament_team_id}
          onChange={(e) => onTeam({ tournament_team_id: e.target.value })}>
          <option value="">Not linked to a fixture team (jersey not saved on the team)</option>
          {fixtureTeams.map((f) => <option key={f.id} value={f.id} disabled={f.id === other?.tournament_team_id}>Is the fixture team {f.name}</option>)}
        </select>
      )}
      <ol className="mt-3 divide-y divide-brand-line">
        {team.players.map((p, pi) => (
          <PlayerRow key={p.key} n={pi + 1} p={p} people={people} otherName={other?.name || "the other team"}
            onChoice={(c) => onChoice(pi, c)} onCaptain={() => onCaptain(pi)} onRename={(n) => onRename(pi, n)}
            onMove={() => onMove(pi)} onRemove={() => onRemove(pi)} />
        ))}
      </ol>
    </Card>
  );
}

function PlayerRow({ n, p, people, otherName, onChoice, onCaptain, onRename, onMove, onRemove }) {
  const [anyone, setAnyone] = useState(false);
  const [changing, setChanging] = useState(false);
  const iconBtn = "min-h-[40px] min-w-[40px] rounded-xl grid place-items-center shrink-0";
  // An exact match needs nothing from the admin: one compact line, with
  // "change" for the rare wrong link.
  if (p.status === "matched" && p.choice && p.choice !== "new" && !changing) {
    const who = people.find((x) => x.id === p.choice) || p.candidates.find((x) => x.id === p.choice);
    return (
      <li className="py-1.5 flex items-center gap-2">
        <span className="w-6 text-right text-sm text-brand-muted shrink-0">{n}.</span>
        <span className="flex-1 min-w-0">
          <span className="block font-bold text-brand-ink truncate">{p.name}{p.captain && <span className="ml-1 text-xs font-black text-brand-gold-dark">(c)</span>}</span>
          <span className="text-xs text-pitch-800">✓ Matched{who?.team_code ? ` · ${who.team_code}` : ""} · <button type="button" className="underline font-bold" onClick={() => setChanging(true)}>change</button></span>
        </span>
        <button type="button" onClick={onCaptain} aria-pressed={p.captain} title="Captain" aria-label={`${p.name} is captain`}
          className={`${iconBtn} text-sm font-black ${p.captain ? "bg-brand-gold text-brand-navy" : "bg-gray-100 text-brand-muted"}`}>C</button>
        <button type="button" onClick={onMove} title={`Move to ${otherName}`} aria-label={`Move ${p.name} to ${otherName}`}
          className={`${iconBtn} bg-gray-100 text-brand-navy`}><ArrowLeftRight size={16} /></button>
        <button type="button" onClick={onRemove} aria-label={`Take ${p.name} out`} className={`${iconBtn} bg-red-50 text-red-700`}><X size={16} /></button>
      </li>
    );
  }
  const s = p.choice === "new" ? STATUS.new : p.choice && p.status === "possible" ? { label: "Chosen", cls: STATUS.matched.cls } : STATUS[p.status];
  const options = anyone ? people : p.candidates;
  return (
    <li className="py-2">
      <div className="flex items-center gap-2">
        <span className="w-6 text-right text-sm text-brand-muted shrink-0">{n}.</span>
        <span className="flex-1 min-w-0 font-bold text-brand-ink truncate">{p.name}{p.captain && <span className="ml-1 text-xs font-black text-brand-gold-dark">(c)</span>}</span>
        <span className={`text-[11px] font-bold rounded-full px-2 py-0.5 shrink-0 ${s.cls}`}>{s.label}</span>
      </div>
      <div className="flex flex-wrap items-center gap-2 mt-1.5 pl-8">
        <select className={`input-field min-h-[44px] text-sm flex-1 min-w-[12rem] ${!p.choice ? "ring-2 ring-amber-400" : ""}`} aria-label={`Who is ${p.name}`}
          value={p.choice} onChange={(e) => (e.target.value === "__any" ? setAnyone(true) : onChoice(e.target.value))}>
          {!p.choice && <option value="">Choose who this is…</option>}
          {p.choice && p.choice !== "new" && !options.some((o) => o.id === p.choice) && (
            <option value={p.choice}>{people.find((x) => x.id === p.choice)?.name || p.name}</option>
          )}
          {options.map((o) => <option key={o.id} value={o.id}>{o.name}{o.team_code ? ` · ${o.team_code}` : ""}</option>)}
          {!anyone && <option value="__any">Someone else…</option>}
          <option value="new">Create new player “{p.name}”</option>
        </select>
        <button type="button" onClick={onCaptain} aria-pressed={p.captain} title="Captain"
          className={`min-h-[44px] min-w-[44px] rounded-xl text-sm font-black ${p.captain ? "bg-brand-gold text-brand-navy" : "bg-gray-100 text-brand-muted"}`}>C</button>
        <button type="button" onClick={onMove} title={`Move to ${otherName}`} aria-label={`Move ${p.name} to ${otherName}`}
          className="min-h-[44px] min-w-[44px] rounded-xl bg-gray-100 text-brand-navy grid place-items-center"><ArrowLeftRight size={16} /></button>
        <button type="button" onClick={onRemove} aria-label={`Take ${p.name} out`}
          className="min-h-[44px] min-w-[44px] rounded-xl bg-red-50 text-red-700 grid place-items-center"><X size={16} /></button>
      </div>
      {p.choice === "new" && (
        <input className="input-field min-h-[44px] text-sm mt-1.5 ml-8 w-[calc(100%-2rem)]" aria-label={`New player name for ${p.name}`}
          value={p.name} maxLength={60} onChange={(e) => onRename(e.target.value)} />
      )}
    </li>
  );
}

function SavedTeams({ teams }) {
  return (
    <div className="grid sm:grid-cols-2 gap-3">
      {teams.map((t) => (
        <Card key={t.side}>
          <p className="font-black text-brand-ink">{t.name}</p>
          {t.jersey && <p className="text-sm text-brand-muted flex items-center gap-1"><Shirt size={14} /> {t.jersey}</p>}
          <ol className="mt-2 text-sm list-decimal pl-5 space-y-0.5">
            {t.players.map((p) => <li key={p.id}>{p.name}{p.captain ? " (c)" : ""}</li>)}
          </ol>
        </Card>
      ))}
    </div>
  );
}

function SaveSummary({ result, slotId }) {
  const made = result.new_players || [];
  return (
    <Card className="ring-2 ring-pitch-200">
      <p className="font-black text-pitch-800 flex items-start gap-2"><Check size={22} className="shrink-0 mt-0.5" /> {result.message}</p>
      {made.length > 0 && (
        <>
          <p className="text-sm text-brand-muted mt-2">New players' logins — shown only now. Send each one their code and password.</p>
          <button type="button" className="btn-primary w-full min-h-[48px] mt-2 inline-flex items-center justify-center gap-2"
            onClick={() => copyText(allLoginsText(made), toast, `${made.length} logins copied`)}><Copy size={18} /> Copy all {made.length} logins</button>
          <div className="space-y-2 mt-3">{made.map((p) => <CredentialsCard key={p.id || p.team_code} name={p.name} team_code={p.team_code} password={p.password} />)}</div>
        </>
      )}
      <div className="grid sm:grid-cols-2 gap-2 mt-3">
        <Link to={`/manage/step/share?slot=${slotId}`} className="btn-secondary min-h-[48px] inline-flex items-center justify-center">Share the teams</Link>
        <Link to={`/manage?slot=${slotId}`} className="btn-secondary min-h-[48px] inline-flex items-center justify-center">Back to This week</Link>
      </div>
    </Card>
  );
}

// Teams saved (attendance done) → the last job: close the match with its
// result, right here instead of going back to Matches. From match day on.
function CloseMatchCard({ fixture, onClose }) {
  if (!fixture) return null;
  if (fixture.result) {
    return (
      <Card className="flex items-center gap-3 text-sm">
        <span className="flex-1"><b className="text-pitch-800">✓ Match closed</b><span className="block text-brand-muted">{fixture.result}</span></span>
        <button type="button" onClick={onClose} className="btn-secondary min-h-[44px] px-3 text-sm shrink-0">Change result</button>
      </Card>
    );
  }
  const played = fixture.date && fixture.date <= todayIst();
  return (
    <Card>
      <p className="font-black text-brand-ink">Match played?</p>
      <p className="text-sm text-brand-muted mt-0.5">{played ? "Close it with the result — it moves to Results. The teams and attendance stay." : `You can close it with the result from match day (${formatDateDisplay(fixture.date)}).`}</p>
      <button type="button" className="btn-primary w-full min-h-[52px] mt-3" disabled={!played} onClick={onClose}>Close the match — add the result</button>
    </Card>
  );
}

