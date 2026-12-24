const fs = require("fs");
const os = require("os");
const path = require("path");
process.env.COUNTERS_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ship-cnt-")), "counters.json"); // les tests n'écrivent pas dans vos données
const test = require("node:test");
const assert = require("node:assert");
const r = require("../src/reservationClient");

const cab = async (id) => (await r.listCabins()).find((c) => c.id === id);
const AFTER_ARRIVAL = Date.parse("2027-01-01T00:00:00Z"); // horloge fixe : pas de bascule automatique

/** Sexe d'un passager (il vient normalement de la réservation). */
async function gender(id, g) {
  const b = await r.getBooking(id);
  return r.setGenders(id, Object.fromEntries(b.passengers.map((p) => [p.n, g])));
}
/** Passagers en fauteuil, seuls dans leur dossier. */
async function seatBookings(count) {
  const list = (await r.listBookings()).filter((x) => x.paxTotal === 1 && x.categories[0] === "PS" && x.status !== "EMBARKED");
  return list.slice(0, count).map((x) => x.id);
}
const embark = (id) => r.setStatus(id, "EMBARKED");

test.beforeEach(() => { r._setClock(() => AFTER_ARRIVAL); r._reset(); });
test.after(() => r._setClock(null));

test("un dossier est décortiqué : chaque passager est une ligne, avec le même numéro de réservation", async () => {
  const list = await r.listBookings();
  assert.strictEqual(list.length, 287); // 287 passagers
  assert.strictEqual(new Set(list.map((b) => b.bookingNumber)).size, 280); // dans 280 dossiers
  const family = list.filter((b) => b.bookingNumber === "303475");
  assert.deepStrictEqual(family.map((b) => [b.id, b.paxNo, b.paxTotal]), [["303475-1", 1, 3], ["303475-2", 2, 3], ["303475-3", 3, 3]]);

  await embark("303475-2"); // on embarque un seul des trois
  assert.strictEqual((await r.getBooking("303475-1")).status, "CHECKED_IN");
  assert.strictEqual((await r.getBooking("303475-2")).status, "EMBARKED");
  assert.strictEqual((await r.getBooking("303475-3")).status, "CHECKED_IN");
});

test("surclassement passager par passager : le dossier garde son numéro, les lits d'origine sont libérés un à un", async () => {
  for (const id of ["291957-1", "291957-2"]) { await gender(id, "F"); await embark(id); } // fauteuils CC02 et CC03
  const a = await r.assignCabin("291957-1", "7101");
  assert.strictEqual(a.operation.net, 50);
  assert.strictEqual(a.operation.bookingNumber, "291957");
  assert.strictEqual((await cab("CC02")).state, "EMPTY");
  assert.strictEqual((await cab("CC03")).state, "OCCUPIED"); // l'autre passager n'a pas bougé
  let c = await cab("7101");
  assert.deepStrictEqual(c.bedStates, ["occupied", "free"]);
  assert.strictEqual(c.occupancy, "SHARED");

  const b = await r.assignCabin("291957-2", "7101"); // le 2e passager du même dossier prend l'autre lit
  assert.strictEqual(b.operation.net, 50);
  assert.strictEqual((await cab("CC03")).state, "EMPTY");
  c = await cab("7101");
  assert.deepStrictEqual(c.beds.map((x) => [x.id, x.occupants.map((o) => o.n)]), [["7101A", [1]], ["7101B", [2]]]); // « Pax 1 » et « Pax 2 »
  assert.strictEqual(c.occupancy, "EXCLUSIVE"); // un seul dossier tient tous les lits
});

test("les fauteuils ne sont pas concernés par les états de cabine", async () => {
  assert.strictEqual((await cab("CC02")).housekeeping, null);
  assert.strictEqual((await cab("CC02")).occupancy, null);
  await assert.rejects(() => r.setHousekeeping("CC02", "LS"), /fauteuils/);
});

test("toutes les catégories sont proposées ; « 0 disponible » quand il n'y a plus de lit", async () => {
  const [n] = await seatBookings(1);
  await gender(n, "F"); await embark(n);
  const { options, freeOptions } = await r.getUpgradeOptions(n);
  assert.deepStrictEqual(options.map((o) => o.category), ["A2E", "A4E", "A6E", "B2I", "B4I"]);
  assert.deepStrictEqual(freeOptions.map((o) => o.category), ["A2E", "A4E", "A6E", "B2I", "B4I", "PS"]);
  const a2e = options.find((o) => o.category === "A2E");
  assert.strictEqual(a2e.availableBeds, 0);
  assert.ok(a2e.hint);
  assert.ok(options.find((o) => o.category === "B2I").availableBeds >= 2);
  assert.strictEqual(options.find((o) => o.category === "A6E").price.total, 200);
});

test("tarifs par défaut : 50 € par lit vers n'importe quelle cabine, 200 € la suite entière", async () => {
  await embark("300991"); // A4E
  const { options } = await r.getUpgradeOptions("300991");
  const by = (c) => options.find((o) => o.category === c);
  assert.strictEqual(by("B2I").price.total, 50);
  assert.strictEqual(by("B4I").price.total, 50);
  assert.strictEqual(by("A2E").price.total, 50);
  assert.strictEqual(by("A6E").price.total, 200);
  assert.strictEqual(by("A4E"), undefined); // même catégorie : changement gratuit uniquement
});

test("même catégorie seulement en changement gratuit", async () => {
  await gender("303475-2", "F"); await embark("303475-2"); // B4I
  const { options, freeOptions } = await r.getUpgradeOptions("303475-2");
  assert.strictEqual(options.find((o) => o.category === "B4I"), undefined);
  assert.ok(freeOptions.find((o) => o.category === "B4I").freeCabins.length > 0);
  await assert.rejects(() => r.assignCabin("303475-2", "7149"), /Même catégorie/);
});

test("modification : annulation de T-1 puis paiement de T, suite à 200 € fixe, net = a + b + c", async () => {
  await gender("291957-1", "F"); await embark("291957-1");
  await r.assignCabin("291957-1", "7101");
  await assert.rejects(() => r.assignCabin("291957-1", "P1"), /déjà surclassé/);

  const { operation } = await r.assignCabin("291957-1", "P1", { modify: true });
  assert.deepStrictEqual(operation.lines.map((l) => [l.type, l.amount]), [["CANCELLATION", -50], ["PAYMENT", 200]]);
  assert.strictEqual(operation.previousTotal, 50); // a
  assert.strictEqual(operation.net, 200); // a + b + c = 50 − 50 + 200
  assert.strictEqual((await cab("7101")).state, "EMPTY");
  assert.strictEqual((await cab("P1")).occupancy, "EXCLUSIVE");
  const s = await r.getStatement();
  assert.deepStrictEqual(s.lines.map((l) => l.amount), [50, -50, 200]);
  assert.strictEqual(s.total, 200);
});

test("lits un par un : cabine partagée par sexe, puis exclusive ; le lit acheté reste RÉSERVÉ", async () => {
  const [n] = await seatBookings(1);
  await gender(n, "F"); await embark(n);
  const opt = (await r.getUpgradeOptions(n)).options.find((o) => o.category === "B2I");
  const c7101 = opt.freeCabins.find((c) => c.id === "7101");
  assert.deepStrictEqual(c7101.extraBedIds, ["7101B"]);
  assert.deepStrictEqual(c7101.totals, [50, 100]);

  await r.assignCabin(n, "7101"); // 1 lit : 50 €
  let c = await cab("7101");
  assert.deepStrictEqual(c.bedStates, ["occupied", "free"]);
  assert.strictEqual(c.occupancy, "SHARED");
  assert.strictEqual(c.gender, "F");
  let upg = (await r.getBooking(n)).upgrade;
  assert.strictEqual(upg.amount, 50);
  assert.strictEqual(upg.nextBedPrice, 50);
  assert.strictEqual(upg.exclusive, false);

  const added = await r.addBed(n); // 2e lit : +50 € = cabine entière 100 €
  assert.strictEqual(added.operation.net, 50);
  assert.strictEqual(added.operation.kind, "EXTRA_BED");
  c = await cab("7101");
  assert.deepStrictEqual(c.bedStates, ["occupied", "reserved"]); // le 2e lit n'est pas occupé : il reste RÉSERVÉ
  assert.strictEqual(c.occupancy, "EXCLUSIVE");
  assert.strictEqual((await r.getBooking(n)).upgrade.exclusive, true);
  await assert.rejects(() => r.addBed(n), /Aucun lit libre/);

  const mod = await r.assignCabin(n, "P1", { modify: true });
  assert.deepStrictEqual(mod.operation.lines.map((l) => l.amount), [-50, -50, 200]);
  assert.strictEqual((await cab("7101")).state, "EMPTY");
});

test("cabine partagée : seuls les passagers du même sexe peuvent prendre les lits restants", async () => {
  const [w1, m1, w2, unk] = await seatBookings(4);
  await gender(w1, "F"); await gender(m1, "M"); await gender(w2, "F");
  for (const n of [w1, m1, w2, unk]) await embark(n);

  await r.assignCabin(w1, "7101");
  const man = (await r.getUpgradeOptions(m1)).options.find((o) => o.category === "B2I");
  assert.ok(!man.freeCabins.some((c) => c.id === "7101"));
  await assert.rejects(() => r.assignCabin(m1, "7101"), /réservée aux femmes/);

  const woman = (await r.getUpgradeOptions(w2)).options.find((o) => o.category === "B2I");
  const offer = woman.freeCabins.find((c) => c.id === "7101");
  assert.deepStrictEqual(offer.layout, [{ n: (await r.getBooking(w2)).paxNo, bedId: "7101B" }]);
  assert.deepStrictEqual(offer.extraBedIds, []);

  await assert.rejects(() => r.assignCabin(unk, "7102"), /Sexe des passagers non renseigné/);
  const un = (await r.getUpgradeOptions(unk)).options.find((o) => o.category === "B2I");
  assert.strictEqual(un.availableBeds, 0);
  assert.match(un.hint, /Sexe/);

  await r.assignCabin(w2, "7101");
  const c = await cab("7101");
  assert.strictEqual(c.freeBeds, 0);
  assert.strictEqual(c.occupancy, "SHARED"); // deux dossiers différents : partagée, pas exclusive
});

test("cabines réservées au départ : lits libres vendables seulement quand le sexe des occupants est connu", async () => {
  const [w] = await seatBookings(1);
  await gender(w, "F"); await embark(w);
  const lone = (await r.listCabins()).find((c) => c.category === "A2E" && c.used === 1);
  assert.ok(!(await r.getUpgradeOptions(w)).options.find((o) => o.category === "A2E").freeCabins.some((c) => c.id === lone.id)); // sexe inconnu

  for (const o of lone.beds.flatMap((b) => b.occupants)) await gender(o.id, "F");
  const offer = (await r.getUpgradeOptions(w)).options.find((o) => o.category === "A2E").freeCabins.find((c) => c.id === lone.id);
  assert.ok(offer, "cabine partagée femmes avec un lit libre");
  await r.assignCabin(w, lone.id);
  assert.strictEqual((await cab(lone.id)).freeBeds, 0);
});

test("acheter les deux lits dès le surclassement ; pas de lit en plus pour une suite", async () => {
  const [n] = await seatBookings(1);
  await gender(n, "F"); await embark(n);
  const op = await r.assignCabin(n, "7101", { extraBeds: 1 });
  assert.strictEqual(op.operation.net, 100);
  assert.strictEqual((await cab("7101")).occupancy, "EXCLUSIVE");
  r._reset(); await embark(n);
  await assert.rejects(() => r.assignCabin(n, "P1", { extraBeds: 1 }), /impossibles/);
});

test("changement gratuit : motif obligatoire, VIP avec n° de bon, cabine hors service passe en OS", async () => {
  const lone = (await r.listCabins()).find((c) => c.category === "B4I" && c.used === 1 && c.housekeeping === "LP");
  const n = lone.beds.flatMap((b) => b.occupants)[0].id;
  await gender(n, "F"); await embark(n);

  await assert.rejects(() => r.assignCabin(n, "7149"), /Même catégorie/);
  await assert.rejects(() => r.assignCabin(n, "7149", { free: true }), /motif/);
  await assert.rejects(() => r.assignCabin(n, "7149", { free: true, motive: "VIP" }), /protocole/);
  await assert.rejects(() => r.assignCabin(n, "7149", { free: true, motive: "N'IMPORTE QUOI" }), /motif/);

  const { operation } = await r.assignCabin(n, "7149", { free: true, motive: "CABINE_HORS_SERVICE", note: "fuite d'eau" });
  assert.strictEqual(operation.kind, "FREE_CHANGE");
  assert.strictEqual(operation.net, 0);
  assert.strictEqual(operation.motive.code, "CABINE_HORS_SERVICE");
  assert.strictEqual((await cab(lone.id)).housekeeping, "OS");
  const s = await r.getStatement();
  assert.strictEqual(s.summary.freeChanges, 1);
  assert.strictEqual(s.summary.freeByMotive.CABINE_HORS_SERVICE, 1);
});

test("changement gratuit vers n'importe quelle catégorie (suite offerte par geste commercial, VIP avec bon)", async () => {
  const [a, b] = await seatBookings(2);
  await embark(a); await embark(b);
  const g = await r.assignCabin(a, "P1", { free: true, motive: "GESTE_COMMERCIAL" });
  assert.strictEqual(g.operation.net, 0);
  assert.strictEqual((await cab("P1")).occupancy, "EXCLUSIVE");
  const v = await r.assignCabin(b, "P4", { free: true, motive: "VIP", protocol: "BP-2026-045" });
  assert.strictEqual(v.operation.motive.protocol, "BP-2026-045");
  assert.strictEqual(v.operation.numbers.R.startsWith("R-0000002/"), true);
});

test("changement après paiement : net = a + b + c (50 − 50 + 0 = 0 €, le passager ne paie rien)", async () => {
  const [n] = await seatBookings(1);
  await gender(n, "F"); await embark(n);
  await r.assignCabin(n, "7101"); // a) 50 € payés
  const { operation } = await r.assignCabin(n, "7149", { modify: true, free: true, motive: "CABINE_HORS_SERVICE" });
  assert.deepStrictEqual(operation.lines.map((l) => l.amount), [-50, 0]);
  assert.strictEqual(operation.previousTotal, 50);
  assert.strictEqual(operation.net, 0);
  assert.strictEqual((await r.getStatement()).total, 0);
});

test("passager sans installation : ajouté à la main, même n° de réservation, il achète une cabine à bord", async () => {
  await assert.rejects(() => r.addPassenger({ lastName: "", firstName: "Jean", bookingNumber: "WALK-001" }), /Nom/);
  await assert.rejects(() => r.addPassenger({ lastName: "Dupont", firstName: "Jean", bookingNumber: "x" }), /réservation/);
  const a = await r.addPassenger({ lastName: "Dupont", firstName: "Jean", bookingNumber: "WALK-001", gender: "M" });
  const b = await r.addPassenger({ lastName: "Dupont", firstName: "Marie", bookingNumber: "WALK-001", gender: "F" });
  assert.deepStrictEqual([a.id, b.id], ["WALK-001-1", "WALK-001-2"]);
  assert.strictEqual(a.walkIn, true);
  assert.deepStrictEqual(a.cabinIds, []); // « Sans installation »
  assert.strictEqual((await r.getBooking(a.id)).paxTotal, 2); // les deux passagers sont dans le même dossier
  await assert.rejects(() => r.addPassenger({ lastName: "dupont", firstName: "jean", bookingNumber: "WALK-001" }), /existe déjà/);

  await embark(a.id);
  const { options } = await r.getUpgradeOptions(a.id);
  assert.deepStrictEqual(options.map((o) => o.category), ["A2E", "A4E", "A6E", "B2I", "B4I", "PS"]); // toutes les classes, fauteuil compris
  assert.strictEqual(options.find((o) => o.category === "PS").mode, "NO_TARIFF"); // fauteuil à bord : à tarifer par l'administrateur
  assert.strictEqual(options.find((o) => o.category === "B2I").price.total, 50); // mêmes prix qu'avant
  assert.strictEqual(options.find((o) => o.category === "A6E").price.total, 200);

  const { operation } = await r.assignCabin(a.id, "7101");
  assert.strictEqual(operation.net, 50);
  assert.deepStrictEqual(operation.lines[0].from.cabinIds, []);
  assert.deepStrictEqual(operation.lines[0].from.categories, ["NONE"]);
  const c = await cab("7101");
  assert.strictEqual(c.gender, "M");
  assert.deepStrictEqual(c.bedStates, ["occupied", "free"]);

  await embark(b.id); // la passagère du même dossier, un homme et une femme ne partagent pas une cabine
  await assert.rejects(() => r.assignCabin(b.id, "7101"), /réservée aux hommes/);
  assert.strictEqual((await r.assignCabin(b.id, "P1")).operation.net, 200);
});

test("reçus numérotés R / P / B sur 7 chiffres avec l'année", async () => {
  await gender("291957-1", "F"); await embark("291957-1");
  const { operation } = await r.assignCabin("291957-1", "7101");
  const y = new Date(operation.at).getFullYear();
  assert.deepStrictEqual(operation.numbers, { R: `R-0000001/${y}`, P: `P-0000001/${y}`, B: `B-0000001/${y}` });
  const s = await r.getStatement();
  assert.strictEqual(s.lines[0].numbers.R, `R-0000001/${y}`);
  assert.strictEqual(s.lines[0].paxNo, 1);
  assert.strictEqual(s.lines[0].paxTotal, 2);
  assert.strictEqual(s.summary.upgrades, 1);
});

test("état journalier : numéro de référence CRA-00000001-2026, stable à chaque édition", async () => {
  const a = await r.getStatement();
  assert.match(a.reference, /^CRA-\d{8}-2026$/);
  assert.strictEqual(a.reference, "CRA-00000001-2026");
  assert.strictEqual((await r.getStatement()).reference, a.reference);
  assert.strictEqual(typeof a.captain, "string");
  assert.strictEqual(typeof a.purser, "string");
});

test("seul LP est affectable : LS et OS sont refusés", async () => {
  await r.setHousekeeping("7101", "LS");
  await r.setHousekeeping("7102", "OS");
  await gender("291957-1", "F"); await embark("291957-1");
  const b2i = (await r.getUpgradeOptions("291957-1")).options.find((o) => o.category === "B2I");
  assert.ok(!b2i.freeCabins.some((c) => ["7101", "7102"].includes(c.id)));
  await assert.rejects(() => r.assignCabin("291957-1", "7101"), /LS/);
  await assert.rejects(() => r.assignCabin("291957-1", "7102"), /OS|Hors service/);
  await r.setHousekeeping("7101", "LP");
  await r.assignCabin("291957-1", "7101");
  assert.strictEqual((await cab("7101")).housekeeping, "OP");
});

test("une cabine quittée passe en LS ; OP est automatique ; OS seulement sans passager", async () => {
  await gender("291957-1", "F"); await embark("291957-1");
  await r.assignCabin("291957-1", "7101");
  await r.assignCabin("291957-1", "P1", { modify: true });
  assert.strictEqual((await cab("7101")).housekeeping, "LS");
  assert.strictEqual((await cab("P1")).housekeeping, "OP");
  await assert.rejects(() => r.setHousekeeping("7102", "OP"), /automatique/);
  await assert.rejects(() => r.setHousekeeping("7102", "XX"), /inconnu/);
  await assert.rejects(() => r.setHousekeeping("7000", "OS"), /passagers affectés/);
  await assert.rejects(() => r.setHousekeeping("P1", "LP"), /occupée/);
});

test("arrivée du navire : les cabines occupées passent en LS, le responsable remet LP puis OS", async () => {
  await gender("291957-1", "F"); await embark("291957-1");
  await r.assignCabin("291957-1", "7101");
  await embark("300991");
  const cabins = (await r.listCabins()).filter((c) => c.state === "OCCUPIED" && c.housekeeping !== null).map((c) => c.id);
  assert.ok(cabins.includes("7101"));

  const res = await r.processArrival();
  assert.deepStrictEqual(res.released.sort(), cabins.sort());
  for (const id of cabins) assert.strictEqual((await cab(id)).housekeeping, "LS");
  await assert.rejects(() => r.setStatus("300991", "CHECKED_IN"), /terminée/);
  await assert.rejects(() => r.assignCabin("291957-1", "P1", { modify: true }), /terminée/);

  const { count } = await r.cleanAll();
  assert.strictEqual(count, cabins.length);
  assert.strictEqual((await cab("7101")).housekeeping, "LP");
  await r.setHousekeeping("7101", "OS");
  assert.strictEqual((await cab("7101")).housekeeping, "OS");
});

test("bascule automatique à l'heure d'arrivée", async () => {
  r._setClock(() => Date.parse("2026-12-14T20:00:00"));
  r._reset();
  await embark("300991");
  const id = (await r.getBooking("300991")).cabinIds[0];
  assert.strictEqual((await cab(id)).housekeeping, "OP");
  r._setClock(() => Date.parse("2026-12-15T08:00:01"));
  assert.strictEqual((await cab(id)).housekeeping, "LS");
  assert.strictEqual((await r.getVoyage()).auto, true);
});
