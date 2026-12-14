"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const db = require("../lib/db");
const config = require("../lib/config");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "preisjaeger-test-"));
db.open(path.join(tmpDir, "test.db"));
config.init(db.handle());

function fullRow(query, key, cents) {
  return {
    query,
    normalized_query: query,
    product_key: key,
    product_key_confidence: "exact",
    winner_name: "Produkt " + query,
    winner_price_cents: cents,
    winner_price_display: cents + " ct",
    winner_currency: "EUR",
    winner_url: "https://example.test",
    winner_shop: "Amazon",
    winner_is_us_import: 0,
    price_min_cents: null,
    price_max_cents: null,
    all_results_json: "[]",
    result_count: 1,
    source: "shops",
    model: "none(rule-based)",
    duration_ms: 10,
    error: null,
  };
}

test("config.set: kaputte Zahlen werden abgelehnt statt gespeichert", () => {
  assert.throws(() => config.set("SHOP_TIMEOUT_MS", "abc"), /Zahl/);
  assert.throws(() => config.set("SHOP_TIMEOUT_MS", "10"), /zwischen 5000 und 180000/);
  assert.throws(() => config.set("LLM_PROVIDER", "sonstwas"), /LLM_PROVIDER/);
  assert.throws(() => config.set("ENABLE_FALLBACK", "vielleicht"), /ENABLE_FALLBACK/);
  assert.throws(() => config.set("UNBEKANNT", "x"), /Unbekannter/);
});

test("config.set: gueltige Werte landen bereinigt in der DB", () => {
  config.set("SHOP_TIMEOUT_MS", "60000");
  assert.equal(config.get("SHOP_TIMEOUT_MS"), "60000");
  config.set("SHOP_IDS", "Amazon-DE, amazon-de, MyDealz");
  assert.equal(config.get("SHOP_IDS"), "amazon-de,mydealz");
  config.set("OPENROUTER_API_KEY", "sk-or-test1234");
  assert.equal(config.allMasked().OPENROUTER_API_KEY, "••••1234 (gesetzt)");
});

test("db: Preisstatistik liefert Tiefst- und Hoechstpreis", () => {
  db.insertSearch(fullRow("Widget A", "asin:B000000001", 1000));
  db.insertSearch(fullRow("Widget A", "asin:B000000001", 700));
  db.insertSearch(fullRow("Widget A", "asin:B000000001", 1500));
  const stats = db.getPriceStats("asin:B000000001");
  assert.equal(stats.low.cents, 700);
  assert.equal(stats.high.cents, 1500);
  assert.equal(stats.count, 3);
});

test("db.getHistory: LIKE-Sonderzeichen werden literal gesucht", () => {
  db.insertSearch(fullRow("100% Rabatt Aktion", null, null));
  db.insertSearch(fullRow("1000 Rabatt Aktion", null, null));
  const hits = db.getHistory(50, "100%");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].query, "100% Rabatt Aktion");
});

test("db: Fehlerzeilen sind im Verlauf sichtbar (error-Spalte)", () => {
  const row = fullRow("Kaputt-Produkt", null, null);
  row.error = "Shop down";
  row.result_count = 0;
  db.insertSearch(row);
  const hits = db.getHistory(50, "Kaputt-Produkt");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].error, "Shop down");
});

test.after(() => {
  try { db.handle().close(); } catch (err) { /* egal */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
