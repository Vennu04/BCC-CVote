import { Link } from "react-router-dom";
import toast from "react-hot-toast";
import api from "../../utils/api";
import Navbar from "../../components/Navbar";
import ManageHeader from "../../components/ManageHeader";
import { useAuth } from "../../context/AuthContext";
import { canDoDestructive, canRunAuctions } from "../../utils/roles";
import { CalendarDays, Vote, PlusCircle, Users, ClipboardCheck, Gavel, FlaskConical, BarChart3, Download, ChevronRight, Shield, SlidersHorizontal, CalendarCheck, Trophy } from "lucide-react";

// Manage › All tools — every admin page from before the guided checklist,
// kept for anything unusual. Nothing was removed; This week just means you
// rarely need to come here. Grouped under headings so the right page is
// found by topic rather than by reading a list of twelve.
const SECTIONS = ["Matches", "Players", "Auction", "Votes & admin"];
const TOOLS = [
  { to: "/manage/tournaments", icon: Trophy, section: "Matches", title: "Tournaments", text: "Create, teams, groups, qualified teams, finals" },
  { to: "/manage/matches/fixtures", icon: CalendarDays, section: "Matches", title: "Fixtures & teams", text: "Dates, results, add or rename teams" },
  { to: "/schedule", icon: CalendarCheck, section: "Matches", title: "Match dates", text: "Let the two captains agree a date; it's set when both tick" },
  { to: "/manage/matches/windows", icon: Vote, section: "Matches", title: "Voting times", text: "Change when voting opens or closes, or cancel a match" },
  { to: "/manage/matches/windows#extra", icon: PlusCircle, section: "Matches", title: "Extra match", text: "A match on any date — rain day, holiday" },
  { to: "/manage/players/people", icon: Users, section: "Players", title: "People", text: "Groups, passwords, stats, add or remove" },
  { to: "/manage/players/attendance", icon: ClipboardCheck, section: "Players", title: "Attendance", text: "Tick who turned up; ranking and knockout list" },
  { to: "/manage/auction/run", icon: Gavel, section: "Auction", title: "Run an auction", text: "Set up, start, reopen or finish" },
  { to: "/manage/auction/run#practice", icon: FlaskConical, section: "Auction", title: "Practice auction", text: "Rehearse with anyone" },
  { to: "/manage/tools/votes", icon: BarChart3, section: "Votes & admin", title: "Votes & insights", text: "Every voter × match, trends" },
  { to: "/manage/tools/admins", icon: Shield, section: "Votes & admin", title: "Admins", text: "Add or remove who can manage the app", fullAdminOnly: true },
  { to: "/manage/tools/settings", icon: SlidersHorizontal, section: "Votes & admin", title: "Settings", text: "Auction rules: purse, base price, clocks, pool size", fullAdminOnly: true },
];

const EXPORTS = [
  ["/admin/export/available-players", "BCC-Available-Players", "xlsx", "Available players (Excel)"],
  ["/admin/export/excel", "BCC-Availability", "xlsx", "All votes (Excel)"],
  ["/admin/export/csv", "BCC-Availability", "csv", "All votes (CSV)"],
];

async function download(endpoint, prefix, ext) {
  try {
    const res = await api.get(endpoint, { responseType: "blob" });
    const url = window.URL.createObjectURL(new Blob([res.data]));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${prefix}-${new Date().toISOString().slice(0, 10)}.${ext}`;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    window.URL.revokeObjectURL(url);
    toast.success(`${ext.toUpperCase()} downloaded`);
  } catch {
    toast.error("Download failed");
  }
}

export default function AllTools() {
  const { user } = useAuth();
  const tools = TOOLS.filter((t) => (!t.fullAdminOnly || canDoDestructive(user)) && (t.section !== "Auction" || canRunAuctions(user)));
  return (
    <div className="min-h-screen bg-brand-ground">
      <Navbar />
      <ManageHeader hub="tools" subtitle="Everything you can do in the app. For the usual weekly jobs, use This week." />
      <div className="max-w-3xl mx-auto px-4 py-4">
        {SECTIONS.map((section, i) => {
          const items = tools.filter((t) => t.section === section);
          if (!items.length) return null;
          return (
            <section key={section} aria-label={section}>
              <h2 className={`text-xs font-black uppercase tracking-wider text-brand-muted mb-2 ${i ? "mt-6" : ""}`}>{section}</h2>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {items.map(({ to, icon: Icon, title, text }) => (
                  <Link key={to} to={to} className="flex items-center gap-3 bg-white rounded-2xl shadow-soft px-4 min-h-[68px] py-3 hover:bg-gray-50">
                    <span className="w-11 h-11 shrink-0 rounded-2xl bg-brand-navy text-white grid place-items-center"><Icon size={20} /></span>
                    <span className="flex-1 min-w-0">
                      <span className="block font-black text-brand-ink">{title}</span>
                      <span className="block text-sm text-brand-muted">{text}</span>
                    </span>
                    <ChevronRight size={18} className="text-brand-muted" />
                  </Link>
                ))}
              </div>
            </section>
          );
        })}
        <h2 className="text-xs font-black uppercase tracking-wider text-brand-muted mt-6 mb-2">Download</h2>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          {EXPORTS.map(([endpoint, prefix, ext, label]) => (
            <button key={label} type="button" onClick={() => download(endpoint, prefix, ext)}
              className="flex items-center gap-2 bg-white rounded-2xl shadow-soft px-4 min-h-[56px] font-bold text-gray-800 hover:bg-gray-50">
              <Download size={18} className="text-brand-navy" /> {label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
