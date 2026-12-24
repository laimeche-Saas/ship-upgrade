/**
 * Table de tarification des surclassements (modifiable par l'administrateur).
 * Fichier : data/prices.json (variable d'environnement PRICES_FILE pour les tests).
 *
 * Chaque ligne : { from, to, bed, cabin }
 *   from  catégorie d'origine (PS = fauteuil « EF », NONE = passager sans installation) ou "*" pour toutes
 *   to    catégorie visée ou "*" pour toutes
 *   bed   prix d'UN lit (vide = non vendu au lit)
 *   cabin prix de la cabine entière, tous les lits (vide = bed x nombre de lits)
 */
const fs = require("fs");
const path = require("path");
const categories = require("../data/cabin-list.json").categories.map((c) => c.code);

const FILE = process.env.PRICES_FILE || path.join(__dirname, "..", "data", "prices.json");
let table = JSON.parse(fs.readFileSync(FILE, "utf-8"));

const httpError = (status, message) => Object.assign(new Error(message), { status });
const get = () => table;

/**
 * Ligne de la table pour (origine -> destination). Priorité : exacte, (* -> destination), (origine -> *), (* -> *).
 * Les fauteuils (PS) ne sont une destination payante que si une ligne le prévoit explicitement.
 */
function lookup(from, to) {
  const hit = (f, t) => table.routes.find((r) => r.from === f && r.to === t);
  const wildTo = to !== "PS";
  return hit(from, to) || hit("*", to) || (wildTo && (hit(from, "*") || hit("*", "*"))) || null;
}

function cleanPrice(v, label) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 100000) throw httpError(400, `${label} : montant invalide`);
  return Math.round(n * 100) / 100;
}

/** Remplace les lignes de la table (validation complète) et enregistre le fichier. */
function setRoutes(routes, actor) {
  if (!Array.isArray(routes) || routes.length > 200) throw httpError(400, "Table de tarification invalide");
  const seen = new Set();
  const clean = routes.map((r, i) => {
    const from = String(r.from), to = String(r.to);
    if (from !== "*" && from !== "NONE" && !categories.includes(from)) throw httpError(400, `Ligne ${i + 1} : catégorie d'origine inconnue`);
    if (to !== "*" && !categories.includes(to)) throw httpError(400, `Ligne ${i + 1} : catégorie visée inconnue`);
    if (from === to && from !== "*") throw httpError(400, `Ligne ${i + 1} : un changement dans la même catégorie est gratuit (avec motif), pas de ligne à saisir`);
    if (seen.has(`${from}>${to}`)) throw httpError(400, `Ligne ${i + 1} : ${from} vers ${to} existe déjà`);
    seen.add(`${from}>${to}`);
    const bed = cleanPrice(r.bed, `Ligne ${i + 1} (prix du lit)`);
    const cabin = cleanPrice(r.cabin, `Ligne ${i + 1} (prix de la cabine)`);
    if (bed !== null && cabin !== null && cabin < bed) throw httpError(400, `Ligne ${i + 1} : la cabine entière ne peut pas coûter moins qu'un lit`);
    return { from, to, bed, cabin };
  });
  table = { ...table, routes: clean, updatedAt: new Date().toISOString(), updatedBy: actor ? actor.name : null };
  fs.writeFileSync(FILE, JSON.stringify(table, null, 2));
  return table;
}

module.exports = { get, lookup, setRoutes, categories };
