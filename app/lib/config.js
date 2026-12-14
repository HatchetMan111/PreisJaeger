"use strict";

/**
 * Laufzeit-Konfiguration: SQLite-Tabelle `settings` schlaegt .env.
 * Beim ersten Start werden .env-Werte als Defaults importiert.
 * Die Einstellungs-Seite der Web UI schreibt hierher (kein Neustart noetig).
 */

const KEYS = [
  "LLM_PROVIDER",
  "OPENROUTER_API_KEY",
  "OPENROUTER_MODEL",
  "OPENROUTER_MAX_TOKENS",
  "OPENROUTER_TIMEOUT_MS",
  "ENABLE_FALLBACK",
  "BRAVE_API_KEY",
  "BRAVE_TIMEOUT_MS",
  "SHOP_IDS",
  "SHOP_TIMEOUT_MS",
];

let db = null;

function init(database) {
  db = database;
  db.exec(`CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL DEFAULT '',
    updated_at DATETIME DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`);
  const cur = Object.fromEntries(
    db.prepare("SELECT key, value FROM settings").all().map((r) => [r.key, r.value])
  );
  const seed = {
    LLM_PROVIDER: "none",
    OPENROUTER_API_KEY: "",
    OPENROUTER_MODEL: "openai/gpt-4o-mini",
    OPENROUTER_MAX_TOKENS: "400",
    OPENROUTER_TIMEOUT_MS: "20000",
    ENABLE_FALLBACK: "false",
    BRAVE_API_KEY: "",
    BRAVE_TIMEOUT_MS: "15000",
    SHOP_IDS: "",
    SHOP_TIMEOUT_MS: "40000",
  };
  const ins = db.prepare("INSERT INTO settings(key, value) VALUES(?, ?)");
  for (const [k, def] of Object.entries(seed)) {
    if (!(k in cur)) {
      const envVal = process.env[k];
      ins.run(k, envVal != null && envVal !== "" ? String(envVal) : def);
    }
  }
}

/** Auch vor init() nutzbar (dann .env-Fallback). */
function get(key) {
  if (db) {
    const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
    if (row) return row.value;
  }
  return process.env[key] || "";
}

const INT_RANGES = {
  SHOP_TIMEOUT_MS: [5000, 180000],
  OPENROUTER_TIMEOUT_MS: [1000, 120000],
  BRAVE_TIMEOUT_MS: [1000, 120000],
  OPENROUTER_MAX_TOKENS: [50, 8000],
};

/**
 * Werte validieren, bevor sie in die DB landen: ein kaputter Wert (z. B.
 * SHOP_TIMEOUT_MS="abc") wuerde sonst still jede Suche sofort timeouten
 * lassen (parseInt -> NaN -> setTimeout(0)). Wirft mit deutscher Meldung.
 */
function validate(key, value) {
  const v = String(value == null ? "" : value).trim();
  if (v.length > 500) throw new Error(key + ": Wert zu lang (max. 500 Zeichen)");
  if (key in INT_RANGES) {
    if (!/^\d+$/.test(v)) throw new Error(key + ": bitte eine Zahl in Millisekunden eingeben");
    const [lo, hi] = INT_RANGES[key];
    const n = parseInt(v, 10);
    if (n < lo || n > hi) throw new Error(`${key}: Wert muss zwischen ${lo} und ${hi} liegen`);
    return String(n);
  }
  if (key === "LLM_PROVIDER") {
    const low = v.toLowerCase();
    if (low !== "none" && low !== "openrouter") {
      throw new Error("LLM_PROVIDER: nur 'none' oder 'openrouter' erlaubt");
    }
    return low;
  }
  if (key === "ENABLE_FALLBACK") {
    const low = v.toLowerCase();
    if (low !== "true" && low !== "false") {
      throw new Error("ENABLE_FALLBACK: nur 'true' oder 'false' erlaubt");
    }
    return low;
  }
  if (key === "SHOP_IDS") {
    if (!v) return "";
    const parts = v.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    for (const p of parts) {
      if (!/^[a-z0-9-]+$/.test(p)) throw new Error("SHOP_IDS: ungueltige Shop-ID '" + p + "'");
    }
    return [...new Set(parts)].join(",");
  }
  if (key.includes("KEY")) {
    if (/\s/.test(v)) throw new Error(key + ": Key darf keine Leerzeichen enthalten");
    return v;
  }
  if (key === "OPENROUTER_MODEL") {
    if (v && /\s/.test(v)) throw new Error("OPENROUTER_MODEL: darf keine Leerzeichen enthalten");
    return v;
  }
  return v;
}

function set(key, value) {
  if (!db) throw new Error("Config-Store nicht initialisiert");
  if (!KEYS.includes(key)) throw new Error("Unbekannter Einstellungs-Key: " + key);
  const clean = validate(key, value);
  db.prepare(`INSERT INTO settings(key, value, updated_at)
    VALUES(?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`).run(key, clean);
}

function mask(value) {
  const v = String(value || "");
  if (!v) return "";
  if (v.length <= 8) return "•••• (gesetzt)";
  return "••••" + v.slice(-4) + " (gesetzt)";
}

function allMasked() {
  const out = {};
  for (const k of KEYS) out[k] = k.includes("KEY") ? mask(get(k)) : get(k);
  return out;
}

module.exports = { KEYS, init, get, set, validate, allMasked };
