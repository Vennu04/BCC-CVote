// Live auction updates over Server-Sent Events (GET /auction/<id>/stream).
// fetch() rather than EventSource, because EventSource can't send the
// Authorization header this app's login uses.

const BASE = import.meta.env.VITE_API_URL || "/api";
const SILENCE_MS = 25000; // server pings every 10 s; this long without anything = dead

// Parses one SSE frame ("event: x\ndata: y") into { event, data }.
export function parseFrame(frame) {
  let event = "message";
  const data = [];
  for (const line of frame.split("\n")) {
    if (line.startsWith(":")) continue;
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
  }
  return data.length ? { event, data: data.join("\n") } : null;
}

// Opens the stream and calls onAuction(payload) for every update. Resolves
// when the stream ends normally (the server closes it every few minutes —
// just reconnect); rejects with err.status set when it can't be opened.
export async function readAuctionStream(auctionId, { onAuction, onGone, signal }) {
  const token = sessionStorage.getItem("bcc_token");
  const res = await fetch(`${BASE}/auction/${auctionId}/stream`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" },
    signal,
    cache: "no-store",
  });
  if (!res.ok || !res.body) {
    const err = new Error(`stream ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let silence;
  const resetSilence = () => {
    clearTimeout(silence);
    silence = setTimeout(() => reader.cancel().catch(() => {}), SILENCE_MS);
  };
  resetSilence();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      resetSilence();
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let cut;
      while ((cut = buffer.indexOf("\n\n")) >= 0) {
        const frame = parseFrame(buffer.slice(0, cut));
        buffer = buffer.slice(cut + 2);
        if (!frame) continue;
        if (frame.event === "auction") onAuction(JSON.parse(frame.data));
        else if (frame.event === "gone") { onGone?.(); return; }
      }
    }
  } finally {
    clearTimeout(silence);
  }
}
