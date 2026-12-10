import assert from "node:assert/strict";

import { runDallasEvidencePack, buildDallasAddressVariants } from "../services/dallasEvidencePack.ts";
import { buildOpenDataPortalCandidates } from "../services/openDataPortalCandidates.ts";
import { geocodeAddress } from "../services/openDataGeocoding.ts";
import { resetOpenDataConfig, updateOpenDataConfig } from "../services/openDataConfig.ts";

const buildResponse = (body, { status = 200, headers = {} } = {}) => {
  const ok = status >= 200 && status < 300;
  return {
    ok,
    status,
    headers: new Headers(headers),
    async json() {
      return body;
    },
    async text() {
      return typeof body === "string" ? body : JSON.stringify(body);
    }
  };
};

const buildProxyFetch = (handler) => {
  return async (url, options = {}) => {
    const targetUrl = String(url);
    if (!targetUrl.includes("/api/open-data/fetch")) {
      throw new Error(`Unexpected URL ${url}`);
    }
    const body = options?.body ? JSON.parse(options.body) : {};
    const target = body?.url || "";
    return handler(target, body);
  };
};

const runDallasAddressVariantCoverageTest = () => {
  const variants = buildDallasAddressVariants("819 S Van Buren Ave, Dallas, TX 75208");
  assert.ok(variants.includes("819 S VAN BUREN AVE"), "Expected full normalized Dallas address variant.");
  assert.ok(variants.includes("819 VAN BUREN"), "Expected direction-stripped variant.");
  assert.ok(variants.includes("S VAN BUREN AVE"), "Expected number-stripped street variant.");
  assert.ok(
    variants.includes("VAN BUREN AVE") || variants.includes("S VAN BUREN"),
    "Expected broad street-fragment variant."
  );
};

const runPortalCandidateSanitizationTest = () => {
  const malformed = buildOpenDataPortalCandidates({
    country: "US",
    state: "TX",
    county: "Dallas",
    city: "819 S Van Buren Ave Dallas"
  }, {
    includeHeuristicPortals: true
  });

  assert.ok(
    !malformed.some((url) => /819|svanburen/i.test(url)),
    `Expected malformed address-like city token to be excluded from portal heuristics. Got: ${malformed.slice(0, 5).join(", ")}`
  );
};

const runDallasPackFullHistoryQueryTest = async () => {
  const calls = [];
  updateOpenDataConfig({
    zeroCostMode: true,
    allowPaidAccess: false,
    auth: { socrataAppToken: "token-123" }
  });

  const columns = {
    "y9i7-p37p": ["acct", "appraisalyear", "st_num", "st_name", "prop_cl", "taxpaname1", "legal_1", "the_geom"],
    "e7gq-4sah": ["permit_number", "permit_type", "issued_date", "street_address", "work_description", "value"],
    "9qet-qt9e": ["co", "business_name", "address", "land_use", "date_issued"],
    "d7e7-envw": ["service_request_number", "address", "service_request_type", "status", "created_date"],
    "qv6i-rri7": ["incidentnum", "incident_address", "offincident", "date1", "status", "ro1name"]
  };
  // 1,500 police rows: more than one 1,000-row page, so paging must continue past page 1.
  const policeRows = Array.from({ length: 1500 }, (_, i) => ({
    incidentnum: `P-${i}`,
    incident_address: "819 S VAN BUREN AVE",
    offincident: i % 2 ? "THEFT" : "BURGLARY",
    date1: `20${String(10 + (i % 15)).padStart(2, "0")}-01-01 00:00:00.0000000`,
    status: "Closed",
    ro1name: "OFFICER NAME"
  }));
  const rowsById = {
    "y9i7-p37p": [{ acct: "000001", appraisalyear: "2026", st_num: "819", st_name: "S VAN BUREN AVE", prop_cl: "SFR", taxpaname1: "OWNER LLC", legal_1: "LOT 1" }],
    "e7gq-4sah": [
      { permit_number: "A", permit_type: "Building", issued_date: "01/05/19", street_address: "819 S VAN BUREN AVE", value: 10 },
      { permit_number: "B", permit_type: "Building", issued_date: "12/29/25", street_address: "819 S VAN BUREN AVE", value: 20 }
    ],
    "9qet-qt9e": [],
    "d7e7-envw": [{ service_request_number: "SR-1", address: "819 S VAN BUREN AVE, DALLAS, TX, 75208", service_request_type: "Code Compliance", status: "Closed", created_date: "2025-11-05T09:30:00.000" }],
    "qv6i-rri7": policeRows
  };

  global.fetch = buildProxyFetch((target) => {
    const normalized = String(target);
    calls.push(normalized);
    if (normalized.includes("Dallas_Address_Points_Locator/GeocodeServer/findAddressCandidates")) {
      return buildResponse({ candidates: [{ address: "819 S VAN BUREN AVE, DALLAS, 75208", score: 99, location: { x: -96.83, y: 32.74 } }] });
    }
    const meta = normalized.match(/\/api\/views\/([a-z0-9-]+)\.json/);
    if (meta) {
      return buildResponse({ name: meta[1], viewType: "tabular", rowsUpdatedAt: 1796818369, columns: columns[meta[1]].map((fieldName) => ({ fieldName, dataTypeName: "text" })) });
    }
    const resource = normalized.match(/\/resource\/([a-z0-9-]+)\.json\?(.*)$/);
    if (resource) {
      const params = new URLSearchParams(resource[2]);
      const rows = rowsById[resource[1]];
      if ((params.get("$select") || "").startsWith("count(*)")) return buildResponse([{ n: String(rows.length) }]);
      const offset = Number(params.get("$offset") || 0);
      const limit = Number(params.get("$limit") || 1000);
      return buildResponse(rows.slice(offset, offset + limit));
    }
    throw new Error(`Unexpected URL ${normalized}`);
  });

  const result = await runDallasEvidencePack({
    address: "819 S Van Buren Ave, Dallas, TX 75208",
    jurisdiction: { country: "US", state: "TX", county: "Dallas", city: "Dallas" }
  });

  const police = result.queryAttempts.find((a) => a.datasetKind === "police");
  assert.equal(police?.matched, 1500, "Expected every police row across pages (no 250-row cap).");
  assert.equal(police?.expected, 1500);
  assert.equal(police?.complete, true);
  const policePages = calls.filter((c) => c.includes("/resource/qv6i-rri7.json") && !decodeURIComponent(c).includes("count(*)"));
  assert.equal(policePages.length, 2, "Expected two 1,000-row pages for 1,500 rows.");
  assert.ok(decodeURIComponent(policePages[0]).includes("$order=:id"), "Paging must use a stable :id order.");

  const policeAttachment = result.attachments.find((a) => a.datasetId === "qv6i-rri7");
  assert.equal(policeAttachment?.rows.length, 1500, "All police rows must be attached.");
  assert.ok(!("ro1name" in policeAttachment.rows[0]), "Officer names must be redacted from police rows.");
  assert.ok(String(policeAttachment.rows[0].incident_address).includes("800 block"), "Police addresses are block-level.");
  assert.ok(/1500 of 1500 records fetched/.test(result.findingsText), "Findings must show the fetched count.");

  const parcel = result.attachments.find((a) => a.datasetId === "y9i7-p37p");
  assert.equal(parcel?.rows[0].taxpaname1, "OWNER LLC", "Parcel owner (public record) is kept.");
  const permits = result.attachments.find((a) => a.datasetId === "e7gq-4sah");
  assert.equal(permits?.rows[0].permit_number, "B", "Permits sorted by parsed date (12/29/25 is newest).");
  assert.ok(!calls.some((c) => c.includes("i2q3-6wr4") || c.includes("hy5f-5hrv")), "Dead dataset IDs must not be queried.");
  assert.ok(!/2023-01-01/.test(calls.map(decodeURIComponent).join("\n")), "No pre-2023 cutoff.");
  assert.ok(result.dataGaps.some((g) => /Certificates of Occupancy returned no records/.test(g.description)), "Zero-row dataset is a visible data gap.");
};

const runGeocoderFallbackTest = async () => {
  const calls = [];
  global.fetch = buildProxyFetch((target) => {
    const normalized = String(target);
    calls.push(normalized);
    if (normalized.includes("Dallas_Address_Points_Locator/GeocodeServer/findAddressCandidates")) {
      return buildResponse({ candidates: [] });
    }
    if (normalized.includes("geocoding.geo.census.gov/geocoder/locations/onelineaddress")) {
      return buildResponse({
        result: {
          addressMatches: [
            {
              matchedAddress: "819 S VAN BUREN AVE, DALLAS, TX, 75208",
              coordinates: { x: -96.83, y: 32.74 }
            }
          ]
        }
      });
    }
    if (normalized.includes("nominatim.openstreetmap.org/search")) {
      return buildResponse([]);
    }
    throw new Error(`Unexpected URL ${normalized}`);
  });

  const geocode = await geocodeAddress({
    address: "819 S Van Buren Ave, Dallas, TX 75208",
    addressVariants: ["819 S VAN BUREN AVE DALLAS TX 75208"],
    jurisdiction: {
      country: "US",
      state: "TX",
      county: "Dallas",
      city: "Dallas"
    }
  });

  assert.ok(geocode?.point, "Expected geocode fallback chain to resolve coordinates.");
  assert.equal(geocode?.provider, "census");
  assert.ok(
    calls.some((call) => call.includes("Dallas_Address_Points_Locator/GeocodeServer/findAddressCandidates")),
    "Expected Dallas geocoder attempt before fallback."
  );
  assert.ok(
    calls.some((call) => call.includes("geocoding.geo.census.gov/geocoder/locations/onelineaddress")),
    "Expected Census geocoder fallback attempt."
  );
};

runDallasAddressVariantCoverageTest();
runPortalCandidateSanitizationTest();
await runGeocoderFallbackTest();
await runDallasPackFullHistoryQueryTest();
resetOpenDataConfig();
