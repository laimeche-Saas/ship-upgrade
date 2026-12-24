// ---- État de la page ---------------------------------------------------------
let me = null;        // utilisateur connecté { name, roleLabel, permissions }
let started = false;
let pollTimer = null;
let bookings = [];
let cabins = [];
let categories = [];
let voyage = { ended: false };
let filter = "ALL";
let query = "";
let highlight = null;  // installation venant d'être attribuée
let zoom = 1;          // facteur de taille des cabines
let baseTile = 36;
let maxCols = 31;

// Fenêtre de surclassement
let dlgNumber = null;  // dossier ouvert
let dlgData = null;    // réponse de /upgrade-options
let modifying = false;
let pickedCat = null;
let pickedCabin = null;
let extra = 0;         // lits supplémentaires achetés en plus des lits des passagers
let mode = "paid";     // "paid" : surclassement payant · "free" : changement gratuit (0 €) avec motif
let motive = null;     // motif du changement gratuit
let protocol = "";     // n° du bon de protocole (VIP)
let note = "";         // observation libre
const TAG = { UPGRADE: "surclassé", FREE_CHANGE: "changé (gratuit)", EXTRA_BED: "surclassé" };
let result = null;     // opération renvoyée par l'API

const STATUS_LABEL = { BOOKED: "Réservé", CHECKED_IN: "Checked-in", EMBARKED: "Embarqué" };
const HK_LABEL = { LP: "Libre propre", LS: "Libre sale", OP: "Occupée", OS: "Hors service" };

// Organisation du navire, de la poupe (gauche) à la proue (droite)
const ZONES = [
  { title: "Cabines extérieures", cats: ["A2E", "A4E"], kind: "pairs" },
  { title: "Cabines intérieures", cats: ["B2I", "B4I"], kind: "pairs" },
  { title: "Salon fauteuils Pullman", cats: ["PS"], kind: "seats" },
];
const BOW_CATS = ["A6E"]; // suites à la proue

const $ = (id) => document.getElementById(id);
const can = (p) => !!me && me.permissions.includes(p);
const catLabel = (code) => (categories.find((c) => c.code === code) || {}).label || code;
const kind = (code) => (code === "PS" ? "Fauteuil" : code === "A6E" ? "Suite" : "Cabine");
const hhmm = (x) => x.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
const shortName = (n) => (n.length > 11 ? n.slice(0, 10) + "…" : n);
const bedName = (bed) => (bed.label === "fauteuil" ? `Fauteuil ${bed.id}` : bed.label === "grand lit" ? `Grand lit ${bed.id}` : `Lit ${bed.id}`);
const plural = (n, w) => `${n} ${w}${n > 1 ? "s" : ""}`;
const initialsOf = (name) => String(name || "?").split(/[\s-]+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join("").toUpperCase() || "?";
const mk = (tag, cls) => { const e = document.createElement(tag); if (cls) e.className = cls; return e; };

function toast(message, isError = false) {
  const t = $("toast");
  t.textContent = message;
  t.className = "toast show" + (isError ? " error" : "");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.className = "toast"), 4500);
}

// ---- Connexion ---------------------------------------------------------------------
function showLogin(msg) {
  me = null;
  clearInterval(pollTimer);
  for (const id of ["dlg", "cdlg"]) if ($(id).open) $(id).close();
  if (!$("ldlg").open) $("ldlg").showModal();
  $("l-err").textContent = msg || "";
  $("l-user").focus();
}

async function doLogin() {
  try {
    me = await api("/api/login", { method: "POST", body: JSON.stringify({ username: $("l-user").value.trim(), password: $("l-pass").value }) });
    $("l-pass").value = "";
    $("ldlg").close();
    await init();
  } catch (e) { $("l-err").textContent = e.message; }
}

async function doLogout() {
  await api("/api/logout", { method: "POST" }).catch(() => {});
  location.reload();
}

document.addEventListener("unauthorized", () => showLogin(started ? "Session expirée ou compte désactivé : reconnectez-vous" : ""));

/** Affiche ce que l'utilisateur a le droit de faire (relu toutes les 30 s : l'administrateur peut changer ses opérations). */
function applyRole() {
  $("who-name").textContent = me.name;
  $("who-role").textContent = me.roleLabel;
  $("avatar").textContent = initialsOf(me.name);
  $("add-pax").hidden = !(can("embark") || can("upgrade") || can("free_change"));
  $("clean-all").hidden = !can("housekeeping");
  $("arrival").hidden = !(can("arrival") && !voyage.ended);
  $("lnk-statement").hidden = !can("reports");
  $("lnk-admin").hidden = !(can("manage_users") || can("manage_prices"));
  $("hint").textContent = !can("view")
    ? "Votre compte n'a pas l'opération « consulter » : demandez-la à l'administrateur."
    : can("upgrade") || can("modify_upgrade")
      ? "Cliquez sur un passager à gauche pour le surclasser, ou sur une installation pour voir ses lits."
      : can("housekeeping")
        ? "Cliquez sur une cabine pour changer son état (LP, LS, OS)."
        : "Cliquez sur un passager ou une installation pour voir le détail (consultation).";
}

async function init() {
  started = true;
  applyRole();
  if (!can("view")) return;
  try {
    await Promise.all([loadDeparture(), api("/api/categories").then((c) => (categories = c))]);
    await loadVoyage();
    await refresh();
  } catch (e) { toast(e.message, true); }
  clearInterval(pollTimer);
  pollTimer = setInterval(poll, 30000);
}

async function poll() {
  if (!me || $("dlg").open || $("cdlg").open) return;
  try {
    me = await api("/api/me");
    applyRole();
    if (can("view")) { await loadVoyage(); await refresh(); }
  } catch (e) { /* session expirée gérée ailleurs */ }
}

// ---- Départ, traversée, chargement ---------------------------------------------------
async function loadDeparture() {
  const list = await api("/api/departures");
  const cur = list.find((d) => d.id === currentDep()) || list.find((d) => d.isDefault) || list[0];
  try { localStorage.setItem("dep", cur.id); } catch (e) { /* stockage indisponible */ }
  const sel = $("dep-select");
  sel.innerHTML = "";
  for (const d of list) {
    const o = document.createElement("option");
    o.value = d.id;
    o.textContent = `${d.route} · ${d.vessel} · ${new Date(d.departure).toLocaleDateString("fr-FR")} ${hhmm(new Date(d.departure))} · ${d.id}`;
    o.selected = d.id === cur.id;
    sel.appendChild(o);
  }
  sel.disabled = list.length < 2;
  sel.onchange = () => { try { localStorage.setItem("dep", sel.value); } catch (e) { /* rien */ } location.reload(); };
  $("lnk-statement").href = `statement.html?dep=${encodeURIComponent(cur.id)}`;
  const dep = new Date(cur.departure);
  const arr = new Date(cur.arrival);
  $("route").textContent = cur.route.replace(" - ", " → ");
  $("ship-name").textContent = `Navire ${cur.vessel}`;
  $("dep-time").textContent = hhmm(dep);
  $("dep-date").textContent = dep.toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  $("arr").textContent = `Arrivée ${arr.toLocaleDateString("fr-FR", { day: "numeric", month: "long" })} à ${hhmm(arr)}`;
}

async function loadVoyage() {
  voyage = await api("/api/voyage");
  $("arrival").hidden = !(can("arrival") && !voyage.ended);
  const banner = $("voyage-banner");
  banner.hidden = !voyage.ended;
  if (voyage.ended) {
    banner.textContent = `Traversée terminée${voyage.auto ? " (bascule automatique à l'arrivée)" : ""} : ${voyage.releasedCount} cabine(s) occupée(s) sont passées en LS. ` +
      "Le responsable des cabines doit les remettre en LP après nettoyage, ou en OS si elles sont hors service.";
  }
}

let revenue = null; // recette nette (opération « états et reçus »)

async function refresh() {
  [bookings, cabins] = await Promise.all([api("/api/bookings"), api("/api/cabins")]);
  revenue = null;
  if (can("reports")) { try { revenue = await api("/api/statement"); } catch (e) { /* non autorisé */ } }
  renderPassengers();
  renderCabins();
  renderKpis();
}

/** Indicateurs en haut de l'écran. */
function renderKpis() {
  const embarked = bookings.filter((b) => b.status === "EMBARKED").length;
  const numbers = new Set(bookings.map((b) => b.bookingNumber)).size;
  $("kpi-pax").textContent = `${embarked} / ${bookings.length}`;
  $("kpi-pax-sub").textContent = `${numbers} dossiers · ${bookings.filter((b) => !b.cabinIds.length).length} sans installation`;
  const lp = cabins.filter((c) => c.housekeeping === "LP" && c.state === "EMPTY").length;
  const all = cabins.filter((c) => c.housekeeping !== null).length;
  $("kpi-cab").textContent = lp;
  $("kpi-cab-sub").textContent = `sur ${all} cabines et suites · ${cabins.filter((c) => c.housekeeping === "LS").length} à nettoyer`;
  const ups = bookings.filter((b) => b.upgrade);
  $("kpi-up").textContent = ups.length;
  $("kpi-up-sub").textContent = `${ups.filter((b) => b.upgrade.kind === "FREE_CHANGE").length} gratuits · ${ups.filter((b) => b.upgrade.kind !== "FREE_CHANGE").length} payants`;
  if (revenue) {
    $("kpi-rev").textContent = eur(revenue.total, revenue.currency);
    $("kpi-rev-sub").textContent = `${revenue.lines.length} ligne${revenue.lines.length > 1 ? "s" : ""} au registre`;
  } else {
    $("kpi-rev").textContent = "—";
    $("kpi-rev-sub").textContent = "opération « états et reçus » requise";
  }
}

// ---- Liste des dossiers (gauche) -----------------------------------------------------
function renderPassengers() {
  const list = $("pax-list");
  list.innerHTML = "";
  const q = query.trim().toLowerCase();
  const shown = bookings.filter(
    (b) => (filter === "ALL" || b.status === filter) && (!q || b.name.toLowerCase().includes(q) || b.bookingNumber.toLowerCase().includes(q))
  );
  $("pax-count").textContent = `${shown.length} / ${bookings.length}`;

  for (const b of shown) {
    const li = document.createElement("li");
    const card = mk("button", "pax" + (b.id === dlgNumber ? " selected" : ""));
    const where = b.cabinIds.length ? `<span class="where">${esc(b.categories.join("/"))} · ${esc(b.cabinIds.join(", "))}</span>` : '<span class="none">Sans installation</span>';
    const tags = (b.upgrade ? `<span class="tag">${esc(TAG[b.upgrade.kind])}</span>` : "") + (b.walkIn ? '<span class="tag walk">ajouté</span>' : "");
    card.innerHTML = `
      <span class="av ${b.status}">${esc(initialsOf(b.name))}</span>
      <span class="pbody">
        <span class="pname">${esc(b.name)}${tags}</span>
        <span class="pmeta">Dossier ${esc(b.bookingNumber)} · Pax ${b.paxNo}/${b.paxTotal} · ${where}</span>
      </span>
      <span class="badge ${b.status}">${STATUS_LABEL[b.status]}</span>`;
    card.onclick = () => openDialog(b.id);
    li.appendChild(card);
    list.appendChild(li);
  }
  if (!shown.length) list.innerHTML = "<li class='muted' style='padding:.8rem'>Aucun passager pour ce filtre.</li>";
}

// ---- Plan du navire --------------------------------------------------------------------
const byNumber = (a, b) => parseInt(a.id.replace(/\D/g, ""), 10) - parseInt(b.id.replace(/\D/g, ""), 10) || a.id.localeCompare(b.id);

/** Une tuile est divisée en autant de bandes que de lits : vert = libre, orange = réservé, rouge = occupé. */
function bedsGradient(c) {
  const col = { free: "var(--empty)", reserved: "var(--reserved)", occupied: "var(--occupied)" };
  const n = c.bedStates.length;
  return `linear-gradient(to right, ${c.bedStates.map((s, i) => `${col[s]} ${((i * 100) / n).toFixed(2)}% ${(((i + 1) * 100) / n).toFixed(2)}%`).join(", ")})`;
}

/** Badge d'occupation : EX (exclusive), F / H (partagée femmes / hommes), ? (sexe inconnu ou mixte). */
function occupancyInfo(c) {
  if (c.occupancy === "EXCLUSIVE") return { code: "ex", text: "EX", title: "Cabine EXCLUSIVE : aucun lit ne peut être remis en vente" };
  if (c.occupancy === "SHARED") {
    if (c.gender === "F") return { code: "f", text: "F", title: "Cabine PARTAGÉE réservée aux femmes" };
    if (c.gender === "M") return { code: "m", text: "H", title: "Cabine PARTAGÉE réservée aux hommes" };
    return { code: "u", text: "?", title: c.gender === "MIXED" ? "Cabine PARTAGÉE mixte (groupe) : lits libres non vendables" : "Cabine PARTAGÉE : sexe des occupants non renseigné, lits libres non vendables" };
  }
  return null;
}

function tile(c) {
  const seat = c.housekeeping === null; // les fauteuils n'ont pas d'état LP/LS/OS
  const b = mk("button", `cabin ${c.state} ${seat ? "seat" : "hk-" + c.housekeeping}` + (c.inferred ? " inferred" : "") + (c.id === highlight ? " flash" : ""));
  b.id = `cabin-${c.id}`;
  b.style.setProperty("--beds", bedsGradient(c));
  const occ = seat ? null : occupancyInfo(c);
  const beds = seat ? "" : ` · ${c.used > 0 ? `${c.used} lit${c.used > 1 ? "s" : ""} pris` : "tous libres"}${c.used > 0 && c.freeBeds > 0 ? `, ${plural(c.freeBeds, "lit")} libre${c.freeBeds > 1 ? "s" : ""}` : ""}`;
  b.title = `${c.id} · ${catLabel(c.category)}${seat ? "" : ` · ${c.housekeeping} ${HK_LABEL[c.housekeeping]}`}${beds}${occ ? " · " + occ.title : ""}` +
    (c.names.length ? ` · ${c.names.join(", ")}` : "") + (c.inferred ? " · installation déduite du plan, à confirmer" : "");
  b.setAttribute("aria-label", b.title);
  const label = c.names.length ? shortName(c.names[0]) + (c.names.length > 1 ? ` +${c.names.length - 1}` : "") : `${c.persons} pl.`;
  const partial = !seat && c.used > 0 && c.freeBeds > 0;
  b.innerHTML = `<strong>${esc(c.id)}</strong><small>${esc(label)}</small>` +
    (seat ? "" : `<em class="hk">${c.housekeeping}</em>`) +
    (occ ? `<i class="gd ${occ.code}" title="${esc(occ.title)}">${occ.text}</i>` : "") +
    (partial ? `<i class="fb" title="${plural(c.freeBeds, "lit")} libre${c.freeBeds > 1 ? "s" : ""}">${c.freeBeds}</i>` : "");
  b.onclick = () => showCabin(c.id);
  return b;
}

function zoneBlock(z, list) {
  const sec = mk("section", "zone");
  const free = list.filter((c) => (c.housekeeping === "LP" || c.housekeeping === null) && c.state === "EMPTY").length;
  const seats = z.cats.includes("PS");
  sec.innerHTML = `<div class="zhead"><h4>${esc(z.title)}</h4><span>${z.cats.join(" · ")} · ${list.length} · ${free} ${seats ? "libre" : "LP"}${free > 1 && seats ? "s" : ""}</span></div>`;
  const grid = mk("div", "zgrid");
  const taken = new Set();
  const place = (el, row, col) => {
    while (taken.has(`${row}-${col}`)) col++;
    taken.add(`${row}-${col}`);
    el.style.gridRow = row;
    el.style.gridColumn = col;
    grid.appendChild(el);
    return col;
  };
  let cols = 0;
  const sorted = [...list].sort(byNumber);
  if (z.kind === "pairs") {
    // Numéros pairs d'un bord, impairs de l'autre, de part et d'autre de la coursive
    sorted.forEach((c, i) => { cols = Math.max(cols, place(tile(c), parseInt(c.id, 10) % 2 === 0 ? 1 : 3, Math.floor(i / 2) + 1)); });
    grid.style.gridTemplateRows = "var(--th) 8px var(--th)";
    const corr = mk("div", "corr");
    corr.style.gridRow = 2;
    grid.appendChild(corr);
  } else if (z.kind === "seats") {
    const prefixes = [...new Set(sorted.map((c) => c.id.match(/^[A-Z]+/)[0]))];
    for (const c of sorted) {
      const p = c.id.match(/^[A-Z]+/)[0];
      cols = Math.max(cols, place(tile(c), prefixes.indexOf(p) + 1, parseInt(c.id.slice(p.length), 10)));
    }
    grid.style.gridTemplateRows = `repeat(${prefixes.length}, var(--th))`;
  } else {
    cols = 20;
    for (const c of sorted) grid.appendChild(tile(c));
  }
  grid.style.setProperty("--cols", cols);
  maxCols = Math.max(maxCols, cols);
  sec.appendChild(grid);
  return sec;
}

function renderCabins() {
  const ship = $("ship");
  ship.innerHTML = "";
  maxCols = 0;
  const hull = mk("div", "hull");
  const decks = mk("div", "decks");
  hull.appendChild(decks);

  const used = new Set();
  for (const z of ZONES) {
    const list = cabins.filter((c) => z.cats.includes(c.category));
    if (!list.length) continue;
    decks.appendChild(zoneBlock(z, list));
    list.forEach((c) => used.add(c.id));
  }
  const rest = cabins.filter((c) => !used.has(c.id) && !BOW_CATS.includes(c.category));
  if (rest.length) decks.appendChild(zoneBlock({ title: "Autres installations", cats: [...new Set(rest.map((c) => c.category))], kind: "flow" }, rest));

  const suites = cabins.filter((c) => BOW_CATS.includes(c.category)).sort(byNumber);
  if (suites.length) {
    const bow = mk("section", "bow");
    const free = suites.filter((c) => c.housekeeping === "LP" && c.state === "EMPTY").length;
    bow.innerHTML = `<div class="zhead"><h4>Suites</h4><span>${free} LP</span></div>`;
    const grid = mk("div", "zgrid");
    suites.forEach((c) => grid.appendChild(tile(c)));
    bow.appendChild(grid);
    hull.appendChild(bow);
  }
  ship.appendChild(hull);
  fitShip();

  // Légende : chaque cabine ou suite compte dans une seule pastille ; les fauteuils sont comptés à part
  const n = { LP: 0, LS: 0, RES: 0, OP: 0, PART: 0, OS: 0 };
  let seats = 0, seatsFree = 0;
  for (const c of cabins) {
    if (c.housekeeping === null) { seats++; if (c.state === "EMPTY") seatsFree++; continue; }
    if (c.housekeeping === "OS") n.OS++;
    else if (c.state === "OCCUPIED") (c.freeBeds > 0 ? n.PART++ : n.OP++);
    else if (c.state === "RESERVED") n.RES++;
    else if (c.housekeeping === "LS") n.LS++;
    else n.LP++;
  }
  for (const k of Object.keys(n)) $(`n-${k}`).textContent = n[k];
  $("n-SEAT").textContent = `${seatsFree}/${seats}`;
}

// La taille des tuiles s'ajuste à la largeur disponible ; « + » et « − » la modifient
function fitShip() {
  const avail = $("ship-scroll").clientWidth - 34; // moins le remplissage du cadre
  baseTile = Math.max(16, Math.min(60, Math.floor((avail - 212) / (maxCols + 2)) - 3));
  applyTile();
}
function applyTile() {
  const t = Math.round(baseTile * zoom);
  $("ship").style.setProperty("--t", `${t}px`);
  $("ship").classList.toggle("md", t >= 44);
}

// ---- Détail d'une installation et bouton d'état -------------------------------------------
function showCabin(cabinId) {
  const c = cabins.find((x) => x.id === cabinId);
  if (!c) return;
  const seat = c.housekeeping === null;
  $("cdlg-name").textContent = `${kind(c.category)} ${c.id}`;
  $("cdlg-sub").textContent = `${catLabel(c.category)} (${c.category})${seat ? "" : ` · ${c.housekeeping} ${HK_LABEL[c.housekeeping]}`} · ${c.used}/${c.persons} place${c.persons > 1 ? "s" : ""} prise${c.used > 1 ? "s" : ""}${c.inferred ? " · déduite du plan, à confirmer" : ""}`;
  const body = $("cdlg-body");
  body.innerHTML = "";
  if (!seat) {
    const gl = { F: "femmes", M: "hommes" };
    const txt = c.occupancy === "EXCLUSIVE" ? "<b>Cabine EXCLUSIVE</b> : un seul dossier de réservation tient tous les lits, aucun lit ne peut être remis en vente à bord."
      : c.occupancy === "SHARED" && gl[c.gender] ? `<b>Cabine PARTAGÉE réservée aux ${gl[c.gender]}</b>${c.freeBeds ? ` : ${plural(c.freeBeds, "lit")} libre${c.freeBeds > 1 ? "s" : ""}, vendable${c.freeBeds > 1 ? "s" : ""} uniquement à des ${gl[c.gender]}` : " : complète"}.`
      : c.occupancy === "SHARED" ? `<b>Cabine PARTAGÉE</b> : ${c.gender === "MIXED" ? "occupants de sexes différents" : "sexe des occupants non renseigné"}, les lits libres ne sont pas vendables.`
      : "";
    if (txt) body.appendChild(mkNotice(txt));
  }
  const ul = mk("ul", "bedlist");
  for (const bed of c.beds) {
    const li = mk("li");
    const who = bed.occupants.length
      ? bed.occupants.map((o) => (o.held
        ? `${esc(o.name)} · lit acheté, non occupé <span class="badge BOOKED">RÉSERVÉ</span>`
        : `${esc(o.name)} · Pax ${o.n}${o.gender ? " · " + (o.gender === "F" ? "F" : "H") : ""} <span class="badge ${o.status}">${STATUS_LABEL[o.status]}</span>`)).join("<br>")
      : '<span class="muted">Libre</span>';
    li.innerHTML = `<b>${esc(bedName(bed))}</b><span style="text-align:right">${who}</span>`;
    ul.appendChild(li);
  }
  body.appendChild(ul);

  const box = mk("div", "step");
  box.style.marginTop = "1rem";
  if (seat) {
    box.innerHTML = '<p class="muted">Les fauteuils ne sont pas concernés par les états de cabine (LP, LS, OP, OS).</p>';
    body.appendChild(box);
    if (!$("cdlg").open) $("cdlg").showModal();
    return;
  }

  // Bouton à 4 états : LP / LS / OP / OS
  box.innerHTML = "<h3>État de la cabine</h3>";
  const seg = mk("div", "seg");
  seg.setAttribute("role", "group");
  seg.setAttribute("aria-label", "État de la cabine");
  for (const code of Object.keys(HK_LABEL)) {
    const btn = mk("button", "seg-btn" + (code === c.housekeeping ? " on" : ""));
    let reason = "";
    if (code === "OP") reason = "Automatique : au moins un passager embarqué dans la cabine";
    else if (!can("housekeeping")) reason = "Opération non activée pour votre compte (gestion des cabines)";
    else if (c.housekeeping === "OP") reason = "Cabine occupée : état non modifiable";
    else if (code === "OS" && c.state !== "EMPTY") reason = "Des passagers sont affectés à cette cabine";
    btn.disabled = !!reason && code !== c.housekeeping;
    btn.title = reason || HK_LABEL[code];
    btn.setAttribute("aria-pressed", code === c.housekeeping);
    btn.innerHTML = `<strong>${code}</strong><small>${HK_LABEL[code]}</small>`;
    if (code !== c.housekeeping) btn.onclick = () => setHousekeeping(c.id, code);
    seg.appendChild(btn);
  }
  box.appendChild(seg);
  const rule = mk("p", "muted");
  rule.textContent = {
    LP: "LP : seul état qui permet d'affecter la cabine à un passager.",
    LS: "LS : cabine sale, elle ne peut pas être affectée. Elle passe en LP après nettoyage.",
    OP: "OP : occupée par des passagers embarqués. Elle passe en LS à l'arrivée du navire.",
    OS: "OS : hors service, elle ne peut pas être affectée.",
  }[c.housekeeping];
  box.appendChild(rule);
  if (!can("housekeeping")) {
    const p = mk("p", "muted");
    p.textContent = "L'état des cabines est géré par les comptes qui ont cette opération (voir l'administrateur).";
    box.appendChild(p);
  }
  const m = c.housekeepingMeta;
  if (m) {
    const p = mk("p", "muted");
    p.textContent = `Dernière modification : ${m.by ? m.by.name : "—"} · ${fmtDateTime(m.at)}${m.reason ? " (" + m.reason + ")" : ""}`;
    box.appendChild(p);
  }
  body.appendChild(box);
  if (!$("cdlg").open) $("cdlg").showModal();
}

function mkNotice(html) {
  const n = mk("div", "notice");
  n.innerHTML = html;
  return n;
}

async function setHousekeeping(cabinId, state) {
  try {
    await api(`/api/cabins/${cabinId}/housekeeping`, { method: "POST", body: JSON.stringify({ state }) });
    toast(`Cabine ${cabinId} : ${state} ${HK_LABEL[state]}`);
    await refresh();
    showCabin(cabinId);
  } catch (e) { toast(e.message, true); }
}

async function cleanAll() {
  const n = cabins.filter((c) => c.housekeeping === "LS").length;
  if (!n) return toast("Aucune cabine en LS");
  if (!confirm(`Passer ${n} cabine(s) de LS (libre sale) à LP (libre propre) ?\nVous pourrez ensuite mettre en OS celles qui sont hors service.`)) return;
  try {
    const r = await api("/api/housekeeping/clean-all", { method: "POST" });
    toast(`${r.count} cabine(s) passée(s) en LP`);
    await refresh();
  } catch (e) { toast(e.message, true); }
}

async function simulateArrival() {
  if (!confirm("Simuler l'arrivée du navire ?\nToutes les cabines occupées passeront en LS et les embarquements/surclassements seront fermés.")) return;
  try {
    const r = await api("/api/voyage/arrival", { method: "POST" });
    toast(`Arrivée : ${r.released.length} cabine(s) passée(s) en LS`);
    await loadVoyage();
    await refresh();
  } catch (e) { toast(e.message, true); }
}

// ---- Fenêtre de surclassement ------------------------------------------------------------
async function openDialog(bookingNumber) {
  dlgNumber = bookingNumber;
  modifying = false;
  pickedCat = pickedCabin = result = null;
  extra = 0; mode = "paid"; motive = null; protocol = ""; note = "";
  try {
    dlgData = await api(`/api/bookings/${bookingNumber}/upgrade-options`);
  } catch (e) { dlgNumber = null; return toast(e.message, true); }
  renderPassengers();
  renderDialog();
  if (!$("dlg").open) $("dlg").showModal();
}

const closeDialog = () => $("dlg").close();
const openReceipt = (opId) => window.open(`/receipt.html?op=${opId}&dep=${encodeURIComponent(currentDep())}`, "_blank");

function installationBlocks(booking) {
  const groups = [];
  const none = [];
  for (const p of booking.passengers) {
    if (!p.cabinId) { none.push(p); continue; }
    let g = groups.find((x) => x.cabinId === p.cabinId);
    if (!g) groups.push((g = { cabinId: p.cabinId, category: p.category, pax: [], held: [] }));
    g.pax.push(p);
  }
  for (const h of booking.heldBeds) {
    let g = groups.find((x) => x.cabinId === h.cabinId);
    if (!g) groups.push((g = { cabinId: h.cabinId, category: h.category, pax: [], held: [] }));
    g.held.push(h);
  }
  const wrap = mk("div");
  for (const p of none) {
    const row = mk("div", "now none");
    row.innerHTML = `<b>Sans installation</b><span class="muted">billet sans cabine ni fauteuil : peut acheter une installation à bord</span>`;
    wrap.appendChild(row);
  }
  for (const g of groups) {
    const row = mk("div", "now");
    row.innerHTML = `<b>${kind(g.category)} ${esc(g.cabinId)}</b><span class="muted">${esc(catLabel(g.category))} (${esc(g.category)})</span>
      <div class="muted">${[...g.pax.map((p) => `Pax ${p.n} → ${esc(p.bedId)}`), ...g.held.map((h) => `Lit supplémentaire ${esc(h.bedId)}`)].join(" · ")}</div>`;
    wrap.appendChild(row);
  }
  return wrap;
}

/** Prix affiché sur la carte d'une catégorie : lits des passagers, et cabine entière si elle est vendue au lit. */
function cardPrice(o) {
  if (o.mode === "NO_TARIFF") return '<span class="muted">Tarif non défini</span>';
  const q = o.price;
  if (o.mode === "FREE") return `${eur(0, q.currency)} <span class="muted">(gratuit)</span>`;
  if (q.mode === "FIXED") return `${eur(q.total, q.currency)} <span class="muted">(cabine entière)</span>`;
  const t = o.freeCabins.find((c) => c.totals.length > 1);
  const full = t ? ` <span class="muted">· cabine entière ${eur(t.totals[t.totals.length - 1], q.currency)}</span>` : "";
  return `${eur(q.total, q.currency)}${full}`;
}

/** Disponibilité réelle de la catégorie : « 0 disponible » quand aucun lit ne peut être attribué à ce passager. */
function availText(o) {
  if (!o.cabinCount) return `<span class="avail zero">0 disponible</span>${o.hint ? ` <span class="muted">· ${esc(o.hint)}</span>` : ""}`;
  const n = o.cabinCount;
  const what = o.category === "A6E" ? plural(n, "suite") : o.category === "PS" ? plural(o.availableBeds, "fauteuil") : `${plural(o.availableBeds, "lit")} · ${plural(n, "cabine")}`;
  return `<span class="avail">${what} disponible${o.category === "PS" ? (o.availableBeds > 1 ? "s" : "") : (o.category === "A6E" ? (n > 1 ? "s" : "") : (o.availableBeds > 1 ? "s" : ""))}</span>`;
}

/** Sexe des passagers : il décide du type de cabine partagée (femmes ou hommes). */
function genderBox(b) {
  const box = mk("div", "step");
  box.innerHTML = "<h3>Sexe des passagers</h3>";
  const row = mk("div", "sexrow");
  const editable = can("embark") || can("upgrade") || can("free_change");
  const sels = [];
  for (const p of b.passengers) {
    const l = mk("label");
    l.append(document.createTextNode(`Pax ${p.n}`));
    const sel = mk("select");
    sel.innerHTML = `<option value="">Non renseigné</option><option value="F"${p.gender === "F" ? " selected" : ""}>Femme</option><option value="M"${p.gender === "M" ? " selected" : ""}>Homme</option>`;
    sel.disabled = !editable;
    sels.push([p.n, sel]);
    l.appendChild(sel);
    row.appendChild(l);
  }
  if (editable) {
    const save = mk("button", "btn");
    save.textContent = "Enregistrer";
    save.onclick = async () => {
      try {
        await api(`/api/bookings/${b.id}/gender`, { method: "POST", body: JSON.stringify({ genders: Object.fromEntries(sels.map(([n, s2]) => [n, s2.value])) }) });
        dlgData = await api(`/api/bookings/${b.id}/upgrade-options`);
        await refresh();
        renderDialog();
      } catch (e) { toast(e.message, true); }
    };
    row.appendChild(save);
  }
  box.appendChild(row);
  const p = mk("p", "muted");
  p.style.margin = ".3rem 0 0";
  p.textContent = b.passengers.some((x) => !x.gender)
    ? "Sexe non renseigné : il est nécessaire pour affecter une cabine partagée. Il vient normalement du dossier de réservation."
    : "Il vient du dossier de réservation : une cabine partagée est réservée aux femmes ou aux hommes.";
  box.appendChild(p);
  return box;
}

function renderDialog() {
  const { booking: b } = dlgData;
  $("dlg-name").textContent = b.name;
  $("dlg-av").textContent = initialsOf(b.name);
  $("dlg-sub").textContent = `Dossier ${b.bookingNumber} · Passager ${b.paxNo} sur ${b.paxTotal} · ${STATUS_LABEL[b.status]}${b.accessCard ? " · carte " + b.accessCard : ""}`;
  const body = $("dlg-body");
  body.innerHTML = "";
  if (result) return renderDone(body);

  // 1. Installation actuelle et sexe des passagers
  const cur = mk("div", "step");
  cur.innerHTML = "<h3>Installation actuelle</h3>";
  cur.appendChild(installationBlocks(b));
  body.appendChild(cur);
  body.appendChild(genderBox(b));

  if (dlgData.ended) {
    body.appendChild(mkNotice("La traversée est terminée : les embarquements et les surclassements sont fermés."));
    return;
  }

  // 2. Surclassement ou changement en cours : lits libres, ajout d'un lit, modification, reçus
  if (b.upgrade) {
    const u = b.upgrade;
    const box = mk("div", "upg");
    const beds = [...u.to.layout.map((p) => `Pax ${p.n} → ${p.bedId}`), ...u.heldBeds.map((id) => `Lit supplémentaire ${id}`)].join(" · ");
    box.innerHTML = `<p class="muted" style="margin:0">${esc(KIND_LABEL[u.kind])} en cours${u.by ? " · par " + esc(u.by.name) : ""}</p>
      <p class="big" style="margin:.15rem 0">${esc(describe(u))} · ${eur(u.amount, u.currency)}</p>
      <p class="muted" style="margin:0">${esc(beds)}</p>
      ${u.motive ? `<p class="muted" style="margin:.2rem 0 0"><b>Motif :</b> ${esc(motiveText(u))}</p>` : ""}
      <p class="muted" style="margin:.3rem 0 .6rem">${u.exclusive ? "<b>Cabine exclusive</b> : tous les lits sont pris par ce passager (ou son dossier)."
        : u.freeBedIds.length ? `<b>${plural(u.freeBedIds.length, "lit")} libre${u.freeBedIds.length > 1 ? "s" : ""}</b> dans la cabine : ${esc(u.freeBedIds.join(", "))}${u.shared ? " (cabine partagée)" : ""}.`
        : "Cabine partagée avec d'autres passagers : aucun lit libre."}</p>`;
    const btns = mk("div", "btns");
    if (!modifying && can("upgrade") && u.nextBedPrice !== null && u.freeBedIds.length) {
      const add = mk("button", "btn primary");
      add.textContent = `Ajouter un lit (+${eur(u.nextBedPrice, u.currency)})`;
      add.onclick = addBed;
      btns.appendChild(add);
    }
    if (!modifying && can("modify_upgrade")) {
      const mod = mk("button", "btn" + (btns.children.length ? "" : " primary"));
      mod.textContent = "Modifier le surclassement";
      mod.onclick = () => { modifying = true; pickedCat = pickedCabin = null; extra = 0; renderDialog(); };
      btns.appendChild(mod);
    }
    if (can("reports") || can("upgrade") || can("modify_upgrade") || can("free_change")) {
      for (const opId of [...new Set(u.lines.map((l) => l.opId))]) {
        const pr = mk("button", "btn");
        pr.textContent = `Reçus ${opId.replace("OP-", "n°")}`;
        pr.title = "Réimprimer les 3 copies (P, B, R)";
        pr.onclick = () => openReceipt(opId);
        btns.appendChild(pr);
      }
    }
    box.appendChild(btns);
    if (!modifying && !can("modify_upgrade")) {
      const p = mk("p", "muted");
      p.style.margin = ".6rem 0 0";
      p.textContent = "La modification d'un surclassement n'est pas activée pour votre compte.";
      box.appendChild(p);
    }
    body.appendChild(box);
    if (!modifying) return;
  }

  // 3. Le passager doit être embarqué
  if (b.status !== "EMBARKED") {
    const next = b.status === "BOOKED" ? "CHECKED_IN" : "EMBARKED";
    const n = mkNotice(`<p style="margin:0 0 .6rem">${b.status === "BOOKED"
      ? "Ce passager n'a pas encore fait son check-in."
      : "Ce passager est checked-in. Il doit être embarqué avant un surclassement."}</p>`);
    if (can("embark")) {
      const btn = mk("button", "btn primary");
      btn.textContent = next === "CHECKED_IN" ? "Faire le check-in" : "Embarquer le passager";
      btn.onclick = () => changeStatus(b.id, next);
      n.appendChild(btn);
    } else {
      n.innerHTML += `<p class="muted" style="margin:0">Le check-in et l'embarquement ne sont pas activés pour votre compte (${esc(me.roleLabel)}).</p>`;
    }
    body.appendChild(n);
    return;
  }

  // 4. Droits : surclassement payant et/ou changement gratuit
  const paidOk = modifying ? can("modify_upgrade") : can("upgrade");
  const freeOk = can("free_change") && (!modifying || can("modify_upgrade"));
  if (!paidOk && !freeOk) {
    body.appendChild(mkNotice(`Les surclassements et changements d'installation ne sont pas activés pour votre compte (${esc(me.roleLabel)}) : demandez ces opérations à l'administrateur.`));
    return;
  }
  if (mode === "paid" && !paidOk) mode = "free";
  if (mode === "free" && !freeOk) mode = "paid";

  // 5. Deux types de changement : payant ou gratuit
  if (paidOk && freeOk) {
    const tabs = mk("div", "modes");
    for (const [m, label] of [["paid", modifying ? "Nouveau surclassement payant" : "Surclassement payant"], ["free", "Changement gratuit (0 €)"]]) {
      const t = mk("button", "mode" + (mode === m ? " on" : ""));
      t.textContent = label;
      t.onclick = () => { mode = m; pickedCat = pickedCabin = null; extra = 0; renderDialog(); };
      tabs.appendChild(t);
    }
    body.appendChild(tabs);
  }

  // 6. Changement gratuit : le motif est obligatoire
  if (mode === "free") {
    const s1 = mk("div", "step");
    s1.innerHTML = "<h3>Motif du changement gratuit (obligatoire)</h3>";
    const list = mk("div", "motives");
    for (const m of dlgData.motives) {
      const l = mk("label", motive === m.code ? "on" : "");
      const r = mk("input"); r.type = "radio"; r.name = "motive"; r.checked = motive === m.code;
      r.onchange = () => { motive = m.code; renderDialog(); };
      const t = mk("span"); t.textContent = m.label;
      l.append(r, t);
      list.appendChild(l);
    }
    s1.appendChild(list);
    const cur2 = dlgData.motives.find((m) => m.code === motive);
    if (cur2 && cur2.needsProtocol) {
      const pr = mk("input", "fld"); pr.type = "text"; pr.maxLength = 40; pr.placeholder = "Numéro du bon de protocole (obligatoire)"; pr.value = protocol;
      pr.oninput = () => { protocol = pr.value; updateConfirm(); };
      pr.style.marginTop = ".4rem";
      s1.appendChild(pr);
    }
    const nt = mk("input", "fld"); nt.type = "text"; nt.maxLength = 200; nt.placeholder = "Observation (facultative)"; nt.value = note; nt.style.marginTop = ".4rem";
    nt.oninput = () => { note = nt.value; };
    s1.appendChild(nt);
    if (motive === "CABINE_HORS_SERVICE") {
      const p = mk("p", "muted"); p.style.margin = ".3rem 0 0";
      p.textContent = "L'ancienne cabine, une fois vide, passera en OS (hors service) pour ne plus être attribuée.";
      s1.appendChild(p);
    }
    body.appendChild(s1);
  }

  // 7. Toutes les catégories sont des destinations possibles ; la disponibilité réelle décide
  const options = mode === "free" ? dlgData.freeOptions : dlgData.options;
  const s2 = mk("div", "step");
  s2.innerHTML = `<h3>${modifying ? "Nouvelle installation (annule et remplace la précédente)" : mode === "free" ? "Installation attribuée gratuitement" : "Surclasser vers"}</h3>`;
  const cats = mk("div", "cats");
  for (const o of options) {
    const btn = mk("button", "cat" + (o.category === pickedCat ? " on" : ""));
    btn.disabled = o.cabinCount === 0;
    btn.innerHTML = `<strong>${esc(o.label)}</strong>
      <span class="muted">${esc(o.category)}${o.toClean ? ` · ${o.toClean} à nettoyer (LS)` : ""}</span>
      <span>${availText(o)}</span>
      <span class="price">${cardPrice(o)}</span>`;
    btn.onclick = () => { pickedCat = o.category; pickedCabin = null; extra = 0; renderDialog(); };
    cats.appendChild(btn);
  }
  s2.appendChild(cats);
  body.appendChild(s2);

  // 8. Installations possibles de la catégorie choisie
  const opt = options.find((o) => o.category === pickedCat);
  if (!opt) return;
  const s3 = mk("div", "step");
  s3.innerHTML = `<h3>${opt.category === "PS" ? "Fauteuils libres" : opt.category === "A6E" ? "Suites libres" : "Cabines disponibles"} : ${esc(opt.label)}</h3>`;
  const grid = mk("div", "picks");
  const gl = { F: "F", M: "H" };
  for (const c of opt.freeCabins) {
    const btn = mk("button", "pick" + (c.inferred ? " inferred" : "") + (c.id === pickedCabin ? " on" : ""));
    btn.innerHTML = `<span>${esc(c.id)}</span><small>${c.shared ? `${plural(c.freeBeds, "lit")} libre${c.freeBeds > 1 ? "s" : ""} · ${gl[c.gender] || ""}` : plural(c.persons, "place")}</small>`;
    btn.title = (c.shared ? `Cabine partagée réservée aux ${c.gender === "F" ? "femmes" : "hommes"} : ${plural(c.freeBeds, "lit")} libre${c.freeBeds > 1 ? "s" : ""}` : `${plural(c.persons, "place")} · cabine vide`) + (c.inferred ? " · installation déduite du plan, à confirmer" : "");
    btn.onclick = () => { pickedCabin = c.id; extra = 0; renderDialog(); };
    grid.appendChild(btn);
  }
  s3.appendChild(grid);
  body.appendChild(s3);

  // 9. Lits supplémentaires (cabine vide), puis confirmation
  const chosen = opt.freeCabins.find((c) => c.id === pickedCabin);
  if (!chosen) return;
  const max = chosen.extraBedIds.length;
  if (max > 0) {
    const s4 = mk("div", "step");
    s4.innerHTML = `<h3>Lits supplémentaires</h3>
      <p class="muted" style="margin:0 0 .3rem">Le passager prend ${plural(b.paxCount, "lit")}. Prendre tous les lits rend la cabine <b>exclusive</b> (les lits non occupés restent RÉSERVÉS). Sinon la cabine devient <b>partagée</b> : les lits restants ne pourront être vendus qu'à des passagers du même sexe.</p>`;
    const st = mk("div", "stepper");
    const minus = mk("button"); minus.textContent = "−"; minus.setAttribute("aria-label", "Un lit de moins"); minus.onclick = () => { extra = Math.max(0, extra - 1); renderDialog(); };
    const out = mk("output"); out.textContent = extra;
    const plus = mk("button"); plus.textContent = "+"; plus.setAttribute("aria-label", "Un lit de plus"); plus.onclick = () => { extra = Math.min(max, extra + 1); renderDialog(); };
    const all = mk("button", "btn"); all.style.width = "auto"; all.style.padding = "0 .8rem"; all.textContent = "Cabine entière"; all.onclick = () => { extra = max; renderDialog(); };
    st.append(minus, out, plus, all);
    s4.appendChild(st);
    body.appendChild(s4);
  }
  const total = chosen.totals[extra];
  const held = chosen.extraBedIds.slice(0, extra);
  const left = chosen.extraBedIds.slice(extra);
  const prev = modifying ? b.upgrade.amount : 0;
  const genders = [...new Set(b.passengers.map((p) => p.gender))];
  const who = genders.length === 1 && genders[0] === "F" ? "femmes" : genders.length === 1 && genders[0] === "M" ? "hommes" : "";
  const seatOrSuite = opt.category === "PS" || opt.category === "A6E";
  const outcome = seatOrSuite ? (opt.category === "A6E" ? "<b>Suite exclusive</b> pour ce passager" : "")
    : chosen.shared ? `Cabine partagée réservée aux ${who}${left.length ? "" : " : elle sera complète"}`
    : left.length ? `<b>${plural(left.length, "lit")} resteront libres</b> (${esc(left.join(", "))}) : cabine <b>partagée</b>${who ? ` réservée aux ${who}` : ""}`
    : "<b>Cabine exclusive</b> pour ce passager";
  const bar = mk("div", "confirm");
  bar.innerHTML = `<div>
      <div class="muted">${kind(opt.category)} ${esc(chosen.id)} · ${esc(opt.label)}</div>
      <div class="muted">${esc(layoutText(chosen.layout))}${held.length ? " · Lit supplémentaire " + esc(held.join(", ")) : ""}</div>
      <div class="muted">${outcome}${outcome ? "." : ""}</div>
      <div class="big">${eur(total, opt.price.currency)}${mode === "free" ? ' <span class="muted">(gratuit)</span>' : ""}</div>
      ${modifying ? `<div class="muted">a) précédent ${eur(prev, opt.price.currency)} · b) annulation ${eur(-prev, opt.price.currency)} · c) nouveau ${eur(total, opt.price.currency)} · <b>Net (a + b + c) : ${eur(prev + (-prev) + total, opt.price.currency)}</b></div>` : ""}
      <div class="muted" id="need" style="color:var(--occupied)"></div>
    </div>`;
  const btns = mk("div", "btns");
  const no = mk("button", "btn");
  no.textContent = "Annuler";
  no.onclick = () => { pickedCabin = null; extra = 0; renderDialog(); };
  const ok = mk("button", "btn primary");
  ok.id = "confirm-btn";
  ok.textContent = modifying ? "Confirmer la modification" : mode === "free" ? "Confirmer le changement gratuit" : "Confirmer le surclassement";
  ok.onclick = confirmUpgrade;
  btns.append(no, ok);
  bar.appendChild(btns);
  body.appendChild(bar);
  updateConfirm();
}

/** Un changement gratuit n'est confirmable qu'avec un motif (et le n° de bon pour un VIP). */
function updateConfirm() {
  const ok = $("confirm-btn"), need = $("need");
  if (!ok) return;
  let msg = "";
  if (mode === "free") {
    const m = dlgData.motives.find((x) => x.code === motive);
    if (!m) msg = "Choisissez le motif du changement gratuit.";
    else if (m.needsProtocol && !protocol.trim()) msg = "Saisissez le numéro du bon de protocole VIP.";
  }
  ok.disabled = !!msg;
  if (need) need.textContent = msg;
}

async function confirmUpgrade() {
  try {
    const r = await api(`/api/cabins/${pickedCabin}/assign`, {
      method: "POST",
      body: JSON.stringify({ bookingNumber: dlgNumber, modify: modifying, extraBeds: extra, free: mode === "free", motive: mode === "free" ? motive : null, protocol: mode === "free" ? protocol : null, note: mode === "free" ? note : null }),
    });
    result = r.operation;
    highlight = result.lines[result.lines.length - 1].to.cabinId;
    await refresh();
    renderDialog();
  } catch (e) { toast(e.message, true); }
}

async function addBed() {
  const u = dlgData.booking.upgrade;
  if (!confirm(`Ajouter un lit dans la cabine ${u.to.cabinId} pour ${eur(u.nextBedPrice, u.currency)} ?`)) return;
  try {
    const r = await api(`/api/bookings/${dlgNumber}/add-bed`, { method: "POST", body: JSON.stringify({ count: 1 }) });
    result = r.operation;
    highlight = u.to.cabinId;
    await refresh();
    renderDialog();
  } catch (e) { toast(e.message, true); }
}

function renderDone(body) {
  const o = result;
  const row = (label, e) => `<tr><td>${label}</td><td>${esc(describe(e))}<span class="muted" style="display:block">${esc(bedsText(e))}</span></td>
    <td class="amt ${e.type === "CANCELLATION" ? "neg" : ""}">${eur(e.amount, e.currency)}</td></tr>`;
  const cancels = o.lines.filter((l) => l.type === "CANCELLATION");
  const pays = o.lines.filter((l) => l.type === "PAYMENT");
  let rows = "";
  if (o.isModification) {
    rows += o.previousPayments.map((p) => row("a) Paiement précédent", p)).join("") + cancels.map((c) => row("b) Annulation", c)).join("") + pays.map((p) => row("c) Nouveau paiement", p)).join("");
  } else rows = pays.map((p) => row(esc(KIND_LABEL[p.kind]), p)).join("");
  const pay = pays[pays.length - 1];
  const left0 = (o.isModification ? cancels.map((c) => c.to.cabinId) : o.kind === "EXTRA_BED" ? [] : pay.from.cabinIds);
  const state = (code) => left0.filter((id) => { const c = cabins.find((x) => x.id === id); return c && c.housekeeping === code; });
  const freed = state("LS");
  const outOfService = state("OS");
  const title = o.kind === "EXTRA_BED" ? `Lit ${pay.to.heldBeds.join(", ")} ajouté` : esc(toText(pay));
  const motiveLine = o.motive ? `<p class="muted" style="margin:.2rem 0 0"><b>Motif :</b> ${esc(motiveText(o))}</p>` : "";
  const div = mk("div", "done");
  div.innerHTML = `
    <p class="muted" style="margin:0">${o.isModification ? "Surclassement modifié" : esc(KIND_LABEL[o.kind])} · reçus ${esc(o.numbers.R)} · ${esc(o.numbers.P)} · ${esc(o.numbers.B)}</p>
    <p class="big" style="margin:.2rem 0">${title}</p>
    <p class="muted" style="margin:0">${esc(bedsText(pay))}</p>
    ${motiveLine}
    <p class="muted" style="margin:.3rem 0 0">${pay.to.freeBedIds.length ? `${plural(pay.to.freeBedIds.length, "lit")} libre${pay.to.freeBedIds.length > 1 ? "s" : ""} : ${esc(pay.to.freeBedIds.join(", "))}` : "<b>Cabine exclusive</b> pour ce passager"}${freed.length ? ` · À nettoyer (LS) : ${esc(freed.join(", "))}` : ""}${outOfService.length ? ` · Hors service (OS) : ${esc(outOfService.join(", "))}` : ""}</p>
    <table class="ledger"><tbody>${rows}</tbody>
      <tfoot><tr><td colspan="2">${o.isModification ? "Net à encaisser (a + b + c)" : "Total à encaisser"}</td><td class="amt">${eur(o.net, o.currency)}</td></tr></tfoot></table>`;
  const btns = mk("div", "btns");
  const btn = (txt, cls, fn) => { const b = mk("button", "btn " + cls); b.textContent = txt; b.onclick = fn; return b; };
  btns.append(
    btn("Imprimer les reçus (P, B, R)", "primary", () => openReceipt(o.opId)),
    btn("Voir sur le plan", "", () => { closeDialog(); const el = $(`cabin-${highlight}`); if (el) el.scrollIntoView({ block: "center", inline: "center", behavior: "smooth" }); }),
    btn("Fermer", "", closeDialog)
  );
  div.appendChild(btns);
  body.appendChild(div);
}

async function changeStatus(bookingNumber, status) {
  try {
    await api(`/api/bookings/${bookingNumber}/status`, { method: "POST", body: JSON.stringify({ status }) });
    toast(status === "CHECKED_IN" ? "Check-in effectué" : "Passager embarqué");
    await refresh();
    dlgData = await api(`/api/bookings/${bookingNumber}/upgrade-options`);
    renderDialog();
  } catch (e) { toast(e.message, true); }
}

// ---- Branchements ---------------------------------------------------------------
document.querySelectorAll(".filters button").forEach((btn) => {
  btn.onclick = () => {
    filter = btn.dataset.filter;
    document.querySelectorAll(".filters button").forEach((b) => b.classList.toggle("on", b === btn));
    renderPassengers();
  };
});
$("search").oninput = (e) => { query = e.target.value; renderPassengers(); };
$("dlg-close").onclick = closeDialog;
$("cdlg-close").onclick = () => $("cdlg").close();
for (const id of ["dlg", "cdlg", "pdlg"]) $(id).addEventListener("click", (e) => { if (e.target === $(id)) $(id).close(); });
$("dlg").addEventListener("close", () => { dlgNumber = null; modifying = false; renderPassengers(); });
$("zoom-in").onclick = () => { zoom = Math.min(2.2, zoom * 1.2); applyTile(); };
$("zoom-out").onclick = () => { zoom = Math.max(0.6, zoom / 1.2); applyTile(); };
$("zoom-fit").onclick = () => { zoom = 1; fitShip(); };
$("wide").onclick = () => {
  const w = $("layout").classList.toggle("wide");
  $("wide").setAttribute("aria-pressed", w);
  $("wide").textContent = w ? "Afficher les passagers" : "Plan seul";
  fitShip();
};
$("clean-all").onclick = cleanAll;
$("add-pax").onclick = () => {
  for (const id of ["p-last", "p-first", "p-book"]) $(id).value = "";
  $("p-gender").value = "";
  $("p-err").textContent = "";
  $("pdlg").showModal();
  $("p-last").focus();
};
$("pdlg-close").onclick = $("p-cancel").onclick = () => $("pdlg").close();
$("p-save").onclick = async () => {
  try {
    const b = await api("/api/bookings", { method: "POST", body: JSON.stringify({
      lastName: $("p-last").value, firstName: $("p-first").value, bookingNumber: $("p-book").value, gender: $("p-gender").value || null,
    }) });
    $("pdlg").close();
    toast(`${b.name} ajouté (dossier ${b.bookingNumber}, passager ${b.paxNo}/${b.paxTotal}) : sans installation`);
    await refresh();
    openDialog(b.id);
  } catch (e) { $("p-err").textContent = e.message; }
};
$("arrival").onclick = simulateArrival;
$("logout").onclick = doLogout;
$("l-go").onclick = doLogin;
$("l-pass").addEventListener("keydown", (e) => { if (e.key === "Enter") doLogin(); });
$("l-user").addEventListener("keydown", (e) => { if (e.key === "Enter") $("l-pass").focus(); });
$("ldlg").addEventListener("cancel", (e) => e.preventDefault()); // la connexion ne se ferme pas avec Échap
window.addEventListener("resize", () => { if (me) fitShip(); });

(async function start() {
  try {
    me = await api("/api/me");
    await init();
  } catch (e) { showLogin(); }
})();
