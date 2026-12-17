// Shareable images drawn on a <canvas>: a "SOLD" card for one player and a
// team sheet for the finished auction. Names only — no prices, which stay
// confidential. Shared through the phone's share sheet (WhatsApp etc.) when
// it supports files, otherwise downloaded.
import { CATEGORY_LABELS, CATEGORY_ORDER } from "./categories";

const NAVY = "#0f2547";
const NAVY_LIGHT = "#1d3a6b";
const GOLD = "#f5b301";
const WHITE = "#ffffff";
const FONT = "'Barlow Condensed', system-ui, sans-serif";

async function fontsReady() {
  try {
    await Promise.all([document.fonts.load(`800 40px ${FONT}`), document.fonts.load(`700 40px ${FONT}`)]);
  } catch { /* fall back to the system font */ }
}

function fit(ctx, text, maxWidth, size, weight = 800) {
  let s = size;
  ctx.font = `${weight} ${s}px ${FONT}`;
  while (ctx.measureText(text).width > maxWidth && s > 20) {
    s -= 4;
    ctx.font = `${weight} ${s}px ${FONT}`;
  }
  return s;
}

function background(ctx, w, h) {
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, NAVY_LIGHT);
  g.addColorStop(1, NAVY);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = "rgba(245,179,1,0.35)";
  ctx.lineWidth = 6;
  ctx.strokeRect(30, 30, w - 60, h - 60);
}

function footer(ctx, w, h, line) {
  ctx.fillStyle = "rgba(255,255,255,0.7)";
  ctx.textAlign = "center";
  ctx.font = `700 34px ${FONT}`;
  ctx.fillText(line, w / 2, h - 80);
}

const toBlob = (canvas) => new Promise((resolve) => canvas.toBlob(resolve, "image/png"));

export async function soldCardBlob({ playerName, category, kind, toName, toTeam, matchLabel }) {
  await fontsReady();
  const w = 1080, h = 1350;
  const canvas = document.createElement("canvas");
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext("2d");
  background(ctx, w, h);
  ctx.textAlign = "center";

  ctx.fillStyle = "rgba(255,255,255,0.75)";
  ctx.font = `700 40px ${FONT}`;
  ctx.fillText((matchLabel || "BCC auction").toUpperCase(), w / 2, 150);

  ctx.save();
  ctx.translate(w / 2, 420);
  ctx.rotate(-0.12);
  const stamp = kind === "free" ? "FREE PICK" : "SOLD";
  ctx.font = `800 220px ${FONT}`;
  ctx.lineWidth = 14;
  ctx.strokeStyle = GOLD;
  const sw = ctx.measureText(stamp).width + 80;
  ctx.strokeRect(-sw / 2, -190, sw, 240);
  ctx.fillStyle = GOLD;
  ctx.fillText(stamp, 0, 0);
  ctx.restore();

  ctx.fillStyle = WHITE;
  fit(ctx, playerName.toUpperCase(), w - 160, 150);
  ctx.fillText(playerName.toUpperCase(), w / 2, 760);

  if (category) {
    ctx.fillStyle = GOLD;
    ctx.font = `700 46px ${FONT}`;
    ctx.fillText((CATEGORY_LABELS[category] || category).toUpperCase(), w / 2, 840);
  }

  ctx.fillStyle = "rgba(255,255,255,0.8)";
  ctx.font = `700 52px ${FONT}`;
  ctx.fillText("JOINS", w / 2, 980);
  ctx.fillStyle = WHITE;
  const team = toTeam ? `${toTeam}` : `Team ${toName || ""}`;
  fit(ctx, team.toUpperCase(), w - 200, 96);
  ctx.fillText(team.toUpperCase(), w / 2, 1080);
  if (toTeam && toName) {
    ctx.fillStyle = "rgba(255,255,255,0.75)";
    ctx.font = `700 44px ${FONT}`;
    ctx.fillText(`Captain ${toName}`, w / 2, 1145);
  }
  footer(ctx, w, h, "🏏 BCC-CVote live auction");
  return toBlob(canvas);
}

export async function teamSheetBlob({ matchLabel, captainA, captainB }) {
  await fontsReady();
  const rows = Math.max(captainA?.roster?.length || 0, captainB?.roster?.length || 0);
  const w = 1080, h = Math.max(1350, 520 + rows * 62);
  const canvas = document.createElement("canvas");
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext("2d");
  background(ctx, w, h);
  ctx.textAlign = "center";
  ctx.fillStyle = GOLD;
  ctx.font = `800 96px ${FONT}`;
  ctx.fillText("THE TEAMS", w / 2, 170);
  ctx.fillStyle = "rgba(255,255,255,0.75)";
  ctx.font = `700 40px ${FONT}`;
  ctx.fillText((matchLabel || "").toUpperCase(), w / 2, 230);

  const order = (roster) => [...(roster || [])].sort(
    (a, b) => CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category));
  [[captainA, w * 0.27], [captainB, w * 0.73]].forEach(([c, x]) => {
    if (!c) return;
    ctx.fillStyle = WHITE;
    const title = (c.team_name || `Team ${c.name}`).toUpperCase();
    fit(ctx, title, w * 0.42, 60);
    ctx.fillText(title, x, 330);
    ctx.fillStyle = GOLD;
    ctx.font = `700 36px ${FONT}`;
    ctx.fillText(`C: ${c.name}`, x, 380);
    ctx.fillStyle = WHITE;
    order(c.roster).forEach((p, i) => {
      fit(ctx, p.name, w * 0.42, 44, 700);
      ctx.fillText(p.name, x, 460 + i * 62);
    });
  });
  ctx.strokeStyle = "rgba(255,255,255,0.2)";
  ctx.lineWidth = 3;
  ctx.beginPath(); ctx.moveTo(w / 2, 300); ctx.lineTo(w / 2, h - 150); ctx.stroke();
  footer(ctx, w, h, "🏏 BCC-CVote live auction");
  return toBlob(canvas);
}

// Share sheet with the image when the device supports it; otherwise download.
export async function shareImage(blob, filename, text) {
  const file = new File([blob], filename, { type: "image/png" });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], text });
      return "shared";
    } catch (err) {
      if (err?.name === "AbortError") return "cancelled";
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  return "downloaded";
}
