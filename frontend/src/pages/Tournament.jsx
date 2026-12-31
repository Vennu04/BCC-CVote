import { groupLabel } from "../utils/groupLabel";
import { useState, useEffect, useCallback } from "react";
import { useAuth } from "../context/AuthContext";
import { canRunAuctions, isStaff } from "../utils/roles";
import toast from "react-hot-toast";
import ConfirmDialog from "../components/ConfirmDialog";
import { useConfirm } from "../hooks/useConfirm";
import { matchActions } from "../utils/matchActions";
import MatchActionsSheet from "../components/MatchActionsSheet";
import CallOffDialog from "../components/CallOffDialog";
import CloseMatchDialog from "../components/CloseMatchDialog";
import api from "../utils/api";
import { LoadingState } from "../components/LoadingState";
import TeamCrest, { TeamsVs } from "../components/TeamCrest";
import { formatDateDisplay } from "../utils/formatDate";
import { MapPin, AlertTriangle, RefreshCw, ChevronRight } from "lucide-react";
import { todayIst } from "../utils/formatDate";

// Matches › Fixtures and Matches › Groups — the public tournament view
// (formerly the standalone Tournament page), rendered inside Matches.jsx.
export function TournamentView({ view, onLoaded }) {
  const [teams, setTeams] = useState([]);
  const [fixtures, setFixtures] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [group, setGroup] = useState("all");
  const [tournament, setTournament] = useState(null);
  const [tournaments, setTournaments] = useState([]);
  const [tournamentId, setTournamentId] = useState("");
  const GROUPS = tournament?.groups || ["A", "B", "C"];
  const { user } = useAuth();
  const [open, setOpen] = useState(null); // fixture whose actions are showing
  const [callingOff, setCallingOff] = useState(null);
  const [closing, setClosing] = useState(null);
  const closeSheet = useCallback(() => setOpen(null), []);
  const { confirmProps, requestConfirm } = useConfirm();

  useEffect(() => { api.get("/tournaments").then((r) => setTournaments(r.data.tournaments || [])).catch(() => {}); }, []);

  const fetchData = () => {
    setLoading(true);
    const params = tournamentId ? { params: { tournament_id: tournamentId } } : undefined;
    Promise.all([api.get("/tournament/teams", params), api.get("/tournament/fixtures", params)])
      .then(([teamsRes, fixturesRes]) => {
        setTeams(teamsRes.data.teams || []);
        setTournament(teamsRes.data.tournament || null);
        setFixtures(fixturesRes.data.fixtures || []);
        onLoaded?.(teamsRes.data);
        setGroup("all");
        setError(false);
      })
      .catch(() => setError(true))
      .finally(() => setLoading(false));
  };

  useEffect(fetchData, [tournamentId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Older tournaments stay viewable as history.
  const picker = tournaments.length > 1 && (
    <select className="input-field mb-3" aria-label="Tournament" value={tournamentId || tournament?.id || ""}
      onChange={(e) => setTournamentId(e.target.value)}>
      {tournaments.map((t) => <option key={t.id} value={t.id}>{t.name}{t.status === "active" ? " (current)" : ""}</option>)}
    </select>
  );

  if (loading) return <div className="flex items-center justify-center h-48"><LoadingState label="Loading tournament…" /></div>;

  if (error) {
    return (
      <div className="bg-white rounded-2xl shadow-soft text-center py-10 px-4">
        <AlertTriangle className="mx-auto text-amber-500 mb-3" size={36} />
        <p className="text-gray-800 font-semibold">Couldn't load tournament data</p>
        <p className="text-brand-muted text-sm mt-1 mb-4">Check your connection and try again</p>
        <button onClick={fetchData} className="btn-secondary inline-flex items-center gap-1.5"><RefreshCw size={14} /> Retry</button>
      </div>
    );
  }

  if (teams.length === 0) {
    return <>{picker}<div className="bg-white rounded-2xl shadow-soft text-center py-10 px-4 text-brand-muted">Tournament data hasn't been set up yet — check back soon.</div></>;
  }

  const chips = (
    <>
    {picker}
    <div className="flex gap-2 mb-4 overflow-x-auto scroll-touch -mx-1 px-1">
      {(view === "groups" ? GROUPS : ["all", ...GROUPS, ...new Set(fixtures.map((f) => f.group).filter((g) => g && !GROUPS.includes(g)))]).map((g) => {
        const on = view === "groups" ? g === (group === "all" ? GROUPS[0] : group) : g === group;
        return (
          <button key={g} type="button" onClick={() => setGroup(g)} aria-pressed={on}
            className={`shrink-0 px-4 min-h-[40px] rounded-full text-sm font-bold transition-colors duration-150 ${
              on ? "bg-brand-navy text-white" : "bg-white text-brand-muted shadow-soft"}`}>
            {g === "all" ? "All groups" : groupLabel(g)}
          </button>
        );
      })}
    </div>
    </>
  );

  if (view === "groups") {
    const g = group === "all" ? GROUPS[0] : group;
    const groupTeams = teams.filter((t) => t.group === g);
    const played = fixtures.filter((f) => f.group === g && f.result).length;
    const total = fixtures.filter((f) => f.group === g).length;
    return (
      <>
        {chips}
        <div className="bg-white rounded-2xl shadow-soft p-4">
          <div className="flex items-baseline justify-between mb-2">
            <h2 className="font-black text-brand-ink">Group {g}</h2>
            <span className="text-xs text-brand-muted">{groupTeams.length} teams · {played}/{total} matches played</span>
          </div>
          {groupTeams.length === 0 ? (
            <p className="text-sm text-brand-muted">No teams in this group yet.</p>
          ) : (
            <ul className="divide-y divide-gray-100">
              {groupTeams.map((t) => (
                <li key={t.id} className="flex items-center gap-3 py-2.5">
                  <TeamCrest name={t.name} size={30} />
                  <span className="font-semibold text-brand-ink">{t.name}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </>
    );
  }

  const today = todayIst();
  // Tapping a match offers what this viewer can do with it (schedule, add
  // players for the auction, suggest dates, watch the auction).
  const isCurrent = !tournamentId || tournamentId === tournament?.id;
  const ctx = {
    staff: isStaff(user),
    canWatch: canRunAuctions(user),
    captainTeamIds: teams.filter((t) => user?.id && (t.captain_id === user.id || t.vice_captain_id === user.id)).map((t) => t.id),
    today,
  };
  const actionsFor = (f) => (isCurrent ? matchActions(f, ctx) : []);
  const shown = fixtures.filter((f) => group === "all" || f.group === group);
  const upcoming = shown.filter((f) => f.date && !f.result && f.date >= today).sort((a, b) => (a.date + (a.time || "")).localeCompare(b.date + (b.time || "")));
  const results = shown.filter((f) => f.result || (f.date && f.date < today)).sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  const tbd = shown.filter((f) => !f.date && !f.result);

  return (
    <>
      {chips}
      <FixtureSection title="Upcoming" items={upcoming} empty="No upcoming matches scheduled." actionsFor={actionsFor} onOpen={setOpen} />
      <FixtureSection title="Results" items={results} actionsFor={actionsFor} onOpen={setOpen} />
      <FixtureSection title="Not scheduled yet" items={tbd} actionsFor={actionsFor} onOpen={setOpen} />
      {open && <MatchActionsSheet fixture={open} actions={actionsFor(open)} onClose={closeSheet}
        onAction={(key) => {
          if (key === "calloff") { setCallingOff(open); setOpen(null); }
          if (key === "close") { setClosing(open); setOpen(null); }
          if (key === "offline_undo") {
            const f = open; setOpen(null);
            requestConfirm(`Undo “Auction done offline” for ${f.team1_name} vs ${f.team2_name}? Its saved teams and their attendance are removed (new player accounts stay). The match can then have a live auction.`,
              async () => {
                try { const r = await api.delete(`/admin/match/${f.match_slot_id}/offline`); toast.success(r.data?.message || "Undone"); fetchData(); }
                catch (err) { toast.error(err.response?.data?.error || "Couldn't undo"); }
              });
          }
        }} />}
      <ConfirmDialog {...confirmProps} />
      {callingOff && <CallOffDialog fixture={callingOff} onClose={() => setCallingOff(null)} onDone={() => { setCallingOff(null); fetchData(); }} />}
      {closing && <CloseMatchDialog fixture={closing} onClose={() => setClosing(null)} onDone={() => { setClosing(null); fetchData(); }} />}
    </>
  );
}

function FixtureSection({ title, items, empty, actionsFor, onOpen }) {
  if (items.length === 0 && !empty) return null;
  return (
    <section className="mb-5">
      <h2 className="text-xs font-black uppercase tracking-wider text-brand-muted mb-2">{title}</h2>
      {items.length === 0 ? (
        <p className="text-sm text-brand-muted bg-white rounded-2xl shadow-soft px-4 py-3">{empty}</p>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {items.map((f) => <FixtureCard key={f.id} f={f} tappable={actionsFor(f).length > 0} onOpen={() => onOpen(f)} />)}
        </div>
      )}
    </section>
  );
}

function FixtureCard({ f, tappable, onOpen }) {
  const chip = f.result
    ? { label: "Finished", cls: "bg-pitch-50 text-pitch-700" }
    : f.date
      ? { label: f.date < todayIst() ? "Played" : "Scheduled", cls: "bg-gray-100 text-brand-muted" }
      : { label: "TBD", cls: "bg-amber-50 text-amber-800" };
  const body = (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-brand-muted">
          {groupLabel(f.group)} · Match {f.match_number}
          {f.date ? ` · ${formatDateDisplay(f.date)}${f.time ? ` · ${f.time}` : ""}` : ""}
        </span>
        <span className={`text-[11px] font-bold rounded-full px-2.5 py-0.5 ${chip.cls}`}>{chip.label}</span>
      </div>
      <TeamsVs a={f.team1_name} b={f.team2_name} />
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-brand-muted">
        {f.venue && <span className="flex items-center gap-1"><MapPin size={12} /> {f.venue}</span>}
        {f.result && <span className="text-pitch-700 font-semibold">{f.result}</span>}
        {f.auction_offline && <span className="text-amber-800 font-semibold">Auction done offline{f.offline_teams_saved ? " · teams saved" : ""}</span>}
        {!f.result && f.called_off?.length > 0 && (() => {
          const last = f.called_off[f.called_off.length - 1];
          return <span className="text-[#a1251b] font-semibold">Called off {last.date ? formatDateDisplay(last.date) : ""} · {last.reason}{f.called_off.length > 1 ? ` (${f.called_off.length}×)` : ""}</span>;
        })()}
        {tappable && <span className="ml-auto flex items-center gap-0.5 font-bold text-brand-navy">Options <ChevronRight size={14} /></span>}
      </div>
    </>
  );
  if (!tappable) return <div className="bg-white rounded-2xl shadow-soft p-4">{body}</div>;
  return (
    <button type="button" onClick={onOpen} aria-haspopup="dialog"
      className="w-full text-left bg-white rounded-2xl shadow-soft p-4 transition-transform duration-150 active:scale-[0.99] hover:ring-2 hover:ring-brand-gold focus-visible:ring-2 focus-visible:ring-brand-gold">
      {body}
    </button>
  );
}
