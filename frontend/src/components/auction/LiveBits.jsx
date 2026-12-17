import { useState } from "react";
import { Eye, Volume2, VolumeX } from "lucide-react";
import { setSoundOn, soundOn, unlockAudio } from "../../utils/auctionSounds";

// Sound on/off for this device (gavel, ticks, bid blips).
export function SoundToggle({ dark = true }) {
  const [on, setOn] = useState(soundOn());
  const toggle = () => { setSoundOn(!on); setOn(!on); };
  return (
    <button type="button" onClick={toggle} onPointerDown={unlockAudio} aria-pressed={on}
      aria-label={on ? "Sound on — tap to mute" : "Sound off — tap to turn on"}
      className={`min-h-[40px] px-3 rounded-xl flex items-center gap-1.5 text-sm font-bold ${
        dark ? "bg-white/10 hover:bg-white/15 text-white" : "bg-white shadow-soft text-brand-navy"}`}>
      {on ? <Volume2 size={16} /> : <VolumeX size={16} />} {on ? "Sound" : "Muted"}
    </button>
  );
}

// "● Live · 12 watching" — green when updates are pushed, amber when polling.
export function LiveStatus({ connection, watching, dark = true }) {
  const live = connection === "live";
  return (
    <span className={`inline-flex items-center gap-1.5 text-xs font-bold ${dark ? "text-white/80" : "text-brand-muted"}`}
      title={live ? "Updates arrive instantly" : "Refreshing every few seconds"}>
      <span className={`w-2 h-2 rounded-full ${live ? "bg-[#4ade80]" : "bg-amber-400"}`} />
      {live ? "Instant" : "Refreshing"}
      {watching > 0 && <><Eye size={13} className="ml-1.5" /> {watching} watching</>}
    </span>
  );
}

// Small green/grey dot: is this captain's auction screen open right now?
export function OnlineDot({ online }) {
  return (
    <span className={`inline-block w-2.5 h-2.5 rounded-full ${online ? "bg-[#22c55e]" : "bg-gray-300"}`}
      title={online ? "Online now" : "Not on the auction screen"} aria-label={online ? "online" : "offline"} />
  );
}
