const express = require("express");
const path = require("path");
const QRCode = require("qrcode");
const departures = require("./departures");
const auth = require("./auth");
const pricing = require("./pricing");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, "..", "public")));

// Petit utilitaire pour remonter les erreurs proprement
const wrap = (fn) => (req, res) =>
  fn(req, res).catch((err) => res.status(err.status || 500).json({ error: err.message }));

// ---- Connexion ---------------------------------------------------------------------------
app.use("/api", auth.attach);

app.post("/api/login", wrap(async (req, res) => {
  const { token, user } = auth.login(req.body.username, req.body.password);
  res.setHeader("Set-Cookie", `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=28800`);
  res.json(user);
}));

app.post("/api/logout", (req, res) => {
  if (req.token) auth.logout(req.token);
  res.setHeader("Set-Cookie", "sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0");
  res.json({ ok: true });
});

// Tout le reste exige une connexion
app.use("/api", auth.requireAuth);
const can = auth.requirePermission;

app.get("/api/me", (req, res) => res.json(req.user));

// Le départ concerné : ?dep=<id> (ou en-tête X-Departure) ; sans précision, le départ d'exemple
app.use("/api", (req, res, next) => {
  if (req.path.startsWith("/departures") || req.path.startsWith("/users") || req.path.startsWith("/prices")) return next();
  const id = req.query.dep || req.headers["x-departure"];
  const v = id ? departures.get(String(id)) : departures.getDefault();
  if (!v) return res.status(404).json({ error: "Départ introuvable" });
  req.v = v;
  next();
});

// Le plan, les dossiers et les cabines exigent l'opération « consulter »
app.use(["/api/departures", "/api/departure", "/api/voyage", "/api/departure-qr.svg", "/api/bookings", "/api/cabins", "/api/housekeeping"], can("view"));

// ---- Départs -----------------------------------------------------------------------------
app.get("/api/departures", wrap(async (req, res) => res.json(departures.list())));
app.get("/api/departure", wrap(async (req, res) => res.json(await req.v.getDeparture())));
app.get("/api/categories", can("view", "manage_prices"), wrap(async (req, res) => res.json(await req.v.getCategories())));
app.get("/api/voyage", wrap(async (req, res) => res.json(await req.v.getVoyage())));

// QR code du départ (image SVG)
app.get("/api/departure-qr.svg", wrap(async (req, res) => {
  const svg = await QRCode.toString(req.v.qrText(), { type: "svg", margin: 1 });
  res.type("image/svg+xml").send(svg);
}));

// Plans de cabinage : import d'un PDF (corps = le fichier), noms du Commandant et du Commissaire, suppression
app.post("/api/departures/import", can("manage_plans"), express.raw({ type: "application/pdf", limit: "25mb" }), wrap(async (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: "Aucun fichier PDF reçu" });
  const { captain, purser, shipCode } = req.query;
  res.status(201).json(await departures.importPlan(req.body, { captain, purser, shipCode }));
}));
app.patch("/api/departures/:id", can("manage_plans"), wrap(async (req, res) => res.json(departures.setNames(req.params.id, req.body))));
app.delete("/api/departures/:id", can("manage_plans"), wrap(async (req, res) => res.json(departures.remove(req.params.id))));

// ---- Tarification (administrateur) ------------------------------------------------------------
app.get("/api/prices", can("view", "manage_prices"), wrap(async (req, res) => res.json(pricing.get())));
app.put("/api/prices", can("manage_prices"), wrap(async (req, res) => res.json(pricing.setRoutes(req.body.routes, req.user))));

// ---- Bookings ---------------------------------------------------------------------------
app.get("/api/bookings", wrap(async (req, res) => {
  let list = await req.v.listBookings();
  if (req.query.status) list = list.filter((b) => b.status === req.query.status);
  res.json(list);
}));

app.get("/api/bookings/:id", wrap(async (req, res) => {
  const b = await req.v.getBooking(req.params.id);
  if (!b) return res.status(404).json({ error: "Booking introuvable" });
  res.json(b);
}));

// Passager sans installation, ajouté à la main : body { "lastName", "firstName", "bookingNumber", "gender" }
app.post("/api/bookings", can("embark", "upgrade", "free_change"), wrap(async (req, res) => {
  res.status(201).json(await req.v.addPassenger(req.body, req.user));
}));

// Options de surclassement : toutes les catégories, disponibilité réelle, prix, répartition par lit, lits en plus
app.get("/api/bookings/:id/upgrade-options", wrap(async (req, res) => {
  res.json(await req.v.getUpgradeOptions(req.params.id));
}));

// Check-in / embarquement : body { "status": "CHECKED_IN" | "EMBARKED" }
app.post("/api/bookings/:id/status", can("embark"), wrap(async (req, res) => {
  res.json(await req.v.setStatus(req.params.id, req.body.status));
}));

// Sexe des passagers (en attendant qu'il vienne du dossier de réservation) : body { "genders": { "1": "F", "2": "M" } }
app.post("/api/bookings/:id/gender", can("embark", "upgrade", "free_change"), wrap(async (req, res) => {
  res.json(await req.v.setGenders(req.params.id, req.body.genders));
}));

// Achat d'un lit supplémentaire dans la cabine déjà surclassée : body { "count": 1 }
app.post("/api/bookings/:id/add-bed", can("upgrade"), wrap(async (req, res) => {
  res.json(await req.v.addBed(req.params.id, { count: Number(req.body.count) || 1, actor: req.user }));
}));

// ---- Installations et surclassements -------------------------------------------------------
app.get("/api/cabins", wrap(async (req, res) => res.json(await req.v.listCabins())));

// Surclassement payant ou changement gratuit avec motif :
// body { "bookingNumber", "modify": false, "extraBeds": 0, "free": false, "motive": "VIP", "protocol": "BP-123", "note": "" }
const PERM_LABEL = { upgrade: "surclasser", modify_upgrade: "modifier un surclassement", free_change: "faire un changement gratuit" };
app.post("/api/cabins/:cabinId/assign", wrap(async (req, res) => {
  const { bookingNumber, modify, extraBeds, free, motive, protocol, note } = req.body;
  const needed = modify ? ["modify_upgrade"] : [free ? "free_change" : "upgrade"];
  if (modify && free) needed.push("free_change");
  const missing = needed.find((p) => !req.user.permissions.includes(p));
  if (missing) return res.status(403).json({ error: `Votre compte n'a pas l'opération « ${PERM_LABEL[missing]} » : demandez-la à l'administrateur` });
  res.json(await req.v.assignCabin(bookingNumber, req.params.cabinId, {
    modify: !!modify, actor: req.user, extraBeds: Number(extraBeds) || 0, free: !!free, motive, protocol, note,
  }));
}));

// État d'une cabine (LP / LS / OS) — cabines et suites seulement
app.post("/api/cabins/:cabinId/housekeeping", can("housekeeping"), wrap(async (req, res) => {
  res.json(await req.v.setHousekeeping(req.params.cabinId, req.body.state, req.user));
}));

// Nettoyage terminé : toutes les cabines LS passent en LP
app.post("/api/housekeeping/clean-all", can("housekeeping"), wrap(async (req, res) => {
  res.json(await req.v.cleanAll(req.user));
}));

// Arrivée du navire (normalement automatique à l'heure d'arrivée ; ici déclenchement manuel pour la démo)
app.post("/api/voyage/arrival", can("view"), can("arrival"), wrap(async (req, res) => {
  res.json(await req.v.processArrival(req.user));
}));

// ---- Reçus et état journalier -----------------------------------------------------------------
app.get("/api/operations/:opId", can("reports", "upgrade", "modify_upgrade", "free_change"), wrap(async (req, res) => res.json(await req.v.getOperation(req.params.opId))));
app.get("/api/statement", can("reports"), wrap(async (req, res) => res.json(await req.v.getStatement())));

// ---- Administration des utilisateurs -------------------------------------------------------------
app.get("/api/users", can("manage_users"), wrap(async (req, res) => res.json({ users: auth.listUsers(), ...auth.catalog() })));
app.post("/api/users", can("manage_users"), wrap(async (req, res) => res.status(201).json(auth.createUser(req.body))));
app.patch("/api/users/:username", can("manage_users"), wrap(async (req, res) => res.json(auth.updateUser(req.params.username, req.body, req.user.username))));
app.post("/api/users/:username/password", can("manage_users"), wrap(async (req, res) => res.json(auth.setPassword(req.params.username, req.body.password))));

if (require.main === module) {
  app.listen(PORT, async () => {
    console.log(`Ship Upgrade : http://localhost:${PORT}`);
    const v = await departures.getDefault().getVoyage();
    console.log(v.armed
      ? `Arrivée programmée le ${v.arrival} : les cabines occupées passeront automatiquement en LS.`
      : "Date d'arrivée déjà passée (données d'exemple) : utilisez le bouton « Simuler l'arrivée du navire » (compte avec l'opération Clôturer la traversée).");
    console.log(`${departures.list().length} départ(s) chargé(s).`);
  });
}
module.exports = app;
