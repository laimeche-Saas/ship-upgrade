/**
 * Registre des départs (traversées). Le départ d'exemple vient de data/cabin-list.json ; les autres sont importés
 * depuis un plan de cabinage PDF et enregistrés dans data/departures/<id>.json (DEPARTURES_DIR pour les tests).
 * Les noms du Commandant et du Commissaire de chaque départ sont enregistrés dans data/departures-meta.json.
 * Les opérations (embarquements, surclassements…) restent en mémoire, par départ (version de démonstration).
 */
const fs = require("fs");
const path = require("path");
const base = require("./reservationClient");
const { parsePlan } = require("./planImport");

const DIR = process.env.DEPARTURES_DIR || path.join(__dirname, "..", "data", "departures");
const META = process.env.META_FILE || path.join(__dirname, "..", "data", "departures-meta.json");

const httpError = (status, message) => Object.assign(new Error(message), { status });
const voyages = new Map();
const imported = new Set();
let meta = {};
try { meta = JSON.parse(fs.readFileSync(META, "utf-8")); } catch (e) { /* aucun nom enregistré */ }
const saveMeta = () => fs.writeFileSync(META, JSON.stringify(meta, null, 2));

function register(voyage, isImported) {
  const id = voyage.data.departure.id;
  const m = meta[id];
  if (m) { voyage.data.departure.captain = m.captain || voyage.data.departure.captain || ""; voyage.data.departure.purser = m.purser || voyage.data.departure.purser || ""; }
  voyage.data.departure.captain ||= "";
  voyage.data.departure.purser ||= "";
  voyages.set(id, voyage);
  if (isImported) imported.add(id);
}

const defaultId = base.data.departure.id;
register(base, false);
if (fs.existsSync(DIR)) {
  for (const f of fs.readdirSync(DIR).filter((x) => x.endsWith(".json"))) {
    try { register(base.createVoyage(JSON.parse(fs.readFileSync(path.join(DIR, f), "utf-8"))), true); } catch (e) { console.error(`Départ ignoré (${f}) : ${e.message}`); }
  }
}

const get = (id) => voyages.get(id) || null;
const getDefault = () => voyages.get(defaultId);

function summary(v) {
  const d = v.data.departure;
  return {
    id: d.id, route: d.route, vessel: d.vessel, shipCode: d.shipCode || null, departure: d.departure, arrival: d.arrival,
    captain: d.captain || "", purser: d.purser || "",
    imported: imported.has(d.id), isDefault: d.id === defaultId,
    bookings: v.data.bookings.length, passengers: v.data.bookings.reduce((s, b) => s + b.passengers.length, 0), cabins: v.data.cabins.length,
  };
}

const list = () => [...voyages.values()].map(summary).sort((a, b) => a.departure.localeCompare(b.departure));

/** Importe un plan de cabinage PDF : crée un nouveau départ. */
async function importPlan(buffer, opts = {}) {
  const ds = await parsePlan(buffer, opts);
  const id = ds.departure.id;
  if (voyages.has(id)) throw httpError(409, `Le départ ${id} (${ds.departure.route}, ${ds.departure.vessel}) existe déjà : supprimez-le d'abord pour réimporter le plan`);
  const { importInfo, ...dataset } = ds;
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(path.join(DIR, `${id}.json`), JSON.stringify(dataset, null, 1));
  const v = base.createVoyage(dataset);
  register(v, true);
  if (dataset.departure.captain || dataset.departure.purser) { meta[id] = { captain: dataset.departure.captain, purser: dataset.departure.purser }; saveMeta(); }
  return { departure: summary(v), import: importInfo };
}

/** Noms du Commandant et du Commissaire (affichés sur l'état journalier). */
function setNames(id, { captain, purser }) {
  const v = get(id);
  if (!v) throw httpError(404, "Départ introuvable");
  const clean = (x) => String(x == null ? "" : x).trim().slice(0, 60);
  v.data.departure.captain = clean(captain);
  v.data.departure.purser = clean(purser);
  meta[id] = { captain: v.data.departure.captain, purser: v.data.departure.purser };
  saveMeta();
  return summary(v);
}

/** Supprime un départ importé (le départ d'exemple ne peut pas être supprimé). */
function remove(id) {
  if (id === defaultId) throw httpError(409, "Le départ d'exemple ne peut pas être supprimé");
  if (!imported.has(id)) throw httpError(404, "Départ introuvable");
  voyages.delete(id);
  imported.delete(id);
  try { fs.unlinkSync(path.join(DIR, `${id}.json`)); } catch (e) { /* déjà supprimé */ }
  delete meta[id];
  saveMeta();
  return { ok: true };
}

module.exports = { get, getDefault, list, importPlan, setNames, remove };
