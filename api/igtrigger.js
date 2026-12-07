// ============================================================
// /api/igtrigger — déclenche le robot Instagram (GitHub Actions) à l'heure exacte
// GET /api/igtrigger?key=CRON_SECRET&slot=piege            → lance le workflow « Robot Instagram » (marché fr)
// GET /api/igtrigger?key=CRON_SECRET&slot=reel&market=fr
// Pourquoi : le planificateur de GitHub Actions (cron) tourne quand il veut — constaté du 9 au 13 oct. 2026 :
// 4 à 7 exécutions par jour au lieu de 24, aucune dans les fenêtres de publication. Un service de cron
// externe précis à la minute (cron-job.org) appelle cette adresse aux heures choisies ; elle demande à
// GitHub de lancer le workflow immédiatement avec le créneau forcé (run.js ignore alors l'heure).
// Variable Vercel requise : GITHUB_TOKEN (jeton à granularité fine, dépôt Aeryndo, Actions : lecture/écriture).
// Jamais deux posts le même jour pour un même créneau : run.js vérifie state.json.
// Garde-fou (1er déc. 2026) : un appel HORS de la fenêtre du créneau (jour + heure locale ± 40 min, comme le filet
// GitHub) ne lance rien et répond 200 « hors fenêtre ». Raison : le bouton « Effectuer des tests » de cron-job.org
// appelle réellement l'adresse — le 1er déc., cinq tests ont publié cinq contenus en dix minutes. Un test est
// désormais inoffensif ; `&force=1` passe outre (rattrapages manuels, à n'utiliser qu'en connaissance de cause).
// ============================================================
const D = require("./_data.js");
let MARKETS = [];
try { MARKETS = require("../instagram/content/markets.json"); } catch (e) { console.error("igtrigger : markets.json introuvable, garde-fou désactivé —", e.message); }

// Le créneau est-il dû maintenant pour ce marché ? → { due, label }
function window(marketId, slotId, date) {
  if (!MARKETS.length) return { due: true, label: "sans garde-fou" }; // fichier absent du bundle : on laisse passer (comportement d'avant)
  const m = MARKETS.find(x => x.id === marketId); if (!m) return { due: false, label: "marché inconnu" };
  const s = (m.slots || []).find(x => x.id === slotId); if (!s) return { due: false, label: "créneau inconnu" };
  const f = new Intl.DateTimeFormat("en-GB", { timeZone: m.tz, weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false });
  const p = {}; for (const x of f.formatToParts(date || new Date())) p[x.type] = x.value;
  const days = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const now = (Number(p.hour) % 24) * 60 + Number(p.minute), want = s.hour * 60 + s.minute;
  const label = `${["dim", "lun", "mar", "mer", "jeu", "ven", "sam"][s.day]} ${String(s.hour).padStart(2, "0")}h${String(s.minute).padStart(2, "0")} (${m.tz})`;
  return { due: days[p.weekday] === s.day && Math.abs(now - want) <= 40, label };
}

const REPO = process.env.GITHUB_REPO || "vsactivites-cmd/Aeryndo";
const SLOTS = new Set(["piege", "refuses", "deal", "reel", "story-piege", "story-refuses", "story-deal", "story-reel", "digest", "auto"]);
// « auto » = filet de sécurité (1er déc. 2026) : lance le robot sans créneau forcé ; run.js publie alors ce qui est dû
// dans la fenêtre courante et rien d'autre (jamais deux fois le même créneau le même jour). Appelé toutes les heures
// à :00 par cron-job.org, il remplace le cron GitHub, qui ne tourne pas quand il faut (aucune exécution entre 15h30 et
// 20h le 1er déc. : le piège de 18h30 n'a pas été rattrapé).

module.exports = async (req, res) => {
  const q = req.query || {};
  const secret = (process.env.CRON_SECRET || "").trim();
  if (!secret || String(q.key || "").trim() !== secret) return D.sendJson(res, 401, { ok: false, error: "clé requise" });
  const slot = String(q.slot || "").trim();
  if (!SLOTS.has(slot)) return D.sendJson(res, 400, { ok: false, error: "slot inconnu", slots: [...SLOTS] });
  const market = String(q.market || "fr").replace(/[^a-z0-9_-]/gi, "").slice(0, 12) || "fr";
  const w = q.probe === "1" ? { due: true, label: "probe" } : slot === "auto" ? { due: true, label: "auto" } : window(market, slot);
  if (!w.due && q.force !== "1") return D.sendJson(res, 200, { ok: true, launched: false, slot, market, at: new Date().toISOString(), note: "hors fenêtre (" + w.label + ") : rien lancé — un test depuis cron-job.org est sans effet ; ajouter &force=1 pour forcer" });
  const token = (process.env.GITHUB_TOKEN || "").trim();
  if (!token) return D.sendJson(res, 500, { ok: false, error: "GITHUB_TOKEN manquant dans Vercel" });
  // &probe=1 (7 déc. 2026) : vérifie que le jeton GitHub est accepté, SANS rien lancer (après un renouvellement du jeton).
  if (q.probe === "1") {
    try {
      const r = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/instagram.yml`, {
        headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "AeryndoBot/1.0" }
      });
      const j = await r.json().catch(() => ({}));
      return D.sendJson(res, r.ok ? 200 : 502, { ok: r.ok, probe: true, github: r.ok ? "ok — jeton accepté, workflow « " + (j.name || "instagram") + " » visible, état " + (j.state || "?") : "refusé : HTTP " + r.status + " " + (j.message || ""), launched: false });
    } catch (e) { return D.sendJson(res, 500, { ok: false, probe: true, error: String(e && e.message || e) }); }
  }
  try {
    const r = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/instagram.yml/dispatches`, {
      method: "POST",
      headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "AeryndoBot/1.0", "Content-Type": "application/json" },
      body: JSON.stringify({ ref: "main", inputs: { slot: slot === "auto" ? "" : slot, market, dry: q.dry === "1" ? "1" : q.dry === "0" ? "0" : "" } })
    });
    if (r.status === 204) return D.sendJson(res, 200, { ok: true, launched: true, slot, market, at: new Date().toISOString(), note: "workflow lancé ; voir github.com/" + REPO + "/actions" });
    const txt = await r.text();
    return D.sendJson(res, 502, { ok: false, error: "GitHub " + r.status + " " + txt.slice(0, 300) });
  } catch (e) {
    return D.sendJson(res, 500, { ok: false, error: String(e && e.message || e) });
  }
};
