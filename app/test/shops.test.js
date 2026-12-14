"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const shops = require("../lib/shops");

function eur(name, cents, extra) {
  return {
    name,
    url: (extra && extra.url) || "https://example.test/p",
    rating: (extra && extra.rating) || "",
    priceInfo: { cents, currency: "EUR", display: cents + " ct" },
  };
}

test("toCents: deutsches und englisches Format", () => {
  assert.equal(shops.toCents("1.234,56"), 123456);
  assert.equal(shops.toCents("97,00"), 9700);
  assert.equal(shops.toCents("71.38"), 7138);
  assert.equal(shops.toCents("97"), 9700);
  assert.equal(shops.toCents("abc"), null);
});

test("parsePrice: Waehrungen erkennen", () => {
  assert.deepEqual(shops.parsePrice("€ 97,00").cents, 9700);
  assert.equal(shops.parsePrice("97,00 €").currency, "EUR");
  assert.equal(shops.parsePrice("EUR 71.38").cents, 7138);
  assert.equal(shops.parsePrice("£ 10.00").currency, "GBP");
  assert.equal(shops.parsePrice("$ 12.99").currency, "USD");
  assert.equal(shops.parsePrice("Preis auf Anfrage").cents, null);
});

test("pickWinner: guenstigster EUR-Preis gewinnt", () => {
  const w = shops.pickWinner([eur("A", 500), eur("B", 300)], "A B");
  assert.equal(w.name, "B");
});

test("pickWinner: Zubehoer gewinnt nicht gegen das Geraet", () => {
  const q = "Ubiquiti UXG-Lite";
  const w = shops.pickWinner([
    eur("Wandhalterung fuer Ubiquiti UXG-Lite", 999),
    eur("Ubiquiti UXG-Lite Gateway", 8900),
  ], q);
  assert.equal(w.name, "Ubiquiti UXG-Lite Gateway");
});

test("pickWinner: fremdes Billigprodukt gewinnt nicht", () => {
  const q = "Ubiquiti UXG-Lite";
  const w = shops.pickWinner([
    eur("USB-C Kabel 2m", 499),
    eur("Ubiquiti UXG-Lite Gateway", 8900),
  ], q);
  assert.equal(w.name, "Ubiquiti UXG-Lite Gateway");
});

test("pickWinner: nur Zubehoer -> Zubehoer als Fallback", () => {
  const q = "Ubiquiti UXG-Lite";
  const w = shops.pickWinner([eur("Wandhalterung fuer Ubiquiti UXG-Lite", 999)], q);
  assert.equal(w.name, "Wandhalterung fuer Ubiquiti UXG-Lite");
  assert.equal(shops.isAccessory(w.name, q), true);
});

test("isAccessory: greift nicht, wenn Zubehoer gesucht war", () => {
  assert.equal(shops.isAccessory("iPhone 15 Huelle", "iPhone 15 Hülle"), false);
  assert.equal(shops.isAccessory("iPhone 15 Huelle", "iPhone 15"), true);
  assert.equal(shops.isAccessory("Ubiquiti UXG-Lite Gateway", "Ubiquiti UXG-Lite"), false);
});

test("searchAll: Timeout liefert Teilergebnisse und startet NICHTS neu", async () => {
  let fastCalls = 0;
  const fake = {
    validShops: [
      { id: "fast", name: "Fast", function: "fa", url: "https://fast.test" },
      { id: "slow", name: "Slow", function: "fb", url: "https://slow.test" },
    ],
    fa: async () => { fastCalls++; return [{ name: "Produkt", price: "€ 10,00" }]; },
    fb: async () => { await new Promise((r) => setTimeout(r, 500)); return [{ name: "Spaet", price: "€ 9,00" }]; },
  };
  const res = await shops.searchAll("Produkt", ["fast", "slow"], 60, fake);
  assert.equal(res.timedOut, true);
  assert.equal(res.products.length, 1);
  assert.equal(res.products[0].name, "Produkt");
  assert.equal(fastCalls, 1, "der schnelle Shop darf nach dem Timeout nicht erneut laufen");
  assert.ok(res.errors.some((e) => e.includes("Zeitlimit")));
});

test("searchAll: hoechstens 3 Shops parallel", async () => {
  let running = 0;
  let maxRunning = 0;
  const fake = { validShops: [] };
  const ids = [];
  for (let i = 0; i < 6; i++) {
    const id = "s" + i;
    ids.push(id);
    fake.validShops.push({ id, name: id, function: "f" + i, url: "https://x.test" });
    fake["f" + i] = async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((r) => setTimeout(r, 30));
      running--;
      return [{ name: "P" + i, price: "1" }];
    };
  }
  const res = await shops.searchAll("x", ids, 5000, fake);
  assert.equal(res.products.length, 6);
  assert.ok(maxRunning <= 3, "maxRunning=" + maxRunning);
});

test("resolveShopIds: unbekannte IDs fallen raus bzw. Fehler wenn keine gueltige", () => {
  const fake = { validShops: [{ id: "amazon-de" }, { id: "mydealz" }] };
  assert.deepEqual(shops.resolveShopIds(["amazon-de", "nope"], fake), ["amazon-de"]);
  assert.throws(() => shops.resolveShopIds(["nope"], fake), /Keine gueltigen Shop-IDs/);
  assert.deepEqual(shops.resolveShopIds([], fake), ["amazon-de", "mydealz"]);
});
