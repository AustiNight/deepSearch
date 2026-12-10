import type { DataGap, Jurisdiction, NormalizedSource, SourcePointer } from "../types";
import { fetchJsonWithRetry } from "./openDataHttp";
import { getOpenDataConfig } from "./openDataConfig";
import { normalizeAddressVariants } from "./addressNormalization";
import { addressToGeometry } from "./openDataGeocoding";
import { socrataFetchAll, formatFetchCount } from "./openDataPaging";

// Dallas Open Data address evidence pack.
// Every dataset is read in full (count first, then every page); the run log and the report show
// "N of N records fetched". The newest records go into the findings text; every matching row is
// attached to the report as a download, so nothing is sampled away.

const DALLAS_PORTAL_URL = "https://www.dallasopendata.com";

const DIRECTION_TOKENS = new Set(["N", "S", "E", "W", "NE", "NW", "SE", "SW"]);
const STREET_SUFFIX_TOKENS = new Set([
  "ALY",
  "AVE",
  "AV",
  "AVENUE",
  "BLVD",
  "BOULEVARD",
  "CIR",
  "CIRCLE",
  "CT",
  "COURT",
  "DR",
  "DRIVE",
  "EXPY",
  "EXPRESSWAY",
  "FWY",
  "FREEWAY",
  "HWY",
  "HIGHWAY",
  "LN",
  "LANE",
  "LOOP",
  "PKWY",
  "PARKWAY",
  "PL",
  "PLACE",
  "PLZ",
  "PLAZA",
  "RD",
  "ROAD",
  "SQ",
  "SQUARE",
  "ST",
  "STREET",
  "TER",
  "TERRACE",
  "TRL",
  "TRAIL",
  "WAY"
]);

const PII_FIELD_PATTERNS = [
  /name/i,
  /first/i,
  /last/i,
  /phone/i,
  /email/i,
  /dob/i,
  /birth/i,
  /ssn/i,
  /license/i,
  /plate/i,
  /vin/i,
  /officer/i,
  /badge/i,
  /complainant/i,
  /victim/i,
  /suspect/i,
  /person/i
];


export const isDallasJurisdiction = (jurisdiction?: Jurisdiction) => {
  const city = (jurisdiction?.city || "").toLowerCase();
  const county = (jurisdiction?.county || "").toLowerCase();
  const state = (jurisdiction?.state || "").toLowerCase();
  return (
    city.includes("dallas")
    || county.includes("dallas")
  ) && (state.includes("tx") || state.includes("texas") || !state);
};

const createGapId = () => `gap-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

const buildDataGap = (
  description: string,
  reason: string,
  status: DataGap["status"],
  recordType: string,
  expectedSources?: SourcePointer[]
): DataGap => ({
  id: createGapId(),
  description,
  reason,
  status,
  recordType,
  detectedAt: new Date().toISOString().slice(0, 10),
  expectedSources
});

const buildSocrataHeaders = () => {
  const config = getOpenDataConfig();
  const headers: Record<string, string> = {};
  if (config.auth.socrataAppToken) {
    headers["X-App-Token"] = config.auth.socrataAppToken;
  }
  return headers;
};

const buildDatasetSourcePointer = (datasetId?: string, query?: string): SourcePointer[] => {
  if (!datasetId) {
    return [{ label: "Dallas Open Data portal", portalUrl: DALLAS_PORTAL_URL }];
  }
  return [{
    label: "Dallas Open Data dataset",
    portalUrl: DALLAS_PORTAL_URL,
    endpoint: `${DALLAS_PORTAL_URL}/resource/${datasetId}.json`,
    query
  }];
};

const buildNormalizedSource = (url: string, title: string): NormalizedSource => {
  const parsed = new URL(url);
  const domain = parsed.hostname.replace(/^www\./i, "").toLowerCase();
  return {
    uri: url,
    title,
    domain,
    provider: "system",
    kind: "citation"
  };
};

const sanitizeAddressBlock = (value: string) => {
  const trimmed = value.trim();
  const match = trimmed.match(/^(\d{1,5})\s+(.*)$/);
  if (!match) return trimmed;
  const block = Math.floor(Number(match[1]) / 100) * 100;
  const suffix = match[2] ? ` ${match[2].trim()}` : "";
  if (!Number.isFinite(block)) return trimmed;
  return `${block} block${suffix}`;
};

const shouldRedactField = (field: string) => PII_FIELD_PATTERNS.some((pattern) => pattern.test(field));

/**
 * Police and 311 rows describe people's calls and incidents: names and other personal fields are
 * dropped and addresses are shown at block level. Property, permit and certificate rows are public
 * business and property records, so they keep their names and addresses (and the report says
 * which dataset they came from).
 */
const sanitizeRecord = (record: Record<string, unknown>, spec: DallasDatasetSpec) => {
  const clean: Record<string, unknown> = {};
  for (const field of spec.fields) {
    if (!(field in record)) continue;
    const value = record[field];
    if (value === null || value === undefined || value === "") continue;
    if (typeof value === "object") continue;
    if (spec.personal) {
      if (shouldRedactField(field)) continue;
      if (typeof value === "string" && /address|location|block/i.test(field)) {
        clean[field] = sanitizeAddressBlock(value);
        continue;
      }
    }
    clean[field] = typeof value === "string" ? value.trim() : value;
  }
  return clean;
};

/** Parses ISO timestamps and US "MM/DD/YY(YY)" text dates (permit issued_date is "12/29/25"). */
export const parseDallasDate = (value: unknown): number | null => {
  if (typeof value !== "string" || !value.trim()) return null;
  const text = value.trim();
  const us = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})\b/);
  if (us) {
    let year = Number(us[3]);
    if (us[3].length === 2) year += year >= 70 ? 1900 : 2000;
    const t = Date.UTC(year, Number(us[1]) - 1, Number(us[2]));
    return Number.isFinite(t) ? t : null;
  }
  const t = Date.parse(text.replace(" ", "T").replace(/\.\d+$/, ""));
  return Number.isFinite(t) ? t : null;
};

type DallasDatasetKind = "police" | "service311" | "permits" | "certificates_of_occupancy" | "parcel" | "zoning";

type DallasDatasetSpec = {
  kind: DallasDatasetKind;
  datasetId: string;
  label: string;
  recordType: string;
  /** Columns returned (and kept) for each row. */
  fields: string[];
  addressField?: string;
  dateField?: string;
  typeField?: string;
  /** Police / 311 rows carry personal data: redact names, block-level addresses. */
  personal: boolean;
  match: "address_text" | "parcel" | "point";
};

/** Current Dallas Open Data datasets (IDs and columns checked 2026-12-10). */
export const DALLAS_DATASETS: DallasDatasetSpec[] = [
  {
    kind: "parcel",
    datasetId: "y9i7-p37p",
    label: "Tax Parcels (DCAD appraisal roll)",
    recordType: "assessor_parcel",
    fields: ["acct", "gis_acct", "appraisalyear", "st_num", "st_dir", "st_name", "unitid", "prop_cl", "bldg_cl", "sptbcode", "legal_1", "legal_2", "legal_3", "legal_4", "legal_5", "taxpaname1", "taxpaname2", "busname", "propnam", "area_feet", "city", "school", "totexempt", "mutiacct"],
    personal: false,
    match: "parcel"
  },
  {
    kind: "zoning",
    datasetId: "f3t3-a5rd",
    label: "Base Zoning",
    recordType: "zoning_land_use",
    fields: ["zone_dist", "long_zone_dist", "pd_num", "cd_num", "ord_num", "case_number", "common_name", "council_date", "effectivedate", "notes"],
    personal: false,
    match: "point"
  },
  {
    kind: "permits",
    datasetId: "e7gq-4sah",
    label: "Building Permits",
    recordType: "permits_inspections",
    fields: ["permit_number", "permit_type", "issued_date", "street_address", "zip_code", "work_description", "land_use", "value", "area", "contractor"],
    addressField: "street_address",
    dateField: "issued_date",
    typeField: "permit_type",
    personal: false,
    match: "address_text"
  },
  {
    kind: "certificates_of_occupancy",
    datasetId: "9qet-qt9e",
    label: "Building Inspection Certificates of Occupancy",
    recordType: "permits_inspections",
    fields: ["co", "business_name", "address", "zip_code", "land_use", "occupancy", "type_of_co", "date_issued", "date_approved", "sq_ft", "code_district"],
    addressField: "address",
    dateField: "date_issued",
    typeField: "land_use",
    personal: false,
    match: "address_text"
  },
  {
    kind: "service311",
    datasetId: "d7e7-envw",
    label: "311 Service Requests (Oct 2020 to present)",
    recordType: "police_311_signals",
    fields: ["service_request_number", "address", "department", "service_request_type", "status", "created_date", "closed_date", "outcome", "priority"],
    addressField: "address",
    dateField: "created_date",
    typeField: "service_request_type",
    personal: true,
    match: "address_text"
  },
  {
    kind: "police",
    datasetId: "qv6i-rri7",
    label: "Police Incidents",
    recordType: "police_311_signals",
    fields: ["incidentnum", "incident_address", "offincident", "premise", "date1", "reporteddate", "status", "ucr_disp", "division", "beat"],
    addressField: "incident_address",
    dateField: "date1",
    typeField: "offincident",
    personal: true,
    match: "address_text"
  }
];

export type DallasQueryAttempt = {
  datasetKind: DallasDatasetKind;
  datasetId?: string;
  datasetTitle?: string;
  queryType: "discovery" | "address" | "street" | "parcel_point" | "parcel_address" | "metadata" | "point";
  query: string;
  matched: number;
  expected?: number;
  complete?: boolean;
  error?: string;
};

export type OpenDataAttachment = {
  name: string;
  datasetId: string;
  sourceUrl: string;
  query: string;
  expected?: number;
  fetched: number;
  datasetUpdatedAt?: string;
  /** Required credit line shown next to the data (e.g. Google Maps, OpenStreetMap). */
  attribution?: string;
  rows: Array<Record<string, unknown>>;
};

export type DallasEvidencePackResult = {
  findingsText: string;
  sources: NormalizedSource[];
  dataGaps: DataGap[];
  queryAttempts: DallasQueryAttempt[];
  attachments: OpenDataAttachment[];
};

const escapeSoql = (value: string) => value.toUpperCase().replace(/'/g, "''").replace(/[%_]/g, "");

const buildAddressWhere = (field: string, variants: string[]) => {
  const clauses = uniqueStrings(variants).map((variant) => `upper(${field}) like '%${escapeSoql(variant)}%'`);
  if (clauses.length === 0) return "";
  return clauses.length === 1 ? clauses[0] : `(${clauses.join(" OR ")})`;
};

const uniqueStrings = (values: string[]) => Array.from(new Set(values.map((v) => v.trim()).filter(Boolean)));

/** Address variants that still carry the house number (an address match, not a whole street). */
const numberedVariants = (variants: string[]) => variants.filter((v) => /^\d+\s+\S/.test(v));

const countBy = (rows: Array<Record<string, unknown>>, key: (row: Record<string, unknown>) => string | null) => {
  const counts = new Map<string, number>();
  rows.forEach((row) => {
    const k = key(row);
    if (!k) return;
    counts.set(k, (counts.get(k) || 0) + 1);
  });
  return Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
};

/** How many of the newest records are written into the findings text in full. All rows are attached. */
const RECORDS_IN_TEXT = 25;

const formatRecord = (record: Record<string, unknown>) =>
  Object.entries(record).map(([key, value]) => `${key}: ${value}`).join(" | ");

const summarizeDataset = (input: {
  spec: DallasDatasetSpec;
  rows: Array<Record<string, unknown>>;
  expected?: number;
  queryNote: string;
  sourceUrl: string;
  datasetUpdatedAt?: string;
}) => {
  const { spec, rows } = input;
  const countText = formatFetchCount({ fetched: rows.length, expected: input.expected, complete: input.expected === undefined || rows.length === input.expected });
  const updated = input.datasetUpdatedAt ? `, dataset last updated ${input.datasetUpdatedAt}` : "";
  const head = `${spec.label} (${spec.datasetId}${updated}): ${countText}. Query: ${input.queryNote}. Source: ${input.sourceUrl}`;
  if (rows.length === 0) return `${head}\nNo matching records.`;
  const lines = [head];
  if (spec.dateField) {
    const byYear = countBy(rows, (row) => {
      const t = parseDallasDate(row[spec.dateField!]);
      return t === null ? "undated" : String(new Date(t).getUTCFullYear());
    }).sort((a, b) => b[0].localeCompare(a[0]));
    lines.push(`By year: ${byYear.map(([k, v]) => `${k}: ${v}`).join(", ")}`);
  }
  if (spec.typeField) {
    const byType = countBy(rows, (row) => (row[spec.typeField!] ? String(row[spec.typeField!]) : null));
    lines.push(`By ${spec.typeField} (all ${byType.length} values): ${byType.map(([k, v]) => `${k}: ${v}`).join("; ")}`);
  }
  const shown = rows.slice(0, RECORDS_IN_TEXT);
  lines.push(rows.length > shown.length
    ? `Newest ${shown.length} of ${rows.length} records (all ${rows.length} are attached to the report as a download):`
    : `All ${rows.length} records:`);
  shown.forEach((row) => lines.push(`- ${formatRecord(row)}`));
  return lines.join("\n");
};

const fetchMetadata = async (datasetId: string) => {
  const url = `${DALLAS_PORTAL_URL}/api/views/${datasetId}.json`;
  return fetchJsonWithRetry<any>(url, { headers: buildSocrataHeaders(), retries: 1, minDelayMs: 200 }, {
    portalType: "socrata",
    portalUrl: DALLAS_PORTAL_URL
  });
};

/** When a known dataset ID stops working, look for its replacement so the data gap can name it. */
const findReplacementCandidates = async (label: string) => {
  const url = `https://api.us.socrata.com/api/catalog/v1?domains=www.dallasopendata.com&only=dataset&q=${encodeURIComponent(label)}`;
  const response = await fetchJsonWithRetry<any>(url, { retries: 1, minDelayMs: 200 }, { portalType: "socrata", portalUrl: DALLAS_PORTAL_URL });
  const results = response.ok && Array.isArray(response.data?.results) ? response.data.results : [];
  return results
    .map((entry: any) => entry?.resource)
    .filter((resource: any) => resource?.id && resource?.name)
    .map((resource: any) => `${resource.name} (${resource.id}, updated ${String(resource.data_updated_at || "?").slice(0, 10)})`);
};

const toIsoDate = (epochSeconds: unknown) => {
  const n = Number(epochSeconds);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return new Date(n * 1000).toISOString().slice(0, 10);
};

const queryParcelDataset = async (
  spec: DallasDatasetSpec,
  address: string,
  point: { lat: number; lon: number } | undefined,
  attempts: DallasQueryAttempt[]
) => {
  const headers = buildSocrataHeaders();
  const select = spec.fields.join(",");
  if (point) {
    const where = `intersects(the_geom, 'POINT (${point.lon} ${point.lat})')`;
    const result = await socrataFetchAll<Record<string, unknown>>({ portalUrl: DALLAS_PORTAL_URL, datasetId: spec.datasetId, where, select, headers });
    attempts.push({ datasetKind: spec.kind, datasetId: spec.datasetId, datasetTitle: spec.label, queryType: "parcel_point", query: where, matched: result.fetched, expected: result.expected, complete: result.complete, error: result.errors.join("; ") || undefined });
    if (result.fetched > 0) return { result, queryNote: `parcel containing the geocoded point (${where})` };
  }
  const street = stripUnit(String(address.split(",")[0] || ""));
  const tokens = normalizeAddressForQuery(street).split(" ").filter(Boolean);
  if (tokens.length >= 2 && /^\d+$/.test(tokens[0])) {
    let nameTokens = tokens.slice(1);
    if (nameTokens.length > 1 && DIRECTION_TOKENS.has(nameTokens[0])) nameTokens = nameTokens.slice(1);
    if (nameTokens.length > 1 && STREET_SUFFIX_TOKENS.has(nameTokens[nameTokens.length - 1])) nameTokens = nameTokens.slice(0, -1);
    const where = `st_num='${escapeSoql(tokens[0])}' AND upper(st_name) like '${escapeSoql(nameTokens.join(" "))}%'`;
    const result = await socrataFetchAll<Record<string, unknown>>({ portalUrl: DALLAS_PORTAL_URL, datasetId: spec.datasetId, where, select, headers });
    attempts.push({ datasetKind: spec.kind, datasetId: spec.datasetId, datasetTitle: spec.label, queryType: "parcel_address", query: where, matched: result.fetched, expected: result.expected, complete: result.complete, error: result.errors.join("; ") || undefined });
    return { result, queryNote: `situs address match (${where})` };
  }
  return null;
};

const queryPointDataset = async (
  spec: DallasDatasetSpec,
  point: { lat: number; lon: number } | undefined,
  attempts: DallasQueryAttempt[]
) => {
  if (!point) return null;
  const where = `intersects(the_geom, 'POINT (${point.lon} ${point.lat})')`;
  const result = await socrataFetchAll<Record<string, unknown>>({ portalUrl: DALLAS_PORTAL_URL, datasetId: spec.datasetId, where, select: spec.fields.join(","), headers: buildSocrataHeaders() });
  attempts.push({ datasetKind: spec.kind, datasetId: spec.datasetId, datasetTitle: spec.label, queryType: "point", query: where, matched: result.fetched, expected: result.expected, complete: result.complete, error: result.errors.join("; ") || undefined });
  return { result, queryNote: `area containing the geocoded point (${where})` };
};

const queryAddressDataset = async (
  spec: DallasDatasetSpec,
  variants: string[],
  attempts: DallasQueryAttempt[]
) => {
  const headers = buildSocrataHeaders();
  const select = spec.fields.join(",");
  const numbered = numberedVariants(variants);
  if (spec.addressField && numbered.length > 0) {
    const where = buildAddressWhere(spec.addressField, numbered);
    const result = await socrataFetchAll<Record<string, unknown>>({ portalUrl: DALLAS_PORTAL_URL, datasetId: spec.datasetId, where, select, headers });
    attempts.push({ datasetKind: spec.kind, datasetId: spec.datasetId, datasetTitle: spec.label, queryType: "address", query: where, matched: result.fetched, expected: result.expected, complete: result.complete, error: result.errors.join("; ") || undefined });
    return { result, queryNote: `address match (${where})` };
  }
  return null;
};

export const runDallasEvidencePack = async (input: {
  address: string;
  jurisdiction?: Jurisdiction;
  log?: (message: string) => void;
}): Promise<DallasEvidencePackResult> => {
  const dataGaps: DataGap[] = [];
  const sources: NormalizedSource[] = [];
  const queryAttempts: DallasQueryAttempt[] = [];
  const attachments: OpenDataAttachment[] = [];
  const log = input.log || (() => {});

  if (!isDallasJurisdiction(input.jurisdiction)) {
    return { findingsText: "", sources, dataGaps, queryAttempts, attachments };
  }

  const addressVariants = buildDallasAddressVariants(input.address);
  const { geocode, attempts: geocodeAttempts } = await addressToGeometry({ address: input.address, jurisdiction: input.jurisdiction });
  (geocodeAttempts || []).forEach((attempt) => log(`Geocoder ${attempt.provider}: ${attempt.outcome}${attempt.detail ? ` (${attempt.detail})` : ""}`));
  const geocodePoint = geocode?.point;
  const summaries: string[] = [];
  if (geocode) {
    summaries.push(`Geocoded by ${geocode.provider}: ${geocode.normalizedAddress} at ${geocode.point.lat.toFixed(6)}, ${geocode.point.lon.toFixed(6)}${geocode.attribution ? ` (${geocode.attribution})` : ""}.`);
  } else {
    summaries.push("Geocoding failed for this address (every geocoder was tried; see the run log), so point-based parcel matching was not possible.");
  }

  for (const spec of DALLAS_DATASETS) {
    const meta = await fetchMetadata(spec.datasetId);
    const datasetUrl = `${DALLAS_PORTAL_URL}/d/${spec.datasetId}`;
    if (!meta.ok || !meta.data || !Array.isArray(meta.data.columns)) {
      const replacements = await findReplacementCandidates(spec.label).catch(() => [] as string[]);
      const reason = `Dataset ${spec.datasetId} metadata fetch failed (${"error" in meta ? meta.error : "no columns"}).`
        + (replacements.length > 0 ? ` Current catalog matches: ${replacements.join("; ")}.` : "");
      queryAttempts.push({ datasetKind: spec.kind, datasetId: spec.datasetId, datasetTitle: spec.label, queryType: "metadata", query: spec.datasetId, matched: 0, error: reason });
      dataGaps.push(buildDataGap(`${spec.label} (${spec.datasetId}) could not be read from Dallas Open Data.`, reason, "unavailable", spec.recordType, buildDatasetSourcePointer(spec.datasetId)));
      log(`DATASET UNAVAILABLE: ${spec.label} (${spec.datasetId}). ${reason}`);
      continue;
    }
    const columns = new Set<string>(meta.data.columns.map((c: any) => String(c?.fieldName || "")));
    const missingColumns = spec.fields.filter((f) => !columns.has(f));
    if (missingColumns.length > 0) {
      log(`SCHEMA CHANGE: ${spec.label} (${spec.datasetId}) no longer has columns ${missingColumns.join(", ")}; they are left out of the query.`);
      dataGaps.push(buildDataGap(`${spec.label} schema changed.`, `Missing columns: ${missingColumns.join(", ")}.`, "stale", spec.recordType, buildDatasetSourcePointer(spec.datasetId)));
    }
    const liveSpec: DallasDatasetSpec = { ...spec, fields: spec.fields.filter((f) => columns.has(f)) };
    const datasetUpdatedAt = toIsoDate(meta.data.rowsUpdatedAt);

    const outcome = liveSpec.match === "parcel"
      ? await queryParcelDataset(liveSpec, input.address, geocodePoint, queryAttempts)
      : liveSpec.match === "point"
        ? await queryPointDataset(liveSpec, geocodePoint, queryAttempts)
        : await queryAddressDataset(liveSpec, addressVariants, queryAttempts);
    if (!outcome) {
      const why = liveSpec.match === "point" ? "the address could not be geocoded to a point" : "the address has no house number to match on";
      dataGaps.push(buildDataGap(`${spec.label}: ${why}.`, why, "missing", spec.recordType, buildDatasetSourcePointer(spec.datasetId)));
      continue;
    }
    const { result, queryNote } = outcome;
    if (result.errors.length > 0) {
      log(`${spec.label} (${spec.datasetId}): ${result.errors.join("; ")}`);
      dataGaps.push(buildDataGap(
        `${spec.label} (${spec.datasetId}) query was not complete.`,
        result.errors.join("; "),
        result.fetched > 0 ? "stale" : "unavailable",
        spec.recordType,
        buildDatasetSourcePointer(spec.datasetId, queryNote)
      ));
    }
    log(`${spec.label} (${spec.datasetId}): ${formatFetchCount(result)} in ${result.pages} page(s).`);

    const rows = result.rows
      .map((row) => sanitizeRecord(row, liveSpec))
      .filter((row) => Object.keys(row).length > 0);
    if (liveSpec.dateField) {
      rows.sort((a, b) => (parseDallasDate(b[liveSpec.dateField!]) ?? -Infinity) - (parseDallasDate(a[liveSpec.dateField!]) ?? -Infinity));
    }
    if (rows.length === 0 && result.errors.length === 0) {
      dataGaps.push(buildDataGap(
        `${spec.label} returned no records for this address.`,
        `Query returned 0 rows (server count ${result.expected ?? "unknown"}). Zero rows means no matching record, not proof of absence.`,
        "missing",
        spec.recordType,
        buildDatasetSourcePointer(spec.datasetId, queryNote)
      ));
    }
    const sourceUrl = result.requestUrls[1] || result.requestUrls[0] || datasetUrl;
    summaries.push(summarizeDataset({ spec: liveSpec, rows, expected: result.expected, queryNote, sourceUrl: datasetUrl, datasetUpdatedAt }));
    sources.push(buildNormalizedSource(datasetUrl, `Dallas Open Data: ${spec.label}`));
    if (rows.length > 0) {
      attachments.push({
        name: `Dallas Open Data - ${spec.label}`,
        datasetId: spec.datasetId,
        sourceUrl,
        query: queryNote,
        expected: result.expected,
        fetched: rows.length,
        datasetUpdatedAt,
        rows
      });
    }
  }

  const dedupedSources = Array.from(new Map(sources.map((source) => [source.uri, source])).values());
  const findingsText = [
    "Dallas Open Data evidence. Police and 311 rows have names removed and block-level addresses; property, permit and certificate rows are public records shown as published.",
    ...summaries,
    "Counts are complete record counts from each dataset (every page was fetched). Zero results mean the query returned no rows, not a guarantee of absence."
  ].join("\n\n");

  return { findingsText, sources: dedupedSources, dataGaps, queryAttempts, attachments };
};

const normalizeAddressForQuery = (value: string) =>
  value
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const stripUnit = (value: string) => value.replace(/\s+(?:#|APT|APARTMENT|UNIT|SUITE|STE|BLDG|BUILDING|FL|FLOOR|LOT)\s*\w+\b/i, "").trim();

export const buildDallasAddressVariants = (address: string): string[] => {
  const baseVariants = normalizeAddressVariants(address);
  const variants = new Set<string>();

  for (const raw of baseVariants) {
    if (!raw) continue;
    const streetOnly = stripUnit(raw.split(",")[0]);
    if (!streetOnly) continue;
    const normalized = normalizeAddressForQuery(streetOnly);
    const tokens = normalized.split(" ").filter(Boolean);
    if (tokens.length === 0) continue;
    variants.add(normalized);

    const hasPrefixDirection = tokens.length >= 2 && /^\d+$/.test(tokens[0]) && DIRECTION_TOKENS.has(tokens[1]);
    const hasSuffixDirection = tokens.length >= 2 && DIRECTION_TOKENS.has(tokens[tokens.length - 1]);
    const hasStreetSuffix = tokens.length >= 2 && STREET_SUFFIX_TOKENS.has(tokens[tokens.length - 1]);

    const withoutPrefix = hasPrefixDirection
      ? [tokens[0], ...tokens.slice(2)].join(" ")
      : null;
    const withoutSuffix = hasStreetSuffix
      ? tokens.slice(0, -1).join(" ")
      : null;
    const withoutSuffixDirection = hasSuffixDirection
      ? tokens.slice(0, -1).join(" ")
      : null;
    const withoutNumber = /^\d+$/.test(tokens[0])
      ? tokens.slice(1).join(" ")
      : null;
    const withoutNumberAndPrefixDirection = (withoutNumber && tokens.length >= 3 && DIRECTION_TOKENS.has(tokens[1]))
      ? tokens.slice(2).join(" ")
      : null;
    const withoutNumberStreetSuffix = (withoutNumber && hasStreetSuffix)
      ? withoutNumber.split(" ").slice(0, -1).join(" ")
      : null;

    if (withoutPrefix) variants.add(withoutPrefix);
    if (withoutSuffix) variants.add(withoutSuffix);
    if (withoutSuffixDirection) variants.add(withoutSuffixDirection);
    if (withoutNumber) variants.add(withoutNumber);
    if (withoutNumberAndPrefixDirection) variants.add(withoutNumberAndPrefixDirection);
    if (withoutNumberStreetSuffix) variants.add(withoutNumberStreetSuffix);

    if (withoutPrefix && withoutSuffix) {
      variants.add(`${withoutPrefix.split(" ").slice(0, -1).join(" ")}`.trim());
    }
  }

  return Array.from(variants).filter(Boolean);
};



