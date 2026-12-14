"use strict";

const express = require("express");
const path = require("path");
const db = require("./lib/db");
const config = require("./lib/config");
const shops = require("./lib/shops");
const llm = require("./lib/llm");
const fallback = require("./lib/fallback");

const PORT = parseInt(process.env.PORT || "8090", 10);
const HOST = process.env.HOST || "0.0.0.0";
const DB_PATH = process.env.DB_PATH || path.join(__dirname, "data", "searches.db");

function shopTimeoutMs() {
  const n = parseInt(config.get("SHOP_TIMEOUT_MS") || "40000", 10);
  return Number.isFinite(n) && n >= 5000 && n <= 180000 ? n : 40000;
}
const fallbackEnabled = () => String(config.get("ENABLE_FALLBACK") || "false").toLowerCase() === "true";

db.open(DB_PATH);
config.init(db.handle());

const app = express();
app.use(express.json({ limit: "256kb" }));
// Statische Dateien nicht aggressiv cachen: nach einem Update wuerde der
// Browser sonst die alte UI (index/app.js) weiterspielen.
app.use(express.static(path.join(__dirname, "public"), {
  setHeaders(res, filePath) {
    if (/\.(html|js|css)$/.test(filePath)) res.setHeader("Cache-Control", "no-cache");
  },
}));

app.get("/api/health", (req, res) => {
  let dbOk = true;
  try {
    db.handle().prepare("SELECT 1").get();
  } catch (err) {
    dbOk = false;
  }
  res.status(dbOk ? 200 : 503).json({
    ok: dbOk,
    version: require("./package.json").version,
    llm: llm.modelName(),
    db: dbOk ? "ok" : "fehler",
  });
});

app.get("/api/shops", (req, res) => {
  try {
    res.json({ shops: shops.getShops() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * "97" / "97,50" / "€ 97.00" -> { cents } | { cents: null } (leer) |
 * { cents: null, invalid: true } (nicht lesbar – wird als 400 gemeldet,
 * statt die Eingabe still zu ignorieren).
 */
function euroToCents(v) {
  const s = String(v == null ? "" : v).replace(/[€\s]/g, "").trim();
  if (!s) return { cents: null };
  if (!/^[\d.,]+$/.test(s)) return { cents: null, invalid: true };
  const cents = shops.toCents(s);
  return cents == null ? { cents: null, invalid: true } : { cents };
}

let searchRunning = false;

app.post("/api/search", async (req, res) => {
  const started = Date.now();
  const query = String((req.body && req.body.query) || "").trim().slice(0, 200);
  if (!query) return res.status(400).json({ error: "query fehlt" });
  // Nur eine Suche gleichzeitig: parallele Laeufe starten je Shop einen
  // Chromium-Kontext und sprengen auf dem 2-GB-LXC schnell den RAM.
  // (Der Stop-Button im Browser bricht nur den Client ab, nicht den Server.)
  if (searchRunning) {
    return res.status(409).json({ error: "Es laeuft bereits eine Suche – bitte warten oder stoppen." });
  }
  const minParsed = euroToCents(req.body && req.body.price_min);
  const maxParsed = euroToCents(req.body && req.body.price_max);
  if (minParsed.invalid || maxParsed.invalid) {
    return res.status(400).json({ error: "Preisbereich: bitte Zahlen wie 97 oder 97,50 eingeben." });
  }
  if (minParsed.cents != null && maxParsed.cents != null && minParsed.cents > maxParsed.cents) {
    return res.status(400).json({ error: "Mindestpreis ist groesser als der Maximalpreis." });
  }
  searchRunning = true;

  const save = (row) => db.insertSearch({ error: null, ...row });
  try {
    const normalized = await llm.normalize(query);
    const shopIds = shops.resolveShopIds(
      String(config.get("SHOP_IDS") || "").split(",").map((s) => s.trim()).filter(Boolean)
    );

    let { products, errors, timedOut } = await shops.searchAll(normalized, shopIds, shopTimeoutMs());
    let source = "shops";
    if (products.length === 0 && fallbackEnabled()) {
      const fb = await fallback.braveSearch(normalized);
      if (fb.products.length > 0) {
        products = fb.products;
        source = "brave";
      } else if (fb.error) {
        errors.push(fb.error);
      }
    }

    for (const p of products) {
      p.priceInfo = shops.parsePrice(p.price);
      // Zubehoer-Verdacht + USA-Import am Produkt markieren (UI zeigt Badges,
      // Verlauf-Detail liest die Flags aus dem gespeicherten JSON).
      p.isAccessory = shops.isAccessory(p.name, normalized);
      p.isUsImport = shops.US_IMPORT_SHOPS.has(p.shopProviderId);
    }

    // Optionaler Preisbereich (EUR): leer = nur guenstigster Preis insgesamt.
    const minCents = minParsed.cents;
    const maxCents = maxParsed.cents;
    const rangeActive = minCents != null || maxCents != null;
    const eurPriced = products.filter((p) => p.priceInfo.currency === "EUR" && p.priceInfo.cents != null);
    const inRange = eurPriced.filter((p) =>
      (minCents == null || p.priceInfo.cents >= minCents) &&
      (maxCents == null || p.priceInfo.cents <= maxCents));
    const outCount = eurPriced.length - inRange.length;
    const winner = inRange.length > 0 ? shops.pickWinner(inRange, normalized) : null;
    const winnerIsAccessory = winner ? shops.isAccessory(winner.name, normalized) : false;
    const key = winner ? shops.productKeyFor(winner) : { key: null, confidence: null };

    // Tiefst-/Hoechstpreis VOR dem Speichern lesen (nur fruehere Suchen).
    const stats = key.key ? db.getPriceStats(key.key) : null;
    const isNewBest = Boolean(
      winner && winner.priceInfo.cents != null &&
      (!stats || winner.priceInfo.cents < stats.low.cents)
    );

    const outOfRange = rangeActive && products.length > 0 && inRange.length === 0;
    let summary = await llm.summarize({
      query: normalized, winner, count: products.length, isNewBest, best: stats && stats.low,
    });
    if (outOfRange) {
      // Statt "Keine kaufbaren Angebote" (irrefuehrend, es gab Treffer).
      summary = `Kein Treffer im gewuenschten Preisbereich – ${eurPriced.length} Treffer mit EUR-Preis lagen ausserhalb.`;
    } else if (rangeActive && outCount > 0) {
      summary += ` ${outCount} Treffer lagen ausserhalb des Preisbereichs.`;
    }
    if (winnerIsAccessory) {
      summary += " Achtung: Der guenstigste Treffer wirkt wie Zubehoer.";
    }

    const id = save({
      query,
      normalized_query: normalized,
      product_key: key.key,
      product_key_confidence: key.confidence,
      winner_name: winner ? winner.name : null,
      winner_price_cents: winner ? winner.priceInfo.cents : null,
      winner_price_display: winner ? winner.priceInfo.display : null,
      winner_currency: winner ? winner.priceInfo.currency : null,
      winner_url: winner ? winner.url : null,
      winner_shop: winner ? winner.shopProviderName : null,
      winner_is_us_import: winner && shops.US_IMPORT_SHOPS.has(winner.shopProviderId) ? 1 : 0,
      price_min_cents: minCents,
      price_max_cents: maxCents,
      all_results_json: JSON.stringify(products),
      result_count: products.length,
      source,
      model: llm.modelName(),
      duration_ms: Date.now() - started,
    });

    searchRunning = false;
    res.json({
      id, query, normalized_query: normalized, winner, stats,
      is_new_best: isNewBest,
      winner_is_accessory: winnerIsAccessory,
      best_confidence: key.confidence,
      range: { min_cents: minCents, max_cents: maxCents, out_count: outCount, out_of_range: outOfRange },
      results: products, source,
      errors, timed_out: timedOut,
      summary, duration_ms: Date.now() - started,
    });
  } catch (err) {
    searchRunning = false;
    try {
      save({
        query, normalized_query: query, product_key: null, product_key_confidence: null,
        winner_name: null, winner_price_cents: null, winner_price_display: null,
        winner_currency: null, winner_url: null, winner_shop: null, winner_is_us_import: 0,
        price_min_cents: null, price_max_cents: null,
        all_results_json: "[]", result_count: 0, source: "shops",
        model: llm.modelName(), duration_ms: Date.now() - started,
        error: err.message.split("\n")[0],
      });
    } catch (dbErr) {
      /* Verlauf darf Suche nie blockieren */
    }
    res.status(500).json({ error: err.message.split("\n")[0] });
  }
});

app.get("/api/history", (req, res) => {
  const history = db.getHistory(req.query.limit, req.query.q).map((r) => ({
    ...r,
    winner_is_accessory: r.winner_name ? shops.isAccessory(r.winner_name, r.normalized_query || r.query) : false,
  }));
  res.json({ history });
});

app.get("/api/history/export", (req, res) => {
  const format = String(req.query.format || "json").toLowerCase();
  // Gleicher Filter wie die Verlaufstabelle, sonst exportiert der CSV-Link
  // still alles (inkl. ungefilterter 500 Zeilen).
  const rows = db.getHistory(500, req.query.q);
  const stamp = new Date().toISOString().slice(0, 10);
  if (format === "csv") {
    const head = "id,created_at,query,normalized_query,winner_name,winner_price_display,winner_shop,source,duration_ms,error";
    // CSV-Formel-Injection abwehren: Zellen, die mit =,+,-,@ beginnen,
    // wuerde Excel sonst als Formel ausfuehren.
    const esc = (v) => {
      let s = String(v == null ? "" : v);
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return `"${s.replace(/"/g, '""')}"`;
    };
    const lines = rows.map((r) => [r.id, r.created_at, r.query, r.normalized_query,
      r.winner_name, r.winner_price_display, r.winner_shop, r.source, r.duration_ms, r.error].map(esc).join(","));
    res.type("text/csv");
    res.setHeader("Content-Disposition", `attachment; filename="preisjaeger-verlauf-${stamp}.csv"`);
    res.send(head + "\n" + lines.join("\n"));
    return;
  }
  res.setHeader("Content-Disposition", `attachment; filename="preisjaeger-verlauf-${stamp}.json"`);
  res.json({ history: rows });
});

app.get("/api/history/:id", (req, res) => {
  const row = db.getById(req.params.id);
  if (!row) return res.status(404).json({ error: "nicht gefunden" });
  let results = [];
  try { results = JSON.parse(row.all_results_json); } catch (err) { /* altes Format */ }
  // Flags fuer alte DB-Eintraege (ohne isAccessory im JSON) nachziehen.
  for (const p of results) {
    if (p && p.isAccessory === undefined) {
      p.isAccessory = shops.isAccessory(p.name, row.normalized_query || row.query);
    }
    if (p && p.isUsImport === undefined) {
      p.isUsImport = shops.US_IMPORT_SHOPS.has(p.shopProviderId);
    }
  }
  const stats = row.product_key ? db.getPriceStats(row.product_key) : null;
  res.json({
    ...row,
    results,
    stats,
    winner_is_accessory: row.winner_name
      ? shops.isAccessory(row.winner_name, row.normalized_query || row.query)
      : false,
  });
});

app.get("/api/settings", (req, res) => {
  res.json({ settings: config.allMasked(), shop_defaults: shops.DE_DEFAULT_SHOPS });
});

app.post("/api/settings", (req, res) => {
  try {
    const { key, value } = req.body || {};
    config.set(key, value);
    res.json({ ok: true, settings: config.allMasked() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/settings/test-openrouter", async (req, res) => {
  try {
    res.json(await llm.testKey((req.body && req.body.apiKey) || ""));
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message.split("\n")[0] });
  }
});

async function handleListModels(req, res) {
  try {
    // Key aus dem Body (noch nicht gespeichert) statt nur aus der DB –
    // der Key gehoert nicht in die URL (Logs/Referer).
    const apiKey = (req.body && req.body.apiKey) || "";
    res.json({ models: await llm.listModels(apiKey) });
  } catch (err) {
    res.status(400).json({ error: err.message.split("\n")[0] });
  }
}
app.get("/api/settings/openrouter-models", handleListModels);
app.post("/api/settings/openrouter-models", handleListModels);

// API-404 + JSON-Fehlerhandler: kaputte JSON-Bodies duerfen nicht die
// HTML-Fehlerseite von Express liefern (das Frontend kann kein HTML parsen
// und zeigt dann nur "Unexpected token <").
app.use("/api", (req, res) => {
  res.status(404).json({ error: "API-Endpunkt nicht gefunden: " + req.method + " " + req.path });
});
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err && err.type === "entity.parse.failed") {
    return res.status(400).json({ error: "Ungueltiges JSON im Request-Body." });
  }
  if (err && err instanceof SyntaxError) {
    return res.status(400).json({ error: "Ungueltiges JSON im Request-Body." });
  }
  console.error("Serverfehler:", err);
  return res.status(500).json({ error: "Interner Serverfehler" });
});

const server = app.listen(PORT, HOST, () => {
  console.log(`PreisJaeger lauscht auf http://${HOST}:${PORT} (llm=${llm.modelName()})`);
});
server.on("error", (err) => {
  console.error("Konnte nicht starten:", err.message);
  process.exit(1);
});
