// Full pagination for Socrata (SODA) and ArcGIS REST queries.
//
// Owner policy: no silent row caps. Every reader here asks the server for the total first
// (where the server supports it), then pages until the server has nothing more. The caller
// always gets `expected` (the server's count) and `fetched` (rows actually received), so a
// shortfall is visible in the run log and the report ("N of N records").
import { fetchJsonWithRetry } from "./openDataHttp";

export type PagedFetchResult<T> = {
  rows: T[];
  /** Server-side count, when the server reports one. */
  expected?: number;
  fetched: number;
  pages: number;
  /** Every request URL used (count + pages), for citations and the run log. */
  requestUrls: string[];
  errors: string[];
  /** True when fetched rows equal the server count (or no count was available and paging ended normally). */
  complete: boolean;
};

const SOCRATA_PAGE_SIZE = 1000;

const toNumber = (value: unknown): number | undefined => {
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
};

const describeError = (response: { ok: boolean; status: number } & Record<string, any>) =>
  `HTTP ${response.status}${response.error ? ` (${response.error})` : ""}`;

/**
 * Fetch every row of a SODA query: `$select=count(*)` first, then `$limit`/`$offset` pages
 * ordered by the stable system id (`:id`) until an empty page arrives or the count is reached.
 */
export const socrataFetchAll = async <T = Record<string, unknown>>(input: {
  portalUrl: string;
  datasetId: string;
  where?: string;
  select?: string;
  /** Extra SODA params ($q etc.). $limit/$offset/$order are managed here. */
  extraParams?: Record<string, string>;
  headers?: Record<string, string>;
  pageSize?: number;
  order?: string;
}): Promise<PagedFetchResult<T>> => {
  const portalUrl = input.portalUrl.replace(/\/$/, "");
  const base = `${portalUrl}/resource/${input.datasetId}.json`;
  const pageSize = Math.max(1, input.pageSize ?? SOCRATA_PAGE_SIZE);
  const requestUrls: string[] = [];
  const errors: string[] = [];

  const countParams = new URLSearchParams({ $select: "count(*) AS n" });
  if (input.where) countParams.set("$where", input.where);
  Object.entries(input.extraParams || {}).forEach(([k, v]) => countParams.set(k, v));
  const countUrl = `${base}?${countParams.toString()}`;
  requestUrls.push(countUrl);
  let expected: number | undefined;
  const countResponse = await fetchJsonWithRetry<any>(countUrl, { headers: input.headers, retries: 2, minDelayMs: 300 }, {
    portalType: "socrata",
    portalUrl
  });
  if (countResponse.ok && Array.isArray(countResponse.data) && countResponse.data[0]) {
    const row = countResponse.data[0];
    expected = toNumber(row.n ?? row.count ?? row.count_1 ?? Object.values(row)[0]);
  } else {
    errors.push(`count query failed: ${describeError(countResponse as any)}`);
  }

  const rows: T[] = [];
  let pages = 0;
  let offset = 0;
  let previousFirstKey = "";
  if (expected === 0) {
    return { rows, expected, fetched: 0, pages, requestUrls, errors, complete: true };
  }
  // Page until the server returns a short page. The count is used to check completeness,
  // never to stop early.
  for (;;) {
    const params = new URLSearchParams();
    if (input.select) params.set("$select", input.select);
    if (input.where) params.set("$where", input.where);
    Object.entries(input.extraParams || {}).forEach(([k, v]) => params.set(k, v));
    params.set("$order", input.order || ":id");
    params.set("$limit", String(pageSize));
    params.set("$offset", String(offset));
    const url = `${base}?${params.toString()}`;
    requestUrls.push(url);
    const response = await fetchJsonWithRetry<any>(url, { headers: input.headers, retries: 2, minDelayMs: 300 }, {
      portalType: "socrata",
      portalUrl
    });
    if (!response.ok || !Array.isArray(response.data)) {
      errors.push(`page at offset ${offset} failed: ${describeError(response as any)}`);
      break;
    }
    pages += 1;
    const firstKey = response.data.length > 0 ? JSON.stringify(response.data[0]) : "";
    if (firstKey && firstKey === previousFirstKey) {
      errors.push(`server repeated the page at offset ${offset}; paging stopped`);
      break;
    }
    previousFirstKey = firstKey;
    rows.push(...(response.data as T[]));
    // A short page can be a server-side page cap, not the end: stop on an empty page, or once
    // the server's own count has been reached.
    if (response.data.length === 0) break;
    offset += response.data.length;
    if (expected !== undefined && rows.length >= expected) break;
  }
  const complete = errors.length === 0 && (expected === undefined || rows.length === expected);
  if (expected !== undefined && rows.length !== expected) {
    errors.push(`fetched ${rows.length} rows but the server counted ${expected}`);
  }
  return { rows, expected, fetched: rows.length, pages, requestUrls, errors, complete };
};

/**
 * Fetch every feature of an ArcGIS layer query: `returnCountOnly` first, then
 * `resultOffset`/`resultRecordCount` pages while the server says `exceededTransferLimit`
 * or fewer features than the count have arrived.
 */
export const arcgisFetchAll = async (input: {
  layerUrl: string;
  params: Record<string, string>;
  portalUrl?: string;
  /** Page size; defaults to the server's own maxRecordCount (by omitting resultRecordCount). */
  pageSize?: number;
  withToken?: (url: string) => string;
  supportsPagination?: boolean;
}): Promise<PagedFetchResult<any>> => {
  const layerUrl = input.layerUrl.replace(/\/$/, "");
  const portalUrl = input.portalUrl || (() => {
    try { return new URL(layerUrl).origin; } catch { return layerUrl; }
  })();
  const sign = input.withToken || ((u: string) => u);
  const requestUrls: string[] = [];
  const errors: string[] = [];
  const baseParams: Record<string, string> = { f: "json", ...input.params };
  delete baseParams.resultOffset;
  delete baseParams.resultRecordCount;

  const countQuery = new URLSearchParams({ ...baseParams, returnCountOnly: "true" });
  countQuery.delete("outFields");
  countQuery.delete("orderByFields");
  const countUrl = `${layerUrl}/query?${countQuery.toString()}`;
  requestUrls.push(countUrl);
  let expected: number | undefined;
  const countResponse = await fetchJsonWithRetry<any>(sign(countUrl), { retries: 2, minDelayMs: 300 }, {
    portalType: "arcgis",
    portalUrl
  });
  if (countResponse.ok && countResponse.data && typeof countResponse.data.count === "number") {
    expected = countResponse.data.count;
  } else {
    const serverError = countResponse.ok ? countResponse.data?.error?.message : undefined;
    errors.push(`count query failed: ${serverError || describeError(countResponse as any)}`);
  }

  const rows: any[] = [];
  let pages = 0;
  let offset = 0;
  if (expected === 0) {
    return { rows, expected, fetched: 0, pages, requestUrls, errors, complete: true };
  }
  for (;;) {
    const query = new URLSearchParams(baseParams);
    if (offset > 0 || input.pageSize) {
      query.set("resultOffset", String(offset));
      if (input.pageSize) query.set("resultRecordCount", String(input.pageSize));
    }
    const url = `${layerUrl}/query?${query.toString()}`;
    requestUrls.push(url);
    const response = await fetchJsonWithRetry<any>(sign(url), { retries: 2, minDelayMs: 300 }, {
      portalType: "arcgis",
      portalUrl
    });
    if (!response.ok || !response.data) {
      errors.push(`page at offset ${offset} failed: ${describeError(response as any)}`);
      break;
    }
    if (response.data.error) {
      errors.push(`page at offset ${offset} failed: ${response.data.error.message || JSON.stringify(response.data.error)}`);
      break;
    }
    const features = Array.isArray(response.data.features) ? response.data.features : [];
    pages += 1;
    rows.push(...features);
    const more = response.data.exceededTransferLimit === true
      || (expected !== undefined && rows.length < expected && features.length > 0);
    if (!more || features.length === 0) break;
    if (input.supportsPagination === false) {
      errors.push(`layer does not support pagination; ${rows.length} of ${expected ?? "unknown"} features returned`);
      break;
    }
    offset += features.length;
  }
  if (expected !== undefined && rows.length !== expected) {
    errors.push(`fetched ${rows.length} features but the server counted ${expected}`);
  }
  const complete = errors.length === 0;
  return { rows, expected, fetched: rows.length, pages, requestUrls, errors, complete };
};

export const formatFetchCount = (result: Pick<PagedFetchResult<unknown>, "fetched" | "expected" | "complete">) => {
  if (result.expected === undefined) return `${result.fetched} records fetched (server gave no count)`;
  if (result.fetched === result.expected) return `${result.fetched} of ${result.expected} records fetched`;
  return `INCOMPLETE: ${result.fetched} of ${result.expected} records fetched`;
};
