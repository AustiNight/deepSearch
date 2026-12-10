import type { GeocodeResult, GeocodeInput } from "./parcelResolution";
import type { Jurisdiction } from "../types";
import { normalizeAddressVariants } from "./addressNormalization";
import { OPEN_DATA_GEOCODE_CACHE_TTL_MS, OPEN_DATA_GEOCODE_RATE_LIMIT_MS } from "../constants";
import { enforceRateLimit, fetchJsonWithRetry } from "./openDataHttp";
import { getOpenDataConfig } from "./openDataConfig";
import { readGeocodeCache, writeGeocodeCache } from "./storagePolicy";

type CachedGeocode = {
  value: GeocodeResult | null;
  expiresAt: number;
};

const memoryCache = new Map<string, CachedGeocode>();
const FAILED_GEOCODE_CACHE_TTL_MS = 60 * 1000;

// Geocoder chain (all free, no paid "stored" geocodes):
//   1. City of Dallas address-point locator (Dallas addresses)
//   2. US Census Geocoder (US addresses; reachable from the Worker proxy)
//   3. Nominatim / OpenStreetMap, within its usage policy: at most 1 request per second
//      (rate limit below), results cached on our side, identifying User-Agent (set by the
//      Worker proxy), and "(c) OpenStreetMap contributors" attribution shown with the result.
// The Esri ArcGIS World Geocoder is NOT used: Esri's terms forbid storing results of requests
// made without forStorage=true (which are billed as stored geocodes), and this app caches
// geocodes in the browser for 7 days.
// Every attempt and its outcome is returned so the run log shows which geocoder answered and
// why earlier ones did not.

export type GeocodeAttempt = {
  provider: string;
  address: string;
  outcome: "matched" | "no_match" | "error" | "cached" | "skipped";
  detail?: string;
};

const NOMINATIM_ENDPOINT = "https://nominatim.openstreetmap.org/search";
const CENSUS_GEOCODER_ENDPOINT = "https://geocoding.geo.census.gov/geocoder/locations/onelineaddress";
const DALLAS_GEOCODER_ENDPOINT = "https://gis.dallascityhall.com/arcgis/rest/services/ToolServices/Dallas_Address_Points_Locator/GeocodeServer/findAddressCandidates";

const loadCacheFromStorage = () => {
  const cached = readGeocodeCache();
  Object.entries(cached).forEach(([key, entry]) => {
    if (!entry || typeof entry !== "object") return;
    const expiresAt = Number((entry as any).expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return;
    memoryCache.set(key, { value: (entry as any).value ?? null, expiresAt });
  });
};

const persistCache = () => {
  const payload: Record<string, CachedGeocode> = {};
  memoryCache.forEach((entry, key) => {
    if (entry.expiresAt > Date.now()) payload[key] = entry;
  });
  writeGeocodeCache(payload);
};

const cacheKey = (address: string) => address.toLowerCase().replace(/\s+/g, " ").trim();

const getCached = (address: string): GeocodeResult | null | undefined => {
  const key = cacheKey(address);
  const entry = memoryCache.get(key);
  if (entry && entry.expiresAt > Date.now()) return entry.value;
  if (entry) memoryCache.delete(key);
  return undefined;
};

const setCached = (address: string, value: GeocodeResult | null, ttlMs = OPEN_DATA_GEOCODE_CACHE_TTL_MS) => {
  const key = cacheKey(address);
  memoryCache.set(key, { value, expiresAt: Date.now() + ttlMs });
  persistCache();
};

const parseConfidence = (value: unknown, scale = 1) => {
  if (typeof value === "number" && Number.isFinite(value)) return value / scale;
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed / scale;
  }
  return undefined;
};

const parsePoint = (latValue: unknown, lonValue: unknown) => {
  const lat = Number(latValue);
  const lon = Number(lonValue);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return { lat, lon };
};

const buildNominatimUrl = (address: string, email?: string) => {
  const params = new URLSearchParams({
    format: "jsonv2",
    addressdetails: "1",
    limit: "1",
    q: address
  });
  if (email) params.set("email", email);
  return `${NOMINATIM_ENDPOINT}?${params.toString()}`;
};

const buildCensusUrl = (address: string) => {
  const params = new URLSearchParams({
    address,
    benchmark: "Public_AR_Current",
    format: "json"
  });
  return `${CENSUS_GEOCODER_ENDPOINT}?${params.toString()}`;
};

/**
 * The Dallas locator's single-line field is "Single Line Input", not "SingleLine": sending
 * SingleLine always returned 0 candidates. Send the parsed Street / City / ZIP fields.
 */
const STREET_SUFFIX_PATTERN = /\b(ST|STREET|AVE|AV|AVENUE|BLVD|BOULEVARD|DR|DRIVE|RD|ROAD|LN|LANE|CT|COURT|CIR|CIRCLE|PL|PLACE|PKWY|PARKWAY|HWY|HIGHWAY|FWY|FREEWAY|EXPY|WAY|TRL|TRAIL|TER|TERRACE|LOOP|PLZ|PLAZA|SQ)\b\.?/gi;

export const splitUsAddress = (address: string) => {
  const zipMatch = address.match(/\b(\d{5})(?:-\d{4})?\s*$/) || address.match(/\b(\d{5})(?:-\d{4})?\b/);
  const zip = zipMatch ? zipMatch[1] : "";
  const parts = address.split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length >= 2) {
    const city = parts[1].replace(/\b(TX|TEXAS)\b.*$/i, "").replace(/\d{5}(-\d{4})?/, "").trim();
    return { street: parts[0], city, zip };
  }
  // No commas: "1500 Marilla St Dallas TX 75201". Street ends at the last street-type word.
  const withoutTail = address.replace(/\s+\d{5}(-\d{4})?\s*$/, "").replace(/\s+(TX|TEXAS)\s*$/i, "").trim();
  let lastEnd = -1;
  for (const m of withoutTail.matchAll(STREET_SUFFIX_PATTERN)) lastEnd = (m.index ?? 0) + m[0].length;
  if (lastEnd > 0 && lastEnd < withoutTail.length) {
    return { street: withoutTail.slice(0, lastEnd).trim(), city: withoutTail.slice(lastEnd).trim(), zip };
  }
  return { street: withoutTail, city: "", zip };
};

export const buildDallasGeocoderUrl = (address: string) => {
  const { street, city, zip } = splitUsAddress(address);
  const params = new URLSearchParams({
    f: "pjson",
    Street: street.toUpperCase(),
    outSR: "4326",
    maxLocations: "1"
  });
  if (city) params.set("City", city);
  if (zip) params.set("ZIP", zip);
  return `${DALLAS_GEOCODER_ENDPOINT}?${params.toString()}`;
};

const isLikelyDallasJurisdiction = (jurisdiction?: Jurisdiction) => {
  const city = String(jurisdiction?.city || "").toLowerCase();
  const county = String(jurisdiction?.county || "").toLowerCase();
  const state = String(jurisdiction?.state || "").toLowerCase();
  const dallasLike = city.includes("dallas") || county.includes("dallas");
  const texasLike = !state || state === "tx" || state === "texas";
  return dallasLike && texasLike;
};

const isLikelyUsJurisdiction = (jurisdiction?: Jurisdiction, address?: string) => {
  const country = String(jurisdiction?.country || "").toLowerCase();
  if (country === "us" || country === "usa" || country === "united states") return true;
  const value = String(address || "");
  return /\b[A-Z]{2}\s+\d{5}(?:-\d{4})?\b/i.test(value);
};

const geocodeWithDallas = async (address: string): Promise<GeocodeResult | null> => {
  await enforceRateLimit("geocode:dallas", OPEN_DATA_GEOCODE_RATE_LIMIT_MS);
  const response = await fetchJsonWithRetry<any>(buildDallasGeocoderUrl(address), { retries: 1, minDelayMs: 400 }, {
    portalType: "arcgis",
    portalUrl: "https://gis.dallascityhall.com"
  });
  if (!response.ok || !response.data) throw new Error(`Dallas locator ${"error" in response ? response.error : "failed"}`);
  if (response.data?.error) throw new Error(`Dallas locator error: ${response.data.error.message || "unknown"}`);
  const candidates = Array.isArray(response.data?.candidates) ? response.data.candidates : [];
  if (candidates.length === 0) return null;
  const first = candidates[0];
  const point = parsePoint(first?.location?.y, first?.location?.x);
  if (!point) return null;
  return {
    point,
    normalizedAddress: typeof first?.address === "string" ? first.address : address,
    provider: "dallas-arcgis",
    confidence: parseConfidence(first?.score, 100)
  };
};

const geocodeWithCensus = async (address: string): Promise<GeocodeResult | null> => {
  await enforceRateLimit("geocode:census", OPEN_DATA_GEOCODE_RATE_LIMIT_MS);
  const response = await fetchJsonWithRetry<any>(buildCensusUrl(address), { retries: 1, minDelayMs: 400 }, {
    portalType: "unknown",
    portalUrl: "https://geocoding.geo.census.gov"
  });
  if (!response.ok || !response.data) throw new Error(`Census geocoder ${"error" in response ? response.error : "failed"}`);
  const matches = Array.isArray(response.data?.result?.addressMatches)
    ? response.data.result.addressMatches
    : [];
  if (matches.length === 0) return null;
  const first = matches[0];
  const point = parsePoint(first?.coordinates?.y, first?.coordinates?.x);
  if (!point) return null;
  return {
    point,
    normalizedAddress: typeof first?.matchedAddress === "string" ? first.matchedAddress : address,
    provider: "census",
    confidence: parseConfidence(first?.score, 100)
  };
};

const geocodeWithNominatim = async (address: string): Promise<GeocodeResult | null> => {
  const config = getOpenDataConfig();
  await enforceRateLimit("geocode:nominatim", OPEN_DATA_GEOCODE_RATE_LIMIT_MS);
  const response = await fetchJsonWithRetry<any[]>(buildNominatimUrl(address, config.auth.geocodingEmail), { retries: 1, minDelayMs: 500 }, {
    portalType: "unknown",
    portalUrl: "https://nominatim.openstreetmap.org"
  });
  if (!response.ok) throw new Error(`Nominatim ${"error" in response ? response.error : "failed"}`);
  if (!Array.isArray(response.data) || response.data.length === 0) return null;
  const first = response.data[0];
  const point = parsePoint(first?.lat, first?.lon);
  if (!point) return null;
  return {
    point,
    normalizedAddress: typeof first?.display_name === "string" ? first.display_name : address,
    provider: "nominatim",
    attribution: "Geocoding (c) OpenStreetMap contributors, ODbL (nominatim.openstreetmap.org)",
    confidence: parseConfidence(first?.importance) ?? parseConfidence(first?.confidence)
  };
};

const uniqueAddresses = (input: string[]) => {
  const seen = new Set<string>();
  const out: string[] = [];
  input.forEach((value) => {
    const normalized = String(value || "").replace(/\s+/g, " ").trim();
    if (!normalized) return;
    const key = normalized.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(normalized);
  });
  return out;
};

export const geocodeAddressWithAttempts = async (input: GeocodeInput): Promise<{ result: GeocodeResult | null; attempts: GeocodeAttempt[] }> => {
  const attempts: GeocodeAttempt[] = [];
  const address = input.address.trim();
  if (!address) return { result: null, attempts };

  const candidates = uniqueAddresses([
    address,
    ...(Array.isArray(input.addressVariants) ? input.addressVariants : [])
  ]);

  const chain: Array<{ name: string; applies: (candidate: string) => boolean; run: (candidate: string) => Promise<GeocodeResult | null> }> = [
    { name: "dallas-locator", applies: () => isLikelyDallasJurisdiction(input.jurisdiction), run: geocodeWithDallas },
    { name: "census", applies: (candidate) => isLikelyUsJurisdiction(input.jurisdiction, candidate), run: geocodeWithCensus },
    { name: "nominatim", applies: () => true, run: geocodeWithNominatim }
  ];

  for (const candidate of candidates) {
    const cached = getCached(candidate);
    if (cached !== undefined) {
      if (cached) {
        attempts.push({ provider: cached.provider || "cache", address: candidate, outcome: "cached", detail: "browser cache (7 days)" });
        if (candidate !== address) setCached(address, cached);
        return { result: cached, attempts };
      }
      attempts.push({ provider: "cache", address: candidate, outcome: "no_match", detail: "failed within the last minute; not retried" });
      continue;
    }

    for (const step of chain) {
      if (!step.applies(candidate)) {
        attempts.push({ provider: step.name, address: candidate, outcome: "skipped", detail: "not applicable to this jurisdiction" });
        continue;
      }
      try {
        const resolved = await step.run(candidate);
        if (resolved) {
          attempts.push({ provider: step.name, address: candidate, outcome: "matched", detail: resolved.normalizedAddress });
          setCached(candidate, resolved);
          if (candidate !== address) setCached(address, resolved);
          return { result: resolved, attempts };
        }
        attempts.push({ provider: step.name, address: candidate, outcome: "no_match" });
      } catch (error) {
        attempts.push({ provider: step.name, address: candidate, outcome: "error", detail: error instanceof Error ? error.message : String(error) });
      }
    }
    setCached(candidate, null, FAILED_GEOCODE_CACHE_TTL_MS);
  }

  setCached(address, null, FAILED_GEOCODE_CACHE_TTL_MS);
  return { result: null, attempts };
};

export const geocodeAddress = async (input: GeocodeInput): Promise<GeocodeResult | null> => {
  return (await geocodeAddressWithAttempts(input)).result;
};

export const addressToGeometry = async (input: { address: string; jurisdiction?: any }) => {
  const normalizedAddress = normalizeAddressVariants(input.address)[0] || input.address;
  const addressVariants = [normalizedAddress, ...normalizeAddressVariants(input.address)].filter(Boolean);
  const { result: geocode, attempts } = await geocodeAddressWithAttempts({ address: normalizedAddress, addressVariants, jurisdiction: input.jurisdiction });
  return {
    normalizedAddress,
    addressVariants,
    geocode,
    attempts
  };
};

loadCacheFromStorage();
