// ============================================================
// Canal Telegram @aeryndo (2 déc. 2026) — le canal instantané du modèle autonome
//
// Chaque deal vérifié est publié dans le canal à la minute où le moteur le valide (scan.js), et un message court
// quand il part. Variables Vercel : TELEGRAM_BOT_TOKEN (jeton du bot créé via BotFather, jamais dans le code),
// TELEGRAM_CHAT (défaut "@aeryndo"). Sans jeton, tout est silencieux : le moteur ne dépend pas de Telegram.
// Lien de réservation tracé avec le sub_id « tg-deal » : on saura ce que Telegram rapporte.
// ============================================================
const D = require("./_data.js");
const P = require("./_palmares.js");

const TOKEN = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
const CHAT = (process.env.TELEGRAM_CHAT || "@aeryndo").trim();
const SITE = "https://aeryndo.co";
const ENABLED = !!TOKEN;

const esc = s => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const eur = n => Number(n).toLocaleString("fr-FR").replace(/ | /g, " ") + " €";
const MONTHS = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];
function dateFr(iso) { if (!iso) return ""; const [y, m, d] = String(iso).split("-").map(Number); return `${d} ${MONTHS[m - 1]} ${y}`; }
function hours(min) { if (!min) return null; const h = Math.floor(min / 60), m = min % 60; return m ? `${h} h ${String(m).padStart(2, "0")}` : `${h} h`; }

async function call(method, body) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(9000)
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error("Telegram " + method + " " + r.status + " " + (j.description || ""));
  return j.result;
}

// Envoie une photo légendée (HTML) ; si Telegram refuse la photo, envoie le texte seul.
async function send({ text, photo }) {
  if (!ENABLED) return { ok: false, skipped: "TELEGRAM_BOT_TOKEN absent" };
  if (photo && text.length <= 1000) {
    try { const r = await call("sendPhoto", { chat_id: CHAT, photo, caption: text, parse_mode: "HTML" }); return { ok: true, id: r.message_id, photo: true }; }
    catch (e) { /* photo refusée (taille, format) : texte seul */ }
  }
  const r = await call("sendMessage", { chat_id: CHAT, text, parse_mode: "HTML", link_preview_options: { is_disabled: true } });
  return { ok: true, id: r.message_id, photo: false };
}

async function names(code) { try { return await P.cityNames(code); } catch (e) { return null; } }

// Message « nouveau deal vérifié » — voix de la marque : précis, au prix juste, la preuve, la raison de réserver.
async function dealMessage(deal) {
  const from = await names(deal.from), to = await names(deal.to);
  const fromName = (from && from.fr) || deal.from, toName = (to && to.fr) || deal.to;
  const savings = deal.median && deal.median > deal.price ? Math.round(deal.median - deal.price) : null;
  const seat = deal.seat && deal.seat.detail ? deal.seat.detail : (deal.seat && deal.seat.kind === "flat" ? "lit à plat" : null);
  const link = D.aviasalesLink({ from: deal.from, to: deal.to, dep: deal.dep, ret: deal.ret, pax: 1, sub: "tg-deal" });
  const t = hours(deal.flightMinutes), tot = hours(deal.totalMinutes);
  // v11.1 — escale longue (≥ 3 h) ou de nuit dite avant le clic, comme sur le site
  const lays = (deal.layovers || []).filter(l => l && (l.overnight || l.minutes >= 180));
  const layNames = await Promise.all(lays.map(async l => { const n = l.at ? await names(l.at) : null; return n && n.fr && n.fr !== l.at ? n.fr : (l.name || l.at || "?"); }));
  const layTxt = lays.length ? lays.map((l, i) => `escale${l.overnight ? " de nuit" : ""} de ${hours(Math.round(l.minutes / 60) * 60 || l.minutes)} à ${esc(layNames[i])}`).join(", ") : "";
  const lines = [
    `✈️ <b>${esc(fromName)} → ${esc(toName)}</b> · Business`,
    `<b>${eur(deal.price)}</b> aller-retour par adulte, taxes comprises` + (savings ? ` · tarif habituel de la route ~${eur(deal.median)} — <b>vous gardez ${eur(savings)}</b>` : ""),
    `${esc(deal.carrierName || deal.carrier || "")}` + (deal.stops === 0 ? " · direct" : deal.stops ? ` · ${deal.stops} escale${deal.stops > 1 ? "s" : ""}` : "") + (tot ? ` · ${tot} porte à porte à l'aller` : t ? ` · ${t} de vol à l'aller` : ""),
    layTxt ? `⏳ À l'aller : ${layTxt}` : null,
    seat ? `💺 ${esc(seat)}` : null,
    `📅 ${dateFr(deal.dep)} → ${dateFr(deal.ret)}`,
    `✅ Vu à l'écran de paiement il y a quelques minutes. Les tarifs de ce niveau partent en général sous 48 h.`,
    ``,
    `👉 <a href="${esc(link)}">Réserver ce vol exactement</a> (lien partenaire) — mêmes dates, même cabine, même prix que chez le vendeur. Réserver par ce lien garde Aeryndo gratuit.`,
    `Tous les deals vérifiés : ${SITE}`
  ].filter(x => x !== null);
  return { text: lines.join("\n"), photo: `${SITE}/api/photo?city=${encodeURIComponent(D.cityCode(deal.to))}` };
}

// Message « parti » — la preuve que les tarifs ne durent pas (crédibilité), court.
async function goneMessage(deal, reason) {
  const from = await names(deal.from), to = await names(deal.to);
  const days = deal.foundAt ? Math.max(1, Math.round((Date.now() - Date.parse(deal.foundAt)) / 86400000)) : null;
  const why = /hors charte|prix en direct/.test(reason || "") ? "le tarif est remonté" : /introuvable|aucun tarif/.test(reason || "") ? "le tarif a disparu" : /imminent/.test(reason || "") ? "départ trop proche" : "il ne passe plus notre charte";
  return { text: `⏱ <b>${esc((from && from.fr) || deal.from)} → ${esc((to && to.fr) || deal.to)}</b> à ${eur(deal.price)} : parti${days ? ` après ${days} jour${days > 1 ? "s" : ""}` : ""} — ${why}.\nCeux qui l'ont vu à temps ont réservé. Les prochains arrivent ici en premier.` };
}

async function announceDeal(deal) { try { return await send(await dealMessage(deal)); } catch (e) { return { ok: false, error: String(e && e.message || e) }; } }
async function announceGone(deal, reason) { try { return await send(await goneMessage(deal, reason)); } catch (e) { return { ok: false, error: String(e && e.message || e) }; } }

module.exports = { ENABLED, CHAT, send, dealMessage, goneMessage, announceDeal, announceGone };
