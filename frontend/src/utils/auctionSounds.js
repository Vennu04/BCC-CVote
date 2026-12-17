// Live-auction sound effects, synthesized with Web Audio (no files to load,
// works offline). One on/off switch per device, remembered in localStorage.

const KEY = "bcc_auction_sound";
let ctx = null;

export function soundOn() {
  try { return localStorage.getItem(KEY) !== "off"; } catch { return true; }
}

export function setSoundOn(on) {
  try { localStorage.setItem(KEY, on ? "on" : "off"); } catch { /* private mode */ }
  if (on) unlockAudio();
}

// Browsers only allow audio after a tap; call this from any click handler.
export function unlockAudio() {
  try {
    ctx = ctx || new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === "suspended") ctx.resume();
  } catch { /* no audio on this device */ }
}

function tone({ freq, type = "sine", start = 0, length = 0.2, volume = 0.25, slideTo }) {
  const t = ctx.currentTime + start;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t);
  if (slideTo) osc.frequency.exponentialRampToValueAtTime(slideTo, t + length);
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(volume, t + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + length);
  osc.connect(gain).connect(ctx.destination);
  osc.start(t);
  osc.stop(t + length + 0.02);
}

function knock(start, volume) {
  // A short burst of filtered noise + a low thump = a gavel hitting wood.
  const t = ctx.currentTime + start;
  const buffer = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 0.08), ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / data.length) ** 3;
  const src = ctx.createBufferSource();
  const filter = ctx.createBiquadFilter();
  const gain = ctx.createGain();
  src.buffer = buffer;
  filter.type = "lowpass";
  filter.frequency.value = 1400;
  gain.gain.value = volume;
  src.connect(filter).connect(gain).connect(ctx.destination);
  src.start(t);
  tone({ freq: 140, slideTo: 60, start, length: 0.18, volume: volume * 0.9 });
}

function play(fn) {
  if (!soundOn()) return;
  try {
    unlockAudio();
    if (ctx) fn();
  } catch { /* sound is a bonus, never an error */ }
}

// Gavel: knock, knock, KNOCK — then a bright "sold" chime.
export const playSold = () => play(() => {
  knock(0, 0.5); knock(0.22, 0.5); knock(0.5, 0.9);
  tone({ freq: 1046, start: 0.62, length: 0.6, volume: 0.18 });
  tone({ freq: 1568, start: 0.7, length: 0.7, volume: 0.12 });
});

// Unsold: a soft falling tone.
export const playUnsold = () => play(() => tone({ freq: 440, slideTo: 220, length: 0.45, volume: 0.18, type: "triangle" }));

// New bid: a quick rising blip.
export const playBid = () => play(() => tone({ freq: 700, slideTo: 1050, length: 0.12, volume: 0.15 }));

// Last seconds of the clock.
export const playTick = () => play(() => tone({ freq: 1200, length: 0.05, volume: 0.12, type: "square" }));

export function vibrate(pattern) {
  try { if (navigator.vibrate) navigator.vibrate(pattern); } catch { /* unsupported */ }
}
