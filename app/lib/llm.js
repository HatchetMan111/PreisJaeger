"use strict";

/**
 * LLM-Abstraktion. Provider: "none" (Standard, deterministisch, keine Cloud)
 * oder "openrouter" (optional per OPENROUTER_API_KEY).
 * Faellt das LLM aus, laeuft die Suche mit Roh-Query + regelbasierter Begruendung weiter.
 */

const config = require("./config");

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";

/** Sichere Ganzzahl: kaputte Config-Werte fallen auf den Default zurueck. */
function safeInt(v, def, lo, hi) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(Math.max(n, lo), hi);
}

function cfg() {
  return {
    provider: (config.get("LLM_PROVIDER") || "none").toLowerCase(),
    apiKey: config.get("OPENROUTER_API_KEY") || "",
    model: config.get("OPENROUTER_MODEL") || "openai/gpt-4o-mini",
    maxTokens: safeInt(config.get("OPENROUTER_MAX_TOKENS"), 400, 50, 8000),
    timeoutMs: safeInt(config.get("OPENROUTER_TIMEOUT_MS"), 20000, 1000, 120000),
  };
}

function modelName() {
  const c = cfg();
  return c.provider === "openrouter" && c.apiKey ? c.model : "none(rule-based)";
}

async function openrouterChat(system, user) {
  const c = cfg();
  let lastErr = null;
  // Pro Versuch ein eigener AbortController + Timer: der alte Code teilte
  // sich einen Timer ueber beide Versuche – nach einem Timeout war das
  // Signal bereits abgebrochen, der "Retry" konnte gar nicht mehr senden.
  // Wiederholt wird nur bei transienten Fehlern (Netz/5xx/429), nicht bei
  // 4xx (z. B. ungueltiger Key wuerde sonst doppelt so lange dauern).
  for (let attempt = 0; attempt < 2; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), c.timeoutMs);
    try {
      const res = await fetch(OPENROUTER_URL, {
        method: "POST",
        signal: ctrl.signal,
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + c.apiKey,
          "HTTP-Referer": "http://localhost:8090",
          "X-Title": "PreisJaeger",
        },
        body: JSON.stringify({
          model: c.model,
          max_tokens: c.maxTokens,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        }),
      });
      if (!res.ok) {
        const hint = await readErrorHint(res);
        const err = new Error("OpenRouter HTTP " + res.status + hint);
        err.status = res.status;
        throw err;
      }
      const data = await res.json();
      const text = data.choices && data.choices[0] && data.choices[0].message
        ? String(data.choices[0].message.content || "").trim()
        : "";
      if (!text) throw new Error("OpenRouter: leere Antwort");
      return text;
    } catch (err) {
      lastErr = err;
      const status = err.status || 0;
      const transient = !status || status >= 500 || status === 429;
      if (!transient || attempt === 1) throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

/** Fehlertext aus einer OpenRouter-Fehlerantwort lesen (kurz, fuer die UI). */
async function readErrorHint(res) {
  try {
    const data = await res.json();
    const msg = data && data.error && (data.error.message || data.error.code);
    return msg ? ": " + String(msg).slice(0, 120) : "";
  } catch (err) {
    return "";
  }
}

function ruleNormalize(query) {
  return String(query || "").replace(/\s+/g, " ").trim().slice(0, 120);
}

/** Natuerlichsprachige Eingabe -> kompakter Suchstring. */
async function normalize(query) {
  const c = cfg();
  const fallback = ruleNormalize(query);
  if (c.provider !== "openrouter" || !c.apiKey) return fallback;
  try {
    const out = await openrouterChat(
      "Extrahiere aus der Eingabe Produktname plus wichtigste Kernattribute (Marke, Modell). Antworte NUR mit dem kompakten Suchstring, ohne Anrede, ohne Adjektive.",
      String(query)
    );
    return out.split("\n")[0].trim().slice(0, 120) || fallback;
  } catch (err) {
    return fallback;
  }
}

/** 2-3 Saetze: warum ist das der Preissieger. */
async function summarize({ query, winner, count, isNewBest, best }) {
  const line = winner
    ? `Guenstigstes Angebot: ${winner.name} fuer ${winner.priceInfo.display} bei ${winner.shopProviderName} (${count} Treffer).`
    : `Keine kaufbaren Angebote fuer "${query}" gefunden (${count} Treffer).`;
  const bestLine = isNewBest
    ? " Das ist ein neuer Bestpreis."
    : best
      ? ` Bisheriger Bestpreis: ${best.display} (${best.at}).`
      : "";
  const fallback = (line + bestLine).trim();
  const c = cfg();
  if (!winner || c.provider !== "openrouter" || !c.apiKey) return fallback;
  try {
    const out = await openrouterChat(
      "Fasse in 2-3 deutschen Saetzen zusammen, warum das genannte Angebot der Preissieger ist. Erwaehne Versand/Zoll, falls USA-Import.",
      `Anfrage: ${query}\nGewinner: ${winner.name} | ${winner.priceInfo.display} | ${winner.shopProviderName} | ${winner.url}\nTreffer gesamt: ${count}${bestLine}`
    );
    return out || fallback;
  } catch (err) {
    return fallback;
  }
}

/** GET /models mit gegebenem (oder gespeichertem) Key; gemeinsamer Pfad fuer Test + Liste. */
async function fetchModels(apiKey, timeoutMs) {
  const key = (apiKey || cfg().apiKey || "").trim();
  if (!key) throw new Error("Kein API-Key vorhanden – erst Key eintragen (und speichern)");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 20000);
  try {
    const res = await fetch("https://openrouter.ai/api/v1/models", {
      signal: ctrl.signal,
      headers: { Authorization: "Bearer " + key },
    });
    if (!res.ok) throw new Error("OpenRouter HTTP " + res.status + " (Key ungueltig?)");
    const data = await res.json();
    return Array.isArray(data.data) ? data.data : [];
  } finally {
    clearTimeout(timer);
  }
}

/** Prueft einen OpenRouter-Key (fuer den Key-Test in den Einstellungen). */
async function testKey(apiKey) {
  const models = await fetchModels(apiKey, 15000);
  return { ok: true, models: models.length };
}

/**
 * Modell-Liste von OpenRouter (fuer das Dropdown in den Einstellungen).
 * `apiKey` darf der gerade eingetippte, noch nicht gespeicherte Key sein –
 * sonst muss man erst speichern, um ueberhaupt Modelle laden zu koennen.
 */
async function listModels(apiKey) {
  const models = await fetchModels(apiKey, 20000);
  return models.map((m) => ({ id: m.id, name: m.name || m.id }));
}

module.exports = { normalize, summarize, modelName, testKey, listModels };
