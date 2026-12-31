import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import toast from "react-hot-toast";
import api from "../../utils/api";
import { Shell, Question, Pick, Big, BigLink, Card } from "../../components/Guided";
import { LoadingState } from "../../components/LoadingState";
import { TeamsVs } from "../../components/TeamCrest";
import { formatDateDisplay } from "../../utils/formatDate";
import { buildWhatsAppSummary, buildPlayerListText, ACTIVE_AUCTION_KEY } from "../../utils/auctionShare";
import { groupLabel, isStage } from "../../utils/groupLabel";
import { groupName, wasShared, markShared } from "../../utils/week";
import { Check, ChevronLeft, ChevronRight, Copy, Calendar, Clock, MapPin, Plus, Users, MessageCircle } from "lucide-react";
import { CATEGORY_ORDER } from "../../utils/categories";
import LineupStep from "./steps/LineupStep";
import AttendanceTaker from "../../components/AttendanceTaker";
import CaptainPicker from "../../components/CaptainPicker";
import AddGroup from "../../components/tournament/AddGroup";

// One guided screen per "This week" step: a single big question, plain
// numbers, one green button, and a safe way back.

const CATS = CATEGORY_ORDER;

const nextDate = (weekday) => {
  // weekday: 6 = Saturday, 0 = Sunday — the next one from today, in India time.
  const today = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  const d = new Date(today);
  d.setDate(today.getDate() + (((weekday - today.getDay()) + 7) % 7 || 7));
  return d.toLocaleDateString("en-CA");
};
const time12 = (hhmm) => {
  if (!hhmm) return "";
  const [h, m] = hhmm.split(":").map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
};

// ---------- set up a match ----------
function SetupStep() {
  const navigate = useNavigate();
  const [fixtures, setFixtures] = useState(null);
  const [group, setGroup] = useState("");
  const [params] = useSearchParams();
  const wanted = params.get("fixture");
  const [groups, setGroups] = useState(["A", "B", "C"]);
  const [teams, setTeams] = useState([]);
  const [tour, setTour] = useState(null);
  const [pair, setPair] = useState({ a: "", b: "" });
  const [newTeam, setNewTeam] = useState("");
  const [addingTeam, setAddingTeam] = useState(false);
  const [page, setPage] = useState(0);
  const [f, setF] = useState(null);
  const [form, setForm] = useState({ date: "", time: "06:15", endTime: "10:00", venue: "", opens: "now", opensAt: "" });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api.get("/tournament/fixtures").then((r) => {
      const list = r.data.fixtures || [];
      setFixtures(list);
      // Open on the round that still has matches to schedule; a link from the
      // knockout page names its match.
      const asked = list.find((x) => x.id === wanted);
      const open = list.filter((x) => !x.result && !x.date);
      setGroup((asked || open[0])?.group || "");
      if (asked) choose(asked);
    }).catch(() => setFixtures([]));
    api.get("/tournament/teams").then((r) => {
      setTeams(r.data.teams || []);
      setTour(r.data.tournament || null);
      const g = r.data.tournament?.groups;
      if (g?.length) setGroups(g);
    }).catch(() => {});
  }, [wanted]);

  const choose = (fx) => {
    setF(fx);
    setForm({ date: fx.date || "", time: fx.time || "06:15", endTime: fx.end_time || "10:00", venue: fx.venue || "", opens: "now", opensAt: "" });
    setPage(1);
  };

  const addTeam = async () => {
    setAddingTeam(true);
    try {
      const res = await api.post("/admin/tournament/teams", { name: newTeam.trim(), group: round });
      const t = res.data.team;
      setTeams((list) => [...list, t].sort((x, y) => x.name.localeCompare(y.name)));
      setPair((p) => (p.a ? { ...p, b: t.id } : { ...p, a: t.id }));
      setNewTeam("");
      toast.success(`${t.name} added to ${groupLabel(round)}`);
    } catch (err) {
      toast.error(err.response?.data?.error || "Couldn't add the team");
    } finally {
      setAddingTeam(false);
    }
  };
  const teamName = (id) => teams.find((t) => t.id === id)?.name || "";
  const choosePair = () => choose({ id: null, team1_id: pair.a, team2_id: pair.b, team1_name: teamName(pair.a), team2_name: teamName(pair.b) });

  const save = async () => {
    setSaving(true);
    try {
      const body = { date: form.date, time: form.time, end_time: form.endTime, venue: form.venue };
      if (form.opens === "later" && form.opensAt) body.voting_opens_at = form.opensAt;
      const res = f.id
        ? await api.put(`/admin/tournament/fixtures/${f.id}`, body)
        : await api.post("/admin/tournament/fixtures", { ...body, group: round, team1_id: f.team1_id, team2_id: f.team2_id });
      toast.success(form.opens === "later" ? "Match saved — voting opens at the time you picked" : "Match saved — voting is open");
      const slot = res.data?.match_slot_id || res.data?.fixture?.match_slot_id;
      navigate(slot ? `/manage?slot=${slot}` : "/manage");
    } catch (err) {
      toast.error(err.response?.data?.error || "Couldn't save the match");
    } finally {
      setSaving(false);
    }
  };

  if (!fixtures) return <Shell stepKey="setup"><LoadingState /></Shell>;
  const rounds = [...groups, ...new Set(fixtures.map((x) => x.group).filter((g) => g && !groups.includes(g)))];
  const round = rounds.includes(group) ? group : rounds[0];
  const list = fixtures.filter((x) => x.group === round && !x.result)
    .sort((a, b) => (!!a.date - !!b.date) || a.match_number - b.match_number);

  // Screens in order: which match (0, or 6 for an unlisted one), day, time,
  // ground, voting, check — shown as "n of 6" under the step title.
  const SETUP_PART = { 0: 1, 6: 1, 1: 2, 2: 3, 3: 4, 4: 5, 5: 6 };

  return (
    <Shell stepKey="setup" part={[SETUP_PART[page] || 1, 6]}>
      {page === 0 && (
        <>
          <Question hint="Pick the fixture you want to schedule (or move).">Which match?</Question>
          <div className="flex flex-wrap gap-2 mb-3">
            {rounds.map((g) => (
              <button key={g} type="button" onClick={() => setGroup(g)} aria-pressed={round === g}
                className={`flex-1 min-w-[5rem] min-h-[48px] rounded-2xl font-black ${round === g ? "bg-brand-navy text-white" : "bg-white text-gray-700 shadow-soft"}`}>{groupLabel(g)}</button>
            ))}
            {tour && tour.status !== "finished" && <AddGroup tournamentId={tour.id} groups={groups} onAdded={(g, data) => { setGroups(data.tournament.groups); setGroup(g); }} />}
          </div>
          {list.length === 0 && <p className="text-brand-muted">No open fixtures in {groupLabel(round)}.</p>}
          {list.map((fx) => (
            <Pick key={fx.id} onClick={() => choose(fx)}
              note={fx.date ? `Now ${formatDateDisplay(fx.date)}${fx.time ? ` · ${time12(fx.time)}` : ""} — tap to move it` : "Not scheduled yet"}>
              {fx.team1_name} vs {fx.team2_name}
            </Pick>
          ))}
          {isStage(round)
            ? <BigLink to="/manage/tournaments" kind="white">Add {round} matches in Tournaments</BigLink>
            : <Big kind="white" onClick={() => setPage(6)}><Plus size={20} /> A match that isn't listed</Big>}
          <Link to="/schedule" className="block text-center font-bold text-brand-navy mt-4 min-h-[44px]">Not sure of the date? Let the two captains agree one ›</Link>
        </>
      )}
      {page === 6 && (
        <>
          <Question hint={`Pick any two teams. It's saved under ${groupLabel(round)}.`}>Who is playing?</Question>
          {[["a", "First team"], ["b", "Second team"]].map(([key, label]) => (
            <label key={key} className="block mb-3">
              <span className="block text-sm font-bold text-gray-700 mb-1">{label}</span>
              <select className="input-field min-h-[52px]" value={pair[key]} onChange={(e) => setPair({ ...pair, [key]: e.target.value })}>
                <option value="">Choose a team…</option>
                {teams.filter((t) => t.id !== pair[key === "a" ? "b" : "a"]).map((t) => <option key={t.id} value={t.id}>{t.name} · {groupLabel(t.group)}</option>)}
              </select>
            </label>
          ))}
          <Card>
            <label className="block text-sm font-bold text-gray-700 mb-1" htmlFor="setup-newteam">+ Create a new team ({groupLabel(round)})</label>
            <div className="flex gap-2">
              <input id="setup-newteam" className="input-field flex-1" placeholder="Team name" value={newTeam} onChange={(e) => setNewTeam(e.target.value)} />
              <button type="button" className="btn-secondary min-h-[48px] px-4" disabled={!newTeam.trim() || addingTeam} onClick={addTeam}>{addingTeam ? "Adding…" : "Add"}</button>
            </div>
          </Card>
          <Big onClick={choosePair} disabled={!pair.a || !pair.b}>Next</Big>
          <Big kind="white" onClick={() => setPage(0)}><ChevronLeft size={20} /> Back</Big>
          <Link to="/manage/matches/windows#extra" className="block text-center font-bold text-brand-navy mt-4 min-h-[44px]">A match without teams (practice, holiday) ›</Link>
        </>
      )}
      {page === 1 && (
        <>
          <Question hint={`${f.team1_name} vs ${f.team2_name}`}>Which day?</Question>
          {[["Saturday", nextDate(6)], ["Sunday", nextDate(0)]].map(([label, d]) => (
            <Pick key={d} selected={form.date === d} onClick={() => setForm({ ...form, date: d })}>
              <span className="inline-flex items-center gap-2"><Calendar size={18} /> {label} {formatDateDisplay(d)}</span>
            </Pick>
          ))}
          <label className="block text-sm font-bold text-gray-700 mt-3 mb-1" htmlFor="setup-date">Another day</label>
          <input id="setup-date" type="date" className="input-field" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} />
          <Big onClick={() => setPage(2)} disabled={!form.date}>Next</Big>
          <Big kind="white" onClick={() => setPage(f.id ? 0 : 6)}><ChevronLeft size={20} /> Back</Big>
        </>
      )}
      {page === 2 && (
        <>
          <Question hint="India time.">What time does it start?</Question>
          {["06:15", "07:00", "15:30"].map((t) => (
            <Pick key={t} selected={form.time === t} onClick={() => setForm({ ...form, time: t })}>
              <span className="inline-flex items-center gap-2"><Clock size={18} /> {time12(t)}</span>
            </Pick>
          ))}
          <label className="block text-sm font-bold text-gray-700 mt-3 mb-1" htmlFor="setup-time">Another time</label>
          <input id="setup-time" type="time" className="input-field" value={form.time} onChange={(e) => setForm({ ...form, time: e.target.value })} />
          <label className="block text-sm font-bold text-gray-700 mt-3 mb-1" htmlFor="setup-end">Ends at</label>
          <input id="setup-end" type="time" className="input-field" value={form.endTime} onChange={(e) => setForm({ ...form, endTime: e.target.value })} />
          <Big onClick={() => setPage(3)} disabled={!form.time}>Next</Big>
          <Big kind="white" onClick={() => setPage(1)}><ChevronLeft size={20} /> Back</Big>
        </>
      )}
      {page === 3 && (
        <>
          <Question hint="You can skip this.">Which ground?</Question>
          {["Ground A", "Ground B"].map((v) => (
            <Pick key={v} selected={form.venue === v} onClick={() => setForm({ ...form, venue: v })}>
              <span className="inline-flex items-center gap-2"><MapPin size={18} /> {v}</span>
            </Pick>
          ))}
          <label className="block text-sm font-bold text-gray-700 mt-3 mb-1" htmlFor="setup-venue">Another place</label>
          <input id="setup-venue" className="input-field" placeholder="Type a ground name" value={form.venue} onChange={(e) => setForm({ ...form, venue: e.target.value })} />
          <Big onClick={() => setPage(4)}>Next</Big>
          <Big kind="white" onClick={() => setPage(2)}><ChevronLeft size={20} /> Back</Big>
        </>
      )}
      {page === 4 && (
        <>
          <Question hint="Voting always closes when the match starts.">When should voting open?</Question>
          <Pick selected={form.opens === "now"} onClick={() => setForm({ ...form, opens: "now" })}>Right now</Pick>
          <Pick selected={form.opens === "later"} onClick={() => setForm({ ...form, opens: "later" })}>
            <span className="inline-flex items-center gap-2"><Clock size={18} /> Later — I'll pick a time</span>
          </Pick>
          {form.opens === "later" && (
            <>
              <label className="block text-sm font-bold text-gray-700 mt-2 mb-1" htmlFor="setup-opens">Voting opens at</label>
              <input id="setup-opens" type="datetime-local" className="input-field" value={form.opensAt} onChange={(e) => setForm({ ...form, opensAt: e.target.value })} />
            </>
          )}
          <Big onClick={() => setPage(5)} disabled={form.opens === "later" && !form.opensAt}>Next</Big>
          <Big kind="white" onClick={() => setPage(3)}><ChevronLeft size={20} /> Back</Big>
        </>
      )}
      {page === 5 && (
        <>
          <Question>Check and save</Question>
          <Card>
            <TeamsVs a={f.team1_name} b={f.team2_name} />
            <dl className="divide-y divide-gray-100 text-base">
              {[["Day", formatDateDisplay(form.date)], ["Time", `${time12(form.time)}${form.endTime ? ` – ${time12(form.endTime)}` : ""}`], ["Ground", form.venue || "—"],
                ["Voting opens", form.opens === "now" ? "Right now" : form.opensAt.replace("T", " at ")]].map(([k, v]) => (
                <div key={k} className="flex justify-between py-2.5"><dt className="text-brand-muted">{k}</dt><dd className="font-bold text-brand-ink">{v}</dd></div>
              ))}
            </dl>
          </Card>
          <Big onClick={save} disabled={saving}><Check size={20} /> {saving ? "Saving…" : "Save match"}</Big>
          <Big kind="white" onClick={() => setPage(4)}><ChevronLeft size={20} /> Back</Big>
        </>
      )}
    </Shell>
  );
}

// ---------- who turned up ----------
function AttendStep({ match, reload }) {
  return (
    <Shell stepKey="attend" match={match}>
      <Question hint="Tick, then save once. After the match you can correct it in All tools › Attendance — nobody is ever counted twice.">Mark attendance</Question>
      <AttendanceTaker windowId={match.window_id} onSaved={reload} />
      <BigLink to={`/manage?slot=${match.slot_id}`} kind="white">Back to This week</BigLink>
    </Shell>
  );
}

// ---------- start the auction ----------
// The WhatsApp player list for both captains — its own screen before the
// auction is created, and still shown while a created auction waits to start.
function PlayerListCard({ text }) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success("Copied — paste it into the auction WhatsApp group");
    } catch {
      toast.error("Couldn't copy — press and hold the list to copy it");
    }
  };
  return (
    <>
      <Card>
        <pre className="whitespace-pre-wrap text-sm text-gray-800 font-sans max-h-80 overflow-y-auto select-all">{text}</pre>
      </Card>
      <Big onClick={copy}><Copy size={20} /> Copy for WhatsApp</Big>
      <a href={`https://wa.me/?text=${encodeURIComponent(text)}`} target="_blank" rel="noopener noreferrer"
        className="w-full min-h-[56px] rounded-2xl border-2 font-black text-lg mt-3 flex items-center justify-center gap-2 px-4 bg-white text-brand-navy border-gray-300">
        <MessageCircle size={20} /> Send on WhatsApp
      </a>
    </>
  );
}

// Pages: 0 Captain A · 1 Captain B · 2 Share the player list · 3 Create.
// The choice is saved on the match, so the groups screen leaves out the same two.
// Captains are picked first because they're never auctioned, so the list
// the other captains plan from must already leave them out.
function StartStep({ match }) {
  const navigate = useNavigate();
  const captainsSet = !!useLocation().state?.captainsSet;
  const [captains, setCaptains] = useState(null);
  const [page, setPage] = useState(0);
  const [a, setA] = useState(null);
  const [b, setB] = useState(null);
  const [preview, setPreview] = useState(null);
  const [picking, setPicking] = useState(null); // null | "a" | "b"
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState(null);

  useEffect(() => {
    api.get("/admin/captains").then((r) => {
      const list = r.data || [];
      setCaptains(list);
      // Pre-pick the match's own captains (found by team name); admin can still change them.
      const [ca, cb] = (match.captains || []).map((c) => list.find((x) => x.id === c.id)).filter(Boolean);
      if (ca) setA(ca);
      if (cb) setB(cb);
      // Straight from Players and groups, where both were just picked.
      if (ca && cb && captainsSet) setPage(2);
    }).catch(() => setCaptains([]));
  }, [match.captains, captainsSet]);
  useEffect(() => {
    if (page < 2 || !a || !b) return;
    api.get("/admin/auction/preview", { params: { slot_id: match.slot_id, captain_a_id: a.id, captain_b_id: b.id } })
      .then((r) => setPreview(r.data)).catch((err) => setPreview({ error: err.response?.data?.error || "Couldn't check the players" }));
  }, [page, a, b, match.slot_id]);
  // Auction already created but not started: keep the list available.
  useEffect(() => {
    if (!match.auction || match.auction.status !== "pending") return;
    api.get(`/auction/${match.auction.id}`).then((r) => setCreated(r.data)).catch(() => setCreated(null));
  }, [match.auction]);

  const openRun = (id) => { try { localStorage.setItem(ACTIVE_AUCTION_KEY, id); } catch { /* ignore */ } navigate("/manage/auction/run"); };

  if (match.offline && !match.auction) {
    return (
      <Shell stepKey="start" match={match}>
        <Question hint={`${match.offline.reason || "Auction done in offline"}${match.offline.by ? ` · marked by ${match.offline.by}` : ""}`}>
          {match.offline.teams_saved ? "Auction done offline ✓" : "Auction done offline — paste the teams"}
        </Question>
        <BigLink to={`/manage/match/${match.slot_id}/offline`}>{match.offline.teams_saved ? "See or correct the teams" : "Paste the two teams"}</BigLink>
        {match.offline.teams_saved && <BigLink to={`/manage/step/share?slot=${match.slot_id}`} kind="white">Next: share the teams</BigLink>}
      </Shell>
    );
  }

  if (match.auction) {
    const st = match.auction.status;
    const createdList = st === "pending" && created ? buildPlayerListText({
      matchLabel: match.label, captainA: created.captain_a?.name, captainB: created.captain_b?.name, groupName,
      groups: CATS.map((c) => ({ category: c, players: (created.available_players || []).filter((p) => p.category === c) })),
    }) : "";
    return (
      <Shell stepKey="start" match={match}>
        <Question hint={st === "pending" ? "Tell both captains to open the app — they'll see a red LIVE button." : st === "active" ? "Pause, bid for a captain and finish from the auction screen." : "Next: share the teams."}>
          {st === "pending" ? "The auction is waiting for the captains" : st === "active" ? "The auction is live" : "The auction is finished ✓"}
        </Question>
        {st === "completed"
          ? <BigLink to={`/manage/step/share?slot=${match.slot_id}`}>Next: share the teams</BigLink>
          : <Big onClick={() => openRun(match.auction.id)}>Open the auction</Big>}
        {createdList && (
          <div className="mt-6">
            <p className="font-black text-brand-ink flex items-center gap-2 mb-1"><MessageCircle size={18} /> Player list for the captains</p>
            <p className="text-sm text-brand-muted mb-3">Post it in the auction WhatsApp group before you start.</p>
            <PlayerListCard text={createdList} />
          </div>
        )}
      </Shell>
    );
  }

  const groups = preview?.groups || [];
  const stillOdd = groups.filter((g) => !g.is_balanced);
  const missing = preview?.missing_category || [];
  const sittingOut = preview?.sitting_out || [];
  const poolSize = groups.reduce((n, g) => n + g.count, 0);
  const listReady = !!preview && !preview.error && stillOdd.length === 0 && missing.length === 0;
  const playerList = listReady ? buildPlayerListText({
    matchLabel: match.label, captainA: a?.name, captainB: b?.name, groups, groupName,
  }) : "";

  const saveCaptains = async () => {
    setBusy(true);
    try {
      await api.put(`/admin/match/${match.slot_id}/captains`, { captain_ids: [a.id, b.id] });
      setPreview(null);
      setPage(2);
    } catch (err) {
      toast.error(err.response?.data?.error || "Couldn't save the captains");
    } finally {
      setBusy(false);
    }
  };

  const create = async () => {
    setBusy(true);
    try {
      const res = await api.post("/admin/auction", { slot_id: match.slot_id, captain_a_id: a.id, captain_b_id: b.id });
      toast.success("Auction created — tell both captains to open the app");
      openRun(res.data.auction_id);
    } catch (err) {
      toast.error(err.response?.data?.error || "Couldn't create the auction");
    } finally {
      setBusy(false);
    }
  };

  if (!captains) return <Shell stepKey="start" match={match}><LoadingState /></Shell>;
  const pickList = (current, set, other) => captains.filter((c) => c.id !== other?.id).map((c) => (
    <Pick key={c.id} selected={current?.id === c.id} onClick={() => set(c)} note={c.team_name || null}>{c.name}</Pick>
  ));
  const onPicked = (person) => {
    setCaptains((list) => (list.some((c) => c.id === person.id) ? list : [...list, person]));
    (picking === "a" ? setA : setB)(person);
    setPicking(null);
  };

  return (
    <Shell stepKey="start" match={match}>
      {page === 0 && (<>
        <Question hint={match.captains?.length === 2
          ? "Already picked from the two teams — tap Next, or choose someone else. Captains are never auctioned."
          : "They run the draft; they're never auctioned themselves. Next you'll get the player list to share with both captains."}>Who is Captain A?</Question>
        {pickList(a, setA, b)}
        <Big kind="white" onClick={() => setPicking("a")}>Someone else — make a player captain</Big>
        <Big onClick={() => setPage(1)} disabled={!a}>Next</Big>
      </>)}
      {page === 1 && (<>
        <Question>Who is Captain B?</Question>
        {pickList(b, setB, a)}
        <Big kind="white" onClick={() => setPicking("b")}>Someone else — make a player captain</Big>
        <Big onClick={saveCaptains} disabled={!b || busy}>{busy ? "Saving…" : "Next: player list"}</Big>
        <Big kind="white" onClick={() => setPage(0)}><ChevronLeft size={20} /> Back</Big>
      </>)}
      {page === 2 && (<>
        <Question hint={`${a.name} vs ${b.name} · post it in the auction WhatsApp group so both captains can plan their team before bidding.`}>Share the player list</Question>
        {!preview ? <LoadingState /> : preview.error ? <Card>{preview.error}</Card> : (<>
          {stillOdd.length + missing.length > 0 && (
            <Card className="ring-2 ring-amber-200">
              <p className="font-bold text-brand-ink">
                {stillOdd.length > 0 && `${stillOdd.map((g) => `${groupName(g.category)} (${g.count})`).join(", ")} ${stillOdd.length > 1 ? "are" : "is"} odd. `}
                {missing.length > 0 && `${missing.map((p) => p.name).join(", ")} ${missing.length > 1 ? "have" : "has"} no group yet.`}
              </p>
              <BigLink to={`/manage/step/votes?slot=${match.slot_id}`}>Fix it in one tap</BigLink>
            </Card>
          )}
          {sittingOut.length > 0 && <p className="text-brand-muted mb-3">Sitting out this match: {sittingOut.map((p) => p.name).join(", ")}</p>}
          {listReady && <PlayerListCard text={playerList} />}
        </>)}
        <Big kind={listReady ? "white" : "green"} onClick={() => setPage(3)} disabled={!listReady}>Next: create the auction</Big>
        <Big kind="white" onClick={() => setPage(1)}><ChevronLeft size={20} /> Back</Big>
      </>)}
      {page === 3 && (<>
        <Question hint={`${a.name} vs ${b.name}`}>Ready to create the auction?</Question>
        {!preview ? <LoadingState /> : preview.error ? <Card>{preview.error}</Card> : (
          <Card>
            <p className="font-bold text-brand-ink mb-1 flex items-center gap-2"><Users size={18} /> {poolSize} players in the pool</p>
            <p className="text-brand-muted">{groups.filter((g) => g.count).map((g) => `${g.count} ${groupName(g.category)}`).join(" · ")}</p>
          </Card>
        )}
        <Big onClick={create} disabled={busy || !listReady}>{busy ? "Creating…" : "Create auction"}</Big>
        <Big kind="white" onClick={() => setPage(2)}><ChevronLeft size={20} /> Back to the player list</Big>
      </>)}
      {picking && <CaptainPicker excludeId={(picking === "a" ? b : a)?.id} onPick={onPicked} onCancel={() => setPicking(null)} />}
    </Shell>
  );
}

// ---------- share the teams ----------
// /matches/<slot>/teams → the captain_a/captain_b shape buildWhatsAppSummary reads.
export function offlineAsAuction(data) {
  const side = (t) => {
    const players = t?.players || [];
    const cap = players.find((p) => p.captain);
    return { team_name: t?.name, jersey: t?.jersey, name: cap?.name || "", roster: players.filter((p) => p !== cap) };
  };
  return { captain_a: side(data.teams?.[0]), captain_b: side(data.teams?.[1]) };
}

function ShareStep({ match }) {
  const [auction, setAuction] = useState(null);
  const [shared, setShared] = useState(() => wasShared(match.slot_id));
  const offlineSaved = !match.auction && !!match.offline?.teams_saved;
  useEffect(() => {
    if (match.auction?.status === "completed") api.get(`/auction/${match.auction.id}`).then((r) => setAuction(r.data)).catch(() => {});
    // Offline auction: the pasted teams, in the same shape as an auction's.
    else if (offlineSaved) api.get(`/matches/${match.slot_id}/teams`).then((r) => setAuction(offlineAsAuction(r.data))).catch(() => {});
  }, [match.auction, offlineSaved, match.slot_id]);
  const text = useMemo(() => (auction ? buildWhatsAppSummary(auction) : ""), [auction]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      markShared(match.slot_id); setShared(true);
      toast.success("Copied — paste it into the WhatsApp group");
    } catch {
      toast.error("Couldn't copy — press and hold the text below to copy it");
    }
  };

  if (match.auction?.status !== "completed" && !offlineSaved) {
    return (
      <Shell stepKey="share" match={match}>
        <Question hint={match.offline ? "Paste the offline teams first." : "Finish the auction first."}>Nothing to share yet</Question>
        <BigLink to={`/manage?slot=${match.slot_id}`} kind="white">Back to This week</BigLink>
      </Shell>
    );
  }
  return (
    <Shell stepKey="share" match={match}>
      <Question hint="Only names are shared — prices stay private.">Share the teams</Question>
      {!auction ? <LoadingState /> : <Card><pre className="whitespace-pre-wrap text-sm text-gray-800 font-sans">{text}</pre></Card>}
      <Big onClick={copy} disabled={!auction}><Copy size={20} /> Copy for WhatsApp</Big>
      {shared && (
        <>
          <Card className="ring-2 ring-pitch-200 mt-3"><b className="text-pitch-800">All steps done for this match</b></Card>
          <BigLink to={`/manage?slot=${match.slot_id}`} kind="white">Back to This week</BigLink>
        </>
      )}
    </Shell>
  );
}

// ---------- router ----------
// close and odd are old links: both are on the one screen now.
const STEPS = { votes: LineupStep, close: LineupStep, odd: LineupStep, attend: AttendStep, start: StartStep, share: ShareStep };

export default function GuidedStep() {
  const { step } = useParams();
  const [params] = useSearchParams();
  const slotId = params.get("slot");
  const [overview, setOverview] = useState(null);
  const reload = useCallback(() => api.get("/admin/overview").then((r) => setOverview(r.data)).catch(() => setOverview({ matches: [] })), []);
  useEffect(() => { if (step !== "setup") reload(); }, [reload, step]);

  if (step === "setup") return <SetupStep />;
  const Step = STEPS[step];
  if (!Step) return <Shell stepKey="setup"><Card>Unknown step.</Card></Shell>;
  if (!overview) return <Shell stepKey={step}><LoadingState /></Shell>;
  const matches = overview.matches || [];
  // Opened without a match in the link (a bookmark, a typed address): with
  // one match coming up there's nothing to ask; with several, ask which.
  // Only a link naming a match that has gone gets the "not coming up" note.
  const match = slotId ? matches.find((m) => m.slot_id === slotId) : matches.length === 1 ? matches[0] : null;
  if (!slotId && !match) {
    return (
      <Shell stepKey={step}>
        {matches.length ? (
          <>
            <Question hint="Pick the match to work on.">Which match?</Question>
            {matches.map((m) => (
              <Link key={m.slot_id} to={`/manage/step/${step}?slot=${m.slot_id}`}
                className="w-full flex items-center gap-3 rounded-2xl border-2 border-brand-line bg-white hover:border-gray-300 px-4 min-h-[56px] py-2.5 mb-2 font-bold text-brand-ink">
                <span className="flex-1">
                  {m.label}
                  {m.match_date && <span className="block text-sm font-semibold text-brand-muted">{formatDateDisplay(m.match_date)}</span>}
                </span>
                <ChevronRight size={20} className="text-brand-muted" />
              </Link>
            ))}
          </>
        ) : (
          <>
            <Card>No matches coming up. Set one up first.</Card>
            <BigLink to="/manage/step/setup">Set up a match</BigLink>
          </>
        )}
        <BigLink to="/manage" kind="white">Back to This week</BigLink>
      </Shell>
    );
  }
  if (!match) {
    return (
      <Shell stepKey={step}>
        <Card>This match isn't coming up any more (it may have been played or cancelled).</Card>
        <BigLink to="/manage" kind="white">Back to This week</BigLink>
      </Shell>
    );
  }
  return <Step match={match} reload={reload} />;
}

