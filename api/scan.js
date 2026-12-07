// ============================================================
// /api/scan — le robot de chasse Aeryndo (balayage continu)
//
// Appelé toutes les ~30 minutes (GitHub Actions) + une fois par nuit (cron Vercel).
// Chaque passage, borné à ~45 s :
//   1. RADAR : rafraîchit les routes surveillées (instantané pour la première page).
//   2. RE-VÉRIFICATION : les deals affichés dont la preuve a plus de REVERIFY_HOURS
//      sont re-vérifiés en direct ; prix mis à jour, deal retiré s'il n'existe plus.
//   3. DÉCOUVERTE : avance d'un cran dans le panier mondial (round-robin), lit le
//      cache Travelpayouts (marché fr), note les candidats selon la charte.
//   4. VÉRIFICATION : les meilleurs candidats sont confirmés en temps réel par
//      Google Flights (SerpApi) ou Amadeus — voir _verify.js — (prix ≤ +10 %,
//      cabine Business, lit à plat sur le long-courrier).
//      Seuls les deals vérifiés sont écrits en mémoire, donc affichés.
//   5. TRAJETS SUIVIS : chaque route qu'un visiteur a cherchée puis suivie par
//      email est relue ; si son meilleur tarif baisse d'au moins DROP_PCT, la
//      personne reçoit une alerte (au plus une toutes les ALERT_GAP_HOURS).
//
// Protection : ?key=CRON_SECRET (ou user-agent vercel-cron). Sans CRON_SECRET
// défini, l'appel est libre mais un verrou empêche deux passages simultanés.
// ============================================================
const D = require("./_data.js");
const C = require("./_charte.js");
const V = require("./_verify.js");
const VE = require("./_veille.js");
const PR = require("./_promos.js");
const P = require("./_palmares.js");
const S = require("./_store.js");
const radar = require("./radar.js");
const M = require("./_mail.js");
const TG = require("./_telegram.js"); // canal Telegram @aeryndo : nouveau deal → message immédiat ; deal parti → « parti après N jours »

const ROUTES_PER_RUN = Number(process.env.SCAN_ROUTES_PER_RUN || 40);
const DAILY_CAP = Number(process.env.VERIFY_DAILY_CAP || process.env.AMADEUS_DAILY_CAP || V.DEFAULT_DAILY_CAP); // appels de vérification / jour (SerpApi Starter : 1 000/mois → 32/jour)
// ---------- Chasse France (2 déc. 2026, décision de Valentyna : « la France d'abord, on élargira plus tard ») ----------
// Constat de l'audit du 2 déc. : 12 deals vivants, 0 au départ de France ; le robot Instagram (départs PAR/NCE/LYS/
// MRS/BRU/GVA) se rabattait sur le palmarès. Avec 32 vérifications/jour, 20 villes de départ diluaient tout.
// PRIORITY_ORIGINS passe EN TÊTE partout : panier (seules ces origines sont relues), annonces des sites de deals
// (vérifiées d'abord), exploration (uniquement ces origines), ordre de vérification des candidats. Pour élargir :
// changer la variable Vercel PRIORITY_ORIGINS (liste de codes, "" = comportement d'avant, toute l'Europe).
const PRIORITY_ORIGINS = ("PRIORITY_ORIGINS" in process.env ? process.env.PRIORITY_ORIGINS : "PAR,NCE,LYS,MRS,GVA,BRU,MIL")
  .split(",").map(x => x.trim().toUpperCase()).filter(Boolean);
const FRANCE_FIRST = PRIORITY_ORIGINS.length > 0;
const isPriority = code => !FRANCE_FIRST || PRIORITY_ORIGINS.includes(code);
const EXPLORE_ORIGINS = FRANCE_FIRST ? PRIORITY_ORIGINS : ["PAR", "NCE", "LYS", "LON", "AMS", "BRU", "FRA", "MUC", "ZRH", "GVA", "MIL", "ROM", "MAD", "BCN", "LIS", "CPH", "STO", "DUB", "VIE", "IST"];
const EXPLORE_MARKETS = (process.env.EXPLORE_MARKETS || "fr,de,gb,es,it,tr,ae").split(",").map(x => x.trim()).filter(Boolean);
const VEILLE_PER_RUN = Number(process.env.VEILLE_PER_RUN || 2);   // annonces des sites de deals vérifiées par passage (prioritaires)
const VERIFY_PER_RUN = Number(process.env.VERIFY_PER_RUN || process.env.AMADEUS_PER_RUN || (V.NAME === "google" ? 2 : 4)); // nouveaux candidats vérifiés par passage
// Au-delà, un deal affiché est re-contrôlé. Avec Google Flights (8 vérifications/jour), une fois par
// jour suffit : chaque re-contrôle consomme le même budget que la découverte d'un nouveau deal.
const REVERIFY_HOURS = Number(process.env.SCAN_REVERIFY_HOURS || (V.NAME === "google" ? 20 : 8));
const DEAL_TTL_HOURS = 36;       // sans re-contrôle réussi, il disparaît (16 h de grâce après REVERIFY_HOURS : le budget du jour peut être épuisé)
// Budget réservé : les NOUVELLES vérifications (veille + découverte) ne peuvent pas consommer tout le budget du
// jour ; le reste sert à re-contrôler les deals affichés, qui sinon expireraient faute d'appels (v7).
// v8.2 (3 nov. 2026) : la réserve est proportionnée aux deals réellement affichés (un re-contrôle par deal et par
// jour) — constaté : 0 deal affiché et 3 nouveautés/jour seulement, 5 appels sur 8 perdus chaque jour.
const NEW_CAP_FLOOR = Number(process.env.VERIFY_NEW_DAILY_CAP || Math.max(2, DAILY_CAP - 5));
const newDailyCap = dealsCount => Math.max(NEW_CAP_FLOOR, DAILY_CAP - Math.min(5, dealsCount));
const RETRY_AFTER_ERROR_MS = 3 * 3600 * 1000; // erreur du vérificateur : on réessaie dans 3 h, pas au passage suivant
const MAX_DEALS = 12;
const RUN_BUDGET_MS = 45000;
const LOCK_SECONDS = 90;          // la fonction Vercel meurt à 60 s : un verrou plus long bloquerait le passage suivant
const WATCH_ROUTES_PER_RUN = 30;  // routes suivies relues par passage
const DROP_PCT = 0.08;            // baisse minimale pour alerter (8 %)
const ALERT_GAP_HOURS = 12;       // pas plus d'une alerte par trajet et par personne sur cette durée

const nowISO = () => new Date().toISOString();
// Mois (AAAA-MM) à partir de la date donnée : "2027-01-20", 2 → ["2027-01", "2027-02"]
function monthsFrom(iso, count) {
  const out = [];
  let y = Number(String(iso).slice(0, 4)), m = Number(String(iso).slice(5, 7));
  for (let i = 0; i < count; i++) {
    out.push(y + "-" + String(m).padStart(2, "0"));
    m += 1; if (m > 12) { m = 1; y += 1; }
  }
  return out;
}
const hoursSince = iso => (Date.now() - Date.parse(iso || 0)) / 3600000;

module.exports = async (req, res) => {
  const q = req.query || {};
  const ua = String((req.headers && req.headers["user-agent"]) || "");
  const secret = (process.env.CRON_SECRET || "").trim();
  const auth = String((req.headers && req.headers.authorization) || "").trim();
  const fromCron = /vercel-cron/i.test(ua) && (!secret || auth === "Bearer " + secret);
  const allowed = fromCron || !secret || String(q.key || "").trim() === secret || (secret && auth === "Bearer " + secret);
  if (!allowed) return D.sendJson(res, 401, { ok: false, error: "clé requise" });

  const token = process.env.TP_API_TOKEN;
  if (!token) return D.sendJson(res, 503, { ok: false, error: "TP_API_TOKEN manquant dans Vercel" });

  // La mémoire (Upstash) doit accepter l'écriture : sinon on explique au lieu de planter.
  let locked;
  try { locked = await S.lock("scan:lock", LOCK_SECONDS); }
  catch (e) {
    const msg = String(e && e.message || e);
    const hint = /403/.test(msg) ? "Upstash refuse l'écriture : le jeton Vercel UPSTASH_REDIS_REST_TOKEN est sans doute le jeton « Read-Only » ; remplacez-le par le jeton complet."
      : /401/.test(msg) ? "Upstash refuse le jeton : vérifiez UPSTASH_REDIS_REST_TOKEN dans Vercel."
      : "Mémoire Upstash injoignable : vérifiez UPSTASH_REDIS_REST_URL et UPSTASH_REDIS_REST_TOKEN dans Vercel.";
    return D.sendJson(res, 503, { ok: false, error: "mémoire indisponible (" + msg + ")", hint });
  }
  if (!locked) return D.sendJson(res, 200, { ok: true, skipped: "un balayage est déjà en cours" });
  const started = Date.now();
  const deadline = started + RUN_BUDGET_MS;
  const log = { radar: null, reverified: 0, veille: null, discovered: 0, densified: 0, candidates: 0, verified: 0, rejected: [], errors: [] };

  try {
    // ---------- 1. radar ----------
    try {
      const rows = await radar.scan(token);
      await S.set("radar:snapshot", { at: nowISO(), routes: rows }, 6 * 3600);
      log.radar = rows.filter(r => r.count).length + "/" + rows.length;
    } catch (e) { log.errors.push("radar: " + (e.message || e)); }

    const day = D.todayISO();
    const budgetKey = "verify:used:" + day;
    let used = Number(await S.get(budgetKey)) || 0;
    // Un appel SerpApi peut durer jusqu'à 20 s : on n'en lance pas un à moins de 20 s de la fin du budget-temps.
    const canVerify = () => V.ENABLED && used < DAILY_CAP && Date.now() < deadline - 20000;
    const spend = async () => { used += 1; await S.set(budgetKey, used, 48 * 3600); };
    const newKey = "verify:new:" + day;
    let usedNew = Number(await S.get(newKey)) || 0;

    // Telegram : premier passage après l'activation du bot → un message de bienvenue, une seule fois (clé tg:hello)
    if (TG.ENABLED && !(await S.get("tg:hello"))) {
      const t = await TG.send({ text: "✈️ <b>Aeryndo est en ligne ici.</b>\nÀ partir de maintenant, chaque tarif Business vérifié à l\u2019écran de paiement arrive dans ce canal à la minute où le robot le valide — départs Paris, Nice, Lyon, Marseille, Genève, Bruxelles, Milan. Et quand un tarif part, on vous le dit.\nTous les deals vérifiés : https://aeryndo.co" });
      if (t.ok) await S.set("tg:hello", nowISO(), 365 * 24 * 3600); else log.errors.push("telegram: " + (t.error || t.skipped));
    }
    let deals = (await S.get("deals:list")) || [];
    const today = D.todayISO();
    const soon = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
    // ménage : départ passé ou trop proche (le site cache déjà les départs à moins de 3 jours : inutile de les re-payer)
    // v9 : tout deal qui quitte le site entre au palmarès automatique (« trouvé à X le …, parti en N jours »)
    const retire = async (d, reason) => {
      try { await P.archive(d, reason); log.archived = (log.archived || 0) + 1; } catch (e) { log.errors.push("palmarès: " + (e && e.message || e)); }
      // Telegram : un deal annoncé dans le canal et qui a vécu au moins 6 h → « parti » (jamais pour un départ imminent)
      if (TG.ENABLED && d.telegram && !/imminent/.test(reason) && Date.now() - Date.parse(d.foundAt || 0) > 6 * 3600 * 1000 && Date.now() < deadline - 10000) {
        const t = await TG.announceGone(d, reason); if (!t.ok) log.errors.push("telegram: " + (t.error || t.skipped));
      }
    };
    // Telegram : chaque nouveau deal vérifié est annoncé dans le canal (si le jeton est en place) ; le deal garde la trace
    const announce = async deal => {
      if (!TG.ENABLED || Date.now() > deadline - 12000) return;
      const t = await TG.announceDeal(deal);
      if (t.ok) deal.telegram = { id: t.id, at: nowISO() }; else log.errors.push("telegram: " + (t.error || t.skipped));
      log.telegram = (log.telegram || 0) + (t.ok ? 1 : 0);
    };
    for (const d of deals) if (!(d.dep > soon)) await retire(d, "départ imminent");
    deals = deals.filter(d => d.dep > soon);
    const NEW_DAILY_CAP = newDailyCap(deals.length); // réserve = un re-contrôle par deal affiché (5 au plus)
    const canVerifyNew = () => canVerify() && usedNew < NEW_DAILY_CAP;
    const spendNew = async () => { usedNew += 1; await S.set(newKey, usedNew, 48 * 3600); await spend(); };

    // ---------- 2. re-vérification des deals affichés ----------
    deals.sort((a, b) => Date.parse(a.verifiedAt) - Date.parse(b.verifiedAt));
    for (const d of deals) {
      if (hoursSince(d.verifiedAt) < REVERIFY_HOURS) continue;
      if (d.retryAfter && d.retryAfter > Date.now()) continue;
      if (!canVerify()) break;
      await spend();
      const r = await V.search(d.from, d.to, d.dep, d.ret);
      log.reverified += 1;
      if (!r.ok) { d.retryAfter = Date.now() + RETRY_AFTER_ERROR_MS; log.errors.push(V.NAME + " " + d.id + ": " + r.error); continue; }
      delete d.retryAfter;
      const verdict = judge(d, r);
      if (verdict.ok) {
        d.misses = 0;
        if (r.price !== d.price) { d.prevPrice = d.price; d.changedAt = nowISO(); }
        Object.assign(d, verdict.fields, { price: r.price, verifiedAt: nowISO() });
        await pushHistory(d.id, r.price);
      } else if (!r.price && (d.misses || 0) < 1) {
        // Google Flights rend parfois une réponse vide de façon passagère : un seul avertissement avant retrait.
        d.misses = (d.misses || 0) + 1; d.verifiedAt = nowISO();
        log.rejected.push(d.id + " : aucun tarif en direct (1er avertissement, re-contrôle au prochain cycle)");
      } else {
        d._drop = verdict.reason;
        log.rejected.push(d.id + " (re-contrôle) : " + verdict.reason);
      }
    }
    // le retrait sur l'âge ne vient qu'APRÈS avoir eu la chance de re-contrôler
    for (const d of deals) if (d._drop) await retire(d, d._drop); else if (hoursSince(d.verifiedAt) >= DEAL_TTL_HOURS) await retire(d, "preuve de plus de " + DEAL_TTL_HOURS + " h");
    deals = deals.filter(d => !d._drop && hoursSince(d.verifiedAt) < DEAL_TTL_HOURS);
    // on persiste tout de suite : si la fonction est tuée plus loin, le travail (et le budget dépensé) n'est pas perdu
    await S.set("deals:list", deals, 7 * 24 * 3600);

    // ---------- 2b. veille : les annonces des sites de deals, vérifiées en priorité ----------
    // Chaque annonce (Travel-Dealz, Premium Flights, Fly4free, Dealabs…) devient un candidat avec le prix
    // annoncé ; on choisit une date (celle du cache Travelpayouts si la route y figure, sinon le début de la
    // période annoncée) et on demande à Google Flights. Même charte, même verdict que pour le cache.
    try {
      const veille = Date.now() < deadline - 20000 ? await VE.refresh(q.veille === "1") : ((await S.get("veille:last")) || { sources: {}, candidates: [] });
      // v9 : les pages « offres » des compagnies (une lecture par jour) alimentent la même file
      let promos = { sources: {}, candidates: [] };
      try { promos = Date.now() < deadline - 25000 ? await PR.refresh(q.promos === "1") : ((await S.get("promos:last")) || promos); } catch (e) { log.errors.push("promos: " + (e && e.message || e)); }
      const done = (await S.get("veille:done")) || {};
      const shownIds = new Set(deals.map(d => d.id));
      const vlog = { sources: veille.sources, promos: promos.sources, candidates: veille.candidates.length + promos.candidates.length, tried: 0, verified: 0, rejected: [] };
      const queue = [];
      for (const c of veille.candidates.concat(promos.candidates)) {
        // annonce « depuis l'Europe » : on l'essaie depuis les départs prioritaires, pas depuis les hubs génériques
        const origins = c.generic && FRANCE_FIRST ? PRIORITY_ORIGINS.slice(0, 3) : c.origins.slice(0, c.generic ? 3 : 1);
        for (const o of origins) {
          const id = o + "-" + c.to, key = id + "|" + c.price;
          if (o === c.to || shownIds.has(id) || (done[key] && done[key] > Date.now())) continue;
          queue.push({ id, key, from: o, to: c.to, announced: c.price, c });
        }
      }
      // départs prioritaires d'abord, puis du moins cher au plus cher
      queue.sort((a, b) => (isPriority(b.from) - isPriority(a.from)) || (a.announced - b.announced));
      for (const v of queue) {
        if (vlog.tried >= VEILLE_PER_RUN || !canVerifyNew()) break;
        // dates : cache TP sur la route (dans la période si connue), sinon période annoncée, sinon +45 j
        let dep = null, ret = null, distance = null, median = null;
        try {
          const r = await D.fetchLatest(token, v.from, v.to, false, { limit: 1000 });
          const rt = (r.ok ? r.offers : []).filter(o => o.ret && o.price > 0 && (!v.c.period || (o.dep >= v.c.period.start && o.dep <= v.c.period.end)));
          const st = C.stats(r.ok ? r.offers : []); distance = st.km || null; median = st.med || null;
          if (rt.length) { const best = rt.reduce((a, b) => (a.price <= b.price ? a : b)); dep = best.dep; ret = best.ret; }
        } catch (e) { /* sans cache */ }
        if (!distance) distance = await VE.distanceKm(v.from, v.to);
        if (!dep) {
          const base = v.c.period && v.c.period.start > D.todayISO() ? Date.parse(v.c.period.start) + 12 * 86400000 : Date.now() + 45 * 86400000;
          dep = new Date(base).toISOString().slice(0, 10); ret = new Date(base + 8 * 86400000).toISOString().slice(0, 10);
        }
        vlog.tried += 1; await spendNew();
        const r = await V.search(v.from, v.to, dep, ret);
        if (!r.ok) { log.errors.push(V.NAME + " veille " + v.id + ": " + r.error); done[v.key] = Date.now() + 24 * 3600 * 1000; continue; }
        const cand = { from: v.from, to: v.to, price: v.announced, median, distance, dates: 1, dep, ret, reasons: ["veille"] };
        const verdict = judge(cand, r);
        if (!verdict.ok) { vlog.rejected.push(v.id + " (" + v.c.srcName + ", annoncé " + v.announced + " €) : " + verdict.reason); done[v.key] = Date.now() + 3 * 24 * 3600 * 1000; continue; }
        const deal = Object.assign({
          id: v.id, from: v.from, to: v.to, dep, ret, median, distance, dates: 1, reasons: ["veille"],
          source: { name: v.c.srcName, link: v.c.link, announced: v.announced, deadline: v.c.deadline || null },
          foundAt: nowISO(), price: r.price, cachePrice: v.announced, verifiedAt: nowISO(), prevPrice: null, changedAt: null
        }, verdict.fields);
        deals.push(deal); shownIds.add(v.id); await pushHistory(v.id, r.price);
        await announce(deal);
        await S.set("deals:list", deals, 7 * 24 * 3600);
        vlog.verified += 1; log.verified += 1; done[v.key] = Date.now() + 7 * 24 * 3600 * 1000;
      }
      for (const k of Object.keys(done)) if (done[k] < Date.now()) delete done[k];
      await S.set("veille:done", done, 14 * 24 * 3600);
      log.veille = vlog;
    } catch (e) { log.errors.push("veille: " + (e && e.message || e)); }

    // ---------- 3. découverte (round-robin mondial) ----------
    const basket = FRANCE_FIRST ? C.basket().filter(r => isPriority(r[0])) : C.basket();
    const diag = q.diag === "1";
    const cursor = diag && q.cursor ? Number(q.cursor) % basket.length : (Number(await S.get("scan:cursor")) || 0);
    const perRun = diag && q.n ? Math.min(150, Number(q.n) || ROUTES_PER_RUN) : ROUTES_PER_RUN;
    const slice = [];
    for (let i = 0; i < perRun; i++) slice.push(basket[(cursor + i) % basket.length]);
    await S.set("scan:cursor", (cursor + perRun) % basket.length);

    const results = await Promise.all(slice.map(async ([o, d]) => {
      try {
        const r = await D.fetchLatest(token, o, d, false, { limit: 1000 });
        if (!r.ok) return { route: [o, d], error: r.error };
        let offers = r.offers;
        let cand = C.evaluate([o, d], offers);
        let densified = false;
        // Prix dans la charte mais trop peu de dates en cache : on va chercher le
        // calendrier du mois (et du suivant) chez Travelpayouts avant d'écarter la route.
        const best = !cand && Date.now() < deadline ? C.promising([o, d], offers) : null;
        if (best) {
          const months = monthsFrom(best.dep, 2);
          const extra = await Promise.all(months.map(m => D.fetchMonthMatrix(token, o, d, false, m)));
          offers = D.mergeOffers([offers].concat(extra.filter(x => x.ok).map(x => x.offers)));
          cand = C.evaluate([o, d], offers);
          densified = true;
        }
        return { route: [o, d], candidate: cand, n: offers.length, densified, stats: diag ? C.stats(offers) : null };
      } catch (e) { return { route: [o, d], error: String(e.message || e) }; }
    }));
    log.discovered = results.filter(r => !r.error).length;
    log.densified = results.filter(r => r.densified).length;

    // ---------- 3c. exploration : « où partir en Business ? » depuis une origine, sur un marché tournant ----------
    // Le cache Travelpayouts est interrogé sans destination (toutes les directions connues), tour à tour sur les
    // marchés fr, de, gb, es, it, tr, ae : chaque marché voit des recherches différentes. Les destinations hors panier
    // qui passent la charte deviennent des candidats comme les autres (vérification Google Flights ensuite).
    try {
      const expo = (await S.get("scan:explore")) || { i: 0 };
      const origin = EXPLORE_ORIGINS[expo.i % EXPLORE_ORIGINS.length];
      const market = EXPLORE_MARKETS[Math.floor(expo.i / EXPLORE_ORIGINS.length) % EXPLORE_MARKETS.length];
      await S.set("scan:explore", { i: expo.i + 1, origin, market, at: nowISO() }, 7 * 24 * 3600);
      const ex = await D.fetchAnywhere(token, origin, market);
      const xlog = { origin, market, rows: ex.ok ? ex.rows.length : 0, error: ex.ok ? null : ex.error, promising: [] };
      if (ex.ok) {
        const seen = new Set(results.map(r => r.route.join("-")));
        const prom = ex.rows.filter(o => o.ret && o.distance >= C.LONG_HAUL_KM && o.price / o.distance < C.SEUIL_PAR_KM && o.to && o.to !== origin && !seen.has(origin + "-" + o.to))
          .sort((a, b) => a.price / a.distance - b.price / b.distance).slice(0, 6);
        for (const o of prom) {
          if (Date.now() > deadline - 15000) { xlog.promising.push("(budget-temps épuisé)"); break; }
          const r = await D.fetchLatest(token, origin, o.to, false, { limit: 1000 });
          const cand = r.ok ? C.evaluate([origin, o.to], r.offers) : null;
          xlog.promising.push(origin + "-" + o.to + " " + o.price + "€ " + Math.round(o.price / o.distance * 1000) / 1000 + "€/km" + (cand ? " CANDIDAT" : ""));
          if (cand) results.push({ route: [origin, o.to], candidate: Object.assign(cand, { reasons: cand.reasons.concat(["exploration " + market]) }), n: r.offers.length, explored: true });
        }
      }
      log.explore = xlog;
    } catch (e) { log.errors.push("exploration: " + (e && e.message || e)); }
    if (diag) log.diag = results.map(r => r.route.join("-") + ":" + (r.densified ? "+mois " : "") + (r.error ? "ERR " + r.error.slice(0, 40) : r.candidate ? "CANDIDAT " + r.candidate.price + "€ " + r.candidate.dates + "d " + (r.candidate.discount || "?") + "% " + (r.candidate.perKm || "?") + "€/km" : "non " + JSON.stringify(r.stats)));
    let candidates = results.map(r => r.candidate).filter(Boolean);
    // On ne ré-examine pas un deal déjà affiché et frais, ni une route refusée récemment.
    const shown = new Set(deals.map(d => d.id));
    const cooled = (await S.get("scan:cooldown")) || {};
    for (const k of Object.keys(cooled)) if (cooled[k] < Date.now()) delete cooled[k];
    candidates = candidates.filter(c => !shown.has(c.from + "-" + c.to) && !(cooled[c.from + "-" + c.to] > Date.now()));
    candidates.sort((a, b) => (isPriority(b.from) - isPriority(a.from)) || (b.score - a.score));
    log.candidates = candidates.length;
    // les candidats du jour restent consultables (diagnostic), même non vérifiés
    await S.set("scan:candidates", { at: nowISO(), list: candidates.slice(0, 30) }, 6 * 3600);

    // ---------- 4. vérification Amadeus des meilleurs candidats ----------
    let verifiedThisRun = 0;
    for (const c of candidates) {
      if (verifiedThisRun >= VERIFY_PER_RUN || !canVerifyNew()) break;
      await spendNew();
      verifiedThisRun += 1;
      const r = await V.search(c.from, c.to, c.dep, c.ret);
      const id = c.from + "-" + c.to;
      if (!r.ok) { cooled[id] = Date.now() + RETRY_AFTER_ERROR_MS; log.errors.push(V.NAME + " " + id + ": " + r.error); continue; }
      const verdict = judge(c, r);
      if (!verdict.ok) {
        log.rejected.push(id + " : " + verdict.reason);
        cooled[id] = Date.now() + 12 * 3600 * 1000; // pas de nouvelle vérification sur cette route avant 12 h
        continue;
      }
      const deal = Object.assign({
        id, from: c.from, to: c.to, dep: c.dep, ret: c.ret,
        median: c.median, distance: c.distance, dates: c.dates, reasons: c.reasons,
        foundAt: nowISO(), price: r.price, cachePrice: c.price, verifiedAt: nowISO(), prevPrice: null, changedAt: null
      }, verdict.fields);
      deals.push(deal);
      await pushHistory(id, r.price);
      await announce(deal);
      await S.set("deals:list", deals, 7 * 24 * 3600);
      log.verified += 1;
    }
    await S.set("scan:cooldown", cooled, 24 * 3600);

    // ---------- 5. trajets suivis par les visiteurs ----------
    try { log.watch = await watchRoutes(token, deadline); } catch (e) { log.errors.push("watch: " + (e.message || e)); }

    // ---------- publication ----------
    deals.sort((a, b) => scoreOf(b) - scoreOf(a));
    deals = deals.slice(0, MAX_DEALS);
    await S.set("deals:list", deals, 7 * 24 * 3600);
    await S.set("scan:last", { at: nowISO(), ms: Date.now() - started, log, verifier: V.NAME, verifyUsed: used, usedNew, cap: DAILY_CAP, newCap: NEW_DAILY_CAP, persistent: S.PERSISTENT }, 7 * 24 * 3600);

    // ---------- v10 : journal des refus (10 jours glissants) ----------
    // Alimente « Refusés de la semaine » (/api/viseur → refusedWeek, post du jeudi) : chaque motif de refus
    // après vérification, horodaté. Les simples avertissements (re-contrôle au prochain cycle) n'y entrent pas.
    try {
      const at = nowISO();
      const add = []
        .concat(((log.veille && log.veille.rejected) || []).map(t => ({ at, kind: "veille", text: t })))
        .concat((log.rejected || []).filter(t => !/avertissement/.test(t)).map(t => ({ at, kind: "cache", text: t })));
      if (add.length) {
        const prev = (await S.get("scan:refused")) || [];
        const keep = Date.now() - 10 * 24 * 3600 * 1000;
        await S.set("scan:refused", prev.filter(r => r && Date.parse(r.at) > keep).concat(add).slice(-200), 14 * 24 * 3600);
      }
    } catch (e) { log.errors.push("refused: " + (e.message || e)); }

    return D.sendJson(res, 200, { ok: true, ms: Date.now() - started, deals: deals.length, basket: basket.length, cursor, verifier: { name: V.NAME, enabled: V.ENABLED, usedToday: used, usedNew, cap: DAILY_CAP, newCap: NEW_DAILY_CAP }, priorityOrigins: FRANCE_FIRST ? PRIORITY_ORIGINS : null, store: S.PERSISTENT ? "upstash" : "mémoire", log });
  } catch (e) {
    return D.sendJson(res, 500, { ok: false, error: String(e && e.message || e), log });
  } finally {
    await S.del("scan:lock").catch(() => {});
  }
};

// Le verdict de la charte sur une réponse du vérificateur (Google Flights ou Amadeus). c = candidat ou deal existant.
function judge(c, r) {
  if (!r.price) return { ok: false, reason: "aucun tarif Business trouvé en direct" };
  if (!r.allBusiness) return { ok: false, reason: "cabine mixte (un tronçon hors Business)" };
  const ref = c.price; // candidat : prix du cache ; deal affiché : dernier prix vérifié
  // Le prix vu doit rester un deal au sens de la charte (pas seulement proche du cache).
  const perKm = c.distance ? r.price / c.distance : null;
  const byKm = perKm !== null && c.distance >= C.LONG_HAUL_KM && perKm < C.SEUIL_PAR_KM;
  const discount = c.median ? 1 - r.price / c.median : null;
  const byMedian = discount !== null && discount >= C.DECOTE_MIN;
  // Nouveau candidat : le prix de référence est celui du partenaire (cache Aviasales) ou du site de deals ; si Google
  // affiche nettement plus cher, le visiteur ne retrouvera pas ce prix en cliquant → on n'affiche pas.
  // Deal déjà affiché : la référence est notre dernier prix vérifié ; une hausse reste acceptable tant que la charte tient.
  const isNew = !c.verifiedAt;
  if (isNew && r.price > ref * V.TOLERANCE) return { ok: false, reason: `prix en direct ${r.price} € vs ${ref} € annoncé (> +${Math.round((V.TOLERANCE - 1) * 100)} %)` };
  if (!byKm && !byMedian) return { ok: false, reason: `prix en direct ${r.price} € : hors charte` };
  const seat = C.itinerarySeat(r.segments);
  const longHaul = (c.distance || 0) >= C.LONG_HAUL_KM;
  if (longHaul && seat.kind === "recliner") return { ok: false, reason: "long-courrier sans lit à plat (" + seat.detail + ")" };
  if (longHaul && seat.kind === "unknown") return { ok: false, reason: "appareil inconnu, lit à plat non garanti" };
  const air = D.AIRLINES[r.carrier] || {};
  return {
    ok: true,
    fields: {
      carrier: r.carrier, carrierName: air.name || r.carrier, carriers: r.carriers,
      aircraft: [...new Set(r.segments.map(s => s.aircraft).filter(Boolean))],
      stops: r.stops, seat, seats: r.seats,
      flightMinutes: r.segments.reduce((t, s) => t + C.isoMinutes(s.duration), 0) || null, // temps de vol à l'aller (hors escales)
      // v11.1 — durée porte à porte de l'aller et escales (ville, durée, de nuit), dites avant le clic
      totalMinutes: r.totalMinutes || null,
      layovers: Array.isArray(r.layovers) && r.layovers.length ? r.layovers : null,
      perKm: perKm !== null ? Math.round(perKm * 1000) / 1000 : null,
      discount: discount !== null ? Math.round(discount * 100) : null,
      link: D.aviasalesLink({ from: c.from, to: c.to, dep: c.dep, ret: c.ret, pax: 1, sub: D.SUB.deal })
    }
  };
}

// Relit les routes suivies (au plus WATCH_ROUTES_PER_RUN par passage, en tournant)
// et envoie une alerte à chaque personne dont le trajet a baissé.
async function watchRoutes(token, deadline) {
  const index = (await S.get("watch:index")) || [];
  if (!index.length) return { emails: 0, routes: 0, alerts: 0 };
  const watchers = [];
  for (let i = 0; i < index.length; i += 20) {
    const batch = await Promise.all(index.slice(i, i + 20).map(email => S.get("watch:" + email).catch(() => null)));
    for (const w of batch) if (w && w.routes && w.routes.length) watchers.push(w);
  }
  const byRoute = new Map();
  for (const w of watchers) for (const r of w.routes) {
    const k = r.id + (r.oneway ? ":ow" : ":rt");
    if (!byRoute.has(k)) byRoute.set(k, { route: r, list: [] });
    byRoute.get(k).list.push(w);
  }
  const keys = [...byRoute.keys()].sort();
  const cursor = Number(await S.get("watch:cursor")) || 0;
  const todo = keys.length <= WATCH_ROUTES_PER_RUN ? keys : keys.slice(cursor, cursor + WATCH_ROUTES_PER_RUN).concat(keys.slice(0, Math.max(0, cursor + WATCH_ROUTES_PER_RUN - keys.length)));
  await S.set("watch:cursor", (cursor + WATCH_ROUTES_PER_RUN) % Math.max(1, keys.length));
  let alerts = 0;
  const changed = new Set();
  await Promise.all(todo.map(async k => {
    const { route, list } = byRoute.get(k);
    const r = await D.fetchLatest(token, route.from, route.to, !!route.oneway, { limit: 1000 }).catch(() => ({ ok: false, offers: [] }));
    if (!r.ok) return;
    const offers = r.offers.filter(o => route.oneway ? !o.ret : !!o.ret);
    if (!offers.length) return;
    const min = Math.min.apply(null, offers.map(o => o.price));
    const median = offers.length >= D.MIN_SAMPLES ? D.median(offers.map(o => o.price)) : null;
    for (const w of list) {
      const mine = w.routes.find(x => x.id === route.id && !!x.oneway === !!route.oneway);
      if (!mine) continue;
      const prev = mine.lastAlertPrice || mine.ref || null;
      const gapOk = !mine.lastAlert || hoursSince(mine.lastAlert) >= ALERT_GAP_HOURS;
      const drop = prev ? min <= prev * (1 - DROP_PCT) : true; // jamais de prix connu → premier tarif = alerte
      if (drop && gapOk && Date.now() < deadline) {
        const sent = await M.send(w.email, M.dropEmail(route, offers, min, prev, median, w.email, w.lang)).catch(() => ({ ok: false }));
        if (sent.ok) { mine.lastAlert = nowISO(); mine.lastAlertPrice = min; alerts += 1; }
      }
      mine.ref = min; mine.seenAt = nowISO(); changed.add(w.email);
    }
  }));
  for (const w of watchers) if (changed.has(w.email)) await S.set("watch:" + w.email, w);
  return { emails: watchers.length, routes: keys.length, checked: todo.length, alerts };
}

function scoreOf(d) {
  return (d.discount || 0) + (d.perKm && d.perKm < C.SEUIL_PAR_KM ? (C.SEUIL_PAR_KM - d.perKm) / C.SEUIL_PAR_KM * 100 : 0);
}

async function pushHistory(id, price) {
  const key = "deals:history:" + id;
  const h = (await S.get(key)) || [];
  const last = h[h.length - 1];
  if (!last || last.p !== price) h.push({ t: nowISO(), p: price });
  await S.set(key, h.slice(-60), 30 * 24 * 3600);
}
