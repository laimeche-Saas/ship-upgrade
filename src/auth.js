/**
 * Authentification, utilisateurs et droits (version de démonstration).
 * Les comptes sont dans data/users.json (mots de passe hachés avec scrypt) ; l'administrateur
 * les gère depuis la page Administration. Chaque utilisateur a SES propres opérations activées.
 * PLUS TARD : remplacer par l'authentification du système de réservation.
 */
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const functions = require("../data/roles.json");

const FILE = process.env.USERS_FILE || path.join(__dirname, "..", "data", "users.json");

/** Opérations qu'on peut activer ou désactiver pour chaque utilisateur. */
const PERMISSIONS = [
  { key: "view", label: "Consulter le plan, les dossiers et les cabines" },
  { key: "embark", label: "Check-in et embarquement des passagers" },
  { key: "upgrade", label: "Surclasser, changer de cabine, ajouter un lit" },
  { key: "modify_upgrade", label: "Modifier un surclassement" },
  { key: "free_change", label: "Changement gratuit (0 €) avec motif : geste commercial, cabine hors service, VIP" },
  { key: "housekeeping", label: "Gérer l'état des cabines (LP, LS, OS)" },
  { key: "arrival", label: "Clôturer la traversée (arrivée du navire)" },
  { key: "reports", label: "Éditer l'état journalier et réimprimer les reçus" },
  { key: "manage_prices", label: "Tarification (table des prix de surclassement)" },
  { key: "manage_plans", label: "Plans de cabinage : importer un départ, renseigner Commandant et Commissaire" },
  { key: "manage_users", label: "Utilisateurs et droits (administration)" },
];
const PERM_KEYS = PERMISSIONS.map((p) => p.key);

const httpError = (status, message) => Object.assign(new Error(message), { status });
const hash = (password, salt) => crypto.scryptSync(password, salt, 32);

let users = JSON.parse(fs.readFileSync(FILE, "utf-8"));
const save = () => fs.writeFileSync(FILE, JSON.stringify(users, null, 2));
let migrated = false;
for (const u of users) {
  if (u.active === undefined) u.active = true;
  if (!u.permissions) u.permissions = [...functions[u.role].permissions];
  // Version 2 : nouvelle opération « changement gratuit » donnée aux fonctions qui l'ont par défaut
  if ((u.permVersion || 1) < 2) {
    if (["COMMISSAIRE", "CHEF_RECEPTION", "ADMINISTRATEUR"].includes(u.role) && !u.permissions.includes("free_change")) u.permissions.push("free_change");
    u.permVersion = 2;
    migrated = true;
  }
  // Version 3 : nouvelle opération « plans de cabinage » pour les administrateurs
  if (u.permVersion < 3) {
    if (u.role === "ADMINISTRATEUR" && !u.permissions.includes("manage_plans")) u.permissions.push("manage_plans");
    u.permVersion = 3;
    migrated = true;
  }
}
if (migrated) save();

const sessions = new Map(); // jeton -> { username, expires }
const failures = new Map(); // identifiant -> { count, until }
const SESSION_MS = 8 * 3600 * 1000;

function publicUser(u) {
  return {
    username: u.username, initials: u.initials, lastName: u.lastName, firstName: u.firstName,
    name: `${u.firstName} ${u.lastName}`.trim(),
    role: u.role, roleLabel: functions[u.role].label,
    permissions: u.permissions, active: u.active,
  };
}

const norm = (s) => String(s || "").trim().toLowerCase();
const findByLogin = (id) => users.find((x) => x.username === norm(id) || norm(x.initials) === norm(id));

function login(identifier, password) {
  const key = norm(identifier);
  const f = failures.get(key);
  if (f && f.until > Date.now()) throw httpError(429, "Trop de tentatives : réessayez dans une minute");
  const u = findByLogin(identifier);
  const h = hash(String(password || ""), u ? u.salt : "00");
  const ok = u && crypto.timingSafeEqual(h, Buffer.from(u.hash, "hex"));
  if (!ok) {
    const n = ((f && f.count) || 0) + 1;
    failures.set(key, { count: n, until: n >= 5 ? Date.now() + 60000 : 0 });
    throw httpError(401, "Identifiant ou mot de passe incorrect");
  }
  if (!u.active) throw httpError(403, "Ce compte est désactivé : contactez l'administrateur");
  failures.delete(key);
  const token = crypto.randomBytes(24).toString("hex");
  sessions.set(token, { username: u.username, expires: Date.now() + SESSION_MS });
  return { token, user: publicUser(u) };
}

function cookie(req, name) {
  const m = (req.headers.cookie || "").split(";").map((c) => c.trim()).find((c) => c.startsWith(name + "="));
  return m ? m.slice(name.length + 1) : null;
}

/** Place req.user si la session est valide ET le compte actif (les droits sont relus à chaque requête). */
function attach(req, res, next) {
  const token = cookie(req, "sid");
  const s = token && sessions.get(token);
  if (s && s.expires > Date.now()) {
    const u = users.find((x) => x.username === s.username);
    if (u && u.active) req.user = publicUser(u);
  }
  req.token = token;
  next();
}

const requireAuth = (req, res, next) => (req.user ? next() : res.status(401).json({ error: "Connexion requise" }));

/** Autorise si l'utilisateur possède AU MOINS UN des droits listés. */
const requirePermission = (...perms) => (req, res, next) =>
  perms.some((p) => req.user.permissions.includes(p))
    ? next()
    : res.status(403).json({ error: `Votre compte n'a pas cette opération (${req.user.roleLabel}) : demandez-la à l'administrateur` });

const logout = (token) => sessions.delete(token);

// ---- Administration des utilisateurs ---------------------------------------------------------
const listUsers = () => users.map(publicUser);
const catalog = () => ({
  permissions: PERMISSIONS,
  functions: Object.entries(functions).map(([code, f]) => ({ code, label: f.label, permissions: f.permissions })),
});

function cleanPermissions(list) {
  if (!Array.isArray(list)) throw httpError(400, "Liste d'opérations invalide");
  const bad = list.filter((p) => !PERM_KEYS.includes(p));
  if (bad.length) throw httpError(400, `Opération inconnue : ${bad.join(", ")}`);
  return PERM_KEYS.filter((k) => list.includes(k)); // ordre stable, sans doublon
}
const cleanName = (v, label) => {
  const s = String(v || "").trim();
  if (!s || s.length > 40) throw httpError(400, `${label} obligatoire (40 caractères maximum)`);
  return s;
};
const checkPassword = (p) => {
  if (typeof p !== "string" || p.length < 8) throw httpError(400, "Le mot de passe doit contenir au moins 8 caractères");
};

function createUser({ lastName, firstName, role, initials, password, permissions }) {
  lastName = cleanName(lastName, "Nom").toUpperCase();
  firstName = cleanName(firstName, "Prénom");
  if (!functions[role]) throw httpError(400, "Fonction inconnue");
  initials = String(initials || "").trim().toUpperCase();
  if (!/^[A-Z]{2,5}$/.test(initials)) throw httpError(400, "Les initiales doivent comporter 2 à 5 lettres");
  if (findByLogin(initials) || findByLogin(initials.toLowerCase())) throw httpError(409, "Ces initiales sont déjà utilisées");
  checkPassword(password);
  const salt = crypto.randomBytes(16).toString("hex");
  const u = {
    username: initials.toLowerCase(), initials, lastName, firstName, role,
    salt, hash: hash(password, salt).toString("hex"), active: true,
    permissions: cleanPermissions(permissions || functions[role].permissions), permVersion: 3,
  };
  users.push(u);
  save();
  return publicUser(u);
}

function updateUser(username, patch, actingUsername) {
  const u = users.find((x) => x.username === username);
  if (!u) throw httpError(404, "Utilisateur introuvable");
  const next = { ...u };
  if (patch.lastName !== undefined) next.lastName = cleanName(patch.lastName, "Nom").toUpperCase();
  if (patch.firstName !== undefined) next.firstName = cleanName(patch.firstName, "Prénom");
  if (patch.role !== undefined) { if (!functions[patch.role]) throw httpError(400, "Fonction inconnue"); next.role = patch.role; }
  if (patch.permissions !== undefined) next.permissions = cleanPermissions(patch.permissions);
  if (patch.active !== undefined) next.active = !!patch.active;

  if (username === actingUsername) {
    if (!next.active) throw httpError(409, "Vous ne pouvez pas désactiver votre propre compte");
    if (!next.permissions.includes("manage_users")) throw httpError(409, "Vous ne pouvez pas retirer votre propre droit d'administration des utilisateurs");
  }
  const admins = users.map((x) => (x === u ? next : x)).filter((x) => x.active && x.permissions.includes("manage_users"));
  if (!admins.length) throw httpError(409, "Il doit rester au moins un administrateur actif");

  Object.assign(u, next);
  save();
  return publicUser(u);
}

function setPassword(username, password) {
  const u = users.find((x) => x.username === username);
  if (!u) throw httpError(404, "Utilisateur introuvable");
  checkPassword(password);
  u.salt = crypto.randomBytes(16).toString("hex");
  u.hash = hash(password, u.salt).toString("hex");
  save();
  return { ok: true };
}

module.exports = { login, logout, attach, requireAuth, requirePermission, listUsers, catalog, createUser, updateUser, setPassword, PERM_KEYS };
