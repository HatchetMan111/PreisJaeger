"use strict";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[c]));

function fmtDate(iso) {
  if (!iso) return "–";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString("de-DE");
}

function fmtDuration(ms) {
  return ((ms || 0) / 1000).toFixed(1) + " s";
}

/** Preis einer Ergebnis-Karte: formatierte Anzeige, sonst Rohtext. */
function priceText(p) {
  return (p.priceInfo && p.priceInfo.display) || p.price || "–";
}

function switchTab(which) {
  for (const t of ["search", "history", "settings"]) {
    $("tab-" + t).classList.toggle("active", which === t);
    $("tab-" + t).setAttribute("aria-selected", which === t ? "true" : "false");
    $("view-" + t).classList.toggle("hidden", which !== t);
  }
  if (which === "history") loadHistory();
  if (which === "settings") loadSettings();
}
$("tab-search").onclick = () => switchTab("search");
$("tab-history").onclick = () => switchTab("history");
$("tab-settings").onclick = () => switchTab("settings");

let searchAbort = null;

/** Client-Vorabprüfung der Preis-Felder (Server validiert nochmal, 400er). */
function parsePriceInput(el) {
  const raw = el.value.trim();
  el.classList.remove("invalid");
  if (!raw) return { ok: true, cents: null };
  const cleaned = raw.replace(/[€\s]/g, "");
  if (!/^[\d.,]+$/.test(cleaned)) {
    el.classList.add("invalid");
    return { ok: false };
  }
  let t = cleaned;
  if (t.includes(",") && t.includes(".")) {
    t = t.lastIndexOf(",") > t.lastIndexOf(".") ? t.replace(/\./g, "").replace(",", ".") : t.replace(/,/g, "");
  } else if (t.includes(",")) {
    t = t.replace(/\./g, "").replace(",", ".");
  }
  const v = Math.round(parseFloat(t) * 100);
  if (!Number.isFinite(v)) {
    el.classList.add("invalid");
    return { ok: false };
  }
  return { ok: true, cents: v };
}

function productBadges(p, isWinner) {
  let b = "";
  if (isWinner) b += `<span class="badge win">Preissieger</span>`;
  if (p.isAccessory) b += `<span class="badge acc">vermutlich Zubehör</span>`;
  if (p.isUsImport || ["amazon-com", "ebay-com", "pepperdeals"].includes(p.shopProviderId)) {
    b += `<span class="badge us">USA-Import: ggf. Versand + Zoll</span>`;
  }
  return b;
}

$("search-form").onsubmit = async (e) => {
  e.preventDefault();
  const q = $("q").value.trim();
  if (!q) return;
  const pmin = parsePriceInput($("pmin"));
  const pmax = parsePriceInput($("pmax"));
  if (!pmin.ok || !pmax.ok) {
    $("status").textContent = "Preisbereich: bitte Zahlen wie 97 oder 97,50 eingeben.";
    return;
  }
  if (pmin.cents != null && pmax.cents != null && pmin.cents > pmax.cents) {
    $("pmin").classList.add("invalid");
    $("pmax").classList.add("invalid");
    $("status").textContent = "Mindestpreis ist größer als der Maximalpreis.";
    return;
  }
  if (searchAbort) searchAbort.abort();
  const ctrl = new AbortController();
  searchAbort = ctrl;
  $("stop").classList.remove("hidden");
  $("go").disabled = true;
  $("status").textContent = "Suche läuft …";
  $("warnings").classList.add("hidden");
  $("warnings").innerHTML = "";
  $("summary").classList.add("hidden");
  $("winner").classList.add("hidden");
  $("results").innerHTML = "";
  try {
    const res = await fetch("/api/search", {
      method: "POST",
      signal: ctrl.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: q, price_min: $("pmin").value, price_max: $("pmax").value }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || ("Fehler (HTTP " + res.status + ")"));
    let status = `${d.results.length} Treffer in ${fmtDuration(d.duration_ms)} · Quelle: ${d.source}`;
    if (d.range && d.range.out_of_range) status += " · kein Treffer im Preisbereich";
    else if (d.range && d.range.out_count > 0) status += ` · ${d.range.out_count} außerhalb des Bereichs`;
    $("status").textContent = status;

    // Shop-Fehler/Timeouts nicht verschlucken – sonst wirken wenige
    // Treffer wie "der Shop hat nichts", obwohl er abgestuerzt ist.
    const warnItems = [...(d.errors || [])];
    if (d.timed_out) warnItems.push("Mindestens ein Shop hat das Zeitlimit erreicht – die Liste kann unvollständig sein.");
    if (warnItems.length > 0) {
      $("warnings").innerHTML = `<b>Hinweise zur Suche:</b><ul>${warnItems.map((w) => `<li>${esc(w)}</li>`).join("")}</ul>`;
      $("warnings").classList.remove("hidden");
    }

    $("summary").innerHTML = `<div class="card">${esc(d.summary)}</div>`;
    $("summary").classList.remove("hidden");

    if (d.winner) {
      let bestHtml = "";
      if (d.is_new_best) {
        bestHtml = `<span class="badge best">Neuer Bestpreis!</span>`;
      }
      if (d.winner_is_accessory) {
        bestHtml += `<span class="badge acc">Günstigster Treffer wirkt wie Zubehör</span>`;
      }
      if (d.winner.isUsImport) {
        bestHtml += `<span class="badge us">USA-Import: ggf. Versand + Zoll</span>`;
      }
      if (d.stats) {
        bestHtml += `<div class="mut">Tiefstpreis: <b>${esc(d.stats.low.display)}</b> (${esc(fmtDate(d.stats.low.at))}) · ` +
          `Höchstpreis: <b>${esc(d.stats.high.display)}</b> (${esc(fmtDate(d.stats.high.at))}) · aus ${d.stats.count} Suchen` +
          (d.best_confidence === "fuzzy" ? ` · <span class="mut">vermutlich gleiches Produkt</span>` : "") + `</div>`;
      }
      $("winner").innerHTML = `<div class="card winner">
        <span class="badge win">Preissieger</span>${bestHtml}
        <div class="price">${esc(priceText(d.winner))}</div>
        <div><a href="${esc(d.winner.url)}" target="_blank" rel="noopener">${esc(d.winner.name)}</a></div>
        <div class="mut">${esc(d.winner.shopProviderName)}</div>
      </div>`;
      $("winner").classList.remove("hidden");
    }

    // Nach Preis sortiert anzeigen (EUR mit Preis zuerst), Gewinner markieren.
    const sorted = [...d.results].sort((a, b) => {
      const ca = a.priceInfo && a.priceInfo.cents;
      const cb = b.priceInfo && b.priceInfo.cents;
      if (ca == null && cb == null) return 0;
      if (ca == null) return 1;
      if (cb == null) return -1;
      return ca - cb;
    });
    $("results").innerHTML = sorted.map((p) => {
      const isWinner = d.winner && p.url === d.winner.url && p.name === d.winner.name;
      return `<div class="card${isWinner ? " is-winner" : ""}">
      ${productBadges(p, isWinner)}
      <div class="price">${esc(priceText(p))}</div>
      <div><a href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.name)}</a></div>
      <div class="mut">${esc(p.shopProviderName || "")}${p.rating ? " · ★ " + esc(p.rating) : ""}</div>
    </div>`;
    }).join("") || `<div class="mut">Keine Treffer.</div>`;
  } catch (err) {
    if (err.name === "AbortError") {
      $("status").textContent = "Suche abgebrochen (Server-Lauf landet ggf. trotzdem im Verlauf).";
    } else {
      $("status").textContent = "Fehler: " + err.message;
    }
  } finally {
    // Nur aufraeumen, wenn dieser Lauf noch der aktive ist – sonst
    // wuerde der abgebrochene alte Lauf den Stop-Button des neuen
    // Laufs (und dessen Sperre) wegputzen.
    if (searchAbort === ctrl) {
      searchAbort = null;
      $("stop").classList.add("hidden");
      $("go").disabled = false;
    }
  }
};

$("stop").onclick = () => {
  if (searchAbort) searchAbort.abort();
};

function syncExportLinks() {
  const q = $("hq").value.trim();
  const suffix = q ? "&q=" + encodeURIComponent(q) : "";
  $("export-csv").href = "/api/history/export?format=csv" + suffix;
  $("export-json").href = "/api/history/export?format=json" + suffix;
}

async function loadHistory() {
  const q = $("hq").value.trim();
  syncExportLinks();
  $("history-status").textContent = "Lade Verlauf …";
  try {
    const res = await fetch("/api/history?limit=100" + (q ? "&q=" + encodeURIComponent(q) : ""));
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || "Verlauf konnte nicht geladen werden");
    const rows = d.history || [];
    $("history-status").textContent = rows.length === 0
      ? "Keine Suchen gefunden."
      : rows.length + " Suchen" + (q ? ` für „${q}“` : "") + " – Zeile anklicken für Details.";
    $("history-body").innerHTML = rows.map((r) => {
      const flags = [];
      if (r.error) flags.push(`<span class="badge err">Fehler</span>`);
      if (r.winner_is_accessory) flags.push(`<span class="badge acc">Zubehör?</span>`);
      return `<tr data-id="${r.id}">
        <td>${esc(fmtDate(r.created_at))}</td><td>${esc(r.query)} ${flags.join(" ")}</td>
        <td>${esc(r.winner_name || "–")}</td><td>${esc(r.winner_price_display || "–")}</td>
        <td>${esc(r.source)}</td><td>${fmtDuration(r.duration_ms)}</td>
      </tr>`;
    }).join("") || `<tr class="empty-row"><td colspan="6" class="mut">Noch keine Suchen – oben einfach ein Produkt suchen.</td></tr>`;
    document.querySelectorAll("#history-body tr[data-id]").forEach((tr) => {
      tr.onclick = () => showDetail(tr.dataset.id);
    });
  } catch (err) {
    $("history-status").textContent = "Fehler beim Laden: " + err.message;
    $("history-body").innerHTML = "";
  }
}
$("hsearch").onclick = loadHistory;
$("hq").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    loadHistory();
  }
});
let historyTimer = null;
$("hq").addEventListener("input", () => {
  clearTimeout(historyTimer);
  historyTimer = setTimeout(loadHistory, 350);
});

async function saveSetting(key, value) {
  const res = await fetch("/api/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key, value }),
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(d.error || ("Speichern fehlgeschlagen (HTTP " + res.status + ")"));
  return d.settings;
}

async function loadSettings() {
  const [sres, shopsRes] = await Promise.all([fetch("/api/settings"), fetch("/api/shops")]);
  const { settings: s, shop_defaults } = await sres.json();
  const { shops } = await shopsRes.json();
  $("s-provider").value = s.LLM_PROVIDER || "none";
  const sel = $("s-or-model");
  const savedModel = s.OPENROUTER_MODEL || "";
  if (savedModel && ![...sel.options].some((o) => o.value === savedModel)) {
    const opt = document.createElement("option");
    opt.value = savedModel;
    opt.textContent = savedModel + " (gespeichert)";
    sel.appendChild(opt);
  }
  sel.value = savedModel;
  $("s-or-hint").textContent = s.OPENROUTER_API_KEY
    ? "Gespeichert: " + s.OPENROUTER_API_KEY + " (Feld leer lassen = behalten)" : "Kein Key gespeichert.";
  $("s-timeout").value = s.SHOP_TIMEOUT_MS || "40000";
  $("s-fb").checked = s.ENABLE_FALLBACK === "true";
  $("s-brave-hint").textContent = s.BRAVE_API_KEY
    ? "Gespeichert: " + s.BRAVE_API_KEY + " (Feld leer lassen = behalten)" : "Kein Key gespeichert.";
  const active = (s.SHOP_IDS || "").split(",").map((x) => x.trim()).filter(Boolean);
  const check = (id) => active.length === 0 ? shop_defaults.includes(id) : active.includes(id);
  $("s-shops").innerHTML = shops.map((sh) => `<label><input type="checkbox" data-shop="${esc(sh.id)}"${check(sh.id) ? " checked" : ""}>${esc(sh.name)}</label>`).join("");
}

$("s-save-llm").onclick = async () => {
  try {
    await saveSetting("LLM_PROVIDER", $("s-provider").value);
    if ($("s-or-key").value) await saveSetting("OPENROUTER_API_KEY", $("s-or-key").value);
    await saveSetting("OPENROUTER_MODEL", $("s-or-model").value.trim() || "openai/gpt-4o-mini");
    $("s-or-key").value = "";
    $("s-llm-status").textContent = "Gespeichert.";
    loadSettings();
  } catch (err) { $("s-llm-status").textContent = "Fehler: " + err.message; }
};

$("s-test-llm").onclick = async () => {
  $("s-llm-status").textContent = "Teste …";
  try {
    const res = await fetch("/api/settings/test-openrouter", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey: $("s-or-key").value }),
    });
    const d = await res.json().catch(() => ({}));
    $("s-llm-status").textContent = res.ok
      ? `Key ok (${d.models} Modelle verfügbar).` : "Fehler: " + (d.error || "unbekannt");
  } catch (err) { $("s-llm-status").textContent = "Fehler: " + err.message; }
};

$("s-save-shops").onclick = async () => {
  $("s-shops-status").textContent = "Speichere …";
  try {
    const ids = [...document.querySelectorAll("#s-shops input[data-shop]:checked")].map((c) => c.dataset.shop);
    await saveSetting("SHOP_IDS", ids.join(","));
    await saveSetting("SHOP_TIMEOUT_MS", $("s-timeout").value);
    $("s-shops-status").textContent = "Gespeichert.";
    loadSettings();
  } catch (err) {
    $("s-shops-status").textContent = "Fehler: " + err.message;
  }
};

$("s-save-fb").onclick = async () => {
  $("s-fb-status").textContent = "Speichere …";
  try {
    await saveSetting("ENABLE_FALLBACK", $("s-fb").checked ? "true" : "false");
    if ($("s-brave-key").value) await saveSetting("BRAVE_API_KEY", $("s-brave-key").value);
    $("s-brave-key").value = "";
    $("s-fb-status").textContent = "Gespeichert.";
    loadSettings();
  } catch (err) {
    $("s-fb-status").textContent = "Fehler: " + err.message;
  }
};

$("s-load-models").onclick = async () => {
  $("s-llm-status").textContent = "Lade Modelle …";
  try {
    // Eingetippter (noch nicht gespeicherter) Key wird mitgeschickt –
    // sonst muesste man erst speichern, um ueberhaupt laden zu koennen.
    const res = await fetch("/api/settings/openrouter-models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey: $("s-or-key").value }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || "unbekannt");
    const sel = $("s-or-model");
    const keep = sel.value;
    sel.innerHTML = "";
    for (const m of d.models) {
      const opt = document.createElement("option");
      opt.value = m.id;
      opt.textContent = m.name;
      sel.appendChild(opt);
    }
    if (keep && [...sel.options].some((o) => o.value === keep)) sel.value = keep;
    $("s-llm-status").textContent = `${d.models.length} Modelle geladen – direkt wählen (tippen zum Springen).`;
  } catch (err) { $("s-llm-status").textContent = "Fehler: " + err.message; }
};

async function showDetail(id) {
  document.querySelectorAll("#history-body tr").forEach((tr) => {
    tr.classList.toggle("selected", tr.dataset.id === String(id));
  });
  try {
    const res = await fetch("/api/history/" + id);
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || "Details konnten nicht geladen werden");
    const stats = d.stats
      ? `<p><span class="badge best">Tiefstpreis: ${esc(d.stats.low.display)} (${esc(fmtDate(d.stats.low.at))})</span> ` +
        `<span class="badge src">Höchstpreis: ${esc(d.stats.high.display)} (${esc(fmtDate(d.stats.high.at))})</span> ` +
        `<span class="mut">aus ${d.stats.count} Suchen</span></p>` : "";
    const errorBox = d.error
      ? `<p><span class="badge err">Fehler</span> <span class="mut">${esc(d.error)}</span></p>` : "";
    const winnerFlags = [];
    if (d.winner_is_accessory) winnerFlags.push(`<span class="badge acc">Gewinner wirkt wie Zubehör</span>`);
    if (d.winner_is_us_import) winnerFlags.push(`<span class="badge us">USA-Import: ggf. Versand + Zoll</span>`);
    const results = [...(d.results || [])].sort((a, b) => {
      const ca = a.priceInfo && a.priceInfo.cents;
      const cb = b.priceInfo && b.priceInfo.cents;
      if (ca == null && cb == null) return 0;
      if (ca == null) return 1;
      if (cb == null) return -1;
      return ca - cb;
    });
    $("detail").innerHTML = `<div class="card"><h3>${esc(d.query)}</h3>
    <p class="mut">Normalisiert: ${esc(d.normalized_query)} · ${esc(fmtDate(d.created_at))} · Quelle: ${esc(d.source || "–")} · Dauer: ${fmtDuration(d.duration_ms)}</p>
    ${errorBox}
    ${winnerFlags.length ? `<p>${winnerFlags.join(" ")}</p>` : ""}
    ${stats}
    ${results.map((p) => `<p><b>${esc(priceText(p))}</b>
    – <a href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.name)}</a>
    <span class="mut">(${esc(p.shopProviderName || "")})</span>
    ${p.isAccessory ? `<span class="badge acc">Zubehör?</span>` : ""}
    ${p.isUsImport ? `<span class="badge us">USA-Import</span>` : ""}</p>`).join("") || `<p class="mut">Keine gespeicherten Treffer zu dieser Suche.</p>`}
  </div>`;
    $("detail").classList.remove("hidden");
    $("detail").scrollIntoView({ block: "nearest" });
  } catch (err) {
    $("detail").innerHTML = `<div class="card"><p class="mut">Fehler: ${esc(err.message)}</p></div>`;
    $("detail").classList.remove("hidden");
  }
}
