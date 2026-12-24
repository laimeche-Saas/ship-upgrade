// Tests de l'API : connexion, droits par utilisateur, administration, tarification.
// Les fichiers users.json et prices.json sont copiés dans un dossier temporaire : vos données ne sont pas touchées.
const fs = require("fs");
const os = require("os");
const path = require("path");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ship-"));
fs.copyFileSync(path.join(__dirname, "..", "data", "users.json"), path.join(tmp, "users.json"));
fs.copyFileSync(path.join(__dirname, "..", "data", "prices.json"), path.join(tmp, "prices.json"));
process.env.USERS_FILE = path.join(tmp, "users.json");
process.env.COUNTERS_FILE = path.join(tmp, "counters.json");
process.env.DEPARTURES_DIR = path.join(tmp, "departures");
process.env.META_FILE = path.join(tmp, "meta.json");
process.env.PRICES_FILE = path.join(tmp, "prices.json");

const test = require("node:test");
const assert = require("node:assert");
const app = require("../src/server");

let server, base;
test.before(() => new Promise((res) => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; res(); }); }));
test.after(() => server.close());

async function call(method, url, { body, cookie } = {}) {
  const r = await fetch(base + url, { method, headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let json = null; try { json = await r.json(); } catch (e) { /* pas de JSON */ }
  return { status: r.status, json, cookie: (r.headers.get("set-cookie") || "").split(";")[0] };
}
const login = async (u, p) => (await call("POST", "/api/login", { body: { username: u, password: p } }));
const as = async (u, p) => (await login(u, p)).cookie;

test("connexion par identifiant ou par initiales, mauvais mot de passe refusé", async () => {
  assert.strictEqual((await login("reception", "reception2026")).status, 200);
  assert.strictEqual((await login("CRD", "reception2026")).status, 200); // initiales
  assert.strictEqual((await login("reception", "faux")).status, 401);
  assert.strictEqual((await call("GET", "/api/cabins")).status, 401);
});

test("l'administrateur a toutes les opérations ; les autres n'ont que les leurs", async () => {
  const admin = (await login("admin", "admin2026")).json;
  assert.deepStrictEqual([...admin.permissions].sort(), ["arrival", "embark", "free_change", "housekeeping", "manage_plans", "manage_prices", "manage_users", "modify_upgrade", "reports", "upgrade", "view"]);
  const cab = await as("cabinier", "cabinier2026");
  assert.strictEqual((await call("GET", "/api/users", { cookie: cab })).status, 403);
  assert.strictEqual((await call("POST", "/api/cabins/7101/housekeeping", { cookie: cab, body: { state: "LS" } })).status, 403);
  assert.strictEqual((await call("GET", "/api/statement", { cookie: cab })).status, 403);
});

test("création d'un utilisateur (nom, prénom, fonction, initiales) avec ses opérations", async () => {
  const admin = await as("admin", "admin2026");
  const bad = await call("POST", "/api/users", { cookie: admin, body: { lastName: "BENALI", firstName: "Karim", role: "COMMERCIAL", initials: "K1", password: "motdepasse1" } });
  assert.strictEqual(bad.status, 400); // initiales invalides
  const ok = await call("POST", "/api/users", { cookie: admin, body: { lastName: "Benali", firstName: "Karim", role: "COMMERCIAL", initials: "KB", password: "motdepasse1", permissions: ["view", "upgrade"] } });
  assert.strictEqual(ok.status, 201);
  assert.strictEqual(ok.json.lastName, "BENALI");
  assert.deepStrictEqual(ok.json.permissions, ["view", "upgrade"]);
  assert.strictEqual((await call("POST", "/api/users", { cookie: admin, body: { lastName: "X", firstName: "Y", role: "CABINIER", initials: "kb", password: "motdepasse1" } })).status, 409); // initiales déjà prises
  assert.strictEqual((await login("KB", "motdepasse1")).status, 200);
});

test("l'administrateur active ou désactive une opération pour un utilisateur, effet immédiat", async () => {
  const admin = await as("admin", "admin2026");
  const rec = await as("reception", "reception2026");
  const assign = () => call("POST", "/api/cabins/7101/assign", { cookie: rec, body: { bookingNumber: "inconnu" } });
  assert.notStrictEqual((await assign()).status, 403); // 404 : le droit est là

  await call("PATCH", "/api/users/reception", { cookie: admin, body: { permissions: ["view", "embark"] } });
  assert.strictEqual((await assign()).status, 403);

  await call("PATCH", "/api/users/reception", { cookie: admin, body: { permissions: ["view", "embark", "upgrade"] } });
  assert.notStrictEqual((await assign()).status, 403);

  await call("PATCH", "/api/users/reception", { cookie: admin, body: { permissions: ["embark"] } }); // plus « consulter »
  assert.strictEqual((await call("GET", "/api/cabins", { cookie: rec })).status, 403);
  await call("PATCH", "/api/users/reception", { cookie: admin, body: { permissions: ["view", "embark", "upgrade", "modify_upgrade", "free_change", "reports"] } });
});

test("un compte désactivé ne peut plus se connecter ni utiliser sa session", async () => {
  const admin = await as("admin", "admin2026");
  const cab = await as("cabinier", "cabinier2026");
  assert.strictEqual((await call("GET", "/api/cabins", { cookie: cab })).status, 200);
  await call("PATCH", "/api/users/cabinier", { cookie: admin, body: { active: false } });
  assert.strictEqual((await call("GET", "/api/cabins", { cookie: cab })).status, 401);
  assert.strictEqual((await login("cabinier", "cabinier2026")).status, 403);
  await call("PATCH", "/api/users/cabinier", { cookie: admin, body: { active: true } });
  assert.strictEqual((await login("cabinier", "cabinier2026")).status, 200);
});

test("l'administrateur ne peut pas se couper lui-même", async () => {
  const admin = await as("admin", "admin2026");
  assert.strictEqual((await call("PATCH", "/api/users/admin", { cookie: admin, body: { active: false } })).status, 409);
  assert.strictEqual((await call("PATCH", "/api/users/admin", { cookie: admin, body: { permissions: ["view"] } })).status, 409);
});

test("réinitialisation du mot de passe", async () => {
  const admin = await as("admin", "admin2026");
  assert.strictEqual((await call("POST", "/api/users/cabinier/password", { cookie: admin, body: { password: "court" } })).status, 400);
  assert.strictEqual((await call("POST", "/api/users/cabinier/password", { cookie: admin, body: { password: "nouveaumdp1" } })).status, 200);
  assert.strictEqual((await login("cabinier", "cabinier2026")).status, 401);
  assert.strictEqual((await login("cabinier", "nouveaumdp1")).status, 200);
});

test("tarification : seul l'administrateur modifie ; validation ; effet sur les options de surclassement", async () => {
  const admin = await as("admin", "admin2026");
  const rec = await as("reception", "reception2026");
  const routes = (await call("GET", "/api/prices", { cookie: admin })).json.routes;

  assert.strictEqual((await call("PUT", "/api/prices", { cookie: rec, body: { routes } })).status, 403);
  assert.strictEqual((await call("PUT", "/api/prices", { cookie: admin, body: { routes: [...routes, { from: "A2E", to: "A2E", bed: 1, cabin: 2 }] } })).status, 400); // même catégorie
  assert.strictEqual((await call("PUT", "/api/prices", { cookie: admin, body: { routes: [...routes, { from: "PS", to: "A4E", bed: 30, cabin: 20 }] } })).status, 400); // cabine < lit
  assert.strictEqual((await call("PUT", "/api/prices", { cookie: admin, body: { routes: [...routes, { from: "X", to: "A4E", bed: 30, cabin: 100 }] } })).status, 400); // catégorie inconnue

  // EF -> A4E : 30 € le lit, 100 € les 4 lits (ligne précise, prioritaire sur le tarif par défaut de 50 €)
  const set = [...routes, { from: "PS", to: "A4E", bed: 30, cabin: 100 }];
  assert.strictEqual((await call("PUT", "/api/prices", { cookie: admin, body: { routes: set } })).status, 200);

  const list = (await call("GET", "/api/bookings", { cookie: rec })).json;
  const b = list.find((x) => x.paxTotal === 1 && x.categories[0] === "PS");
  await call("POST", `/api/bookings/${b.id}/status`, { cookie: rec, body: { status: "EMBARKED" } });
  await call("POST", `/api/bookings/${b.id}/gender`, { cookie: rec, body: { genders: { 1: "M" } } });
  const o = (await call("GET", `/api/bookings/${b.id}/upgrade-options`, { cookie: rec })).json;
  const a4e = o.options.find((x) => x.category === "A4E");
  assert.strictEqual(a4e.price.total, 30);
  assert.ok(a4e.freeCabins.length > 0);
  assert.deepStrictEqual(a4e.freeCabins[0].totals, [30, 60, 90, 100]); // 1, 2, 3 lits au prix du lit, 4 lits = cabine entière
  assert.strictEqual(o.options.find((x) => x.category === "B2I").price.total, 50); // tarif par défaut
});

test("changement gratuit : opération « free_change » ; le sexe se saisit avec l'embarquement", async () => {
  const admin = await as("admin", "admin2026");
  const rec = await as("reception", "reception2026");
  const cab = await as("cabinier", "nouveaumdp1"); // mot de passe changé par le test précédent
  const com = await as("commercial", "commercial2026"); // peut surclasser, pas changer gratuitement
  const free = (cookie) => call("POST", "/api/cabins/P1/assign", { cookie, body: { bookingNumber: "inconnu", free: true, motive: "VIP", protocol: "BP-1" } });
  assert.strictEqual((await free(cab)).status, 403);
  assert.strictEqual((await free(com)).status, 403);
  assert.notStrictEqual((await free(rec)).status, 403); // 404 : le droit est là
  assert.strictEqual((await call("POST", "/api/bookings/291957-1/gender", { cookie: cab, body: { genders: { 1: "F" } } })).status, 403);

  await call("PATCH", "/api/users/commercial", { cookie: admin, body: { permissions: ["view", "upgrade", "free_change"] } });
  assert.notStrictEqual((await free(com)).status, 403);
  assert.strictEqual((await call("POST", "/api/bookings/291957-1/gender", { cookie: rec, body: { genders: { 1: "X" } } })).status, 400);
});

test("plans de cabinage : import d'un PDF pour un autre départ, noms Commandant / Commissaire, suppression", async () => {
  const admin = await as("admin", "admin2026");
  const rec = await as("reception", "reception2026");
  const pdf = fs.readFileSync(path.join(__dirname, "fixtures", "PLAN_CAB.pdf"));
  const imp = (cookie, q = "") => fetch(`${base}/api/departures/import${q}`, { method: "POST", headers: { "Content-Type": "application/pdf", Cookie: cookie }, body: pdf }).then(async (r) => ({ status: r.status, json: await r.json() }));

  assert.strictEqual((await imp(rec)).status, 403); // l'import est une opération réservée
  const ok = await imp(admin, "?shipCode=TST&captain=Karim%20Benali&purser=Lila%20Meziane");
  assert.strictEqual(ok.status, 201);
  assert.strictEqual(ok.json.departure.id, "TST-20261214-1800");
  assert.strictEqual(ok.json.import.lines, 287);
  assert.strictEqual(ok.json.import.inferredCabins, 23);
  assert.deepStrictEqual(ok.json.import.warnings, []);
  assert.strictEqual((await imp(admin, "?shipCode=TST")).status, 409); // déjà importé

  const list = (await call("GET", "/api/departures", { cookie: admin })).json;
  assert.strictEqual(list.length, 2);
  const imported = list.find((d) => d.id === "TST-20261214-1800");
  assert.strictEqual(imported.captain, "Karim Benali");

  // chaque départ a ses propres opérations
  await call("POST", "/api/bookings/291957-1/status?dep=TST-20261214-1800", { cookie: admin, body: { status: "CHECKED_IN" } }); // déjà checked-in : refusé, mais pas d'effet ailleurs
  const emb = await call("POST", "/api/bookings/291957-1/status?dep=TST-20261214-1800", { cookie: admin, body: { status: "EMBARKED" } });
  assert.strictEqual(emb.status, 200);
  const here = (await call("GET", "/api/bookings/291957-1?dep=TST-20261214-1800", { cookie: admin })).json;
  const there = (await call("GET", "/api/bookings/291957-1", { cookie: admin })).json;
  assert.strictEqual(here.status, "EMBARKED");
  assert.strictEqual(there.status, "CHECKED_IN");
  assert.strictEqual((await call("GET", "/api/cabins?dep=INCONNU", { cookie: admin })).status, 404);

  // référence de l'état : code navire, séquence automatique sur 8 chiffres, année
  const st = (await call("GET", "/api/statement?dep=TST-20261214-1800", { cookie: admin })).json;
  assert.match(st.reference, /^TST-\d{8}-2026$/);
  assert.strictEqual(st.captain, "Karim Benali");
  const st2 = (await call("GET", "/api/statement", { cookie: admin })).json;
  assert.notStrictEqual(st.reference, st2.reference); // un autre départ = une autre séquence
  assert.strictEqual((await call("GET", "/api/statement?dep=TST-20261214-1800", { cookie: admin })).json.reference, st.reference);

  const named = await call("PATCH", "/api/departures/TST-20261214-1800", { cookie: admin, body: { captain: "Samir Haddad", purser: "" } });
  assert.strictEqual(named.json.captain, "Samir Haddad");
  assert.strictEqual((await call("PATCH", "/api/departures/TST-20261214-1800", { cookie: rec, body: { captain: "X" } })).status, 403);

  assert.strictEqual((await call("DELETE", "/api/departures/CRA-20261214-1800", { cookie: admin })).status, 409); // le départ d'exemple reste
  assert.strictEqual((await call("DELETE", "/api/departures/TST-20261214-1800", { cookie: admin })).status, 200);
  assert.strictEqual((await call("GET", "/api/departures", { cookie: admin })).json.length, 1);
});

test("passager sans installation : saisi à la main par la réception, refusé au cabinier", async () => {
  const rec = await as("reception", "reception2026");
  const cab = await as("cabinier", "nouveaumdp1");
  const body = { lastName: "Dupont", firstName: "Jean", bookingNumber: "WALK-777", gender: "M" };
  assert.strictEqual((await call("POST", "/api/bookings", { cookie: cab, body })).status, 403);
  assert.strictEqual((await call("POST", "/api/bookings", { cookie: rec, body: { ...body, bookingNumber: "x" } })).status, 400);
  const ok = await call("POST", "/api/bookings", { cookie: rec, body });
  assert.strictEqual(ok.status, 201);
  assert.strictEqual(ok.json.id, "WALK-777-1");
  assert.deepStrictEqual(ok.json.cabinIds, []);
  const list = (await call("GET", "/api/bookings", { cookie: rec })).json;
  assert.ok(list.some((b) => b.id === "WALK-777-1" && b.walkIn));
  assert.strictEqual((await call("POST", "/api/bookings", { cookie: rec, body })).status, 409); // déjà dans la liste
});
