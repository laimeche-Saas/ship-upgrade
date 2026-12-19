/**
 * Lecture d'un plan de cabinage PDF (rapport « Cabin list ») : un départ complet (navire, route, dates),
 * les cabines et les passagers. Utilise les positions du texte dans le PDF (pdfjs-dist).
 *
 * Colonnes lues : Booking ID, Q, Catégorie, Cabine / place, B (nombre de lits), Nom du dossier.
 * Les cabines absentes de la liste (vides) sont DÉDUITES des numéros manquants et marquées « inferred ».
 */
const { shipCode } = require("./counters");

const httpError = (status, message) => Object.assign(new Error(message), { status });

const CATEGORY_LABEL = {
  PS: "Fauteuil Pullman", A2E: "Cabine extérieure 2 lits", A4E: "Cabine extérieure 4 lits",
  A6E: "Suite extérieure", B2I: "Cabine intérieure 2 lits", B4I: "Cabine intérieure 4 lits",
};

/** Regroupe les morceaux de texte d'une page en lignes (tolérance de 3 points en hauteur). */
function groupLines(items) {
  const its = items.filter((i) => i.str && i.str.trim()).map((i) => ({ s: i.str.trim(), x: i.transform[4], y: i.transform[5] }));
  its.sort((a, b) => b.y - a.y || a.x - b.x);
  const lines = [];
  for (const it of its) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(last.y - it.y) <= 3) last.items.push(it);
    else lines.push({ y: it.y, items: [it] });
  }
  for (const l of lines) l.items.sort((a, b) => a.x - b.x);
  return lines;
}

const isoOf = (s) => {
  const m = /^(\d{2})\.(\d{2})\.(\d{4})\s+(\d{2})\.(\d{2})$/.exec(String(s || "").trim());
  return m ? `${m[3]}-${m[2]}-${m[1]}T${m[4]}:${m[5]}` : null;
};
const pad = (n, w = 2) => String(n).padStart(w, "0");

async function parsePlan(buffer, { captain = "", purser = "", shipCode: forcedCode = "" } = {}) {
  let pdfjs;
  try { pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs"); } catch (e) { throw httpError(500, "Composant de lecture PDF absent : lancez « npm install »"); }
  let doc;
  try {
    doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), useSystemFonts: true, isEvalSupported: false }).promise;
  } catch (e) { throw httpError(400, "Ce fichier n'est pas un PDF lisible"); }

  const header = {};
  const summary = {};
  let total = null;
  const rows = [];
  let pages = 0;

  for (let p = 1; p <= doc.numPages; p++) {
    pages++;
    const content = await (await doc.getPage(p)).getTextContent();
    const lines = groupLines(content.items);

    // En-tête (première page) : étiquette PMA12 Route, PMA13 Vessel, PMA14 Departure, PMA15 Arrival
    if (p === 1) {
      for (const l of lines) {
        const lab = l.items[0] && l.items[0].s;
        const val = l.items.slice(1).filter((i) => i.x < 390).map((i) => i.s).join(" ").trim();
        if (/Route$/i.test(lab || "")) header.route = val;
        else if (/Vessel$/i.test(lab || "")) header.vessel = val;
        else if (/Departure$/i.test(lab || "")) header.departure = val;
        else if (/Arrival$/i.test(lab || "")) header.arrival = val;
        else if (/Print date/i.test(l.items.map((i) => i.s).join(" "))) {
          const d = l.items.find((i) => isoOf(i.s));
          if (d) header.printed = d.s;
        }
        // Résumé par catégorie : code · libellé · nombre
        if (l.items.length >= 3 && /^[A-Z0-9]{2,3}$/.test(l.items[0].s) && /^\d+$/.test(l.items[l.items.length - 1].s) && l.items[0].x < 200 && l.items[0].x > 100) {
          summary[l.items[0].s] = { label: l.items[1].s, count: Number(l.items[l.items.length - 1].s) };
        }
        if (/CAB07\.\s*Total/i.test(l.items[0].s) && /^\d+$/.test(l.items[l.items.length - 1].s)) total = Number(l.items[l.items.length - 1].s);
      }
    }

    // Colonnes du tableau : positions des titres CAB01, CAB02, CAB03, CAB04, CAB18, CAB06
    const head = lines.find((l) => l.items.some((i) => /^CAB01\./.test(i.s)) && l.items.some((i) => /^CAB06\./.test(i.s)));
    if (!head) continue;
    const xOf = (re) => { const it = head.items.find((i) => re.test(i.s)); return it ? it.x : null; };
    const col = { id: xOf(/^CAB01\./), q: xOf(/^CAB02\./), cat: xOf(/^CAB03\./), cabin: xOf(/^CAB04\./), beds: xOf(/^CAB18\./), name: xOf(/^CAB06\./) };
    if (Object.values(col).some((v) => v === null)) throw httpError(400, "Colonnes du plan non reconnues (Booking ID, Q, Categ, Cabine, B, Booking name)");
    const nameLimit = (head.items.filter((i) => i.x > col.name + 20).sort((a, b) => a.x - b.x)[0] || { x: 9999 }).x - 2;
    const cell = (l, from, to) => l.items.filter((i) => i.x >= from - 3 && i.x < to - 3).map((i) => i.s).join(" ").trim();

    let lastY = null;
    const after = lines.slice(lines.indexOf(head) + 1);
    for (const l of after) {
      if (/^Product type/i.test(l.items[0].s)) continue;
      const id = cell(l, col.id, col.q);
      if (/^\d{4,10}$/.test(id)) {
        rows.push({
          bookingId: id, q: Number(cell(l, col.q, col.cat)) || 1, category: cell(l, col.cat, col.cabin),
          cabin: cell(l, col.cabin, col.beds), beds: Number(cell(l, col.beds, col.name)) || 0, name: cell(l, col.name, nameLimit),
        });
        lastY = l.y;
      } else if (rows.length && !id && lastY !== null && lastY - l.y <= 22 && l.items.every((i) => i.x >= col.name - 3 && i.x < nameLimit) && !/^\(|CT1CABIN/.test(l.items[0].s)) {
        rows[rows.length - 1].name = `${rows[rows.length - 1].name} ${cell(l, col.name, nameLimit)}`.trim(); // nom coupé sur 2 lignes
        lastY = l.y;
      }
    }
  }

  const dep = isoOf(header.departure), arr = isoOf(header.arrival);
  if (!rows.length || !header.vessel || !dep || !arr) {
    throw httpError(400, "Plan de cabinage non reconnu : il faut le rapport « Cabin list » avec navire, route, départ, arrivée et la liste des cabines.");
  }
  if (rows.some((r) => !r.category || !r.cabin || !r.beds)) throw httpError(400, "Lignes incomplètes dans le plan (catégorie, cabine ou nombre de lits manquant)");

  // ---- Catégories et cabines -----------------------------------------------------------
  const catBeds = {};
  for (const r of rows) (catBeds[r.category] ||= {})[r.beds] = (catBeds[r.category][r.beds] || 0) + 1;
  const bedsOfCat = (c) => Number(Object.entries(catBeds[c]).sort((a, b) => b[1] - a[1])[0][0]);
  const order = ["A2E", "A4E", "A6E", "B2I", "B4I", "PS"];
  const codes = [...new Set(rows.map((r) => r.category))].sort((a, b) => (order.indexOf(a) + 100) % 100 - (order.indexOf(b) + 100) % 100 || a.localeCompare(b));
  const categories = codes.map((code) => ({ code, label: CATEGORY_LABEL[code] || (summary[code] && summary[code].label) || code, beds: bedsOfCat(code) }));

  const cabinMap = new Map();
  for (const r of rows) if (!cabinMap.has(r.cabin)) cabinMap.set(r.cabin, { id: r.cabin, category: r.category, persons: r.beds, inferred: false });

  // Cabines absentes de la liste (vides) : numéros manquants entre le plus petit et le plus grand de leur groupe
  const groups = new Map();
  for (const id of cabinMap.keys()) {
    const num = /^\d+$/.test(id) ? { key: `n${Math.floor(Number(id) / 100)}`, n: Number(id), width: id.length, prefix: "" }
      : /^([A-Z]+)(\d+)$/.test(id) ? (() => { const m = /^([A-Z]+)(\d+)$/.exec(id); return { key: `p${m[1]}`, n: Number(m[2]), width: m[2].length, prefix: m[1] }; })() : null;
    if (!num) continue;
    (groups.get(num.key) || groups.set(num.key, { items: [], prefix: num.prefix, width: num.width, alpha: !!num.prefix }).get(num.key)).items.push(num.n);
  }
  const nameOf = (g, n) => (g.alpha ? `${g.prefix}${pad(n, g.width)}` : String(n));
  for (const g of groups.values()) {
    const present = new Set(g.items);
    const min = g.alpha ? 1 : Math.min(...g.items), max = Math.max(...g.items);
    for (let n = min; n <= max; n++) {
      if (present.has(n)) continue;
      const near = (step, parityOnly) => {
        for (let k = n + (parityOnly ? 2 * step : step); k >= min - 1 && k <= max + 1; k += parityOnly ? 2 * step : step) if (present.has(k)) return cabinMap.get(nameOf(g, k));
        return null;
      };
      const pick = (a, b) => (a && b && a.category === b.category ? a : null);
      // 1) voisins de même parité (cabines paires d'un bord, impaires de l'autre) : d'accord, ou un seul côté existe
      const sp = g.alpha ? null : (() => { const a = near(-1, true), b = near(1, true); return a && b ? pick(a, b) : a || b; })();
      // 2) sinon voisins immédiats ; 3) sinon le plus proche
      const ref = sp || pick(near(-1, false), near(1, false)) || near(-1, false) || near(1, false);
      if (!ref) continue;
      cabinMap.set(nameOf(g, n), { id: nameOf(g, n), category: ref.category, persons: ref.persons, inferred: true });
    }
  }

  const cabins = [...cabinMap.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((c) => {
    const letters = "ABCDEFGH";
    const beds = c.category === "PS" ? [{ id: c.id, capacity: 1, label: "fauteuil" }]
      : c.category === "A6E" ? [{ id: `${c.id}A`, capacity: 2, label: "grand lit" }]
      : Array.from({ length: c.persons }, (_, i) => ({ id: `${c.id}${letters[i]}`, capacity: 1 }));
    return { id: c.id, category: c.category, persons: c.persons, inferred: c.inferred, beds };
  });

  // ---- Dossiers : une ligne = un passager, rangé dans les lits de sa cabine dans l'ordre du fichier ----
  const free = new Map(cabins.map((c) => [c.id, c.beds.flatMap((b) => Array(b.capacity).fill(b.id))]));
  const bookings = new Map();
  const problems = [];
  for (const r of rows) {
    const b = bookings.get(r.bookingId) || bookings.set(r.bookingId, { bookingNumber: r.bookingId, name: r.name, status: "CHECKED_IN", passengers: [] }).get(r.bookingId);
    const slots = free.get(r.cabin);
    if (!slots || !slots.length) { problems.push(`${r.bookingId} (${r.name}) : plus de lit libre dans ${r.cabin}`); continue; }
    b.passengers.push({ n: b.passengers.length + 1, bedId: slots.shift() });
  }

  // ---- Contrôles avec le résumé du PDF ------------------------------------------------------
  const warnings = [...problems];
  if (total !== null && total !== rows.length) warnings.push(`Le PDF annonce ${total} lignes, ${rows.length} ont été lues`);
  const byCategory = {};
  for (const c of codes) {
    const parsed = rows.filter((r) => r.category === c).length;
    byCategory[c] = { parsed, expected: summary[c] ? summary[c].count : null };
    if (summary[c] && summary[c].count !== parsed) warnings.push(`Catégorie ${c} : ${summary[c].count} annoncées, ${parsed} lues`);
  }

  const code = forcedCode ? String(forcedCode).toUpperCase() : shipCode({ vessel: header.vessel });
  const d = new Date(dep);
  const departure = {
    id: `${code}-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`,
    company: "", route: header.route || "", vessel: header.vessel, shipCode: code,
    departure: dep, arrival: arr, printedAt: isoOf(header.printed) || null,
    captain: String(captain || "").trim().slice(0, 60), purser: String(purser || "").trim().slice(0, 60),
  };
  return {
    departure, categories, cabins, bookings: [...bookings.values()],
    importInfo: { pages, lines: rows.length, bookings: bookings.size, cabins: cabins.length, inferredCabins: cabins.filter((c) => c.inferred).length, byCategory, warnings },
  };
}

module.exports = { parsePlan };
