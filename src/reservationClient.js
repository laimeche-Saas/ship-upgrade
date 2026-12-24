/**
 * Couche d'accès au système de réservation.
 *
 * ÉTAPE ACTUELLE : données lues dans data/cabin-list.json (plan de cabinage PDF) et data/prices.json.
 * Tout est gardé en mémoire. PLUS TARD : remplacer le contenu de chaque fonction par un appel HTTP vers
 * l'API du système de réservation ; server.js et les pages web ne changent pas.
 *
 * MODÈLE
 *  - Une installation (cabine, suite, fauteuil) contient des LITS (7101A, 7101B…). Une suite = 1 grand lit, 2 personnes.
 *  - Un dossier de réservation est DÉCORTIQUÉ : chaque passager est une ligne à part (id « 303475-2 » = dossier 303475, passager 2),
 *    avec le même numéro de réservation. Il s'embarque, se surclasse et paie séparément ; il a son SEXE (F/M, fourni par la réservation).
 *  - Un passager peut n'avoir AUCUNE installation (billet sans installation, catégorie d'origine « NONE ») : il peut acheter une
 *    cabine, un fauteuil ou une suite à bord. Il peut être ajouté à la main (nom, prénom, n° de réservation).
 *  - Un passager peut « tenir » des lits achetés sans occupant (heldBeds) : ils restent RÉSERVÉS, même non occupés.
 *
 *  - CABINE EXCLUSIVE : un seul dossier tient TOUS les lits (réservés ensemble, ou lits supplémentaires achetés),
 *    et toute suite occupée. Elle n'est jamais proposée à d'autres passagers.
 *  - CABINE PARTAGÉE : le sexe des occupants fixe son type (femmes ou hommes). Ses lits libres ne peuvent être
 *    vendus à bord qu'à des passagers du même sexe. Sexe inconnu ou mixte : lits libres non vendables.
 *  - ÉTAT DE LA CABINE (cabines et suites, pas les fauteuils) : LP libre propre, LS libre sale, OP occupée, OS hors service.
 *    Une cabine VIDE ne s'affecte que si elle est LP. À l'arrivée du navire, les cabines occupées passent en LS.
 *
 *  - SURCLASSEMENT PAYANT : toutes les catégories sont des destinations possibles ; prix selon la tarification
 *    (prix par lit, ou cabine entière, suite = prix fixe). « 0 disponible » si plus de lit.
 *  - CHANGEMENT GRATUIT (0 €) : toujours avec un MOTIF (geste commercial, cabine hors service, VIP + n° de bon de protocole).
 *  - Modifier = annuler toutes les lignes en cours (lignes négatives) puis créer la nouvelle.
 *  - Reçus numérotés en 3 copies : R (réception), P (passager), B (bord), ex. R-0000001/2026.
 */
const pricing = require("./pricing");
const counters = require("./counters");

const STATUS = { BOOKED: "BOOKED", CHECKED_IN: "CHECKED_IN", EMBARKED: "EMBARKED" };
const HOUSEKEEPING = { LP: "Libre propre", LS: "Libre sale", OP: "Occupée propre", OS: "Hors service" };
const MOTIVES = {
  GESTE_COMMERCIAL: { label: "Geste commercial accordé par le commissaire", needsProtocol: false },
  CABINE_HORS_SERVICE: { label: "Cabine initialement réservée hors service (défaillance technique)", needsProtocol: false },
  VIP: { label: "Passager VIP (protocole)", needsProtocol: true },
};
const GENDER_LABEL = { F: "femmes", M: "hommes" };
const clone = (x) => JSON.parse(JSON.stringify(x));
const cur = () => pricing.get().currency;
/**
 * Un départ (traversée) : ses réservations, ses cabines, son registre de surclassements.
 * Chaque départ a son propre état en mémoire ; la tarification et les utilisateurs sont communs.
 */
function createVoyage(data) {
  const catBeds = (code) => data.categories.find((c) => c.code === code).beds;

  let bookings, ledger, opSeq;
  let hk;      // identifiant d'installation -> "LP" | "LS" | "OS" (OP est calculé)
  let hkMeta;  // identifiant -> { by, at, state, reason }
  let voyage;  // traversée terminée ou non
  let armed;   // bascule automatique à l'arrivée programmée ?
  let clock = () => Date.now();
  const arrivalMs = () => Date.parse(data.departure.arrival);

  function _reset() {
    // Chaque ligne de passager devient une unité : on l'embarque, on la surclasse et on la facture séparément
    bookings = [];
    for (const bk of data.bookings) {
      for (const p of bk.passengers) {
        bookings.push({
          id: `${bk.bookingNumber}-${p.n}`, bookingNumber: bk.bookingNumber, paxNo: p.n, paxTotal: bk.passengers.length,
          name: bk.name, status: bk.status, accessCard: bk.accessCard || null, walkIn: false,
          passengers: [{ n: p.n, bedId: p.bedId || null, gender: p.gender || null }], heldBeds: [], activePayments: [],
        });
      }
    }
    ledger = [];
    opSeq = 0;
    hk = new Map();
    hkMeta = new Map();
    voyage = { ended: false, endedAt: null, auto: null, released: [] };
    armed = clock() < arrivalMs(); // si l'arrivée est déjà passée (démo), seul le bouton « Simuler l'arrivée » l'applique
  }
  function _setClock(fn) { clock = fn || (() => Date.now()); }
  _reset();

  const cabinDefs = data.cabins;
  const defById = new Map(cabinDefs.map((c) => [c.id, c]));
  const bedToCabin = new Map();
  for (const c of cabinDefs) for (const bed of c.beds) bedToCabin.set(bed.id, c);

  const httpError = (status, message) => Object.assign(new Error(message), { status });
  const categoryOfBed = (bedId) => (bedToCabin.get(bedId) || {}).category || null;
  const cabinOfBed = (bedId) => (bedToCabin.get(bedId) || {}).id || null;
  const uniq = (a) => [...new Set(a)];
  /** Passager par identifiant (« 303475-2 ») ; un numéro de dossier suffit s'il n'a qu'un passager. */
  const findBooking = (id) => bookings.find((x) => x.id === id) || (() => { const m = bookings.filter((x) => x.bookingNumber === id); return m.length === 1 ? m[0] : undefined; })();
  /** Catégorie d'origine d'un passager : celle de son lit, ou « NONE » s'il n'a pas d'installation. */
  const paxCategory = (p) => (p.bedId ? categoryOfBed(p.bedId) : "NONE");
  const idFields = (b) => ({ bookingId: b.id, paxNo: b.paxNo, paxTotal: b.paxTotal });
  const findLine = (id) => ledger.find((e) => e.id === id);
  const who = (actor) => (actor ? { username: actor.username, name: actor.name, roleLabel: actor.roleLabel } : null);
  const round2 = (n) => Math.round(n * 100) / 100;

  // ---- Présentation ---------------------------------------------------------------
  function placement(passengers) {
    return passengers.map((p) => ({ n: p.n, bedId: p.bedId, gender: p.gender || null, cabinId: cabinOfBed(p.bedId), category: categoryOfBed(p.bedId) }));
  }

  /** Lits d'une cabine occupés par un dossier quelconque (passagers ou lits tenus). */
  function takenBeds(cabinId) {
    const set = new Map();
    for (const b of bookings) {
      for (const p of b.passengers) if (cabinOfBed(p.bedId) === cabinId) set.set(p.bedId, b.bookingNumber);
      for (const id of b.heldBeds) if (cabinOfBed(id) === cabinId) set.set(id, b.bookingNumber);
    }
    return set;
  }

  /** Surclassement ou changement en cours d'un dossier : lignes, lits encore libres dans la cabine, prix du prochain lit. */
  function presentUpgrade(b) {
    if (!b.activePayments.length) return null;
    const lines = b.activePayments.map(findLine);
    const base = lines[0];
    const taken = takenBeds(base.to.cabinId);
    const freeBedIds = defById.get(base.to.cabinId).beds.map((x) => x.id).filter((id) => !taken.has(id));
    const others = uniq([...taken.values()].filter((n) => n !== b.bookingNumber));
    let nextBedPrice = null;
    if (base.extraAllowed && freeBedIds.length) {
      const baseP = b.original || b.passengers;
      const q0 = quoteFor(baseP, base.to.category, b.heldBeds.length);
      const q1 = quoteFor(baseP, base.to.category, b.heldBeds.length + 1);
      if (q0 && q1) nextBedPrice = round2(q1.total - q0.total);
    }
    return {
      ...base,
      amount: lines.reduce((s, e) => s + e.amount, 0),
      lines,
      heldBeds: [...b.heldBeds],
      freeBedIds,
      exclusive: !others.length && !freeBedIds.length,
      shared: others.length > 0,
      nextBedPrice,
    };
  }

  function presentBooking(b) {
    const pax = placement(b.passengers);
    const held = b.heldBeds.map((bedId) => ({ bedId, cabinId: cabinOfBed(bedId), category: categoryOfBed(bedId) }));
    const all = [...pax, ...held];
    return {
      id: b.id,
      bookingNumber: b.bookingNumber,
      paxNo: b.paxNo,
      paxTotal: b.paxTotal,
      walkIn: !!b.walkIn,
      name: b.name,
      accessCard: b.accessCard,
      status: b.status,
      paxCount: pax.length,
      passengers: pax,
      heldBeds: held,
      cabinIds: uniq(all.map((p) => p.cabinId).filter(Boolean)),
      categories: uniq(all.map((p) => p.category).filter(Boolean)),
      original: b.original ? placement(b.original) : null,
      upgrade: presentUpgrade(b),
    };
  }

  // ---- Prix ----------------------------------------------------------------------
  /**
   * Prix d'un surclassement PAYANT vers la catégorie `to`, calculé depuis l'installation D'ORIGINE (tarification).
   *  - ligne « cabine entière seulement » (ex. suite) : montant unique, la cabine est exclusive
   *  - sinon : prix par lit ; `extra` lits supplémentaires au même prix ; si le dossier prend TOUS les lits
   *    et que la tarification a un prix « cabine entière », c'est ce prix qui s'applique
   * Retourne null si la même catégorie (c'est un changement gratuit) ou si aucun tarif n'est défini.
   */
  function quoteFor(passengers, to, extra = 0) {
    const from = passengers.map(paxCategory);
    const c = cur();
    if (from.every((x) => x === to)) return null;
    const perFrom = {};
    for (const x of from) perFrom[x] = (perFrom[x] || 0) + 1;
    const groups = Object.entries(perFrom);
    const routes = groups.map(([f]) => pricing.lookup(f, to));
    if (routes.some((r) => !r)) return null;

    if (groups.length === 1 && routes[0].bed === null && typeof routes[0].cabin === "number") {
      const t = routes[0].cabin;
      return { total: t, currency: c, mode: "FIXED", unit: null, extraAllowed: false, forceFull: true, detail: [{ label: "Prix fixe (cabine entière)", total: t }] };
    }
    if (routes.some((r) => typeof r.bed !== "number")) return null;

    let total = 0, unitMax = 0;
    const detail = [];
    groups.forEach(([f, count], idx) => {
      const unit = routes[idx].bed;
      total += unit * count;
      unitMax = Math.max(unitMax, unit);
      detail.push({ from: f, count, unit, total: unit * count });
    });
    if (extra > 0) {
      total += unitMax * extra;
      detail.push({ label: "Lit supplémentaire", count: extra, unit: unitMax, total: unitMax * extra });
    }
    const k = passengers.length + extra;
    if (groups.length === 1 && typeof routes[0].cabin === "number" && k === catBeds(to)) {
      total = routes[0].cabin;
      detail.length = 0;
      detail.push({ label: `Cabine entière (${k} lit${k > 1 ? "s" : ""}, exclusive)`, count: k, total });
    }
    return { total: round2(total), currency: c, mode: "PER_PLACE", unit: unitMax, extraAllowed: true, forceFull: false, detail };
  }

  /** Changement GRATUIT (0 €) : lits supplémentaires possibles (à 0 €) dans une cabine, pas dans une suite ni un fauteuil. */
  function freeQuote(to) {
    const whole = to === "A6E";
    const seat = to === "PS";
    return {
      total: 0, currency: cur(), mode: "FREE", unit: 0,
      extraAllowed: !whole && !seat, forceFull: whole, detail: [{ label: "Changement gratuit (0 €)", total: 0 }],
    };
  }

  // ---- Installations --------------------------------------------------------------
  /** Calcul synchrone de l'état de toutes les installations, lit par lit. */
  function computeCabins() {
    const byBed = new Map();
    const put = (bedId, o) => { if (!byBed.has(bedId)) byBed.set(bedId, []); byBed.get(bedId).push(o); };
    if (!voyage.ended) { // après l'arrivée, le navire est vide
      for (const b of bookings) {
        for (const p of b.passengers) if (p.bedId) put(p.bedId, { id: b.id, bookingNumber: b.bookingNumber, name: b.name, n: p.n, paxTotal: b.paxTotal, gender: p.gender || null, status: b.status });
        for (const id of b.heldBeds) put(id, { id: b.id, bookingNumber: b.bookingNumber, name: b.name, n: null, held: true, gender: null, status: b.status });
      }
    }
    return cabinDefs.map((c) => {
      const beds = c.beds.map((bed) => ({ ...bed, occupants: byBed.get(bed.id) || [] }));
      const all = beds.flatMap((x) => x.occupants);
      const pax = all.filter((o) => !o.held);
      // un lit acheté sans passager reste « réservé » même si le dossier est embarqué
      const bedStates = beds.map((bed) => (!bed.occupants.length ? "free" : bed.occupants.some((o) => !o.held && o.status === STATUS.EMBARKED) ? "occupied" : "reserved"));
      let state = "EMPTY";
      if (all.length) state = pax.some((o) => o.status === STATUS.EMBARKED) ? "OCCUPIED" : "RESERVED";

      const isSeat = c.category === "PS"; // les fauteuils n'ont ni état de cabine ni type d'occupation
      const isSuite = c.category === "A6E";
      const stored = hk.get(c.id) || "LP";
      const housekeeping = isSeat ? null : stored === "OS" ? "OS" : state === "OCCUPIED" ? "OP" : stored;

      // EXCLUSIVE : un seul dossier tient tous les lits ; toute suite occupée. PARTAGÉE : sinon, par sexe.
      const bookingsIn = uniq(all.map((o) => o.bookingNumber));
      const exclusive = !isSeat && all.length > 0 && (isSuite || (bookingsIn.length === 1 && beds.every((x) => x.occupants.length > 0)));
      const occupancy = isSeat ? null : !all.length ? "EMPTY" : exclusive ? "EXCLUSIVE" : "SHARED";
      let gender = null;
      if (occupancy === "SHARED") {
        const gs = uniq(pax.map((o) => o.gender));
        gender = gs.includes(null) ? "UNKNOWN" : gs.length === 1 ? gs[0] : "MIXED";
      }
      return {
        id: c.id, category: c.category, persons: c.persons, inferred: c.inferred,
        state, housekeeping, housekeepingMeta: isSeat ? null : hkMeta.get(c.id) || null,
        occupancy, gender,
        used: all.length, beds, bedStates, freeBeds: bedStates.filter((s) => s === "free").length,
        names: uniq(all.map((o) => o.name)),
        bookingNumbers: bookingsIn,
      };
    });
  }

  /**
   * Peut-on placer ce dossier dans cette installation ? Retourne { ok, reason, slots } (slots = places libres, lit par lit).
   *  - fauteuil : libre ; suite : vide et LP ; cabine vide : LP ;
   *  - cabine partagée : ni sale ni hors service, lits libres, et même sexe que les occupants ;
   *  - cabine exclusive : jamais.
   */
  function placeIn(c, b) {
    const N = b.passengers.length;
    if (b.passengers.some((p) => cabinOfBed(p.bedId) === c.id) || b.heldBeds.some((id) => cabinOfBed(id) === c.id)) {
      return { ok: false, reason: "Installation actuelle du dossier" };
    }
    const slots = c.beds.filter((bed) => !bed.occupants.length).flatMap((bed) => Array(bed.capacity).fill(bed.id));
    const no = (reason) => ({ ok: false, reason });
    if (c.category === "PS") {
      if (c.state !== "EMPTY") return no("Fauteuil occupé");
      return slots.length >= N ? { ok: true, slots } : no("Pas assez de places");
    }
    if (c.housekeeping === "OS") return no("Hors service (OS)");
    if (c.occupancy === "EXCLUSIVE") return no("Cabine exclusive");
    if (c.category === "A6E") { // suite : vendue entière, jamais partagée
      if (c.occupancy !== "EMPTY") return no("Suite occupée");
      if (c.housekeeping !== "LP") return no(`À nettoyer (${c.housekeeping})`);
      return slots.length >= N ? { ok: true, slots } : no("Pas assez de places");
    }
    if (c.housekeeping === "LS") return no("À nettoyer (LS)");
    const genders = uniq(b.passengers.map((p) => p.gender || null));
    if (genders.includes(null)) return no("Sexe des passagers non renseigné");
    if (c.occupancy === "SHARED") {
      if (c.gender === "UNKNOWN") return no("Sexe des occupants non renseigné");
      if (c.gender === "MIXED") return no("Cabine mixte (groupe)");
      if (genders.length !== 1 || genders[0] !== c.gender) return no(`Cabine partagée réservée aux ${GENDER_LABEL[c.gender]}`);
    } else if (c.housekeeping !== "LP") {
      return no(`À nettoyer (${c.housekeeping})`);
    }
    if (slots.length < N) return no("Pas assez de lits libres");
    return { ok: true, slots };
  }

  /** À l'heure d'arrivée, la traversée se termine toute seule (une seule fois). */
  function autoArrival() {
    if (armed && !voyage.ended && clock() >= arrivalMs()) closeVoyage({ actor: null, auto: true });
  }

  function closeVoyage({ actor, auto }) {
    if (voyage.ended) throw httpError(409, "La traversée est déjà terminée");
    const at = new Date(clock()).toISOString();
    const released = computeCabins().filter((c) => c.state === "OCCUPIED" && c.housekeeping !== null).map((c) => c.id);
    for (const id of released) {
      hk.set(id, "LS");
      hkMeta.set(id, { by: who(actor) || { name: "Système (arrivée du navire)" }, at, state: "LS" });
    }
    voyage = { ended: true, endedAt: at, auto: !!auto, released };
    return { released, endedAt: at };
  }

  function assertOpen() {
    autoArrival();
    if (voyage.ended) throw httpError(409, "La traversée est terminée : plus d'embarquement ni de surclassement");
  }

  // ---- Lecture --------------------------------------------------------------------
  async function getDeparture() { return data.departure; }
  async function getCategories() { return data.categories; }
  async function getPrices() { return pricing.get(); }
  async function listBookings() { return bookings.map(presentBooking); }
  async function getBooking(n) { const b = findBooking(n); return b ? presentBooking(b) : null; }
  async function listCabins() { autoArrival(); return computeCabins(); }

  async function getVoyage() {
    autoArrival();
    return { ended: voyage.ended, endedAt: voyage.endedAt, auto: voyage.auto, releasedCount: voyage.released.length, arrival: data.departure.arrival, armed };
  }

  // ---- Passager sans installation (billet acheté, pas de cabine ni de fauteuil) --------------------
  /** Ajoute un passager à la main : nom, prénom, n° de réservation (le même pour tous les passagers d'un dossier). */
  async function addPassenger({ lastName, firstName, bookingNumber, gender } = {}, actor = null) {
    assertOpen();
    const ln = String(lastName || "").trim(), fn = String(firstName || "").trim(), bn = String(bookingNumber || "").trim();
    if (!ln || ln.length > 40) throw httpError(400, "Nom obligatoire (40 caractères maximum)");
    if (!fn || fn.length > 40) throw httpError(400, "Prénom obligatoire (40 caractères maximum)");
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{2,19}$/.test(bn)) throw httpError(400, "Numéro de réservation obligatoire (3 à 20 caractères : lettres, chiffres, tiret)");
    if (gender && gender !== "F" && gender !== "M") throw httpError(400, "Sexe invalide (F ou M attendu)");
    const name = `${ln.toUpperCase()} ${fn}`;
    if (bookings.some((x) => x.bookingNumber === bn && x.name.toLowerCase() === name.toLowerCase())) throw httpError(409, "Ce passager existe déjà dans ce dossier");
    const paxNo = bookings.filter((x) => x.bookingNumber === bn).reduce((m, x) => Math.max(m, x.paxNo), 0) + 1;
    const unit = {
      id: `${bn}-${paxNo}`, bookingNumber: bn, paxNo, paxTotal: paxNo, name, status: STATUS.CHECKED_IN, accessCard: null, walkIn: true,
      addedBy: who(actor), addedAt: new Date(clock()).toISOString(),
      passengers: [{ n: paxNo, bedId: null, gender: gender || null }], heldBeds: [], activePayments: [],
    };
    bookings.push(unit);
    for (const x of bookings.filter((x2) => x2.bookingNumber === bn)) x.paxTotal = paxNo;
    return presentBooking(unit);
  }

  // ---- Statuts et sexe des passagers ------------------------------------------------------
  async function setStatus(bookingNumber, newStatus) {
    const b = findBooking(bookingNumber);
    if (!b) throw httpError(404, "Booking introuvable");
    assertOpen();
    const allowed = {
      [STATUS.BOOKED]: [STATUS.CHECKED_IN],
      [STATUS.CHECKED_IN]: [STATUS.EMBARKED],
      [STATUS.EMBARKED]: [],
    };
    if (!allowed[b.status].includes(newStatus)) throw httpError(409, `Transition impossible : ${b.status} → ${newStatus}`);
    b.status = newStatus;
    return presentBooking(b);
  }

  /**
   * Sexe des passagers (F ou M). Il vient normalement du dossier de réservation ; cette saisie sert en attendant
   * le branchement sur le système de réservation. genders : { "1": "F", "2": "M" }
   */
  async function setGenders(bookingNumber, genders) {
    const b = findBooking(bookingNumber);
    if (!b) throw httpError(404, "Booking introuvable");
    for (const [n, g] of Object.entries(genders || {})) {
      if (g !== "F" && g !== "M" && g !== null && g !== "") throw httpError(400, "Sexe invalide (F ou M attendu)");
      const pax = b.passengers.find((p) => String(p.n) === String(n));
      if (!pax) throw httpError(400, `Passager ${n} inconnu dans ce dossier`);
      pax.gender = g || null;
      const orig = b.original && b.original.find((p) => String(p.n) === String(n));
      if (orig) orig.gender = g || null;
    }
    return presentBooking(b);
  }

  // ---- Surclassement ----------------------------------------------------------------
  /** Options d'un mode (payant ou gratuit) : une entrée par catégorie, avec disponibilité réelle et cabines possibles. */
  function buildOptions(b, cabins, mode) {
    const base = b.original || b.passengers;
    const paxNumbers = b.passengers.map((p) => p.n);
    const fromCats = base.map(paxCategory);
    const out = [];
    for (const cat of data.categories) {
      let price;
      if (mode === "paid") {
        if ((cat.code === "PS" && !fromCats.every((x) => x === "NONE")) || fromCats.every((x) => x === cat.code)) continue; // même catégorie : changement gratuit, avec motif ; fauteuil : seulement pour un passager sans installation
        price = quoteFor(base, cat.code, 0);
      } else {
        price = freeQuote(cat.code);
      }
      const rows = cabins.filter((c) => c.category === cat.code);
      const reasons = {};
      const eligible = [];
      for (const c of rows) {
        const pl = placeIn(c, b);
        if (!pl.ok) { reasons[pl.reason] = (reasons[pl.reason] || 0) + 1; continue; }
        if (price && price.forceFull && c.occupancy !== "EMPTY") { reasons["Cabine entière seulement"] = (reasons["Cabine entière seulement"] || 0) + 1; continue; }
        eligible.push({ c, pl });
      }
      if (!price) {
        out.push({ category: cat.code, label: cat.label, mode: "NO_TARIFF", price: null, unit: null, freeCabins: [], availableBeds: 0, cabinCount: 0, hint: "Tarif non défini : demandez à l'administrateur de compléter la tarification", toClean: 0 });
        continue;
      }
      const freeCabins = eligible.map(({ c, pl }) => {
        const layout = paxNumbers.map((n, i) => ({ n, bedId: pl.slots[i] }));
        const used = new Set(layout.map((l) => l.bedId));
        const canExtra = price.extraAllowed && c.occupancy === "EMPTY";
        const extraBedIds = canExtra ? c.beds.map((x) => x.id).filter((id) => !used.has(id)) : [];
        const totals = [price.total];
        for (let k = 1; k <= extraBedIds.length; k++) totals.push(mode === "free" ? 0 : quoteFor(base, cat.code, k).total);
        return { id: c.id, persons: c.persons, inferred: c.inferred, layout, extraBedIds, totals, shared: c.occupancy === "SHARED", gender: c.gender, freeBeds: pl.slots.length };
      });
      const top = Object.entries(reasons).sort((a, b2) => b2[1] - a[1])[0];
      out.push({
        category: cat.code, label: cat.label, mode: price.mode, price, unit: price.unit, freeCabins,
        availableBeds: freeCabins.reduce((s, x) => s + x.freeBeds, 0), cabinCount: freeCabins.length,
        hint: freeCabins.length ? "" : top ? `${top[0]}${top[1] > 1 ? ` (${top[1]} installations)` : ""}` : "",
        toClean: rows.filter((c) => c.housekeeping === "LS" && c.occupancy === "EMPTY").length,
      });
    }
    return out;
  }

  /** Toutes les destinations possibles pour un dossier, en mode payant et en mode gratuit. */
  async function getUpgradeOptions(bookingNumber) {
    const b = findBooking(bookingNumber);
    if (!b) throw httpError(404, "Booking introuvable");
    autoArrival();
    const motives = Object.entries(MOTIVES).map(([code, m]) => ({ code, label: m.label, needsProtocol: m.needsProtocol }));
    if (voyage.ended) return { booking: presentBooking(b), options: [], freeOptions: [], motives, ended: true };
    const cabins = computeCabins();
    return { booking: presentBooking(b), options: buildOptions(b, cabins, "paid"), freeOptions: buildOptions(b, cabins, "free"), motives, ended: false };
  }

  /**
   * Surclassement payant, ou changement gratuit avec motif, d'un passager EMBARQUÉ.
   *  extraBeds : lits supplémentaires pris en plus des lits des passagers (cabine vide seulement) ;
   *  modify    : annule toutes les lignes en cours (lignes négatives) puis crée la nouvelle ;
   *  free      : changement gratuit (0 €) ; motive obligatoire (VIP : numéro du bon de protocole obligatoire).
   */
  async function assignCabin(bookingNumber, cabinId, { modify = false, actor = null, extraBeds = 0, free = false, motive = null, protocol = null, note = null } = {}) {
    const b = findBooking(bookingNumber);
    if (!b) throw httpError(404, "Booking introuvable");
    assertOpen();
    if (b.status !== STATUS.EMBARKED) throw httpError(409, "Le passager doit être embarqué avant l'attribution d'une cabine");
    extraBeds = Number.isInteger(extraBeds) && extraBeds > 0 ? extraBeds : 0;

    let motiveInfo = null;
    if (free) {
      if (!motive || !MOTIVES[motive]) throw httpError(409, "Un changement gratuit exige un motif : geste commercial, cabine hors service ou passager VIP");
      protocol = protocol ? String(protocol).trim().slice(0, 40) : null;
      if (MOTIVES[motive].needsProtocol && !protocol) throw httpError(409, "Passager VIP : le numéro du bon de protocole est obligatoire");
      motiveInfo = { code: motive, label: MOTIVES[motive].label, protocol: MOTIVES[motive].needsProtocol ? protocol : null, note: note ? String(note).trim().slice(0, 200) : null };
    }

    const hasActive = b.activePayments.length > 0;
    if (hasActive && !modify) throw httpError(409, "Ce dossier est déjà surclassé : utilisez « Modifier le surclassement »");
    if (!hasActive && modify) throw httpError(409, "Aucun surclassement à modifier");

    const target = computeCabins().find((c) => c.id === cabinId);
    if (!target) throw httpError(404, "Cabine introuvable");
    const pl = placeIn(target, b);
    if (!pl.ok) throw httpError(409, `Affectation impossible dans ${cabinId} : ${pl.reason}`);

    const base = b.original || b.passengers;
    let price;
    if (free) {
      price = freeQuote(target.category);
    } else {
      if (base.every((p) => paxCategory(p) === target.category)) throw httpError(409, "Même catégorie : c'est un changement gratuit, il exige un motif (choisissez « Changement gratuit »)");
      if (target.category === "PS" && !base.every((p) => !p.bedId)) throw httpError(409, "Un fauteuil n'est une destination payante que pour un passager sans installation");
      price = quoteFor(base, target.category, extraBeds);
      if (!price) throw httpError(409, "Aucun tarif n'est défini pour ce surclassement : l'administrateur doit compléter la tarification");
    }
    if (price.forceFull && target.occupancy !== "EMPTY") throw httpError(409, "Cabine vendue entière seulement : elle doit être vide");
    if (extraBeds > 0 && (!price.extraAllowed || target.occupancy !== "EMPTY")) {
      throw httpError(409, "Lits supplémentaires impossibles ici (suite, fauteuil, ou cabine déjà partagée)");
    }
    const count = b.passengers.length;
    if (pl.slots.length < count + extraBeds) {
      throw httpError(409, `Capacité insuffisante : ${count} passager(s)${extraBeds ? ` + ${extraBeds} lit(s) supplémentaire(s)` : ""} pour ${pl.slots.length} place(s) libre(s)`);
    }

    const occupiedBefore = computeCabins().filter((c) => c.state === "OCCUPIED" && c.housekeeping !== null).map((c) => c.id);
    const opId = `OP-${String(++opSeq).padStart(4, "0")}`;
    const at = new Date(clock()).toISOString();
    const newLine = (type, extra) => {
      const e = { id: `L${String(ledger.length + 1).padStart(3, "0")}`, opId, at, type, by: who(actor), bookingNumber: b.bookingNumber, ...idFields(b), name: b.name, paxCount: count, accessCard: b.accessCard || null, currency: cur(), ...extra };
      ledger.push(e);
      return e;
    };

    // T-1 : une ligne d'annulation (négative) pour chaque ligne payée en cours
    if (hasActive) {
      for (const cur0 of b.activePayments.map(findLine)) {
        newLine("CANCELLATION", { kind: cur0.kind, motive: cur0.motive || null, from: cur0.from, to: cur0.to, amount: -cur0.amount, detail: cur0.detail, unit: cur0.unit, extraAllowed: cur0.extraAllowed, cancels: cur0.id });
      }
    }

    // T : les passagers vont dans les premiers lits libres, les lits supplémentaires sont « tenus » (RÉSERVÉS) par le dossier
    const layout = b.passengers.map((p, i) => ({ n: p.n, bedId: pl.slots[i], gender: p.gender || null }));
    const usedBeds = new Set(layout.map((l) => l.bedId));
    const spare = target.beds.filter((x) => !x.occupants.length).map((x) => x.id).filter((id) => !usedBeds.has(id));
    const heldBeds = target.occupancy === "EMPTY" ? (price.forceFull ? spare : spare.slice(0, extraBeds)) : [];
    if (!b.original) b.original = clone(b.passengers);
    const fromP = placement(base);
    b.passengers = layout;
    b.heldBeds = heldBeds;
    const toP = placement(layout);

    const pay = newLine("PAYMENT", {
      kind: free ? "FREE_CHANGE" : "UPGRADE",
      motive: motiveInfo,
      from: { cabinIds: uniq(fromP.map((p) => p.cabinId).filter(Boolean)), categories: uniq(base.map(paxCategory)), layout: fromP.map(({ n, bedId }) => ({ n, bedId })) },
      to: { cabinId: target.id, category: target.category, layout: toP.map(({ n, bedId }) => ({ n, bedId })), heldBeds, freeBedIds: spare.filter((id) => !heldBeds.includes(id)) },
      amount: price.total, detail: price.detail, unit: price.unit, extraAllowed: price.extraAllowed && !free, cancels: null,
    });
    b.activePayments = [pay.id];

    // Installations quittées : LS (à nettoyer), ou OS si le motif est « cabine hors service » et qu'elle est maintenant vide
    const origin = uniq(fromP.map((p) => p.cabinId).filter(Boolean));
    for (const c of computeCabins()) {
      if (!occupiedBefore.includes(c.id) && !(motiveInfo && motiveInfo.code === "CABINE_HORS_SERVICE" && origin.includes(c.id))) continue;
      if (c.housekeeping === null) continue;
      if (motiveInfo && motiveInfo.code === "CABINE_HORS_SERVICE" && origin.includes(c.id) && c.state === "EMPTY") {
        hk.set(c.id, "OS");
        hkMeta.set(c.id, { by: who(actor), at, state: "OS", reason: `hors service signalée lors du changement gratuit ${opId}` });
      } else if (occupiedBefore.includes(c.id) && c.state !== "OCCUPIED") {
        hk.set(c.id, "LS");
        hkMeta.set(c.id, { by: who(actor), at, state: "LS", reason: "quittée après changement d'installation" });
      }
    }
    return { operation: presentOperation(opId), booking: presentBooking(b) };
  }

  /**
   * Achat d'un lit supplémentaire dans la cabine surclassée (payant seulement ; même prix par lit).
   * Quand tous les lits sont pris par ce dossier, la cabine est exclusive.
   */
  async function addBed(bookingNumber, { count = 1, actor = null } = {}) {
    const b = findBooking(bookingNumber);
    if (!b) throw httpError(404, "Booking introuvable");
    assertOpen();
    const upg = presentUpgrade(b);
    if (!upg) throw httpError(409, "Aucun surclassement en cours pour ce dossier");
    if (!upg.extraAllowed) throw httpError(409, "Ce surclassement ne permet pas d'acheter un lit supplémentaire (cabine entière seulement, ou changement gratuit)");
    count = Number.isInteger(count) && count > 0 ? count : 1;
    if (!upg.freeBedIds.length) throw httpError(409, "Aucun lit libre dans cette cabine");
    if (count > upg.freeBedIds.length) throw httpError(409, `Il ne reste que ${upg.freeBedIds.length} lit(s) libre(s) dans cette cabine`);

    const beds = upg.freeBedIds.slice(0, count);
    const baseP = b.original || b.passengers;
    const q0 = quoteFor(baseP, upg.to.category, b.heldBeds.length);
    const q1 = quoteFor(baseP, upg.to.category, b.heldBeds.length + count);
    if (!q0 || !q1) throw httpError(409, "Ce surclassement n'est plus tarifé : vérifiez la tarification");
    const amount = round2(q1.total - q0.total);
    const unit = round2(amount / count);
    const opId = `OP-${String(++opSeq).padStart(4, "0")}`;
    const line = {
      id: `L${String(ledger.length + 1).padStart(3, "0")}`, opId, at: new Date(clock()).toISOString(), type: "PAYMENT", kind: "EXTRA_BED", motive: null,
      by: who(actor), bookingNumber: b.bookingNumber, ...idFields(b), name: b.name, paxCount: b.passengers.length, accessCard: b.accessCard || null, currency: cur(),
      from: upg.from,
      to: { cabinId: upg.to.cabinId, category: upg.to.category, layout: b.passengers.map(({ n, bedId }) => ({ n, bedId })), heldBeds: beds, freeBedIds: upg.freeBedIds.slice(count) },
      amount, detail: [{ label: "Lit supplémentaire", count, unit, total: amount }], unit, extraAllowed: true, cancels: null,
    };
    ledger.push(line);
    b.heldBeds.push(...beds);
    b.activePayments.push(line.id);
    return { operation: presentOperation(opId), booking: presentBooking(b) };
  }

  // ---- État des cabines (responsable) ------------------------------------------------------
  /**
   * Choisit LP, LS ou OS pour une CABINE ou une suite (pas un fauteuil). OP est automatique (passagers embarqués).
   * Une cabine occupée ne se change pas ; OS n'est possible que sur une cabine sans passager.
   */
  async function setHousekeeping(cabinId, newState, actor = null) {
    autoArrival();
    if (newState === "OP") throw httpError(409, "OP (occupée) est automatique : il dépend des passagers embarqués");
    if (!["LP", "LS", "OS"].includes(newState)) throw httpError(400, "État inconnu (LP, LS ou OS attendu)");
    const cabin = computeCabins().find((c) => c.id === cabinId);
    if (!cabin) throw httpError(404, "Installation introuvable");
    if (cabin.housekeeping === null) throw httpError(409, "Les fauteuils ne sont pas concernés par les états de cabine (LP, LS, OS)");
    if (cabin.housekeeping === "OP") throw httpError(409, "Cette installation est occupée par des passagers embarqués : son état ne peut pas être changé");
    if (newState === "OS" && cabin.state !== "EMPTY") {
      throw httpError(409, "Impossible de mettre hors service une installation qui a des passagers affectés : réaffectez-les d'abord");
    }
    hk.set(cabinId, newState);
    hkMeta.set(cabinId, { by: who(actor), at: new Date(clock()).toISOString(), state: newState });
    return computeCabins().find((c) => c.id === cabinId);
  }

  /** Nettoyage terminé : toutes les cabines LS passent en LP (le responsable met ensuite les OS à la main). */
  async function cleanAll(actor = null) {
    autoArrival();
    const ids = computeCabins().filter((c) => c.housekeeping === "LS").map((c) => c.id);
    const at = new Date(clock()).toISOString();
    for (const id of ids) {
      hk.set(id, "LP");
      hkMeta.set(id, { by: who(actor), at, state: "LP" });
    }
    return { count: ids.length, ids };
  }

  /** Arrivée du navire : toutes les cabines occupées passent en LS (déclenché automatiquement à l'heure d'arrivée). */
  async function processArrival(actor = null) {
    return closeVoyage({ actor, auto: false });
  }

  // ---- Reçus et état journalier -------------------------------------------------------------
  /** Numéros du reçu en 3 copies : R (réception), P (passager), B (bord), ex. R-0000001/2026. */
  function receiptNumbers(opId, at) {
    const seq = Number(opId.replace("OP-", ""));
    const year = new Date(at).getFullYear();
    const f = (p) => `${p}-${String(seq).padStart(7, "0")}/${year}`;
    return { R: f("R"), P: f("P"), B: f("B") };
  }

  function presentOperation(opId) {
    const lines = ledger.filter((e) => e.opId === opId);
    if (!lines.length) return null;
    const first = lines[0];
    const cancellations = lines.filter((l) => l.type === "CANCELLATION");
    const payments = lines.filter((l) => l.type === "PAYMENT");
    const numbers = receiptNumbers(opId, first.at);
    return {
      opId,
      numbers,
      receiptNumber: numbers.R,
      at: first.at,
      by: first.by,
      bookingNumber: first.bookingNumber,
      bookingId: first.bookingId, paxNo: first.paxNo, paxTotal: first.paxTotal,
      name: first.name,
      accessCard: first.accessCard || null,
      paxCount: first.paxCount,
      kind: (payments[0] || first).kind,
      motive: (payments[0] || first).motive || null,
      isModification: cancellations.length > 0,
      previousPayments: cancellations.map((c) => findLine(c.cancels)),
      lines,
      previousTotal: cancellations.map((c) => findLine(c.cancels)).reduce((t, e) => t + e.amount, 0), // a
      net: cancellations.map((c) => findLine(c.cancels)).reduce((t, e) => t + e.amount, 0) + lines.reduce((t, e) => t + e.amount, 0), // a + b + c
      currency: cur(),
      departure: data.departure,
    };
  }

  async function getOperation(opId) {
    const op = presentOperation(opId);
    if (!op) throw httpError(404, "Opération introuvable");
    return op;
  }

  /** État journalier des surclassements (recette de la traversée) : toutes les lignes du registre et la somme finale. */
  async function getStatement() {
    const sum = (t) => ledger.filter((e) => e.type === t).reduce((s, e) => s + e.amount, 0);
    const count = (k) => ledger.filter((e) => e.type === "PAYMENT" && e.kind === k).length;
    const motive = (code) => ledger.filter((e) => e.type === "PAYMENT" && e.kind === "FREE_CHANGE" && e.motive && e.motive.code === code).length;
    const pax = (pred) => bookings.filter(pred).reduce((s, b) => s + b.passengers.length, 0);
    return {
      departure: data.departure,
      reference: counters.statementReference(data.departure),
      captain: data.departure.captain || "",
      purser: data.departure.purser || "",
      generatedAt: new Date(clock()).toISOString(),
      currency: cur(),
      lines: ledger.map((e) => ({ ...e, numbers: receiptNumbers(e.opId, e.at) })),
      payments: sum("PAYMENT"),
      cancellations: sum("CANCELLATION"),
      total: ledger.reduce((s, e) => s + e.amount, 0),
      activeUpgrades: bookings.filter((b) => b.activePayments.length).length,
      summary: {
        bookings: new Set(bookings.map((b) => b.bookingNumber)).size,
        passengers: pax(() => true),
        checkedInPassengers: pax((b) => b.status === STATUS.CHECKED_IN),
        embarkedPassengers: pax((b) => b.status === STATUS.EMBARKED),
        upgrades: count("UPGRADE"),
        freeChanges: count("FREE_CHANGE"),
        freeByMotive: { GESTE_COMMERCIAL: motive("GESTE_COMMERCIAL"), CABINE_HORS_SERVICE: motive("CABINE_HORS_SERVICE"), VIP: motive("VIP") },
        extraBeds: count("EXTRA_BED"),
        cancelledLines: ledger.filter((e) => e.type === "CANCELLATION").length,
      },
      voyage: { ended: voyage.ended, endedAt: voyage.endedAt },
    };
  }

  function qrText() {
    const d = data.departure;
    return [`DEPART:${d.id}`, `ROUTE:${d.route}`, `NAVIRE:${d.vessel}`, `DEPART_LE:${d.departure}`, `ARRIVEE_LE:${d.arrival}`].join("\n");
  }


  return {
    data, STATUS, HOUSEKEEPING, MOTIVES, _reset, _setClock, qrText, getDeparture, getCategories, getPrices, getVoyage,
    listBookings, getBooking, addPassenger, listCabins, setStatus, setGenders, getUpgradeOptions, assignCabin, addBed,
    setHousekeeping, cleanAll, processArrival, getOperation, getStatement,
  };
}

// Départ d'exemple (plan de cabinage PDF) ; les autres départs sont importés (voir departures.js)
const defaultVoyage = createVoyage(require("../data/cabin-list.json"));
module.exports = { ...defaultVoyage, createVoyage };
