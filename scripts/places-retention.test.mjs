// Google Places 30-day rule (owner decision 2026-12-11): saved reports keep each business's name
// and place ID; phone, hours, rating, website, address and other Places content older than 30 days
// is removed from the record set and from the report text; "Details expired — refresh" is shown,
// and one Place Details call refreshes a business.
import assert from "node:assert/strict";

import {
  PLACES_CONTENT_MAX_AGE_MS, PLACES_EXPIRED_TEXT, applyPlaceRefresh, expirePlacesContent,
  placeIdMapsUrl, placeRowFromApi, placesInReport, scrubPlacesText
} from "../services/placesRetention.ts";

const DAY = 864e5;
const NOW = Date.parse("2026-12-11T12:00:00Z");
const old = new Date(NOW - 31 * DAY).toISOString();
const recent = new Date(NOW - 5 * DAY).toISOString();

const apiPlace = (id, name, extra = {}) => ({
  id,
  displayName: { text: name },
  primaryTypeDisplayName: { text: "Auto repair shop" },
  formattedAddress: "1234 Gaston Ave, Dallas, TX 75214, USA",
  nationalPhoneNumber: "(214) 555-0142",
  regularOpeningHours: { weekdayDescriptions: ["Monday: 8:00 AM – 6:00 PM", "Saturday: Closed"] },
  rating: 4.7,
  userRatingCount: 312,
  websiteUri: "https://www.lakewoodauto.example/",
  businessStatus: "OPERATIONAL",
  googleMapsUri: "https://maps.google.com/?cid=111",
  ...extra
});

// --- row mapping keeps a per-business fetch time ---
const lakewood = placeRowFromApi(apiPlace("ChIJlakewood0001", "Lakewood Auto Care"), old);
assert.equal(lakewood.placeId, "ChIJlakewood0001");
assert.equal(lakewood.hours, "Monday: 8:00 AM – 6:00 PM; Saturday: Closed");
assert.equal(lakewood.fetchedAt, old);
const fresh = placeRowFromApi(apiPlace("ChIJfresh000002", "Gaston Garage", {
  formattedAddress: "99 Main St, Dallas, TX 75201, USA", nationalPhoneNumber: "(214) 555-0199",
  websiteUri: "https://gaston.example/", googleMapsUri: "https://maps.google.com/?cid=222", rating: 4.1, userRatingCount: 40
}), recent);

const report = {
  title: "Auto repair in Lakewood",
  summary: "Lakewood Auto Care (rated 4.7 stars, 312 reviews) is the closest fit; call (214) 555-0142.",
  sections: [
    {
      title: "Business Table",
      content: [
        "| Name | Address | Phone | Hours | Rating (review count) | Source | Date checked |",
        "|---|---|---|---|---|---|---|",
        "| Lakewood Auto Care | 1234 Gaston Ave, Dallas, TX 75214 | (214) 555-0142 | Mon–Fri 8 AM–6 PM | 4.7 (312) | https://maps.google.com/?cid=111 | 2026-11-10 |",
        "| Gaston Garage | 99 Main St, Dallas, TX 75201 | (214) 555-0199 | Mon–Sat 9 AM–5 PM | 4.1 (40) | https://maps.google.com/?cid=222 | 2026-12-06 |",
        "",
        "Lakewood Auto Care's website is lakewoodauto.example and it is open Monday: 8:00 AM – 6:00 PM.",
        "Gaston Garage is rated 4.1 stars at gaston.example.",
        "Ask for the 4.7 litre engine special at 214.555.0142."
      ].join("\n"),
      sources: ["https://maps.google.com/?cid=111", "https://news.example/review"]
    }
  ],
  provenance: { totalSources: 2, methodAudit: "Google Places listing https://maps.google.com/?cid=111 used." },
  completedAt: NOW - 31 * DAY,
  attachments: [
    { name: "Google Places: auto repair Lakewood", datasetId: "google-places", sourceUrl: "", query: "q", fetched: 2, datasetUpdatedAt: old, rows: [lakewood, fresh] },
    { name: "TDLR licenses", datasetId: "tx-tdlr", sourceUrl: "", query: "q", fetched: 1, rows: [{ business_name: "Lakewood Auto Care", business_telephone: "(214) 555-0142" }] }
  ]
};

// --- the 30-day rule ---
{
  const { report: out, changed, expired } = expirePlacesContent(report, NOW);
  assert.equal(changed, true);
  assert.equal(expired, 1, "only the business fetched more than 30 days ago");
  const rows = out.attachments[0].rows;
  assert.deepEqual(rows[0], { placeId: "ChIJlakewood0001", name: "Lakewood Auto Care", detailsExpired: true, detailsExpiredAt: new Date(NOW).toISOString() });
  assert.deepEqual(rows[1], fresh, "a business fetched 5 days ago keeps its details");
  assert.deepEqual(out.attachments[1], report.attachments[1], "other open-data record sets are untouched");

  const text = out.sections[0].content;
  const [, , lakeRow, gastonRow] = text.split("\n");
  assert.equal(lakeRow, `| Lakewood Auto Care | ${PLACES_EXPIRED_TEXT} | ${PLACES_EXPIRED_TEXT} | ${PLACES_EXPIRED_TEXT} | ${PLACES_EXPIRED_TEXT} | ${placeIdMapsUrl("ChIJlakewood0001")} | 2026-11-10 |`,
    "Business Table: name, source (as a place-ID link) and date stay; Places columns expire");
  assert.equal(gastonRow, report.sections[0].content.split("\n")[3], "the fresh business's row is unchanged");
  for (const gone of ["555-0142", "214.555.0142", "1234 Gaston Ave", "lakewoodauto.example", "Monday: 8:00 AM", "cid=111", "312"]) {
    assert.ok(!text.includes(gone), `removed from the text: ${gone}`);
    assert.ok(!out.summary.includes(gone), `removed from the summary: ${gone}`);
  }
  assert.match(text, /Lakewood Auto Care's website is \[website: Details expired — refresh\] and it is open \[hours: Details expired — refresh\]\./);
  assert.match(text, /Ask for the 4\.7 litre engine special at \[phone: Details expired — refresh\]\./, "a bare 4.7 not tied to a rating stays; the exact phone goes anywhere");
  assert.match(text, /Gaston Garage is rated 4\.1 stars at gaston\.example\./, "the fresh business's details stay");
  assert.equal(out.summary, "Lakewood Auto Care (rated [rating: Details expired — refresh], [review count: Details expired — refresh] reviews) is the closest fit; call [phone: Details expired — refresh].");
  assert.deepEqual(out.sections[0].sources, [placeIdMapsUrl("ChIJlakewood0001"), "https://news.example/review"]);
  assert.equal(out.provenance.methodAudit, `Google Places listing ${placeIdMapsUrl("ChIJlakewood0001")} used.`);

  // idempotent: a second pass changes nothing
  assert.equal(expirePlacesContent(out, NOW + DAY).changed, false);
  // not yet 30 days: nothing changes
  assert.equal(expirePlacesContent(report, NOW - 2 * DAY).changed, false);

  // panel rows
  const listed = placesInReport(out);
  assert.equal(listed.length, 2);
  assert.equal(listed[0].detailsExpired, true);

  // --- refresh: one Place Details result puts the details back and restarts the 30 days ---
  const refreshedAt = new Date(NOW).toISOString();
  const details = placeRowFromApi(apiPlace("ChIJlakewood0001", "Lakewood Auto Care", { nationalPhoneNumber: "(214) 555-0177", rating: 4.8, userRatingCount: 330 }), refreshedAt);
  const back = applyPlaceRefresh(out, "ChIJlakewood0001", details);
  assert.equal(back.attachments[0].rows[0].phone, "(214) 555-0177");
  assert.equal(back.attachments[0].rows[0].detailsExpired, undefined);
  assert.equal(back.attachments[0].rows[0].fetchedAt, refreshedAt);
  assert.deepEqual(back.attachments[0].rows[1], fresh);
  const backRow = back.sections[0].content.split("\n")[2];
  assert.equal(backRow, `| Lakewood Auto Care | 1234 Gaston Ave, Dallas, TX 75214, USA | (214) 555-0177 | Monday: 8:00 AM – 6:00 PM; Saturday: Closed | 4.8 (330 reviews) | ${placeIdMapsUrl("ChIJlakewood0001")} | 2026-11-10 |`);
  assert.match(back.summary, /^Lakewood Auto Care \(rated 4\.8, 330 reviews\) is the closest fit; call \(214\) 555-0177\.$/);
  assert.ok(!back.sections[0].content.includes(`[website: ${PLACES_EXPIRED_TEXT}]`), "markers in the business's own lines are filled in");
  // refreshed details are fresh for another 30 days, then expire again
  assert.equal(expirePlacesContent(back, NOW + 20 * DAY).changed, false, "20 days after the refresh: still fresh");
  assert.equal(expirePlacesContent(back, NOW + PLACES_CONTENT_MAX_AGE_MS + DAY).changed, true);
}

// --- rows saved before this change carry no fetch time: the record set's, then the report's ---
{
  const legacy = { ...report, attachments: [{ ...report.attachments[0], datasetUpdatedAt: undefined, rows: [{ ...lakewood, fetchedAt: undefined }] }] };
  assert.equal(expirePlacesContent(legacy, NOW).changed, true, "falls back to completedAt (31 days ago)");
  const legacyRecent = { ...legacy, completedAt: NOW - DAY };
  assert.equal(expirePlacesContent(legacyRecent, NOW).changed, false);
}

// --- text without a table: lines that do not name the business keep their numbers ---
{
  const e = [{ placeId: "x", name: "Acme Tires", old: { placeId: "x", name: "Acme Tires", rating: 4.5, ratingCount: 88, phone: "(972) 555-0100" } }];
  assert.equal(scrubPlacesText("Prices rose 4.5% in 2026.", e), "Prices rose 4.5% in 2026.");
  assert.equal(scrubPlacesText("Acme Tires: 4.5/5 from 88 Google reviews.", e), "Acme Tires: [rating: Details expired — refresh] from [review count: Details expired — refresh] Google reviews.");
}

// --- the Worker route and the client call ---
{
  const fs = await import("node:fs");
  const worker = fs.readFileSync(new URL("../workers/worker.ts", import.meta.url), "utf8");
  assert.match(worker, /url\.pathname === "\/api\/places\/details"/);
  assert.match(worker, /https:\/\/places\.googleapis\.com\/v1\/places\/\$\{encodeURIComponent\(placeId\)\}/);
  assert.match(worker, /PLACE_ID_PATTERN\.test\(placeId\)/);

  process.env.PROXY_BASE_URL = "https://app.local";
  const calls = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), body: JSON.parse(init.body) });
    return new Response(JSON.stringify(apiPlace("ChIJlakewood0001", "Lakewood Auto Care")), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const { fetchPlaceDetails } = await import("../services/openDataSources.ts");
  const { getUsageSnapshot, resetUsageLedger } = await import("../services/usageLedger.ts");
  resetUsageLedger("t");
  const row = await fetchPlaceDetails("ChIJlakewood0001");
  assert.equal(calls.length, 1, "one Places call per business");
  assert.match(calls[0].url, /\/api\/places\/details$/);
  assert.deepEqual(calls[0].body, { placeId: "ChIJlakewood0001" });
  assert.equal(row.name, "Lakewood Auto Care");
  assert.ok(row.fetchedAt);
  assert.equal(getUsageSnapshot().placesDetailsCalls, 1, "counted as a Place Details call");

  globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: "Not found" } }), { status: 404 });
  await assert.rejects(fetchPlaceDetails("ChIJmissing0001"), /Google Places refresh failed: HTTP 404/);
}

console.log("places-retention tests passed");
