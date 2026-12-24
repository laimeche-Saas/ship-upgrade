// Fonctions partagées par la page principale, l'état consolidé et le reçu
const eur = (n, cur = "EUR") => new Intl.NumberFormat("fr-FR", { style: "currency", currency: cur }).format(n);
const esc = (s) => String(s).replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
const fmtDateTime = (iso) => new Date(iso).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" });
const layoutText = (layout) => layout.map((p) => `Pax ${p.n} → ${p.bedId}`).join(" · ");
const fromText = (e) => (e.from.cabinIds.length ? `${e.from.cabinIds.join(", ")} (${e.from.categories.join("/")})` : "Sans installation");
const toText = (e) => `${e.to.cabinId} (${e.to.category})`;

/** Départ choisi : paramètre ?dep= de l'adresse, sinon le dernier départ choisi sur ce poste. */
function currentDep() {
  try { return new URLSearchParams(location.search).get("dep") || localStorage.getItem("dep") || ""; } catch (e) { return ""; }
}

async function api(url, options) {
  const dep = currentDep();
  if (dep && url.startsWith("/api/") && !/^\/api\/(login|logout|me|users|prices|departures)/.test(url)) {
    url += (url.includes("?") ? "&" : "?") + "dep=" + encodeURIComponent(dep);
  }
  const res = await fetch(url, { headers: { "Content-Type": "application/json" }, ...options });
  let data = {};
  try { data = await res.json(); } catch (e) { /* réponse vide */ }
  if (res.status === 401 && !url.endsWith("/api/login")) document.dispatchEvent(new Event("unauthorized"));
  if (!res.ok) throw Object.assign(new Error(data.error || "Erreur serveur"), { status: res.status });
  return data;
}

const KIND_LABEL = { UPGRADE: "Surclassement", FREE_CHANGE: "Changement gratuit (0 €)", EXTRA_BED: "Lit supplémentaire" };

/** Motif d'un changement gratuit : libellé, n° du bon de protocole (VIP), observation. */
function motiveText(e) {
  const m = e && e.motive;
  if (!m) return "";
  return `${m.label}${m.protocol ? " · bon de protocole n° " + m.protocol : ""}${m.note ? " · " + m.note : ""}`;
}

/** Description courte d'une ligne du registre. */
function describe(e) {
  if (e.kind === "EXTRA_BED") return `Lit supplémentaire ${e.to.heldBeds.join(", ")} · cabine ${e.to.cabinId} (${e.to.category})`;
  return `${fromText(e)} → ${toText(e)}`;
}

/** Lits de la nouvelle installation : passagers + lits supplémentaires achetés. */
function bedsText(e) {
  const parts = [];
  if (e.kind !== "EXTRA_BED" && e.to.layout && e.to.layout.length) parts.push(layoutText(e.to.layout));
  if (e.kind !== "EXTRA_BED" && e.to.heldBeds && e.to.heldBeds.length) parts.push(`Lit supplémentaire ${e.to.heldBeds.join(", ")}`);
  return parts.join(" · ");
}

// En-tête du départ (état journalier et reçus) : QR code et informations de la traversée
function departureBlock(d) {
  const f = (iso) => new Date(iso).toLocaleString("fr-FR", { dateStyle: "full", timeStyle: "short" });
  return `<div class="dep">
    <img class="qr" src="/api/departure-qr.svg?dep=${encodeURIComponent(d.id)}" alt="QR code du départ" width="120" height="120" />
    <div>
      <p class="kicker">Traversée ${esc(d.id)}${d.company ? " · " + esc(d.company) : ""}</p>
      <h2>${esc(d.route.replace(" - ", " → "))}</h2>
      <p>Navire <b>${esc(d.vessel)}</b></p>
      <p>Départ : ${esc(f(d.departure))}</p>
      <p>Arrivée : ${esc(f(d.arrival))}</p>
    </div>
  </div>`;
}
