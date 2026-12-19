/**
 * Compteurs persistants (fichier data/counters.json, variable COUNTERS_FILE pour les tests).
 * Numéro de référence de l'état journalier : <code navire>-<séquence sur 8 chiffres>-<année>, ex. CRA-00000001-2026.
 * La séquence s'incrémente automatiquement à chaque NOUVEAU départ ; l'état d'un même départ garde son numéro
 * à chaque réimpression.
 */
const fs = require("fs");
const path = require("path");

const FILE = process.env.COUNTERS_FILE || path.join(__dirname, "..", "data", "counters.json");
let state = { nextStatement: 1, statements: {} };
try { state = { ...state, ...JSON.parse(fs.readFileSync(FILE, "utf-8")) }; } catch (e) { /* premier démarrage */ }
const save = () => fs.writeFileSync(FILE, JSON.stringify(state, null, 2));

/** Code du navire : champ shipCode du départ, sinon les 3 premières lettres du nom du navire. */
function shipCode(departure) {
  if (departure.shipCode) return String(departure.shipCode).toUpperCase();
  const letters = String(departure.vessel || "NAV").normalize("NFD").replace(/[^A-Za-z]/g, "").toUpperCase();
  return (letters.slice(0, 3) || "NAV").padEnd(3, "X");
}

function statementReference(departure) {
  if (!state.statements[departure.id]) {
    state.statements[departure.id] = state.nextStatement++;
    save();
  }
  const seq = String(state.statements[departure.id]).padStart(8, "0");
  return `${shipCode(departure)}-${seq}-${new Date(departure.departure).getFullYear()}`;
}

module.exports = { statementReference, shipCode };
