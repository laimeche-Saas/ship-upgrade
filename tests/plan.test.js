// Lecture d'un plan de cabinage PDF : le résultat doit être identique aux données d'exemple (data/cabin-list.json).
const fs = require("fs");
const os = require("os");
const path = require("path");
process.env.COUNTERS_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ship-plan-")), "counters.json");
const test = require("node:test");
const assert = require("node:assert");
const { parsePlan } = require("../src/planImport");
const ref = require("../data/cabin-list.json");

const pdf = fs.readFileSync(path.join(__dirname, "fixtures", "PLAN_CAB.pdf"));

test("le PDF donne le même départ, les mêmes cabines et les mêmes dossiers que les données d'exemple", async () => {
  const ds = await parsePlan(pdf);
  assert.strictEqual(ds.departure.id, "CRA-20261214-1800");
  assert.strictEqual(ds.departure.route, "Alicante - Oran");
  assert.strictEqual(ds.departure.vessel, "Cracovia");
  assert.strictEqual(ds.departure.arrival, "2026-12-15T08:00");
  assert.deepStrictEqual(ds.cabins, ref.cabins);
  const strip = (b) => ({ bookingNumber: b.bookingNumber, name: b.name, status: b.status, passengers: b.passengers.map((p) => ({ n: p.n, bedId: p.bedId })) });
  assert.deepStrictEqual(ds.bookings, ref.bookings.map(strip));
  assert.deepStrictEqual(ds.importInfo.warnings, []);
  assert.strictEqual(ds.importInfo.lines, 287);
  assert.deepStrictEqual(Object.fromEntries(Object.entries(ds.importInfo.byCategory).map(([k, v]) => [k, v.parsed])), { A2E: 24, A4E: 94, A6E: 4, B2I: 33, B4I: 82, PS: 50 });
});

test("un fichier qui n'est pas un plan de cabinage est refusé avec un message clair", async () => {
  await assert.rejects(() => parsePlan(Buffer.from("pas un pdf")), /PDF/);
});
