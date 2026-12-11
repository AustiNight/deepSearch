import assert from "node:assert/strict";

import { ClaimLedger, findConfirmingSentence, htmlToText, valueTokens } from "../services/claimLedger.ts";
import { runOpenDataCalls, OPEN_DATA_SOURCES, buildOpenDataRouterPrompt } from "../services/openDataSources.ts";
import { expirePlacesContent } from "../services/reportHistory.ts";
import { getUsageSnapshot, resetUsageLedger, recordPlacesCall } from "../services/usageLedger.ts";

// --- value matching ---
assert.deepEqual(valueTokens("$8.8 billion"), ["8.8", "billion"]);
assert.deepEqual(valueTokens("December 25, 2021"), ["december", "25", "2021"]);
assert.deepEqual(valueTokens("10,000,000"), ["10000000"]);

const page = htmlToText(`<html><head><script>var x=1</script><style>p{}</style></head><body>
  <h1>Webb launch</h1><p>The James Webb Space Telescope launched on Dec. 25, 2021 from Kourou.</p>
  <p>Its development cost was about $8.8 billion, NASA said.</p></body></html>`);
assert.ok(!/var x/.test(page), "scripts are stripped");
assert.ok(findConfirmingSentence(page, { entity: "James Webb Space Telescope", attribute: "launch date", value: "December 25, 2021" }), "month abbreviation matches");
assert.ok(findConfirmingSentence(page, { entity: "James Webb Space Telescope", attribute: "development cost", value: "$8.8 billion" }));
assert.equal(findConfirmingSentence(page, { entity: "James Webb Space Telescope", attribute: "development cost", value: "$10 billion" }), null);
assert.equal(findConfirmingSentence("Launched in 120215 units", { entity: "x", attribute: "launch", value: "2021" }), null, "digits must stand alone");

assert.ok(findConfirmingSentence("Webb orbits about 1.5 million kilometers from Earth.", { entity: "Webb", attribute: "distance from Earth", value: "1.5 million km" }), "unit synonyms match");
assert.ok(findConfirmingSentence("Development cost: US$8.8bn in total.", { entity: "Webb", attribute: "development cost", value: "$8.8 billion" }), "bn = billion");

// --- ledger: page check, disputes, shared neutral search ---
{
  const pages = { "https://nasa.gov/a": { ok: true, text: page }, "https://blog.example/b": { ok: false, text: "", note: "HTTP 403" } };
  let fetches = 0;
  const ledger = new ClaimLedger(async (url) => { fetches += 1; return pages[url] || { ok: false, text: "", note: "HTTP 404" }; });
  const a = ledger.add({ entity: "James Webb Space Telescope", attribute: "development cost", value: "$8.8 billion", sourceUrl: "https://nasa.gov/a", sentence: "s" }, "A1");
  const b = ledger.add({ entity: "James Webb Space Telescope", attribute: "Development cost", value: "$10 billion", sourceUrl: "https://blog.example/b", sentence: "s" }, "A2");
  const c = ledger.add({ entity: "James Webb Space Telescope", attribute: "launch date", value: "December 25, 2021", sourceUrl: "https://nasa.gov/a", sentence: "s" }, "A1");
  assert.equal(ledger.add({ entity: "", attribute: "x", value: "y" }), null, "incomplete claims are not added");
  await Promise.all([a, b, c].map((claim) => ledger.verify(claim)));
  assert.equal(a.status, "confirmed");
  assert.ok(/8\.8 billion/.test(a.evidence));
  assert.equal(b.status, "unconfirmed");
  assert.match(b.checkNote, /403/);
  assert.equal(c.status, "confirmed");
  assert.equal(fetches, 2, "each page is fetched once per run");
  assert.deepEqual(a.conflictsWith, [b.id], "different values for the same entity+attribute are disputed");
  assert.equal(ledger.disputed().length, 1);
  let searches = 0;
  const first = ledger.shareNeutralSearch(b, async (q) => { searches += 1; return q; });
  const second = ledger.shareNeutralSearch(b, async (q) => { searches += 1; return q; });
  assert.equal(await first.promise, "James Webb Space Telescope Development cost", "neutral query never contains the value");
  assert.equal(second.reused, true);
  assert.equal(searches, 1, "one neutral search per entity+attribute per run");
  // entity-grouped neutral searches: one query per entity naming its open attributes; reuse by attribute
  const shop = (attribute, value) => ledger.add({ entity: "Lakewood Auto", attribute, value, sourceUrl: "https://x.example/" + attribute });
  let entitySearches = 0;
  const run1 = ledger.shareEntitySearch([shop("hours", "8-6"), shop("warranty", "24 months")], async (q) => { entitySearches += 1; return q; });
  assert.equal(run1.length, 1);
  assert.equal(await run1[0].promise, "Lakewood Auto hours, warranty");
  const run2 = ledger.shareEntitySearch([shop("hours", "9-5"), shop("owner since", "1998")], async (q) => { entitySearches += 1; return q; });
  assert.deepEqual(run2.map((r) => [r.query, r.reused]), [["Lakewood Auto hours, warranty", true], ["Lakewood Auto owner since", false]]);
  assert.equal(entitySearches, 2);
  const summary = ledger.summaryForReport();
  assert.match(summary, /CLAIM LEDGER \(7 claims/);
  assert.match(summary, /DISPUTED/);
  assert.match(summary, /\$10 billion/);
}

// --- Google Places listing settles business details without a page fetch ---
{
  let fetches = 0;
  const ledger = new ClaimLedger(async () => { fetches += 1; return { ok: false, text: "", note: "x" }; });
  ledger.addReferenceRecords([{ name: "Ross & Greenville Automotive", url: "https://maps.google.com/?cid=1", label: "Google Maps", fields: { phone: "(972) 290-0555", hours: "Monday: 8:00 AM – 6:00 PM", address: "", website: "", rating: "4.8 (210 reviews)", status: "OPERATIONAL" } }]);
  const phone = ledger.add({ entity: "Ross & Greenville Automotive", attribute: "phone number", value: "972-290-0555", sourceUrl: "https://yelp.example/x" });
  const wrong = ledger.add({ entity: "Ross and Greenville Automotive", attribute: "phone", value: "972-290-0556", sourceUrl: "https://yelp.example/y" });
  await ledger.verify(phone);
  await ledger.verify(wrong);
  assert.equal(phone.status, "confirmed");
  assert.match(phone.evidence, /Google Maps lists phone/);
  assert.equal(wrong.status, "unconfirmed");
  assert.ok(ledger.settledByReference(wrong), "a Places mismatch needs no web re-check");
  assert.equal(fetches, 0);
}

// --- open data sources: owner rule (Places only for local-business), loud failures ---
{
  const logs = [];
  const ctx = (questionType) => ({ questionType, log: (m, l) => logs.push(`${l || "info"} ${m}`) });
  const skipped = await runOpenDataCalls([{ source: "google_places", params: { query: "x" } }], ctx("fact"));
  assert.equal(skipped.length, 0);
  assert.ok(logs.some((l) => /only for local_business/.test(l)));
  assert.ok(!buildOpenDataRouterPrompt({ topic: "t", questionType: "fact", subject: "", entities: {}, currentDate: "d" }).includes("google_places"));
  assert.ok(buildOpenDataRouterPrompt({ topic: "t", questionType: "local_business", subject: "", entities: {}, currentDate: "d" }).includes("google_places"));

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes("/api/places/search")) {
      return new Response(JSON.stringify({ error: "Google Places: no API key configured", code: "places_no_key" }), { status: 503, headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("/api/open-data/fetch")) {
      const target = decodeURIComponent(JSON.parse(options.body).url);
      if (target.includes("count")) return new Response(JSON.stringify([{ n: "3" }]), { status: 200 });
      if (target.includes("$offset=0")) return new Response(JSON.stringify([
        { outlet_name: "LAKEWOOD AUTO", outlet_city: "DALLAS", outlet_naics_code: "811111", taxpayer_address: "HOME ADDR" },
        { outlet_name: "EAST DALLAS TIRE", outlet_city: "DALLAS", outlet_naics_code: "811198", taxpayer_address: "HOME ADDR" },
        { outlet_name: "GASTON GARAGE", outlet_city: "DALLAS", outlet_naics_code: "811111", taxpayer_address: "HOME ADDR" }
      ]), { status: 200 });
      return new Response("[]", { status: 200 });
    }
    throw new Error(`unexpected ${u}`);
  };
  try {
    const results = await runOpenDataCalls([
      { source: "google_places", params: { query: "auto repair Lakewood Dallas" } },
      { source: "texas_sales_tax_permits", params: { city: "Dallas", naicsPrefix: "8111" } }
    ], ctx("local_business"));
    const places = results.find((r) => r.sourceId === "google_places");
    assert.match(places.error, /no API key configured/, "missing Places key is an error, not silence");
    assert.ok(logs.some((l) => /^error OPEN DATA FAILED: Google Places/.test(l)));
    const tx = results.find((r) => r.sourceId === "texas_sales_tax_permits");
    assert.equal(tx.attachments[0].fetched, 3);
    assert.equal(tx.attachments[0].expected, 3);
    assert.ok(tx.attachments[0].rows.every((r) => !("taxpayer_address" in r)), "home addresses dropped");
    assert.match(tx.findingsText, /3 of 3 records fetched/);
    assert.match(tx.findingsText, /starts_with\(outlet_naics_code, '8111'\)/);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.ok(OPEN_DATA_SOURCES.length >= 14);
}

// --- Places cost line and 30-day expiry ---
{
  resetUsageLedger("t");
  recordPlacesCall("text_search");
  recordPlacesCall("text_search");
  const snap = getUsageSnapshot();
  assert.equal(snap.placesTextSearchCalls, 2);
  assert.equal(Number(snap.placesCostUsd.toFixed(3)), 0.07);
  assert.equal(Number(snap.costUsd.toFixed(3)), 0.07);
  const old = { title: "t", summary: "", sections: [], completedAt: Date.now() - 31 * 864e5, attachments: [{ name: "Google Places: x", datasetId: "google-places", sourceUrl: "", query: "x", fetched: 1, rows: [{ placeId: "abc", name: "Shop", phone: "1" }] }] };
  const { report, changed } = expirePlacesContent(old);
  assert.equal(changed, true);
  assert.deepEqual(Object.keys(report.attachments[0].rows[0]).sort(), ["detailsExpired", "detailsExpiredAt", "name", "placeId"]);
  assert.equal(report.attachments[0].rows[0].name, "Shop");
  assert.equal(expirePlacesContent({ ...old, completedAt: Date.now() }).changed, false);
}

console.log("claim-ledger tests passed");
