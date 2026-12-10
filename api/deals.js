// ============================================================
// /api/deals — les deals affichés sur le site
//
// Uniquement ce que le robot (/api/scan) a VÉRIFIÉ en temps réel (Google Flights ou Amadeus) :
// prix confirmé, compagnie, appareil, lit à plat ou non. Rien d'écrit à la main.
// Un deal dont la preuve date de plus de 24 h ou dont le départ est passé
// n'est pas servi. Section vide côté site quand la liste est vide.
// GET /api/deals            → { ok, deals:[…], palmares:[…], scan:{at,…}, verifier }
// Chaque deal porte « photo » : /api/photo?city=XXX (photo de destination, Pixabay, servie par nous).
// « palmares » : les deals passés réellement dénichés (api/_palmares.js), pour la section « Dénichés par Aeryndo ».
// GET /api/deals?history=1  → ajoute l'historique de prix de chaque deal
// ============================================================
const D = require("./_data.js");
const S = require("./_store.js");
const V = require("./_verify.js");
const P = require("./_palmares.js");

const MAX_AGE_HOURS = 36;   // aligné sur DEAL_TTL_HOURS du robot : le site affiche « vérifié le … » en toute honnêteté

// « Chongqing Jiangbei International Airport » → « Chongqing Jiangbei » (repli quand l'annuaire ne connaît pas l'aéroport)
function cleanAirport(name) {
  return String(name || "").replace(/\b(International|Intl\.?|Airport|Aéroport|Aeroporto|Aeropuerto|Flughafen)\b/gi, "").replace(/\s{2,}/g, " ").trim();
}

module.exports = async (req, res) => {
  const q = req.query || {};
  const today = D.todayISO();
  const list = (await S.get("deals:list")) || [];
  const fresh = list.filter(d => d.dep > today && (Date.now() - Date.parse(d.verifiedAt)) / 3600000 < MAX_AGE_HOURS);
  const last = (await S.get("scan:last")) || null;

  const deals = fresh.map(d => ({
    id: d.id, from: d.from, to: d.to, dep: d.dep, ret: d.ret,
    price: d.price, prevPrice: d.prevPrice, changedAt: d.changedAt,
    median: d.median, discount: d.discount, distance: d.distance, perKm: d.perKm, dates: d.dates,
    // v9 : économie en euros (contre la médiane mesurée de la route, jamais contre un chiffre inventé),
    // date limite d'émission quand la source l'annonce, temps de vol, source.
    savings: d.median && d.median > d.price ? Math.round(d.median - d.price) : null,
    deadline: d.source && d.source.deadline ? d.source.deadline : null,
    flightMinutes: d.flightMinutes || null,
    // v11.1 : durée porte à porte de l'aller et escales (ville FR/EN, durée, de nuit) — absentes sur les deals
    // vérifiés avant la v11.1, jusqu'à leur prochain contrôle ; le site se contente alors du temps de vol.
    totalMinutes: d.totalMinutes || null,
    layovers: Array.isArray(d.layovers) && d.layovers.length ? d.layovers.map(l => ({ at: l.at || null, name: l.name || null, minutes: l.minutes || 0, overnight: !!l.overnight })) : null,
    source: d.source ? { name: d.source.name, announced: d.source.announced } : null,
    carrier: d.carrier, carrierName: d.carrierName, carriers: d.carriers, aircraft: d.aircraft, stops: d.stops,
    seat: d.seat, seats: d.seats, reasons: d.reasons,
    foundAt: d.foundAt, verifiedAt: d.verifiedAt,
    // v11.2 : lien reconstruit à chaque lecture (vitrine vols.aeryndo.co), le lien mémorisé au contrôle n'est qu'un repli
    link: D.aviasalesLink({ from: d.from, to: d.to, dep: d.dep, ret: d.ret, pax: 1, sub: D.SUB.deal }) || d.link,
    airlines: D.airlinesFor(d.from, d.to),
    photo: "/api/photo?city=" + D.cityCode(d.to)
  }));

  // v9 : l'historique de prix est servi d'office (mini-courbe sur la carte) ; ?history=0 pour l'omettre
  if (q.history !== "0") {
    await Promise.all(deals.map(async d => { d.history = (await S.get("deals:history:" + d.id).catch(() => null)) || []; }));
  }
  // v11.1 : nom de la ville d'escale (table interne, sinon annuaire Travelpayouts mémorisé 180 j) ; à défaut, le code.
  await Promise.all(deals.map(async d => {
    for (const l of d.layovers || []) {
      const city = l.at ? await P.cityNames(l.at).catch(() => null) : null;
      l.city = city && city.fr && city.fr !== l.at ? city : (l.name ? { fr: cleanAirport(l.name), en: cleanAirport(l.name) } : { fr: l.at, en: l.at });
    }
  }));

  D.sendJson(res, 200, {
    ok: true,
    updated: new Date().toISOString(),
    verifier: V.NAME,
    store: S.PERSISTENT ? "upstash" : "mémoire",
    scan: last ? { at: last.at, verifyUsed: last.verifyUsed, cap: last.cap } : null,
    count: deals.length,
    deals,
    palmares: await P.list(),
    marker: D.MARKER
  }, 120);
};
