import toast from "react-hot-toast";
import { Copy, KeyRound } from "lucide-react";
import { copyText, loginText } from "../utils/credentials";

// A login just made or reset: the code and password, with Copy code / Copy
// password / Copy both. Shown once — the app only keeps the password's hash.
export default function CredentialsCard({ name, team_code, password, title, note, className = "" }) {
  const shape = "min-h-[44px] px-3 rounded-xl border text-sm font-bold inline-flex items-center gap-1.5";
  const btn = `${shape} bg-white border-brand-line text-brand-navy`;
  return (
    <div className={`rounded-2xl bg-pitch-50 p-3 text-sm ${className}`} role="status">
      <p className="font-extrabold text-pitch-800 flex items-center gap-1.5"><KeyRound size={16} /> {title || `${name}'s login`}</p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 my-2 text-pitch-900">
        <dt className="text-pitch-800">Code</dt><dd className="font-mono font-bold break-all">{team_code}</dd>
        <dt className="text-pitch-800">Password</dt><dd className="font-mono font-bold break-all">{password}</dd>
      </dl>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={btn} onClick={() => copyText(team_code, toast, "Code copied")}><Copy size={14} /> Copy code</button>
        <button type="button" className={btn} onClick={() => copyText(password, toast, "Password copied")}><Copy size={14} /> Copy password</button>
        <button type="button" className={`${shape} bg-brand-navy border-brand-navy text-white`}
          onClick={() => copyText(loginText({ name, team_code, password }), toast, "Login copied")}><Copy size={14} /> Copy both</button>
      </div>
      <p className="text-pitch-800 mt-2 text-xs">{note || "Shown only now — send it to them. They choose a new password the first time they log in."}</p>
    </div>
  );
}
