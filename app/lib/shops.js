"use strict";

/**
 * Shop-Suche ueber mcp-shop-server (als Library eingebunden, kein MCP-Prozess noetig)
 * + EUR-Preis-Parsing + Preissieger-Logik + Produkt-Matching (ASIN/EAN/Name).
 */

let shopsUtils = null;
try {
  // Nur das Utils-Modul laden (index.js wuerde den MCP-Stdio-Server starten).
  shopsUtils = require("mcp-shop-server/utils/shops");
} catch (err) {
  throw new Error(
    "mcp-shop-server konnte nicht geladen werden. `npm ci` im app-Verzeichnis ausfuehren. Details: " + err.message
  );
}

const EU_DEFAULT_SHOPS = [
  "amazon-de", "amazon-fr", "amazon-it", "amazon-es",
  "ebay-com", "ebay-fr", "mydealz", "dealabs",
];
// Standard: nur deutsche Shops. Hinweis: ebay-de gibt es im Upstream-Server
// nicht (nur ebay-com/fr) – ebay-com kann bei Bedarf manuell zugeschaltet werden.
const DE_DEFAULT_SHOPS = ["amazon-de", "mydealz"];
const US_IMPORT_SHOPS = new Set(["amazon-com", "ebay-com", "pepperdeals"]);

function getShops() {
  return shopsUtils.validShops.map((s) => ({
    id: s.id,
    name: s.name,
    url: String(s.url),
    deliverTo: s.deliverTo,
    whenToUse: s.whenToUse,
  }));
}

function resolveShopIds(wanted, utils) {
  const valid = new Set((utils || shopsUtils).validShops.map((s) => s.id));
  if (!wanted || wanted.length === 0) {
    return DE_DEFAULT_SHOPS.filter((id) => valid.has(id));
  }
  const ids = wanted.filter((id) => valid.has(id));
  if (ids.length === 0) throw new Error("Keine gueltigen Shop-IDs: " + wanted.join(","));
  return ids;
}

// Hoechstens so viele Shop-Suchen parallel: jeder Shop startet einen eigenen
// Chromium-Kontext; auf dem 2-GB-LXC fuehrt "alle Shops gleichzeitig" sonst
// zu OOM. Die Teilergebnisse der fertigen Shops bleiben erhalten.
const MAX_PARALLEL_SHOPS = 3;

async function searchAll(query, shopIds, timeoutMs, utils) {
  const lib = utils || shopsUtils;
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 40000;
  const shopList = (shopIds || [])
    .map((id) => lib.validShops.find((s) => s.id === id))
    .filter(Boolean);

  // Pro Shop ein eigener Timeout (statt eines Gesamt-Race): haelt ein Shop
  // die Frist nicht ein, melden wir ihn als Timeout und nutzen die
  // Teilergebnisse der anderen Shops. Wichtig: NICHT erneut suchen – die
  // alte Variante startete nach dem Timeout alle Shops ein zweites Mal
  // (doppelte Chromium-Last auf dem kleinen LXC, keine zweite Frist).
  // Die Shop-Funktionen akzeptieren kein AbortSignal; ein als Timeout
  // markierter Lauf kann im Hintergrund noch zu Ende scrapen, belegt aber
  // keine neue Browser-Instanz.
  const runOne = async (shop) => {
    let timer = null;
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ __timeout: true }), ms);
    });
    const work = (async () => {
      try {
        const res = await lib[shop.function](query, shop.url);
        return (res || []).map((p) => ({
          ...p,
          shopProviderName: shop.name,
          shopProviderId: shop.id,
        }));
      } catch (err) {
        return { __error: `${shop.name}: ${err.message.split("\n")[0]}` };
      }
    })();
    const raced = await Promise.race([work, timeoutPromise]);
    clearTimeout(timer);
    return raced;
  };

  // Kleine Pool-Schleife statt Promise.all ueber alle Shops (Reihenfolge der
  // Ergebnisse bleibt die Shop-Reihenfolge).
  const results = new Array(shopList.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(MAX_PARALLEL_SHOPS, shopList.length)) }, async () => {
    while (next < shopList.length) {
      const i = next++;
      results[i] = await runOne(shopList[i]);
    }
  });
  await Promise.all(workers);

  const products = [];
  const errors = [];
  let timedOut = false;
  for (const r of results) {
    if (Array.isArray(r)) products.push(...r);
    else if (r && r.__timeout) {
      timedOut = true;
      errors.push("Ein Shop hat das Zeitlimit erreicht (Teilergebnisse).");
    } else if (r && r.__error) errors.push(r.__error);
  }
  return { products, errors, timedOut };
}

/** "€1.234,56" / "97,00 €" / "EUR 71.38" -> { cents, currency, display }. */
function toCents(numStr) {
  let t = String(numStr).trim();
  if (t.includes(",") && t.includes(".")) {
    if (t.lastIndexOf(",") > t.lastIndexOf(".")) t = t.replace(/\./g, "").replace(",", ".");
    else t = t.replace(/,/g, "");
  } else if (t.includes(",")) {
    t = t.replace(/\./g, "").replace(",", ".");
  }
  const v = Math.round(parseFloat(t) * 100);
  return Number.isFinite(v) ? v : null;
}

function parsePrice(raw) {
  const s = String(raw || "");
  const short = s.slice(0, 80);
  let m = s.match(/€\s*([\d.,]+)/) || s.match(/EUR\s*([\d.,]+)/i) || s.match(/([\d.,]+)\s*€/);
  if (m) return { cents: toCents(m[1]), currency: "EUR", display: short };
  m = s.match(/£\s*([\d.,]+)/) || s.match(/([\d.,]+)\s*£/);
  if (m) return { cents: toCents(m[1]), currency: "GBP", display: short };
  m = s.match(/\$\s*([\d.,]+)/) || s.match(/USD\s*([\d.,]+)/i);
  if (m) return { cents: toCents(m[1]), currency: "USD", display: short };
  return { cents: null, currency: null, display: short };
}

function ratingNumber(r) {
  const m = String(r || "").replace(",", ".").match(/(\d+(?:\.\d+)?)/);
  return m ? parseFloat(m[1]) : 0;
}

/** Text fuer Vergleiche falten: Kleinschreibung, Umlaute weg, ß -> ss. */
function fold(text) {
  return String(text || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "") // kombinierende Diakritika (U+0300–U+036F) entfernen
    .replace(/ß/g, "ss")
    .toLowerCase();
}

const QUERY_STOPWORDS = new Set([
  "der", "die", "das", "den", "dem", "und", "oder", "fuer", "mit", "ohne", "ein", "eine", "einen", "einem",
  "the", "and", "for", "with", "a", "an",
]);

function queryTokens(query) {
  return fold(query)
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && !QUERY_STOPWORDS.has(t));
}

// Hinweis: fold() macht aus "Hülle" -> "hulle" und "Ständer" -> "stander";
// die "huelle"/"staender"-Formen decken ASCII-Schreibweisen ("Huelle") ab.
const ACCESSORY_SUBSTRINGS = [
  "halterung", "wandhalter", "wandhalterung", "halter", "huelle", "hulle", "tasche",
  "staender", "stander", "kabel", "adapter", "ersatzteil", "schale",
];

/**
 * Zubehoer-Verdacht (z. B. "Wandhalterung fuer UXG-Lite" statt des Geraets).
 * Greift nicht, wenn der Nutzer das Zubehoer selbst gesucht hat
 * (Schluesselwort steht in der Anfrage).
 */
function isAccessory(name, query) {
  const n = fold(name);
  const q = fold(query);
  const hasWord = (word) => new RegExp("(^|[^a-z])" + word + "([^a-z]|$)").test(n);
  if (ACCESSORY_SUBSTRINGS.some((w) => n.includes(w)) && !ACCESSORY_SUBSTRINGS.some((w) => q.includes(w))) {
    return true;
  }
  for (const w of ["case", "mount", "bracket", "cover"]) {
    if (hasWord(w) && !new RegExp("(^|[^a-z])" + w + "([^a-z]|$)").test(q)) return true;
  }
  return false;
}

/** Passt der Titel grob zur Anfrage? (mind. die Haelfte der Kernbegriffe) */
function isRelevant(name, query) {
  const tokens = queryTokens(query);
  if (tokens.length === 0) return true;
  const n = " " + fold(name).replace(/[^a-z0-9]+/g, " ") + " ";
  const hits = tokens.filter((t) => n.includes(" " + t) || n.includes(t)).length;
  if (hits === 0) return false;
  if (tokens.length <= 2) return true;
  return hits >= Math.ceil(tokens.length / 2);
}

/**
 * Preissieger: niedrigster EUR-Preis; Gleichstand -> besseres Rating.
 * Reihenfolge der Pools: relevante Nicht-Zubehör-Treffer zuerst, dann
 * relevante (Zubehör), dann Nicht-Zubehör, dann alles. So gewinnt weder
 * eine billige Halterung noch ein fremdes Produkt gegen das eigentliche
 * Angebot; gibt es nur Zubehör-/fremde Treffer, faellt die Wahl auf diese
 * zurueck (UI kennzeichnet Zubehör).
 */
function pickWinner(products, query) {
  const eur = (products || [])
    .filter((p) => p.priceInfo && p.priceInfo.currency === "EUR" && p.priceInfo.cents != null)
    .slice()
    .sort((a, b) => a.priceInfo.cents - b.priceInfo.cents || ratingNumber(b.rating) - ratingNumber(a.rating));
  if (eur.length === 0) return null;
  if (!query) return eur[0];
  const pools = [
    eur.filter((p) => isRelevant(p.name, query) && !isAccessory(p.name, query)),
    eur.filter((p) => isRelevant(p.name, query)),
    eur.filter((p) => !isAccessory(p.name, query)),
    eur,
  ];
  for (const pool of pools) if (pool.length > 0) return pool[0];
  return eur[0];
}

function amazonAsin(url) {
  const m = String(url || "").match(/\/dp\/([A-Z0-9]{10})/i);
  return m ? m[1].toUpperCase() : null;
}

function ebayItemId(url) {
  const m = String(url || "").match(/\/itm\/(?:.*?\/)?(\d{9,})/);
  return m ? m[1] : null;
}

function normalizeName(name) {
  return String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 60);
}

/** Produkt-Schluessel fuer Bestpreis-Matching. ASIN/EAN = sicher, Name = Vermutung. */
function productKeyFor(product) {
  const asin = amazonAsin(product.url);
  if (asin) return { key: "asin:" + asin, confidence: "exact" };
  const ebay = ebayItemId(product.url);
  if (ebay) return { key: "ebay:" + ebay, confidence: "exact" };
  return { key: "name:" + normalizeName(product.name), confidence: "fuzzy" };
}

module.exports = {
  EU_DEFAULT_SHOPS,
  DE_DEFAULT_SHOPS,
  US_IMPORT_SHOPS,
  getShops,
  resolveShopIds,
  searchAll,
  toCents,
  parsePrice,
  pickWinner,
  isAccessory,
  isRelevant,
  fold,
  productKeyFor,
};
