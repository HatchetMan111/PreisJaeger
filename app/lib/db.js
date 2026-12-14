"use strict";

const Database = require("better-sqlite3");
const fs = require("fs");
const path = require("path");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS searches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  query TEXT NOT NULL,
  normalized_query TEXT NOT NULL,
  product_key TEXT,
  product_key_confidence TEXT,
  winner_name TEXT,
  winner_price_cents INTEGER,
  winner_price_display TEXT,
  winner_currency TEXT,
  winner_url TEXT,
  winner_shop TEXT,
  winner_is_us_import INTEGER DEFAULT 0,
  all_results_json TEXT NOT NULL DEFAULT '[]',
  result_count INTEGER DEFAULT 0,
  source TEXT DEFAULT 'shops',
  model TEXT,
  duration_ms INTEGER,
  error TEXT,
  created_at DATETIME DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_searches_created ON searches(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_searches_product ON searches(product_key, winner_price_cents);
`;

let db = null;

function open(dbPath) {
  const dir = path.dirname(dbPath);
  fs.mkdirSync(dir, { recursive: true });
  db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.exec(SCHEMA);
  // Migration fuer bestehende DBs (CREATE TABLE IF NOT EXISTS greift dort nicht)
  const cols = db.prepare("PRAGMA table_info(searches)").all().map((c) => c.name);
  if (!cols.includes("price_min_cents")) db.exec("ALTER TABLE searches ADD COLUMN price_min_cents INTEGER");
  if (!cols.includes("price_max_cents")) db.exec("ALTER TABLE searches ADD COLUMN price_max_cents INTEGER");
  return db;
}

let insertStmt = null;

function insertSearch(row) {
  if (!insertStmt) {
    insertStmt = db.prepare(`INSERT INTO searches
    (query, normalized_query, product_key, product_key_confidence, winner_name,
     winner_price_cents, winner_price_display, winner_currency, winner_url, winner_shop,
     winner_is_us_import, price_min_cents, price_max_cents,
     all_results_json, result_count, source, model, duration_ms, error)
    VALUES (@query, @normalized_query, @product_key, @product_key_confidence, @winner_name,
     @winner_price_cents, @winner_price_display, @winner_currency, @winner_url, @winner_shop,
     @winner_is_us_import, @price_min_cents, @price_max_cents,
     @all_results_json, @result_count, @source, @model, @duration_ms, @error)`);
  }
  return insertStmt.run(row).lastInsertRowid;
}

/** Tiefst- und Höchstpreis je Produkt über alle bisherigen Suchen (fürs Preisgefühl). */
function getPriceStats(productKey) {
  if (!productKey) return null;
  const sel = `SELECT winner_price_cents AS cents, winner_price_display AS display,
      winner_url AS url, winner_shop AS shop, winner_name AS name, created_at AS at
    FROM searches WHERE product_key = ? AND winner_price_cents IS NOT NULL`;
  const low = db.prepare(sel + " ORDER BY winner_price_cents ASC, created_at ASC LIMIT 1").get(productKey);
  if (!low) return null;
  const high = db.prepare(sel + " ORDER BY winner_price_cents DESC, created_at DESC LIMIT 1").get(productKey);
  const { n } = db.prepare(`SELECT COUNT(*) AS n FROM searches
    WHERE product_key = ? AND winner_price_cents IS NOT NULL`).get(productKey);
  return { low, high: high || low, count: n };
}

function getHistory(limit, q) {
  const lim = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 500);
  const term = String(q == null ? "" : q).trim();
  const cols = `id, query, normalized_query, winner_name, winner_price_display,
      winner_shop, source, duration_ms, created_at, error`;
  if (term) {
    // LIKE-Sonderzeichen im Suchbegriff escapen, sonst matcht "%" alles
    // und "_" genau ein beliebiges Zeichen.
    const escTerm = "%" + term.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
    return db.prepare(`SELECT ${cols}
      FROM searches WHERE query LIKE ? ESCAPE '\\' OR normalized_query LIKE ? ESCAPE '\\'
        OR winner_name LIKE ? ESCAPE '\\'
      ORDER BY created_at DESC, id DESC LIMIT ?`).all(escTerm, escTerm, escTerm, lim);
  }
  return db.prepare(`SELECT ${cols}
    FROM searches ORDER BY created_at DESC, id DESC LIMIT ?`).all(lim);
}

function getById(id) {
  return db.prepare("SELECT * FROM searches WHERE id = ?").get(id) || null;
}

module.exports = { open, handle: () => db, insertSearch, getPriceStats, getHistory, getById };
