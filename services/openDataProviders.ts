import type {
  IsoDateString,
  IsoDateTimeString,
  OpenDataPortalType,
  OpenDatasetMetadata,
  OpenDataRuntimeConfig
} from "../types";
import {
  OPEN_DATA_DISCOVERY_MAX_DATASETS,
  OPEN_DATA_DISCOVERY_MAX_ITEM_FETCHES,
  OPEN_DATA_QUERY_CACHE_TTL_MS
} from "../constants";
import { fetchJsonWithRetry, fetchTextWithRetry, enforceRateLimit } from "./openDataHttp";
import { getOpenDataConfig } from "./openDataConfig";
import { buildSocrataSodaEndpoint, planSocrataDiscoveryQuery } from "./socrataRagPlanner";
import { recordRagOutcome } from "./ragTelemetry";
import { pointInGeometry } from "./spatialJoin";
import { arcgisFetchAll } from "./openDataPaging";
import type { GeoJsonGeometry } from "./parcelResolution";

export type OpenDataField = {
  name: string;
  type?: string;
  description?: string;
  isGeometry?: boolean;
};

export type OpenDataDistribution = {
  format?: string;
  accessUrl?: string;
  downloadUrl?: string;
};

export type OpenDataRecord = {
  id?: string;
  attributes: Record<string, unknown>;
  geometry?: GeoJsonGeometry;
};

export type OpenDataProviderError = {
  code: string;
  message: string;
  status?: number;
};

export type OpenDataQueryResult = {
  records: OpenDataRecord[];
  fields?: OpenDataField[];
  total?: number;
  nextOffset?: number;
  errors?: OpenDataProviderError[];
  /** Pages requested and rows received, so callers can log "N records in M pages". */
  pagesFetched?: number;
  /** Server-side count where the server reports one. */
  expected?: number;
  /** Problems that left a result incomplete (rows were still returned). Logged by callers, never dropped. */
  warnings?: OpenDataProviderError[];
};

export type OpenDataProviderContext = {
  portalUrl: string;
  portalType: OpenDataPortalType;
  config?: OpenDataRuntimeConfig;
};

export type OpenDataQueryInput = {
  datasetId: string;
  searchText?: string;
  point?: { lat: number; lon: number };
  geometry?: GeoJsonGeometry;
  /** Optional caller limit. Leave unset to read every matching record (the default). */
  limit?: number;
  offset?: number;
};

export interface OpenDataProvider {
  type: OpenDataPortalType;
  portalUrl: string;
  discoverDatasets: (query: string, limit?: number) => Promise<OpenDatasetMetadata[]>;
  fetchMetadata: (datasetId: string) => Promise<OpenDatasetMetadata | null>;
  listFields: (datasetId: string) => Promise<OpenDataField[]>;
  getDistributions: (datasetId: string) => Promise<OpenDataDistribution[]>;
  queryByText: (input: OpenDataQueryInput) => Promise<OpenDataQueryResult>;
  queryByGeometry: (input: OpenDataQueryInput) => Promise<OpenDataQueryResult>;
}

const toIsoDateString = (value: unknown): IsoDateString | undefined => {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.valueOf())) return parsed.toISOString().slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  }
  if (typeof value === "number") {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.valueOf())) return parsed.toISOString().slice(0, 10);
  }
  return undefined;
};

const toIsoDateTimeString = (value?: Date): IsoDateTimeString => (value || new Date()).toISOString();

const normalizePortalUrl = (value: string) => {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed.replace(/\/$/, "");
  return `https://${trimmed}`.replace(/\/$/, "");
};

const getPortalDomain = (portalUrl: string) => {
  try {
    const host = new URL(normalizePortalUrl(portalUrl)).hostname.toLowerCase();
    return host.startsWith("www.") ? host.slice(4) : host;
  } catch (_) {
    const cleaned = portalUrl.toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    return cleaned.startsWith("www.") ? cleaned.slice(4) : cleaned;
  }
};

const asString = (value: unknown): string | undefined => {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
  }
  return undefined;
};

const asStringFrom = (...values: unknown[]) => {
  for (const value of values) {
    const str = asString(value);
    if (str) return str;
    if (value && typeof value === "object") {
      const name = asString((value as { name?: unknown }).name);
      if (name) return name;
      const title = asString((value as { title?: unknown }).title);
      if (title) return title;
      const label = asString((value as { label?: unknown }).label);
      if (label) return label;
      const id = asString((value as { id?: unknown }).id);
      if (id) return id;
    }
  }
  return undefined;
};

const asUrlString = (value: unknown) => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return /^https?:\/\//i.test(trimmed) ? trimmed : undefined;
};

const parseLicenseDetails = (value: unknown) => {
  if (!value) return { license: undefined, licenseUrl: undefined };
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return { license: undefined, licenseUrl: undefined };
    return { license: trimmed, licenseUrl: asUrlString(trimmed) };
  }
  if (typeof value === "object") {
    const license = asStringFrom(
      (value as { name?: unknown }).name,
      (value as { title?: unknown }).title,
      (value as { label?: unknown }).label,
      (value as { id?: unknown }).id
    );
    const licenseUrl = asStringFrom(
      (value as { url?: unknown }).url,
      (value as { href?: unknown }).href,
      (value as { link?: unknown }).link,
      (value as { uri?: unknown }).uri,
      (value as { "@id"?: unknown })["@id"]
    );
    return {
      license: license || (licenseUrl ? licenseUrl : undefined),
      licenseUrl: licenseUrl || (license && asUrlString(license) ? license : undefined)
    };
  }
  return { license: undefined, licenseUrl: undefined };
};

const parseTermsDetails = (value: unknown) => {
  if (!value) return { termsOfService: undefined, termsUrl: undefined };
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return { termsOfService: undefined, termsUrl: undefined };
    if (asUrlString(trimmed)) return { termsOfService: undefined, termsUrl: trimmed };
    return { termsOfService: trimmed, termsUrl: undefined };
  }
  if (typeof value === "object") {
    const termsText = asStringFrom(
      (value as { name?: unknown }).name,
      (value as { title?: unknown }).title,
      (value as { label?: unknown }).label,
      (value as { description?: unknown }).description
    );
    const termsUrl = asStringFrom(
      (value as { url?: unknown }).url,
      (value as { href?: unknown }).href,
      (value as { link?: unknown }).link,
      (value as { uri?: unknown }).uri,
      (value as { "@id"?: unknown })["@id"]
    );
    return {
      termsOfService: termsText,
      termsUrl: termsUrl || (termsText && asUrlString(termsText) ? termsText : undefined)
    };
  }
  return { termsOfService: undefined, termsUrl: undefined };
};

const collectAccessConstraints = (...values: unknown[]) => {
  const out: string[] = [];
  const pushValue = (value: unknown) => {
    if (!value) return;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed) out.push(trimmed);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach(pushValue);
      return;
    }
    if (typeof value === "object") {
      const str = asStringFrom(
        (value as { label?: unknown }).label,
        (value as { name?: unknown }).name,
        (value as { title?: unknown }).title,
        (value as { id?: unknown }).id,
        (value as { "@id"?: unknown })["@id"]
      );
      if (str) out.push(str);
    }
  };
  values.forEach(pushValue);
  return Array.from(new Set(out));
};

const parsePublisher = (value: unknown) => {
  if (!value) return undefined;
  if (typeof value === "string") return value.trim() || undefined;
  if (typeof value === "object") {
    const name = asStringFrom((value as { name?: unknown }).name, (value as { title?: unknown }).title, (value as { label?: unknown }).label);
    if (name) return name;
    const id = asString((value as { "@id"?: unknown })["@id"]);
    if (id) return id;
  }
  return undefined;
};

const normalizeDataset = (input: {
  portalType: OpenDataPortalType;
  portalUrl: string;
  datasetId?: string;
  title?: string;
  description?: string;
  source?: string;
  lastUpdated?: IsoDateString;
  license?: string;
  licenseUrl?: string;
  termsOfService?: string;
  termsUrl?: string;
  accessConstraints?: string[];
  dataUrl?: string;
  homepageUrl?: string;
  tags?: string[];
}): OpenDatasetMetadata | null => {
  const title = asString(input.title);
  if (!title) return null;
  return {
    id: `dataset-${Math.random().toString(36).slice(2, 10)}`,
    portalType: input.portalType,
    portalUrl: input.portalUrl,
    datasetId: asString(input.datasetId),
    title,
    description: asString(input.description),
    source: asString(input.source),
    lastUpdated: input.lastUpdated,
    license: asString(input.license),
    licenseUrl: asString(input.licenseUrl),
    termsOfService: asString(input.termsOfService),
    termsUrl: asString(input.termsUrl),
    accessConstraints: input.accessConstraints && input.accessConstraints.length > 0 ? input.accessConstraints : undefined,
    dataUrl: asString(input.dataUrl),
    homepageUrl: asString(input.homepageUrl),
    tags: input.tags && input.tags.length > 0 ? input.tags : undefined,
    retrievedAt: toIsoDateTimeString()
  };
};

const normalizePoint = (point?: { lat: number; lon: number }) => {
  if (!point) return null;
  if (!Number.isFinite(point.lat) || !Number.isFinite(point.lon)) return null;
  if (point.lat < -90 || point.lat > 90) return null;
  if (point.lon < -180 || point.lon > 180) return null;
  return point;
};

const fetchJsonWithPortalCache = <T>(
  url: string,
  options: {
    headers?: Record<string, string>;
    signal?: AbortSignal;
    retries?: number;
    minDelayMs?: number;
  } = {},
  context: { portalType?: OpenDataPortalType; portalUrl?: string } = {}
) => fetchJsonWithRetry<T>(
  url,
  { cacheTtlMs: OPEN_DATA_QUERY_CACHE_TTL_MS, ...options },
  context
);

const fetchTextWithPortalCache = (
  url: string,
  options: {
    headers?: Record<string, string>;
    signal?: AbortSignal;
    retries?: number;
    minDelayMs?: number;
  } = {},
  context: { portalType?: OpenDataPortalType; portalUrl?: string } = {}
) => fetchTextWithRetry(
  url,
  { cacheTtlMs: OPEN_DATA_QUERY_CACHE_TTL_MS, ...options },
  context
);

export const detectPortalType = (portalUrl: string): OpenDataPortalType => {
  const normalized = normalizePortalUrl(portalUrl).toLowerCase();
  let hostname = "";
  let pathname = "";
  try {
    const parsed = new URL(normalized);
    hostname = parsed.hostname.toLowerCase();
    pathname = parsed.pathname.toLowerCase();
  } catch (_) {
    hostname = normalized;
    pathname = normalized;
  }
  if (pathname.endsWith("/data.json") || pathname.endsWith("/catalog.json")) return "dcat";
  if (hostname.includes("arcgis") || hostname.includes("hub.arcgis") || hostname.includes("opendata.arcgis")) return "arcgis";
  if (hostname.includes("socrata")) return "socrata";
  if (normalized.includes("/api/views/") || normalized.includes("/resource/")) return "socrata";
  return "unknown";
};

export const probePortalType = async (portalUrl: string): Promise<OpenDataPortalType> => {
  const base = normalizePortalUrl(portalUrl);
  const socrataPlan = planSocrataDiscoveryQuery({ portalUrl: base, query: "parcel", limit: 1 });
  const socrataProbe = await fetchJsonWithPortalCache<any>(socrataPlan.endpoint, { retries: 0 }, { portalType: "unknown", portalUrl: base });
  if (socrataProbe.ok && socrataProbe.data && Array.isArray(socrataProbe.data?.results) && socrataProbe.data.results.length > 0) {
    return "socrata";
  }

  const arcgisUrl = `${base}/sharing/rest/search?f=json&q=type%3A%22Feature%20Service%22&num=1`;
  const arcgisProbe = await fetchJsonWithPortalCache<any>(arcgisUrl, { retries: 0 }, { portalType: "unknown", portalUrl: base });
  if (arcgisProbe.ok && arcgisProbe.data && Array.isArray(arcgisProbe.data?.results)) {
    return "arcgis";
  }

  const dcatUrl = `${base}/data.json`;
  const dcatProbe = await fetchJsonWithPortalCache<any>(dcatUrl, { retries: 0 }, { portalType: "unknown", portalUrl: base });
  if (dcatProbe.ok && dcatProbe.data && (Array.isArray(dcatProbe.data?.dataset) || Array.isArray(dcatProbe.data?.datasets))) {
    return "dcat";
  }
  return "unknown";
};

const buildSocrataHeaders = (config: OpenDataRuntimeConfig) => {
  const headers: Record<string, string> = {};
  if (config.auth.socrataAppToken) {
    headers["X-App-Token"] = config.auth.socrataAppToken;
  }
  return headers;
};

const SOCRATA_TEXT_FIELD_PATTERN = /address|situs|site|location|parcel|apn|pin|account|acct|taxroll|owner|legal/i;
const SOCRATA_GEOMETRY_TYPE_PATTERN = /(location|point|polygon|line|multipolygon|multiline|geometry)/i;
const SOCRATA_TEXT_TYPE_PATTERN = /(text|multiline|url|email|phone)/i;
const SOCRATA_NON_TEXT_TYPE_PATTERN = /(location|point|polygon|line|multipolygon|multiline|geometry|number|money|percent|checkbox|calendar|date|timestamp)/i;
const SOCRATA_ID_FIELD_PATTERN = /(^id$|_id$|^sid$|parcel|apn|pin|account|acct|taxroll|record|case)/i;
const SOCRATA_ADDRESS_FIELD_PATTERN = /address|situs|site|street|location|block|legal|owner/i;
const SOCRATA_LAT_FIELD_PATTERN = /(lat|latitude)$/i;
const SOCRATA_LON_FIELD_PATTERN = /(lon|lng|long|longitude)$/i;

const isSocrataTextField = (field: OpenDataField) => {
  if (!field.name || field.isGeometry) return false;
  const type = (field.type || "").toLowerCase();
  if (type && SOCRATA_NON_TEXT_TYPE_PATTERN.test(type)) {
    return false;
  }
  if (/^(location|the_geom|geom)$/i.test(field.name)) {
    return false;
  }
  if (type && !SOCRATA_TEXT_TYPE_PATTERN.test(type)) {
    return false;
  }
  return SOCRATA_TEXT_FIELD_PATTERN.test(field.name);
};

const escapeSocrataLiteral = (value: string) => value.replace(/\\/g, "\\\\").replace(/'/g, "''");
const quoteSocrataIdentifier = (fieldName: string) => /^[a-z_][a-z0-9_]*$/i.test(fieldName) ? fieldName : `\`${fieldName.replace(/`/g, "")}\``;
const tokenizeSocrataSearch = (value: string) =>
  Array.from(new Set(
    String(value || "")
      .toUpperCase()
      .split(/[^A-Z0-9]+/)
      .map((token) => token.trim())
      .filter((token) => token.length >= 2)
  ));
const parseSocrataRecordId = (row: Record<string, unknown>) => {
  if (!row || typeof row !== "object") return undefined;
  const direct = asStringFrom((row as any).id, (row as any).sid, (row as any)[":id"]);
  if (direct) return direct;
  for (const [key, value] of Object.entries(row)) {
    if (!SOCRATA_ID_FIELD_PATTERN.test(key)) continue;
    const parsed = asString(value);
    if (parsed) return parsed;
  }
  return undefined;
};

const buildSocrataWhereForText = (searchText: string, fields: OpenDataField[]) => {
  const trimmed = searchText.trim();
  if (!trimmed) return null;
  const searchableFields = fields
    .filter((field) => isSocrataTextField(field));
  if (searchableFields.length === 0) return null;
  const escaped = escapeSocrataLiteral(trimmed.toUpperCase());
  const predicates = searchableFields.map((field) => `upper(${quoteSocrataIdentifier(field.name)}) like '%${escaped}%'`);
  if (predicates.length === 1) {
    return predicates[0];
  }
  return `(${predicates.join(" OR ")})`;
};

const buildSocrataFieldSelect = (
  fields: OpenDataField[],
  options: {
    includeSearchableText?: boolean;
    includeGeometry?: boolean;
    includeIds?: boolean;
    maxFields?: number;
  } = {}
) => {
  const includeSearchableText = options.includeSearchableText !== false;
  const includeGeometry = options.includeGeometry !== false;
  const includeIds = options.includeIds !== false;
  const maxFields = Math.max(3, Math.min(24, Math.floor(options.maxFields ?? 12)));
  const selected = new Set<string>();
  const push = (fieldName?: string) => {
    const name = asString(fieldName);
    if (!name) return;
    selected.add(name);
  };

  if (includeIds) {
    fields.forEach((field) => {
      if (SOCRATA_ID_FIELD_PATTERN.test(field.name)) push(field.name);
    });
  }
  if (includeSearchableText) {
    fields
      .filter((field) => isSocrataTextField(field))
      .forEach((field) => push(field.name));
  }
  if (includeGeometry) {
    fields
      .filter((field) => field.isGeometry)
      .forEach((field) => push(field.name));
  }
  if (selected.size === 0) return undefined;
  const serialized = Array.from(selected).slice(0, maxFields).map((name) => quoteSocrataIdentifier(name));
  if (serialized.length === 0) return undefined;
  return serialized.join(", ");
};

const buildSocrataTextQueryTemplates = (
  searchText: string,
  fields: OpenDataField[]
): Array<{ label: string; where?: string; fullText?: string }> => {
  const trimmed = searchText.trim();
  if (!trimmed) return [{ label: "q_fallback", fullText: searchText }];
  const escaped = escapeSocrataLiteral(trimmed.toUpperCase());
  const tokens = tokenizeSocrataSearch(trimmed).slice(0, 6).map((token) => escapeSocrataLiteral(token));
  const searchable = fields.filter((field) => isSocrataTextField(field));
  const idFields = searchable.filter((field) => SOCRATA_ID_FIELD_PATTERN.test(field.name));
  const addressFields = searchable.filter((field) => SOCRATA_ADDRESS_FIELD_PATTERN.test(field.name));
  const broadFields = searchable.length > 0 ? searchable : fields.filter((field) => !field.isGeometry).slice(0, 8);
  const templates: Array<{ label: string; where?: string; fullText?: string }> = [];

  if (idFields.length > 0 && /[0-9]/.test(trimmed)) {
    const idExact = idFields.map((field) => `upper(${quoteSocrataIdentifier(field.name)}) = '${escaped}'`);
    templates.push({ label: "id_exact", where: idExact.length === 1 ? idExact[0] : `(${idExact.join(" OR ")})` });
    const idContains = idFields.map((field) => `upper(${quoteSocrataIdentifier(field.name)}) like '%${escaped}%'`);
    templates.push({ label: "id_contains", where: idContains.length === 1 ? idContains[0] : `(${idContains.join(" OR ")})` });
  }

  if (addressFields.length > 0) {
    const addressContains = addressFields.map((field) => `upper(${quoteSocrataIdentifier(field.name)}) like '%${escaped}%'`);
    templates.push({
      label: "address_contains",
      where: addressContains.length === 1 ? addressContains[0] : `(${addressContains.join(" OR ")})`
    });
    if (tokens.length >= 2) {
      const tokenAnd = tokens.map((token) => {
        const tokenPredicates = addressFields.map(
          (field) => `upper(${quoteSocrataIdentifier(field.name)}) like '%${token}%'`
        );
        return tokenPredicates.length === 1 ? tokenPredicates[0] : `(${tokenPredicates.join(" OR ")})`;
      });
      templates.push({ label: "address_tokens_and", where: tokenAnd.join(" AND ") });
    }
  }

  const broadWhere = buildSocrataWhereForText(searchText, broadFields);
  if (broadWhere) {
    templates.push({ label: "broad_like", where: broadWhere });
  }
  templates.push({ label: "q_fallback", fullText: searchText });
  return templates;
};

const pointToBufferedPolygon = (lon: number, lat: number, delta = 0.00005): GeoJsonGeometry => ({
  type: "Polygon",
  coordinates: [[
    [lon - delta, lat - delta],
    [lon + delta, lat - delta],
    [lon + delta, lat + delta],
    [lon - delta, lat + delta],
    [lon - delta, lat - delta]
  ]]
});

const parseSocrataGeometry = (value: any): GeoJsonGeometry | undefined => {
  if (!value || typeof value !== "object") return undefined;
  if (Array.isArray((value as any).coordinates) && (value as any).type) {
    const coords = (value as any).coordinates;
    if ((value as any).type === "Point" && coords.length >= 2) {
      const lon = Number(coords[0]);
      const lat = Number(coords[1]);
      if (Number.isFinite(lat) && Number.isFinite(lon)) {
        return pointToBufferedPolygon(lon, lat);
      }
    }
    return value as GeoJsonGeometry;
  }
  if (typeof value.latitude === "string" || typeof value.latitude === "number") {
    const lat = Number(value.latitude);
    const lon = Number(value.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lon)) {
      return pointToBufferedPolygon(lon, lat);
    }
  }
  return undefined;
};

const parseSocrataCoordinateGeometry = (attributes: Record<string, unknown>): GeoJsonGeometry | undefined => {
  const keys = Object.keys(attributes || {});
  const latKey = keys.find((key) => SOCRATA_LAT_FIELD_PATTERN.test(key));
  const lonKey = keys.find((key) => SOCRATA_LON_FIELD_PATTERN.test(key));
  if (!latKey || !lonKey) return undefined;
  const lat = Number(attributes[latKey]);
  const lon = Number(attributes[lonKey]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return undefined;
  return pointToBufferedPolygon(lon, lat);
};

const pickSocrataCoordinateFields = (fields: OpenDataField[]) => {
  const latField = fields.find((field) => SOCRATA_LAT_FIELD_PATTERN.test(field.name))?.name;
  const lonField = fields.find((field) => SOCRATA_LON_FIELD_PATTERN.test(field.name))?.name;
  if (!latField || !lonField) return null;
  return { latField, lonField };
};

const bboxFromGeometry = (geometry: GeoJsonGeometry) => {
  const points: Array<[number, number]> = geometry.type === "Polygon"
    ? (geometry.coordinates[0] || [])
    : geometry.coordinates.flatMap((polygon) => polygon[0] || []);
  if (points.length === 0) return null;
  let minLon = Number.POSITIVE_INFINITY;
  let maxLon = Number.NEGATIVE_INFINITY;
  let minLat = Number.POSITIVE_INFINITY;
  let maxLat = Number.NEGATIVE_INFINITY;
  points.forEach(([lon, lat]) => {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    minLon = Math.min(minLon, lon);
    maxLon = Math.max(maxLon, lon);
    minLat = Math.min(minLat, lat);
    maxLat = Math.max(maxLat, lat);
  });
  if (!Number.isFinite(minLon) || !Number.isFinite(maxLon) || !Number.isFinite(minLat) || !Number.isFinite(maxLat)) {
    return null;
  }
  return { minLon, maxLon, minLat, maxLat };
};

const wktFromPolygon = (geometry: GeoJsonGeometry) => {
  if (geometry.type === "Polygon") {
    const ring = geometry.coordinates[0] || [];
    return `POLYGON((${ring.map((coord) => `${coord[0]} ${coord[1]}`).join(", ")}))`;
  }
  const parts = geometry.coordinates.map((poly) => {
    const ring = poly[0] || [];
    return `((${ring.map((coord) => `${coord[0]} ${coord[1]}`).join(", ")}))`;
  });
  return `MULTIPOLYGON(${parts.join(", ")})`;
};

const coerceSocrataRows = (payload: unknown): Array<Record<string, unknown>> | null => {
  const candidates = [
    payload,
    (payload as any)?.data,
    (payload as any)?.results,
    (payload as any)?.rows,
    (payload as any)?.result?.rows
  ];
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue;
    const rows = candidate.filter((row) => row && typeof row === "object") as Array<Record<string, unknown>>;
    if (rows.length > 0 || candidate.length === 0) {
      return rows;
    }
  }
  return null;
};

const buildSocrataProvider = (context: OpenDataProviderContext): OpenDataProvider => {
  const portalUrl = normalizePortalUrl(context.portalUrl);
  const config = context.config || getOpenDataConfig();
  const headers = buildSocrataHeaders(config);
  const socrataRateLimitMs = config.auth.socrataAppToken ? 100 : 500;
  const preferSocrataV3 = config.featureFlags?.socrataPreferV3 === true;
  const socrataViewCache = new Map<string, any | null>();
  const socrataMetadataCache = new Map<string, OpenDatasetMetadata | null>();
  const socrataFieldsCache = new Map<string, OpenDataField[]>();

  const fetchSocrataView = async (datasetId: string) => {
    if (!datasetId) return null;
    if (socrataViewCache.has(datasetId)) {
      return socrataViewCache.get(datasetId) ?? null;
    }
    const metaUrl = `${portalUrl}/api/views/${datasetId}.json`;
    await enforceRateLimit(`socrata:${portalUrl}`, socrataRateLimitMs);
    const response = await fetchJsonWithPortalCache<any>(metaUrl, { headers }, { portalType: "socrata", portalUrl });
    if (!response.ok || !response.data) {
      socrataViewCache.set(datasetId, null);
      return null;
    }
    socrataViewCache.set(datasetId, response.data);
    return response.data;
  };

  const buildSocrataOrderClause = (fields: OpenDataField[]) => {
    const preferred = fields.find((field) => SOCRATA_ID_FIELD_PATTERN.test(field.name))?.name;
    if (preferred) return `${quoteSocrataIdentifier(preferred)} ASC`;
    return ":id ASC";
  };

  const toSocrataRecord = (row: Record<string, unknown>, geometryFieldNames: string[] = []): OpenDataRecord => {
    let geometry = parseSocrataGeometry((row as any).location || (row as any).geom || (row as any).the_geom);
    if (!geometry) {
      for (const fieldName of geometryFieldNames) {
        geometry = parseSocrataGeometry((row as any)[fieldName]);
        if (geometry) break;
      }
    }
    if (!geometry) {
      geometry = parseSocrataCoordinateGeometry(row);
    }
    return {
      id: parseSocrataRecordId(row),
      attributes: row,
      geometry
    };
  };

  const runPagedSocrataQuery = async (input: {
    datasetId: string;
    baseParams: URLSearchParams;
    limit?: number;
    offset: number;
    orderClause?: string;
    geometryFieldNames?: string[];
  }): Promise<OpenDataQueryResult> => {
    // No row or page cap: page until the server returns a short page (or the caller's own limit).
    const safeLimit = input.limit === undefined ? Number.POSITIVE_INFINITY : Math.max(1, Math.trunc(input.limit));
    const safeOffset = Math.max(0, Math.trunc(input.offset));
    const perPage = Number.isFinite(safeLimit) ? Math.max(1, Math.min(1000, safeLimit)) : 1000;
    const records: OpenDataRecord[] = [];
    const seenRecordKeys = new Set<string>();
    const geometryFieldNames = Array.isArray(input.geometryFieldNames) ? input.geometryFieldNames : [];
    let currentOffset = safeOffset;
    let pages = 0;
    let lastError: OpenDataProviderError | undefined;
    let lastRagUsageId: string | undefined;

    while (records.length < safeLimit) {
      const pageParams = new URLSearchParams(input.baseParams);
      const remaining = Math.max(1, safeLimit - records.length);
      pageParams.set("$limit", String(Math.min(perPage, remaining)));
      pageParams.set("$offset", String(currentOffset));
      // A stable order is required for $offset paging to return every row exactly once.
      if (!pageParams.has("$order")) {
        pageParams.set("$order", input.orderClause ? `${input.orderClause},:id` : ":id");
      }
      const primarySodaPlan = buildSocrataSodaEndpoint({
        portalUrl,
        datasetId: input.datasetId,
        preferV3: preferSocrataV3,
        hasAppToken: Boolean(config.auth.socrataAppToken),
        params: pageParams
      });
      const fallbackSodaPlan = primarySodaPlan.version === "3.0"
        ? buildSocrataSodaEndpoint({
            portalUrl,
            datasetId: input.datasetId,
            preferV3: false,
            hasAppToken: Boolean(config.auth.socrataAppToken),
            params: pageParams
          })
        : null;
      const plans = fallbackSodaPlan ? [primarySodaPlan, fallbackSodaPlan] : [primarySodaPlan];
      let pageRows: Array<Record<string, unknown>> | null = null;
      let pageError: OpenDataProviderError | undefined;

      for (let i = 0; i < plans.length; i += 1) {
        const sodaPlan = plans[i];
        lastRagUsageId = sodaPlan.ragUsageId;
        await enforceRateLimit(`socrata:${portalUrl}`, socrataRateLimitMs);
        const response = await fetchJsonWithPortalCache<any>(sodaPlan.url, { headers }, { portalType: "socrata", portalUrl });
        const rows = response.ok ? coerceSocrataRows(response.data) : null;
        const success = response.ok && Array.isArray(rows);
        if (lastRagUsageId) recordRagOutcome(lastRagUsageId, success && rows.length > 0);
        if (!success) {
          const errorMessage = "error" in response ? response.error : "query failed";
          pageError = { code: "query_failed", message: errorMessage, status: response.status };
          const shouldFallback = i < plans.length - 1;
          if (shouldFallback) continue;
          break;
        }
        pageRows = rows;
        break;
      }

      if (!Array.isArray(pageRows)) {
        lastError = pageError || { code: "query_failed", message: "query failed" };
        break;
      }
      if (pageRows.length === 0) {
        break;
      }

      const before = records.length;
      pageRows.forEach((row: any) => {
        const record = toSocrataRecord(row, geometryFieldNames);
        const key = record.id || JSON.stringify(record.attributes || {});
        if (seenRecordKeys.has(key)) return;
        seenRecordKeys.add(key);
        records.push(record);
      });
      if (records.length === before) {
        // The server ignored $offset and repeated rows already received: stop, and say so.
        lastError = { code: "paging_repeated_rows", message: `server repeated rows at offset ${currentOffset}; paging stopped` };
        break;
      }

      // Some servers cap a page below the requested $limit, so a short page is not proof of the
      // end: keep paging until a page comes back empty.
      currentOffset += pageRows.length;
      pages += 1;
    }

    const nextOffset = Number.isFinite(safeLimit) && records.length >= safeLimit ? safeOffset + records.length : undefined;
    if (records.length > 0) {
      const sliced = Number.isFinite(safeLimit) ? records.slice(0, safeLimit) : records;
      return {
        records: sliced,
        nextOffset,
        pagesFetched: pages,
        total: sliced.length,
        // A page error after some rows arrived is reported, never swallowed.
        warnings: lastError ? [{ ...lastError, message: `${lastError.message} (after ${records.length} rows; result incomplete)` }] : undefined
      };
    }
    if (lastError) {
      return { records: [], errors: [lastError], pagesFetched: pages };
    }
    return { records: [], nextOffset: undefined, pagesFetched: pages, total: 0 };
  };

  const discoverDatasets = async (query: string, limit = OPEN_DATA_DISCOVERY_MAX_DATASETS) => {
    const portalDomain = getPortalDomain(portalUrl);
    const plans = [
      planSocrataDiscoveryQuery({
        portalUrl,
        query,
        limit,
        filters: {
          domains: portalDomain,
          only: "datasets",
          order: "updated_at desc"
        }
      }),
      planSocrataDiscoveryQuery({
        portalUrl,
        query,
        limit,
        filters: {
          only: "datasets",
          order: "updated_at desc"
        }
      }),
      planSocrataDiscoveryQuery({ portalUrl, query, limit })
    ];

    const merged = new Map<string, OpenDatasetMetadata>();
    for (let i = 0; i < plans.length; i += 1) {
      const plan = plans[i];
      await enforceRateLimit(`socrata:${portalUrl}`, socrataRateLimitMs);
      const response = await fetchJsonWithPortalCache<any>(plan.endpoint, { headers }, { portalType: "socrata", portalUrl });
      if (!response.ok || !response.data) {
        if (plan.ragUsageId) recordRagOutcome(plan.ragUsageId, false);
        continue;
      }
      const results = Array.isArray(response.data?.results) ? response.data.results : [];
      for (const entry of results) {
        const resource = entry?.resource || entry;
        const metadata = entry?.metadata || {};
        const title = asStringFrom(resource?.name, resource?.title, entry?.name, entry?.title);
        const datasetId = asStringFrom(resource?.id, entry?.id);
        const lastUpdated = toIsoDateString(resource?.updatedAt || resource?.updated_at || entry?.updatedAt || entry?.updated_at);
        const source = asStringFrom(resource?.attribution, metadata?.publisher?.name, metadata?.attribution, entry?.attribution);
        const licenseInfo = parseLicenseDetails(resource?.license || metadata?.license || entry?.license);
        const termsInfo = parseTermsDetails(metadata?.termsOfService || entry?.termsOfService || entry?.terms);
        const accessConstraints = collectAccessConstraints(metadata?.accessLevel, metadata?.accessLevelComment, metadata?.accessRights, metadata?.rights);
        const dataUrl = asStringFrom(resource?.link, resource?.dataUrl, entry?.permalink);
        const homepageUrl = asStringFrom(entry?.permalink, entry?.link);
        const tags = Array.isArray(entry?.tags) ? entry.tags.filter((tag: unknown) => typeof tag === "string") : undefined;

        const dataset = normalizeDataset({
          portalType: "socrata",
          portalUrl,
          datasetId,
          title,
          description: asStringFrom(resource?.description, entry?.description),
          source: source || portalUrl,
          lastUpdated,
          license: licenseInfo.license,
          licenseUrl: licenseInfo.licenseUrl,
          termsOfService: termsInfo.termsOfService,
          termsUrl: termsInfo.termsUrl,
          accessConstraints,
          dataUrl,
          homepageUrl,
          tags
        });
        if (!dataset) continue;
        const key = (dataset.datasetId || dataset.title).toLowerCase();
        if (!merged.has(key)) {
          merged.set(key, dataset);
        }
      }
      if (plan.ragUsageId) recordRagOutcome(plan.ragUsageId, results.length > 0);
      if (merged.size >= limit) break;
    }

    return Array.from(merged.values()).slice(0, limit);
  };

  const fetchMetadata = async (datasetId: string) => {
    if (!datasetId) return null;
    if (socrataMetadataCache.has(datasetId)) {
      return socrataMetadataCache.get(datasetId) ?? null;
    }
    const data = await fetchSocrataView(datasetId);
    if (!data) {
      socrataMetadataCache.set(datasetId, null);
      return null;
    }
    const licenseInfo = parseLicenseDetails(data?.license);
    const termsInfo = parseTermsDetails(data?.termsOfService || data?.terms);
    const dataset = normalizeDataset({
      portalType: "socrata",
      portalUrl,
      datasetId,
      title: asStringFrom(data?.name, data?.title),
      description: asStringFrom(data?.description),
      source: asStringFrom(data?.attribution, data?.publisher?.name),
      lastUpdated: toIsoDateString(data?.updatedAt || data?.updated_at),
      license: licenseInfo.license,
      licenseUrl: licenseInfo.licenseUrl,
      termsOfService: termsInfo.termsOfService,
      termsUrl: termsInfo.termsUrl,
      accessConstraints: collectAccessConstraints(data?.accessLevel, data?.accessLevelComment, data?.accessRights, data?.rights),
      dataUrl: asStringFrom(data?.dataUrl, data?.link),
      homepageUrl: asStringFrom(data?.permalink, data?.link),
      tags: Array.isArray(data?.tags) ? data.tags.filter((tag: unknown) => typeof tag === "string") : undefined
    });
    socrataMetadataCache.set(datasetId, dataset);
    return dataset;
  };

  const listFields = async (datasetId: string): Promise<OpenDataField[]> => {
    if (!datasetId) return [];
    if (socrataFieldsCache.has(datasetId)) {
      return socrataFieldsCache.get(datasetId) || [];
    }
    const data = await fetchSocrataView(datasetId);
    if (!data) {
      socrataFieldsCache.set(datasetId, []);
      return [];
    }
    const columns = Array.isArray(data?.columns) ? data.columns : [];
    const parsed = columns.map((col: any) => ({
      name: asString(col?.fieldName || col?.name) || "",
      type: asString(col?.dataTypeName || col?.dataType) || undefined,
      description: asString(col?.description) || undefined,
      isGeometry: SOCRATA_GEOMETRY_TYPE_PATTERN.test(asString(col?.dataTypeName || col?.dataType) || "")
    })).filter((field: OpenDataField) => field.name);
    socrataFieldsCache.set(datasetId, parsed);
    return parsed;
  };

  const getDistributions = async (datasetId: string): Promise<OpenDataDistribution[]> => {
    const metadata = await fetchMetadata(datasetId);
    if (!metadata) return [];
    return [{
      format: "json",
      accessUrl: metadata.dataUrl,
      downloadUrl: metadata.dataUrl
    }];
  };

  const queryByText = async (input: OpenDataQueryInput): Promise<OpenDataQueryResult> => {
    const limit = input.limit === undefined ? undefined : Math.max(1, Math.trunc(input.limit));
    const offset = Math.max(0, input.offset ?? 0);
    const fields = await listFields(input.datasetId);
    const geometryFieldNames = fields.filter((field) => field.isGeometry).map((field) => field.name);
    const selectClause = buildSocrataFieldSelect(fields, {
      includeSearchableText: true,
      includeGeometry: true,
      includeIds: true,
      maxFields: 16
    });
    const orderClause = buildSocrataOrderClause(fields);
    const baseParams = new URLSearchParams();
    if (selectClause) baseParams.set("$select", selectClause);

    if (!input.searchText || !input.searchText.trim()) {
      return runPagedSocrataQuery({
        datasetId: input.datasetId,
        baseParams,
        limit,
        offset,
        orderClause,
        geometryFieldNames
      });
    }

    const templates = buildSocrataTextQueryTemplates(input.searchText, fields);
    const merged: OpenDataRecord[] = [];
    const seen = new Set<string>();
    const errors: OpenDataProviderError[] = [];
    const mergeResult = (result: OpenDataQueryResult) => {
      if (Array.isArray(result.errors) && result.errors.length > 0) {
        errors.push(...result.errors);
      }
      (result.records || []).forEach((record) => {
        const key = record.id || JSON.stringify(record.attributes || {});
        if (!key || seen.has(key)) return;
        seen.add(key);
        merged.push(record);
      });
    };

    for (const template of templates) {
      if (limit !== undefined && merged.length >= limit) break;
      const params = new URLSearchParams(baseParams);
      if (template.where) {
        params.set("$where", template.where);
      } else if (template.fullText) {
        params.set("$q", template.fullText);
      }
      const result = await runPagedSocrataQuery({
        datasetId: input.datasetId,
        baseParams: params,
        limit,
        offset,
        orderClause,
        geometryFieldNames
      });
      mergeResult(result);
      if ((template.label === "id_exact" || template.label === "id_contains") && merged.length > 0) {
        break;
      }
    }

    if (merged.length > 0) {
      return {
        records: limit === undefined ? merged : merged.slice(0, limit),
        nextOffset: limit !== undefined && merged.length >= limit ? offset + limit : undefined,
        total: merged.length,
        warnings: errors.length > 0 ? errors : undefined
      };
    }
    return {
      records: [],
      errors: errors.length > 0 ? [errors[0]] : undefined
    };
  };

  const queryByGeometry = async (input: OpenDataQueryInput): Promise<OpenDataQueryResult> => {
    const limit = input.limit === undefined ? undefined : Math.max(1, Math.trunc(input.limit));
    const offset = Math.max(0, input.offset ?? 0);
    const fields = await listFields(input.datasetId);
    const geometryField = fields.find((field) => field.isGeometry)?.name;
    const coordinateFields = pickSocrataCoordinateFields(fields);
    if (!geometryField && !coordinateFields) {
      return { records: [], errors: [{ code: "no_geometry", message: "No geometry field detected." }] };
    }
    const baseParams = new URLSearchParams();
    const selectClause = buildSocrataFieldSelect(fields, {
      includeSearchableText: false,
      includeGeometry: true,
      includeIds: true,
      maxFields: 14
    });
    if (selectClause) {
      baseParams.set("$select", selectClause);
    }
    const orderClause = buildSocrataOrderClause(fields);
    const geometryFieldNames = fields.filter((field) => field.isGeometry).map((field) => field.name);
    const point = normalizePoint(input.point);
    if (input.point && !point) {
      return { records: [], errors: [{ code: "invalid_crs", message: "Invalid point geometry (expect EPSG:4326)." }] };
    }
    const mergeById = (target: OpenDataRecord[], incoming: OpenDataRecord[]) => {
      const seen = new Set(target.map((item) => item.id || JSON.stringify(item.attributes || {})));
      incoming.forEach((item) => {
        const key = item.id || JSON.stringify(item.attributes || {});
        if (!key || seen.has(key)) return;
        seen.add(key);
        target.push(item);
      });
    };

    const combined: OpenDataRecord[] = [];
    const errors: OpenDataProviderError[] = [];

    if (point) {
      const radiiMeters = [25, 100, 250];
      for (const radius of radiiMeters) {
        const params = new URLSearchParams(baseParams);
        if (geometryField) {
          params.set("$where", `within_circle(${quoteSocrataIdentifier(geometryField)}, ${point.lat}, ${point.lon}, ${radius})`);
        } else if (coordinateFields) {
          const delta = radius / 111_320;
          const minLat = point.lat - delta;
          const maxLat = point.lat + delta;
          const minLon = point.lon - delta;
          const maxLon = point.lon + delta;
          params.set(
            "$where",
            `${quoteSocrataIdentifier(coordinateFields.latField)} >= ${minLat} AND ${quoteSocrataIdentifier(coordinateFields.latField)} <= ${maxLat} AND `
            + `${quoteSocrataIdentifier(coordinateFields.lonField)} >= ${minLon} AND ${quoteSocrataIdentifier(coordinateFields.lonField)} <= ${maxLon}`
          );
        }
        const result = await runPagedSocrataQuery({
          datasetId: input.datasetId,
          baseParams: params,
          limit,
          offset,
          orderClause,
          geometryFieldNames
        });
        if (Array.isArray(result.errors) && result.errors.length > 0) {
          errors.push(...result.errors);
          continue;
        }
        mergeById(combined, result.records || []);
        if (combined.length > 0) {
          break;
        }
      }
    } else if (input.geometry) {
      const params = new URLSearchParams(baseParams);
      if (geometryField) {
        const wkt = wktFromPolygon(input.geometry);
        params.set("$where", `within_polygon(${quoteSocrataIdentifier(geometryField)}, '${wkt}')`);
      } else if (coordinateFields) {
        const bbox = bboxFromGeometry(input.geometry);
        if (!bbox) {
          return { records: [], errors: [{ code: "invalid_geometry", message: "Invalid polygon geometry." }] };
        }
        params.set(
          "$where",
          `${quoteSocrataIdentifier(coordinateFields.latField)} >= ${bbox.minLat} AND ${quoteSocrataIdentifier(coordinateFields.latField)} <= ${bbox.maxLat} AND `
          + `${quoteSocrataIdentifier(coordinateFields.lonField)} >= ${bbox.minLon} AND ${quoteSocrataIdentifier(coordinateFields.lonField)} <= ${bbox.maxLon}`
        );
      }
      const result = await runPagedSocrataQuery({
        datasetId: input.datasetId,
        baseParams: params,
        limit,
        offset,
        orderClause,
        geometryFieldNames
      });
      if (Array.isArray(result.errors) && result.errors.length > 0) {
        errors.push(...result.errors);
      }
      mergeById(combined, result.records || []);
    }

    if (combined.length > 0) {
      return {
        records: limit === undefined ? combined : combined.slice(0, limit),
        nextOffset: limit !== undefined && combined.length >= limit ? offset + limit : undefined,
        total: combined.length,
        warnings: errors.length > 0 ? errors : undefined
      };
    }
    return {
      records: [],
      errors: errors.length > 0 ? [errors[0]] : undefined
    };
  };

  return {
    type: "socrata",
    portalUrl,
    discoverDatasets,
    fetchMetadata,
    listFields,
    getDistributions,
    queryByText,
    queryByGeometry
  };
};

type ArcGisLayerInfo = {
  id: number;
  name?: string;
  url: string;
  geometryType?: string;
};

type ArcGisLayerPurpose = "fields" | "text" | "geometry";

const ARC_GIS_LAYER_PRIMARY_PATTERN = /parcel|assessor|appraisal|cadastral|cadastre|property|tax|lot/i;
const ARC_GIS_LAYER_SECONDARY_PATTERN = /address|site|situs|location|zoning|land use|permit/i;
const ARC_GIS_TEXT_FIELD_PATTERN = /address|situs|site|location|parcel|apn|pin|account|acct|taxroll|owner/i;

const scoreArcGisLayer = (layer: ArcGisLayerInfo, purpose: ArcGisLayerPurpose, searchText?: string) => {
  const name = (layer.name || "").toLowerCase();
  let score = 0;
  if (ARC_GIS_LAYER_PRIMARY_PATTERN.test(name)) score += 8;
  if (ARC_GIS_LAYER_SECONDARY_PATTERN.test(name)) score += 3;
  if (purpose === "geometry" && /polygon/i.test(layer.geometryType || "")) score += 5;
  if (purpose === "text" && searchText && name.includes(searchText.toLowerCase())) score += 4;
  return score;
};

const selectArcGisLayer = (layers: ArcGisLayerInfo[], purpose: ArcGisLayerPurpose, searchText?: string) => {
  if (layers.length === 0) return undefined;
  const scored = layers
    .map((layer, index) => ({ layer, score: scoreArcGisLayer(layer, purpose, searchText), index }))
    .sort((a, b) => (b.score - a.score) || (a.index - b.index));
  return scored[0].layer;
};

const escapeArcGisWhereLiteral = (value: string) => value.replace(/'/g, "''");

const buildArcGisProvider = (context: OpenDataProviderContext): OpenDataProvider => {
  const portalUrl = normalizePortalUrl(context.portalUrl);
  const config = context.config || getOpenDataConfig();
  const arcgisRateLimitMs = config.auth.arcgisApiKey ? 100 : 400;

  const withToken = (url: string) => {
    if (!config.auth.arcgisApiKey) return url;
    const joiner = url.includes("?") ? "&" : "?";
    return `${url}${joiner}token=${encodeURIComponent(config.auth.arcgisApiKey)}`;
  };

  const discoverDatasets = async (query: string, limit = OPEN_DATA_DISCOVERY_MAX_DATASETS) => {
    const searchUrl = `${portalUrl}/sharing/rest/search?f=json&q=${encodeURIComponent(query)}+AND+type%3A%22Feature%20Service%22&num=${limit}`;
    await enforceRateLimit(`arcgis:${portalUrl}`, arcgisRateLimitMs);
    const response = await fetchJsonWithPortalCache<any>(withToken(searchUrl), {}, { portalType: "arcgis", portalUrl });
    if (!response.ok || !response.data) return [];
    const results = Array.isArray(response.data?.results) ? response.data.results : [];
    const datasets: OpenDatasetMetadata[] = [];
    let itemFetches = 0;

    for (const entry of results) {
      const itemId = asString(entry?.id);
      const title = asStringFrom(entry?.title, entry?.name);
      const lastUpdated = toIsoDateString(entry?.modified || entry?.created);
      const source = asStringFrom(entry?.owner, entry?.orgId, entry?.accessInformation);
      const entryLicenseInfo = parseLicenseDetails(entry?.licenseInfo || entry?.license);
      const entryTermsInfo = parseTermsDetails(entry?.termsOfUse || entry?.termsOfService || entry?.terms);
      let accessConstraints = collectAccessConstraints(
        entry?.access,
        entry?.accessInformation,
        entry?.accessLevel,
        entry?.accessLevelComment,
        entry?.accessRights,
        entry?.rights,
        entry?.constraints
      );
      let dataUrl = asString(entry?.url);
      let licenseInfo = { ...entryLicenseInfo };
      let termsInfo = { ...entryTermsInfo };

      if (itemId && itemFetches < OPEN_DATA_DISCOVERY_MAX_ITEM_FETCHES) {
        itemFetches += 1;
        const itemUrl = `${portalUrl}/sharing/rest/content/items/${itemId}?f=json`;
        const itemResponse = await fetchJsonWithPortalCache<any>(withToken(itemUrl), {}, { portalType: "arcgis", portalUrl });
        if (itemResponse.ok && itemResponse.data) {
          const itemLicenseInfo = parseLicenseDetails(itemResponse.data?.licenseInfo || itemResponse.data?.license);
          licenseInfo = {
            license: licenseInfo.license || itemLicenseInfo.license,
            licenseUrl: licenseInfo.licenseUrl || itemLicenseInfo.licenseUrl
          };
          const itemTermsInfo = parseTermsDetails(itemResponse.data?.termsOfUse || itemResponse.data?.termsOfService || itemResponse.data?.terms);
          termsInfo = {
            termsOfService: termsInfo.termsOfService || itemTermsInfo.termsOfService,
            termsUrl: termsInfo.termsUrl || itemTermsInfo.termsUrl
          };
          accessConstraints = Array.from(new Set([
            ...accessConstraints,
            ...collectAccessConstraints(
              itemResponse.data?.access,
              itemResponse.data?.accessInformation,
              itemResponse.data?.accessLevel,
              itemResponse.data?.accessLevelComment,
              itemResponse.data?.accessRights,
              itemResponse.data?.rights,
              itemResponse.data?.constraints
            )
          ]));
          if (!dataUrl) {
            dataUrl = asString(itemResponse.data?.url);
          }
        }
      }

      const dataset = normalizeDataset({
        portalType: "arcgis",
        portalUrl,
        datasetId: itemId,
        title,
        description: asStringFrom(entry?.snippet, entry?.description),
        source: source || portalUrl,
        lastUpdated,
        license: licenseInfo.license,
        licenseUrl: licenseInfo.licenseUrl,
        termsOfService: termsInfo.termsOfService,
        termsUrl: termsInfo.termsUrl,
        accessConstraints,
        dataUrl,
        homepageUrl: itemId ? `${portalUrl}/home/item.html?id=${itemId}` : undefined,
        tags: Array.isArray(entry?.tags) ? entry.tags.filter((tag: unknown) => typeof tag === "string") : undefined
      });
      if (dataset) datasets.push(dataset);
    }
    return datasets;
  };

  const fetchMetadata = async (datasetId: string) => {
    if (!datasetId) return null;
    const itemUrl = `${portalUrl}/sharing/rest/content/items/${datasetId}?f=json`;
    await enforceRateLimit(`arcgis:${portalUrl}`, arcgisRateLimitMs);
    const response = await fetchJsonWithPortalCache<any>(withToken(itemUrl), {}, { portalType: "arcgis", portalUrl });
    if (!response.ok || !response.data) return null;
    const licenseInfo = parseLicenseDetails(response.data?.licenseInfo || response.data?.license);
    const termsInfo = parseTermsDetails(response.data?.termsOfUse || response.data?.termsOfService || response.data?.terms);
    return normalizeDataset({
      portalType: "arcgis",
      portalUrl,
      datasetId,
      title: asStringFrom(response.data?.title),
      description: asStringFrom(response.data?.description, response.data?.snippet),
      source: asStringFrom(response.data?.owner, response.data?.orgId, response.data?.accessInformation),
      lastUpdated: toIsoDateString(response.data?.modified || response.data?.created),
      license: licenseInfo.license,
      licenseUrl: licenseInfo.licenseUrl,
      termsOfService: termsInfo.termsOfService,
      termsUrl: termsInfo.termsUrl,
      accessConstraints: collectAccessConstraints(response.data?.access, response.data?.accessInformation, response.data?.accessRights),
      dataUrl: asStringFrom(response.data?.url),
      homepageUrl: datasetId ? `${portalUrl}/home/item.html?id=${datasetId}` : undefined,
      tags: Array.isArray(response.data?.tags) ? response.data.tags.filter((tag: unknown) => typeof tag === "string") : undefined
    });
  };

  const fetchLayers = async (datasetId: string): Promise<ArcGisLayerInfo[]> => {
    const meta = await fetchMetadata(datasetId);
    const baseUrl = meta?.dataUrl;
    if (!baseUrl) return [];
    const layerUrl = `${baseUrl}?f=json`;
    await enforceRateLimit(`arcgis:${portalUrl}`, arcgisRateLimitMs);
    const response = await fetchJsonWithPortalCache<any>(withToken(layerUrl), {}, { portalType: "arcgis", portalUrl });
    if (!response.ok || !response.data) return [];
    const layers = Array.isArray(response.data?.layers) ? response.data.layers : [];
    return layers.map((layer: any) => ({
      id: Number(layer?.id),
      name: asString(layer?.name),
      url: `${baseUrl}/${layer?.id}`,
      geometryType: asString(layer?.geometryType)
    })).filter((layer: ArcGisLayerInfo) => Number.isFinite(layer.id));
  };

  const listLayerFields = async (layer: ArcGisLayerInfo): Promise<OpenDataField[]> => {
    const url = `${layer.url}?f=json`;
    await enforceRateLimit(`arcgis:${portalUrl}`, arcgisRateLimitMs);
    const response = await fetchJsonWithPortalCache<any>(withToken(url), {}, { portalType: "arcgis", portalUrl });
    if (!response.ok || !response.data) return [];
    const fields = Array.isArray(response.data?.fields) ? response.data.fields : [];
    return fields.map((field: any) => ({
      name: asString(field?.name) || "",
      type: asString(field?.type) || undefined,
      description: asString(field?.alias) || undefined,
      isGeometry: field?.type?.includes("Geometry")
    })).filter((field: OpenDataField) => field.name);
  };

  const listFields = async (datasetId: string): Promise<OpenDataField[]> => {
    const layers = await fetchLayers(datasetId);
    if (layers.length === 0) return [];
    const layer = selectArcGisLayer(layers, "fields");
    if (!layer) return [];
    return listLayerFields(layer);
  };

  const getDistributions = async (datasetId: string): Promise<OpenDataDistribution[]> => {
    const meta = await fetchMetadata(datasetId);
    if (!meta?.dataUrl) return [];
    return [{ format: "Feature Service", accessUrl: meta.dataUrl }];
  };

  const parseArcGisGeometry = (geom: any): GeoJsonGeometry | undefined => {
    if (!geom || typeof geom !== "object") return undefined;
    if (Array.isArray(geom.rings)) {
      return { type: "Polygon", coordinates: geom.rings };
    }
    if (typeof geom.x === "number" && typeof geom.y === "number") {
      const lon = geom.x;
      const lat = geom.y;
      return pointToBufferedPolygon(lon, lat);
    }
    return undefined;
  };

  // Reads every page: count first, then resultOffset paging while the server reports
  // exceededTransferLimit (the old reader took one page and ignored that flag).
  const queryLayer = async (
    layerUrl: string,
    params: Record<string, string>,
    limit?: number
  ): Promise<OpenDataQueryResult> => {
    await enforceRateLimit(`arcgis:${portalUrl}`, arcgisRateLimitMs);
    const result = await arcgisFetchAll({ layerUrl, params, portalUrl, withToken });
    const features = limit === undefined ? result.rows : result.rows.slice(0, limit);
    const records = features.map((feature: any) => ({
      id: asString(feature?.attributes?.OBJECTID),
      attributes: feature?.attributes || {},
      geometry: parseArcGisGeometry(feature?.geometry)
    }));
    const warnings = result.errors.length > 0
      ? result.errors.map((message) => ({ code: "query_incomplete", message }))
      : undefined;
    if (records.length === 0 && result.errors.length > 0 && result.pages === 0) {
      return { records: [], errors: [{ code: "query_failed", message: result.errors.join("; ") }] };
    }
    return { records, total: records.length, expected: result.expected, pagesFetched: result.pages, warnings };
  };

  const queryByText = async (input: OpenDataQueryInput): Promise<OpenDataQueryResult> => {
    const layers = await fetchLayers(input.datasetId);
    if (layers.length === 0) return { records: [], errors: [{ code: "no_layers", message: "No layers found." }] };
    const layer = selectArcGisLayer(layers, "text", input.searchText);
    if (!layer) return { records: [], errors: [{ code: "no_layers", message: "No layers found." }] };
    const fields = await listLayerFields(layer);
    const limit = input.limit === undefined ? undefined : Math.max(1, Math.trunc(input.limit));
    const searchText = asString(input.searchText);
    let where = "1=1";
    if (searchText) {
      const searchableFields = fields.filter((field) => ARC_GIS_TEXT_FIELD_PATTERN.test(field.name));
      if (searchableFields.length === 0) {
        return { records: [], errors: [{ code: "no_text_field", message: "No searchable text field detected." }] };
      }
      const escaped = escapeArcGisWhereLiteral(searchText.toUpperCase());
      where = searchableFields
        .map((field) => `UPPER(${field.name}) LIKE '%${escaped}%'`)
        .join(" OR ");
      if (searchableFields.length > 1) {
        where = `(${where})`;
      }
    }
    return queryLayer(layer.url, {
      where,
      outFields: "*",
      outSR: "4326"
    }, limit);
  };

  const queryByGeometry = async (input: OpenDataQueryInput): Promise<OpenDataQueryResult> => {
    const layers = await fetchLayers(input.datasetId);
    if (layers.length === 0) return { records: [], errors: [{ code: "no_layers", message: "No layers found." }] };
    const layer = selectArcGisLayer(layers, "geometry");
    if (!layer) return { records: [], errors: [{ code: "no_layers", message: "No layers found." }] };
    const limit = input.limit === undefined ? undefined : Math.max(1, Math.trunc(input.limit));
    if (!input.point && !input.geometry) {
      return { records: [], errors: [{ code: "missing_geometry", message: "No geometry supplied." }] };
    }
    const point = normalizePoint(input.point);
    if (input.point && !point) {
      return { records: [], errors: [{ code: "invalid_crs", message: "Invalid point geometry (expect EPSG:4326)." }] };
    }
    const geometry = point
      ? JSON.stringify({ x: point.lon, y: point.lat, spatialReference: { wkid: 4326 } })
      : JSON.stringify(input.geometry);
    const geometryType = input.point ? "esriGeometryPoint" : "esriGeometryPolygon";
    return queryLayer(layer.url, {
      where: "1=1",
      geometry,
      geometryType,
      spatialRel: "esriSpatialRelIntersects",
      outFields: "*",
      outSR: "4326"
    }, limit);
  };

  return {
    type: "arcgis",
    portalUrl,
    discoverDatasets,
    fetchMetadata,
    listFields,
    getDistributions,
    queryByText,
    queryByGeometry
  };
};

const getDcatCatalogUrlCandidates = (portalUrl: string) => {
  const base = normalizePortalUrl(portalUrl);
  if (base.endsWith(".json")) return [base];
  return [`${base}/data.json`, `${base}/catalog.json`];
};

const parseJsonMaybe = (text: string) => {
  try {
    return JSON.parse(text);
  } catch (_) {
    return null;
  }
};

const parseCsv = (text: string) => {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === "\"") {
        if (text[i + 1] === "\"") {
          cell += "\"";
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === "\"") {
      inQuotes = true;
      continue;
    }
    if (ch === ",") {
      row.push(cell.trim());
      cell = "";
      continue;
    }
    if (ch === "\n") {
      row.push(cell.trim());
      rows.push(row);
      row = [];
      cell = "";
      continue;
    }
    if (ch === "\r") continue;
    cell += ch;
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    rows.push(row);
  }
  const normalizedRows = rows.filter((cells) => cells.some((value) => value.trim().length > 0));
  if (normalizedRows.length === 0) return [];
  const headers = normalizedRows[0].map((header) => header.trim());
  const records: Record<string, string>[] = [];
  for (let i = 1; i < normalizedRows.length; i += 1) {
    const values = normalizedRows[i];
    const record: Record<string, string> = {};
    headers.forEach((header, idx) => {
      record[header] = values[idx] ?? "";
    });
    records.push(record);
  }
  return records;
};

const inferPointGeometry = (attributes: Record<string, unknown>): GeoJsonGeometry | undefined => {
  const latKey = Object.keys(attributes).find((key) => /lat/i.test(key));
  const lonKey = Object.keys(attributes).find((key) => /(lon|lng|long)/i.test(key));
  if (!latKey || !lonKey) return undefined;
  const lat = Number(attributes[latKey]);
  const lon = Number(attributes[lonKey]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return undefined;
  return pointToBufferedPolygon(lon, lat);
};

const DCAT_QUERY_STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "or",
  "the",
  "for",
  "to",
  "of",
  "in",
  "on",
  "with",
  "data",
  "dataset",
  "records",
  "record"
]);

const tokenizeSearchQuery = (value: string) => {
  return Array.from(new Set(
    value
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .map((token) => token.trim())
      .filter((token) => token.length >= 2 && !DCAT_QUERY_STOPWORDS.has(token))
  ));
};

const computeDcatMatchScore = (haystack: string, query: string) => {
  const normalizedHaystack = haystack.toLowerCase();
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return 1;
  let score = 0;
  if (normalizedHaystack.includes(normalizedQuery)) {
    score += 10;
  }
  const tokens = tokenizeSearchQuery(normalizedQuery);
  for (const token of tokens) {
    if (!normalizedHaystack.includes(token)) continue;
    score += 2;
    if (/(parcel|assessor|tax|deed|zoning|permit|code|hazard|flood|gis|arcgis)/.test(token)) {
      score += 2;
    }
  }
  return score;
};

const buildDcatProvider = (context: OpenDataProviderContext): OpenDataProvider => {
  const portalUrl = normalizePortalUrl(context.portalUrl);

  const loadCatalog = async () => {
    const candidates = getDcatCatalogUrlCandidates(portalUrl);
    for (const candidate of candidates) {
      await enforceRateLimit(`dcat:${portalUrl}`, 200);
      const response = await fetchJsonWithPortalCache<any>(candidate, {}, { portalType: "dcat", portalUrl });
      if (response.ok && response.data) {
        return response.data;
      }
    }
    return null;
  };

  const discoverDatasets = async (query: string, limit = OPEN_DATA_DISCOVERY_MAX_DATASETS) => {
    const catalog = await loadCatalog();
    if (!catalog) return [];
    const datasets = Array.isArray(catalog?.dataset) ? catalog.dataset : (Array.isArray(catalog?.datasets) ? catalog.datasets : []);
    if (!Array.isArray(datasets)) return [];
    const scoredDatasets: Array<{ dataset: OpenDatasetMetadata; score: number; index: number }> = [];
    const lowerQuery = query.toLowerCase();

    for (let index = 0; index < datasets.length; index += 1) {
      const entry = datasets[index];
      if (!entry || typeof entry !== "object") continue;
      const title = asStringFrom(entry?.title, entry?.name);
      const description = asStringFrom(entry?.description, entry?.notes);
      const keywords = Array.isArray(entry?.keyword) ? entry.keyword : [];
      const tags = Array.isArray(keywords) ? keywords.filter((tag: unknown) => typeof tag === "string") : undefined;
      const haystack = `${title || ""} ${description || ""} ${(tags || []).join(" ")}`.toLowerCase();
      const score = computeDcatMatchScore(haystack, lowerQuery);
      if (lowerQuery && score <= 0) continue;

      const distribution = Array.isArray(entry?.distribution) ? entry.distribution : [];
      const distributionEntry = distribution.find((item: any) => item?.downloadURL || item?.accessURL) || distribution[0];
      const dataUrl = asStringFrom(distributionEntry?.downloadURL, distributionEntry?.accessURL);
      const licenseInfo = parseLicenseDetails(entry?.license);
      const termsInfo = parseTermsDetails(entry?.termsOfUse || entry?.terms || entry?.rights);
      const accessConstraints = collectAccessConstraints(
        entry?.accessLevel,
        entry?.accessLevelComment,
        entry?.accessRights,
        entry?.rights,
        entry?.constraints
      );

      const dataset = normalizeDataset({
        portalType: "dcat",
        portalUrl,
        datasetId: asStringFrom(entry?.identifier, entry?.id),
        title,
        description,
        source: parsePublisher(entry?.publisher) || portalUrl,
        lastUpdated: toIsoDateString(entry?.modified || entry?.updated || entry?.issued),
        license: licenseInfo.license,
        licenseUrl: licenseInfo.licenseUrl,
        termsOfService: termsInfo.termsOfService,
        termsUrl: termsInfo.termsUrl,
        accessConstraints,
        dataUrl,
        homepageUrl: asStringFrom(entry?.landingPage, entry?.homepage, portalUrl),
        tags
      });
      if (!dataset) continue;
      scoredDatasets.push({ dataset, score, index });
    }

    return scoredDatasets
      .sort((a, b) =>
        (b.score - a.score)
        || ((Date.parse(b.dataset.lastUpdated || "") || 0) - (Date.parse(a.dataset.lastUpdated || "") || 0))
        || (a.index - b.index)
      )
      .slice(0, limit)
      .map((entry) => entry.dataset);
  };

  const fetchMetadata = async (datasetId: string) => {
    const catalog = await loadCatalog();
    if (!catalog) return null;
    const datasets = Array.isArray(catalog?.dataset) ? catalog.dataset : (Array.isArray(catalog?.datasets) ? catalog.datasets : []);
    if (!Array.isArray(datasets)) return null;
    const entry = datasets.find((item: any) => asStringFrom(item?.identifier, item?.id) === datasetId);
    if (!entry) return null;
    const licenseInfo = parseLicenseDetails(entry?.license);
    const termsInfo = parseTermsDetails(entry?.termsOfUse || entry?.terms || entry?.rights);
    return normalizeDataset({
      portalType: "dcat",
      portalUrl,
      datasetId,
      title: asStringFrom(entry?.title, entry?.name),
      description: asStringFrom(entry?.description, entry?.notes),
      source: parsePublisher(entry?.publisher) || portalUrl,
      lastUpdated: toIsoDateString(entry?.modified || entry?.updated || entry?.issued),
      license: licenseInfo.license,
      licenseUrl: licenseInfo.licenseUrl,
      termsOfService: termsInfo.termsOfService,
      termsUrl: termsInfo.termsUrl,
      accessConstraints: collectAccessConstraints(entry?.accessRights, entry?.rights, entry?.constraints),
      dataUrl: asStringFrom(entry?.distribution?.[0]?.downloadURL, entry?.distribution?.[0]?.accessURL),
      homepageUrl: asStringFrom(entry?.landingPage, entry?.homepage, portalUrl)
    });
  };

  const getDistributions = async (datasetId: string): Promise<OpenDataDistribution[]> => {
    const meta = await fetchMetadata(datasetId);
    if (!meta) return [];
    return [{ format: "json", accessUrl: meta.dataUrl, downloadUrl: meta.dataUrl }];
  };

  const loadDistribution = async (datasetId: string) => {
    const meta = await fetchMetadata(datasetId);
    if (!meta?.dataUrl) return null;
    await enforceRateLimit(`dcat:${portalUrl}`, 200);
    const response = await fetchTextWithPortalCache(meta.dataUrl, {}, { portalType: "dcat", portalUrl });
    if (!response.ok || !response.data) return null;
    const json = parseJsonMaybe(response.data);
    if (json) return { data: json, meta } as const;
    if (response.data.includes(",")) {
      return { data: parseCsv(response.data), meta } as const;
    }
    return null;
  };

  const listFields = async (datasetId: string): Promise<OpenDataField[]> => {
    const distribution = await loadDistribution(datasetId);
    if (!distribution) return [];
    const data = distribution.data;
    if (Array.isArray(data) && data.length > 0 && typeof data[0] === "object") {
      return Object.keys(data[0]).map((key) => ({ name: key }));
    }
    if (data?.type === "FeatureCollection" && Array.isArray(data.features) && data.features.length > 0) {
      return Object.keys(data.features[0].properties || {}).map((key) => ({ name: key }));
    }
    return [];
  };

  const normalizeDcatRecords = (data: any): OpenDataRecord[] => {
    if (!data) return [];
    if (data.type === "FeatureCollection" && Array.isArray(data.features)) {
      return data.features.map((feature: any) => ({
        id: asString(feature?.id),
        attributes: feature?.properties || {},
        geometry: feature?.geometry
      }));
    }
    if (Array.isArray(data)) {
      return data.map((row: any) => ({
        attributes: row,
        geometry: row?.geometry || inferPointGeometry(row)
      }));
    }
    return [];
  };

  const queryByText = async (input: OpenDataQueryInput): Promise<OpenDataQueryResult> => {
    const distribution = await loadDistribution(input.datasetId);
    if (!distribution) return { records: [], errors: [{ code: "no_distribution", message: "No distribution found." }] };
    const limit = input.limit === undefined ? undefined : Math.max(1, Math.trunc(input.limit));
    const offset = Math.max(0, input.offset ?? 0);
    const records = normalizeDcatRecords(distribution.data);
    const text = (input.searchText || "").toLowerCase();
    if (!text) return { records };
    const filtered = records.filter((record) => {
      const values = Object.values(record.attributes || {}).join(" ").toLowerCase();
      return values.includes(text);
    });
    return { records: limit === undefined ? filtered.slice(offset) : filtered.slice(offset, offset + limit) };
  };

  const queryByGeometry = async (input: OpenDataQueryInput): Promise<OpenDataQueryResult> => {
    const distribution = await loadDistribution(input.datasetId);
    if (!distribution) return { records: [], errors: [{ code: "no_distribution", message: "No distribution found." }] };
    const limit = input.limit === undefined ? undefined : Math.max(1, Math.trunc(input.limit));
    const offset = Math.max(0, input.offset ?? 0);
    const records = normalizeDcatRecords(distribution.data);
    const point = normalizePoint(input.point);
    if (input.point && !point) {
      return { records: [], errors: [{ code: "invalid_crs", message: "Invalid point geometry (expect EPSG:4326)." }] };
    }
    if (!point) return { records: [], errors: [{ code: "missing_geometry", message: "No geometry supplied." }] };
    const filtered = records.filter((record) => pointInGeometry(point, record.geometry));
    return { records: limit === undefined ? filtered.slice(offset) : filtered.slice(offset, offset + limit) };
  };

  return {
    type: "dcat",
    portalUrl,
    discoverDatasets,
    fetchMetadata,
    listFields,
    getDistributions,
    queryByText,
    queryByGeometry
  };
};

const UNKNOWN_PROVIDER_ORDER: OpenDataPortalType[] = ["socrata", "arcgis", "dcat"];

const orderUnknownProviders = (portalUrl: string) => {
  const detected = detectPortalType(portalUrl);
  if (detected === "unknown") return UNKNOWN_PROVIDER_ORDER;
  const rest = UNKNOWN_PROVIDER_ORDER.filter((type) => type !== detected);
  return [detected, ...rest];
};

const buildUnknownProvider = (context: OpenDataProviderContext): OpenDataProvider => {
  const portalUrl = normalizePortalUrl(context.portalUrl);
  const providersByType: Record<Exclude<OpenDataPortalType, "unknown">, OpenDataProvider> = {
    socrata: buildSocrataProvider({ ...context, portalType: "socrata", portalUrl }),
    arcgis: buildArcGisProvider({ ...context, portalType: "arcgis", portalUrl }),
    dcat: buildDcatProvider({ ...context, portalType: "dcat", portalUrl })
  };
  const providerOrder = orderUnknownProviders(portalUrl);
  const orderedProviders = providerOrder.map((type) => providersByType[type as Exclude<OpenDataPortalType, "unknown">]);

  const providerOrderForDatasetId = (datasetId: string) => {
    const normalized = String(datasetId || "").trim().toLowerCase();
    if (/^[a-z0-9]{4}-[a-z0-9]{4}$/.test(normalized)) {
      return [providersByType.socrata, providersByType.arcgis, providersByType.dcat];
    }
    if (/^[a-f0-9]{32}$/.test(normalized)) {
      return [providersByType.arcgis, providersByType.socrata, providersByType.dcat];
    }
    return orderedProviders;
  };

  const discoverDatasets = async (query: string, limit = OPEN_DATA_DISCOVERY_MAX_DATASETS) => {
    const merged = new Map<string, OpenDatasetMetadata>();
    for (const provider of orderedProviders) {
      const batch = await provider.discoverDatasets(query, limit);
      for (const dataset of batch) {
        const key = `${dataset.portalType}|${dataset.datasetId || dataset.title}`.toLowerCase();
        if (!key || merged.has(key)) continue;
        merged.set(key, dataset);
      }
    }
    return Array.from(merged.values()).slice(0, limit);
  };

  const fetchMetadata = async (datasetId: string) => {
    for (const provider of providerOrderForDatasetId(datasetId)) {
      const metadata = await provider.fetchMetadata(datasetId);
      if (metadata) return metadata;
    }
    return null;
  };

  const listFields = async (datasetId: string) => {
    for (const provider of providerOrderForDatasetId(datasetId)) {
      const fields = await provider.listFields(datasetId);
      if (Array.isArray(fields) && fields.length > 0) return fields;
    }
    return [];
  };

  const getDistributions = async (datasetId: string) => {
    for (const provider of providerOrderForDatasetId(datasetId)) {
      const distributions = await provider.getDistributions(datasetId);
      if (Array.isArray(distributions) && distributions.length > 0) return distributions;
    }
    return [];
  };

  const queryByText = async (input: OpenDataQueryInput): Promise<OpenDataQueryResult> => {
    const errors: OpenDataProviderError[] = [];
    for (const provider of providerOrderForDatasetId(input.datasetId)) {
      const result = await provider.queryByText(input);
      if (Array.isArray(result.records) && result.records.length > 0) return result;
      if (Array.isArray(result.errors) && result.errors.length > 0) {
        errors.push(...result.errors);
      }
    }
    return { records: [], errors: errors.length > 0 ? errors : [{ code: "query_failed", message: "No provider matched query." }] };
  };

  const queryByGeometry = async (input: OpenDataQueryInput): Promise<OpenDataQueryResult> => {
    const errors: OpenDataProviderError[] = [];
    for (const provider of providerOrderForDatasetId(input.datasetId)) {
      const result = await provider.queryByGeometry(input);
      if (Array.isArray(result.records) && result.records.length > 0) return result;
      if (Array.isArray(result.errors) && result.errors.length > 0) {
        errors.push(...result.errors);
      }
    }
    return { records: [], errors: errors.length > 0 ? errors : [{ code: "query_failed", message: "No provider matched geometry query." }] };
  };

  return {
    type: "unknown",
    portalUrl,
    discoverDatasets,
    fetchMetadata,
    listFields,
    getDistributions,
    queryByText,
    queryByGeometry
  };
};

export const createOpenDataProvider = (context: OpenDataProviderContext): OpenDataProvider => {
  const portalType = context.portalType === "unknown" ? detectPortalType(context.portalUrl) : context.portalType;
  if (portalType === "socrata") return buildSocrataProvider({ ...context, portalType });
  if (portalType === "arcgis") return buildArcGisProvider({ ...context, portalType });
  if (portalType === "dcat") return buildDcatProvider({ ...context, portalType });
  return buildUnknownProvider({ ...context, portalType: "unknown" });
};
