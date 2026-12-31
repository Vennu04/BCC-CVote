import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { Shirt } from "lucide-react";
import api from "../utils/api";
import Navbar from "../components/Navbar";
import PageHeader from "../components/PageHeader";
import { LoadingState } from "../components/LoadingState";

// A match's final teams, for everyone — but only once they're final (the
// live auction finished, or an admin saved the teams of an offline auction).
export default function MatchTeams() {
  const { slotId } = useParams();
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    api.get(`/matches/${slotId}/teams`).then((r) => setData(r.data))
      .catch((err) => setError(err.response?.data?.error || "Couldn't load the teams"));
  }, [slotId]);
  return (
    <div className="min-h-screen bg-brand-ground">
      <Navbar />
      <PageHeader title="The teams" subtitle={data?.source === "offline" ? "Auction done offline" : data ? "From the live auction" : undefined} />
      <div className="max-w-3xl mx-auto px-4 py-4">
        {error ? (
          <div className="bg-white rounded-2xl shadow-soft p-4">
            <p className="font-black text-brand-ink">{error}</p>
            <p className="text-sm text-brand-muted mt-1">The teams show here once the auction is over.</p>
            <Link to="/matches" className="btn-secondary inline-block mt-3">Back to Matches</Link>
          </div>
        ) : !data ? <LoadingState /> : (
          <div className="grid sm:grid-cols-2 gap-3">
            {data.teams.map((t) => (
              <section key={t.side} className="bg-white rounded-2xl shadow-soft p-4" aria-label={t.name}>
                <h2 className="font-black text-brand-ink text-lg">{t.name}</h2>
                {t.jersey && <p className="text-sm text-brand-muted flex items-center gap-1"><Shirt size={14} /> {t.jersey}</p>}
                <ol className="mt-2 list-decimal pl-5 space-y-0.5">
                  {t.players.map((p) => <li key={p.id || p.name}>{p.name}{p.captain ? <b className="text-xs ml-1">(c)</b> : null}</li>)}
                </ol>
              </section>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
