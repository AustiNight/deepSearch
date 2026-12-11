// The request the Worker sends to the US Bureau of Labor Statistics API for one time series.
//
// Request shapes from https://www.bls.gov/developers/api_signature_v2.htm (checked 2026-12-11):
//   - without a key: GET https://api.bls.gov/publicAPI/v2/timeseries/data/<series id>
//     (BLS returns the latest three years)
//   - with a key:    POST https://api.bls.gov/publicAPI/v2/timeseries/data/
//     Content-Type: application/json
//     {"seriesid":["<series id>"], "startyear":"YYYY", "endyear":"YYYY", "registrationkey":"<key>"}
//     (up to 20 years per request, 500 requests a day)
// The key is the Worker secret BLS_API_KEY. It goes in the POST body only: never in a URL, never
// to the browser.

/** Response header the Worker adds to a proxied BLS answer: "used" or "not-set". */
export const BLS_KEY_HEADER = "X-BLS-Key";
/** Years one registered (v2) request may span. */
export const BLS_YEARS_PER_REQUEST = 20;

const SERIES_PATH = /^\/publicAPI\/v[12]\/timeseries\/data\/([^/]+)\/?$/;
const YEAR = /^\d{4}$/;

export type BlsUpstream = {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  keyUsed: boolean;
};

/**
 * `target` is what the browser asked the open-data proxy for: the series URL, optionally with
 * ?startyear=YYYY&endyear=YYYY. Returns null when it is not a BLS time-series request.
 */
export const buildBlsUpstream = (target: URL, apiKey: string | undefined): BlsUpstream | null => {
  if (target.hostname.toLowerCase() !== "api.bls.gov") return null;
  const match = SERIES_PATH.exec(target.pathname);
  if (!match) return null;
  const seriesId = decodeURIComponent(match[1]);
  const key = (apiKey || "").trim();
  if (!key) {
    // No key: the keyless request the app has always sent (series URL, no parameters).
    return { url: `https://api.bls.gov${target.pathname}`, method: "GET", headers: {}, keyUsed: false };
  }
  const startyear = target.searchParams.get("startyear") || "";
  const endyear = target.searchParams.get("endyear") || "";
  const payload: Record<string, unknown> = { seriesid: [seriesId] };
  if (YEAR.test(startyear) && YEAR.test(endyear)) {
    payload.startyear = startyear;
    payload.endyear = endyear;
  }
  payload.registrationkey = key;
  return {
    url: "https://api.bls.gov/publicAPI/v2/timeseries/data/",
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    keyUsed: true
  };
};
