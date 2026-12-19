// Turns a pasted WhatsApp list ("1. Srikanth ✅", "2) pant (late)") into
// people. Sure matches are returned as found; anything else comes back with
// its best candidates so the admin decides — it never guesses between two.
const clean = (s) => s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
  .replace(/\([^)]*\)/g, " ").replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();

const LEAD = /^\s*(?:\d+\s*[.):\-]?|[-*•])\s*/u;
const cleanLine = (line) => clean(line.replace(LEAD, ""));

// A pasted line as a name to save, capitals kept: "2) Pant (late) ✅" → "Pant".
export const pastedName = (line) => line.replace(LEAD, "").replace(/\([^)]*\)/g, " ")
  .replace(/[^\p{L}\p{N}\s.'-]/gu, " ").replace(/\s+/g, " ").trim();

export function matchNames(text, people) {
  const index = people.map((p) => ({ p, name: clean(p.name), code: clean(p.team_code || ""), words: clean(p.name).split(" ") }));
  const found = new Map();
  const unsure = [];
  for (const raw of text.split(/[\n,;]+/)) {
    const q = cleanLine(raw);
    if (!q) continue;
    const exact = index.filter((x) => x.name === q || x.code === q);
    const words = q.split(" ");
    const partial = index.filter((x) => words.every((w) => x.words.some((n) => n === w || (w.length >= 3 && n.startsWith(w)))));
    const hits = exact.length ? exact : partial;
    if (hits.length === 1) found.set(hits[0].p.id, hits[0].p);
    else {
      const near = hits.length ? hits : index.filter((x) => x.words.some((n) => words.some((w) => w.length >= 3 && n.slice(0, 3) === w.slice(0, 3))));
      unsure.push({ text: raw.trim(), candidates: near.slice(0, 5).map((x) => x.p) });
    }
  }
  return { found: [...found.values()], unsure };
}
