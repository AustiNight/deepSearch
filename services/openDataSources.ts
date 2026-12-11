// Free official data sources queried BEFORE web search, for every question type. A router call
// picks the sources that fit the question and their parameters; each adapter fetches every
// matching record (full pagination), writes a cited summary for the planner and the report, and
// attaches every row as a download. Failures are loud: they go to the run log and the report.

import { plural } from "./plural";
import type { NormalizedSource } from "../types";
import { apiFetch } from "./apiClient";
import { fetchJsonWithRetry } from "./openDataHttp";
import { socrataFetchAll, formatFetchCount } from "./openDataPaging";
import type { OpenDataAttachment } from "./dallasEvidencePack";
import { recordPlacesCall } from "./usageLedger";
import { placeRowFromApi, type PlaceRow } from "./placesRetention";
import { BLS_KEY_HEADER, BLS_YEARS_PER_REQUEST } from "./blsRequest";

export type SourceRunContext = {
  questionType: string;
  log: (message: string, level?: "info" | "warning" | "error") => void;
};

export type SourceResult = {
  sourceId: string;
  label: string;
  findingsText: string;
  sources: NormalizedSource[];
  attachments: OpenDataAttachment[];
  error?: string;
};

export type SourceAdapter = {
  id: string;
  label: string;
  /** For the router: when the source helps and which params it takes. */
  use: string;
  params: string;
  /** Owner rule: some sources only for some question types. */
  onlyFor?: string[];
  run: (params: Record<string, any>, ctx: SourceRunContext) => Promise<SourceResult>;
};

const src = (url: string, title: string): NormalizedSource => {
  let domain = "";
  try { domain = new URL(url).hostname.replace(/^www\./, ""); } catch { /* keep empty */ }
  return { uri: url, title, domain, provider: "system", kind: "citation" };
};

const getJson = async <T = any>(url: string, headers?: Record<string, string>) => {
  const res = await fetchJsonWithRetry<T>(url, { headers, retries: 2, minDelayMs: 400 }, { portalUrl: new URL(url).origin });
  if (!res.ok) throw new Error(`${new URL(url).hostname}: ${(res as any).error || `HTTP ${res.status}`}`);
  return res.data as T;
};

const str = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim());
const countBy = (rows: Array<Record<string, unknown>>, key: (r: Record<string, unknown>) => string) => {
  const counts = new Map<string, number>();
  rows.forEach((r) => { const k = key(r) || "(blank)"; counts.set(k, (counts.get(k) || 0) + 1); });
  return Array.from(counts.entries()).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}: ${n}`).join("; ");
};
const rowLine = (r: Record<string, unknown>, fields: string[]) => fields.map((f) => `${f}=${str(r[f])}`).filter((p) => !p.endsWith("=")).join(" | ");

const result = (sourceId: string, label: string, parts: Partial<SourceResult>): SourceResult => ({
  sourceId,
  label,
  findingsText: parts.findingsText || "",
  sources: parts.sources || [],
  attachments: parts.attachments || [],
  error: parts.error
});

// ---------- SEC EDGAR ----------
const normCompany = (name: string) => name.toLowerCase().replace(/[.,]/g, " ").replace(/\b(inc|corp|corporation|co|company|ltd|llc|plc|holdings?|group|the)\b/g, " ").replace(/\s+/g, " ").trim();

const secEdgar: SourceAdapter = {
  id: "sec_edgar",
  label: "SEC EDGAR (company filings and XBRL financial facts)",
  use: "US public companies: legal name, CIK, SIC industry, state of incorporation, every filing, reported financials (revenue, net income, assets).",
  params: '{ "company": "company name", "ticker": "ticker if known" }',
  run: async (params, ctx) => {
    const company = str(params.company);
    const ticker = str(params.ticker).toUpperCase();
    const tickers = await getJson<Record<string, { cik_str: number; ticker: string; title: string }>>("https://www.sec.gov/files/company_tickers.json");
    const all = Object.values(tickers);
    let matches = all.filter((c) => (ticker && c.ticker === ticker) || (company && normCompany(c.title) === normCompany(company)));
    if (matches.length === 0 && company) matches = all.filter((c) => normCompany(c.title).startsWith(normCompany(company)));
    if (matches.length === 0) {
      return result("sec_edgar", secEdgar.label, { findingsText: `SEC EDGAR: no listed company matches "${company || ticker}" in https://www.sec.gov/files/company_tickers.json (private companies and funds are not listed there).`, sources: [src("https://www.sec.gov/files/company_tickers.json", "SEC company tickers")] });
    }
    const ciks = Array.from(new Set(matches.map((m) => m.cik_str)));
    const texts: string[] = [];
    const sources: NormalizedSource[] = [];
    const attachments: OpenDataAttachment[] = [];
    for (const cik of ciks) {
      const padded = String(cik).padStart(10, "0");
      const subUrl = `https://data.sec.gov/submissions/CIK${padded}.json`;
      const sub = await getJson<any>(subUrl);
      const filings: Array<Record<string, unknown>> = [];
      const pushRecent = (block: any) => {
        const n = Array.isArray(block?.form) ? block.form.length : 0;
        for (let i = 0; i < n; i += 1) {
          filings.push({ form: block.form[i], filingDate: block.filingDate[i], reportDate: block.reportDate?.[i], accessionNumber: block.accessionNumber[i], primaryDocument: block.primaryDocument?.[i], description: block.primaryDocDescription?.[i] });
        }
      };
      pushRecent(sub?.filings?.recent);
      for (const file of Array.isArray(sub?.filings?.files) ? sub.filings.files : []) {
        const older = await getJson<any>(`https://data.sec.gov/submissions/${file.name}`);
        pushRecent(older);
      }
      const docUrl = (f: Record<string, unknown>) => `https://www.sec.gov/Archives/edgar/data/${cik}/${str(f.accessionNumber).replace(/-/g, "")}/${str(f.primaryDocument)}`;
      const keyForms = filings.filter((f) => /^(10-K|10-Q|8-K|20-F|40-F|S-1|DEF 14A)$/.test(str(f.form)));
      let factsText = "";
      try {
        const factsUrl = `https://data.sec.gov/api/xbrl/companyfacts/CIK${padded}.json`;
        const facts = await getJson<any>(factsUrl);
        const gaap = facts?.facts?.["us-gaap"] || {};
        const lines: string[] = [];
        for (const concept of ["Revenues", "RevenueFromContractWithCustomerExcludingAssessedTax", "NetIncomeLoss", "Assets", "Liabilities", "StockholdersEquity", "OperatingIncomeLoss"]) {
          const units = gaap[concept]?.units?.USD as Array<any> | undefined;
          if (!units) continue;
          const annual = units.filter((u) => u.form === "10-K" && u.fp === "FY").sort((a, b) => String(b.end).localeCompare(String(a.end)));
          const seen = new Set<string>();
          const latest = annual.filter((u) => (seen.has(u.end) ? false : (seen.add(u.end), true)));
          lines.push(`${concept}: ${latest.map((u) => `${u.end} $${Number(u.val).toLocaleString("en-US")}`).join("; ")}`);
          attachments.push({ name: `SEC XBRL ${concept} (${sub?.name})`, datasetId: `sec-companyfacts-${padded}-${concept}`, sourceUrl: factsUrl, query: concept, fetched: units.length, rows: units });
        }
        if (lines.length) factsText = `Reported annual financials (10-K, fiscal year, USD) from ${factsUrl}:\n${lines.join("\n")}`;
        sources.push(src(factsUrl, `SEC XBRL company facts: ${sub?.name}`));
      } catch (error) {
        ctx.log(`SEC EDGAR: company facts unavailable for CIK ${padded}: ${error instanceof Error ? error.message : error}`, "warning");
      }
      sources.push(src(subUrl, `SEC EDGAR submissions: ${sub?.name}`));
      attachments.push({ name: `SEC EDGAR filings: ${sub?.name}`, datasetId: `sec-filings-${padded}`, sourceUrl: subUrl, query: `CIK ${padded}`, fetched: filings.length, expected: filings.length, rows: filings.map((f) => ({ ...f, url: docUrl(f) })) });
      texts.push([
        `SEC EDGAR company record (${subUrl}): ${sub?.name} | CIK ${padded} | tickers ${(sub?.tickers || []).join(", ")} | SIC ${sub?.sic} ${sub?.sicDescription} | incorporated in ${sub?.stateOfIncorporation || "n/a"} | fiscal year end ${sub?.fiscalYearEnd} | business address ${[sub?.addresses?.business?.street1, sub?.addresses?.business?.city, sub?.addresses?.business?.stateOrCountry].filter(Boolean).join(", ")}`,
        `Filings: ${filings.length} of ${filings.length} fetched; by form: ${countBy(filings, (f) => str(f.form))}`,
        `Newest 25 key filings (10-K/10-Q/8-K/20-F/S-1/proxy; all ${keyForms.length} key filings and all ${filings.length} filings are attached):\n${keyForms.slice(0, 25).map((f) => `- ${f.filingDate} ${f.form} ${str(f.description)} ${docUrl(f)}`).join("\n")}`,
        factsText
      ].filter(Boolean).join("\n"));
    }
    return result("sec_edgar", secEdgar.label, { findingsText: texts.join("\n\n"), sources, attachments });
  }
};

// ---------- Wikidata ----------
const wikidata: SourceAdapter = {
  id: "wikidata",
  label: "Wikidata (structured facts with references)",
  use: "Named things of any kind (people, organisations, places, spacecraft, events, works): dates, locations, identifiers, official websites, key numbers.",
  params: '{ "entity": "name of the thing" }',
  run: async (params) => {
    const entity = str(params.entity);
    const searchUrl = `https://www.wikidata.org/w/api.php?action=wbsearchentities&format=json&language=en&type=item&limit=50&origin=*&search=${encodeURIComponent(entity)}`;
    const search = await getJson<any>(searchUrl);
    const hits: any[] = Array.isArray(search?.search) ? search.search : [];
    if (hits.length === 0) return result("wikidata", wikidata.label, { findingsText: `Wikidata: no item matches "${entity}".`, sources: [src(searchUrl, "Wikidata search")] });
    const top = hits[0];
    const entUrl = `https://www.wikidata.org/wiki/Special:EntityData/${top.id}.json`;
    const ent = await getJson<any>(entUrl);
    const item = ent?.entities?.[top.id];
    const claims = item?.claims || {};
    const propIds = Object.keys(claims);
    const valueIds = new Set<string>();
    const rows: Array<Record<string, unknown>> = [];
    for (const pid of propIds) {
      for (const st of claims[pid]) {
        const dv = st?.mainsnak?.datavalue;
        if (!dv) continue;
        let value = "";
        if (dv.type === "wikibase-entityid") { value = dv.value.id; valueIds.add(dv.value.id); }
        else if (dv.type === "time") value = String(dv.value.time).replace(/^\+/, "").replace(/T00:00:00Z$/, "");
        else if (dv.type === "quantity") value = `${dv.value.amount}${dv.value.unit && dv.value.unit !== "1" ? ` ${dv.value.unit.split("/").pop()}` : ""}`;
        else if (dv.type === "monolingualtext") value = dv.value.text;
        else value = typeof dv.value === "string" ? dv.value : JSON.stringify(dv.value);
        const unit = dv.type === "quantity" && dv.value.unit && dv.value.unit !== "1" ? dv.value.unit.split("/").pop() : "";
        if (unit) valueIds.add(unit);
        const refUrl = (st.references || []).flatMap((r: any) => (r.snaks?.P854 || []).map((s: any) => s.datavalue?.value)).filter(Boolean)[0] || "";
        rows.push({ property: pid, value, rank: st.rank, reference: refUrl });
      }
    }
    // labels for every property and item id used (batches of 50, all of them)
    const ids = [...propIds, ...Array.from(valueIds)];
    const labels = new Map<string, string>();
    for (let i = 0; i < ids.length; i += 50) {
      const batch = ids.slice(i, i + 50);
      const lab = await getJson<any>(`https://www.wikidata.org/w/api.php?action=wbgetentities&format=json&props=labels&languages=en&origin=*&ids=${batch.join("|")}`);
      Object.entries(lab?.entities || {}).forEach(([id, e]: [string, any]) => labels.set(id, e?.labels?.en?.value || id));
    }
    const named: Array<Record<string, any>> = rows.map((r) => {
      const v = String(r.value);
      const label = labels.get(v) || v.replace(/\b(Q\d+)\b/g, (q) => labels.get(q) || q);
      return { ...r, propertyLabel: labels.get(String(r.property)) || r.property, valueLabel: label };
    });
    const skipExternal = (r: any) => /ID$|identifier|username|Commons|category|image|logo|signature|audio|video|locator map/i.test(String(r.propertyLabel));
    const factLines = named.filter((r) => !skipExternal(r)).map((r) => `- ${r.propertyLabel}: ${r.valueLabel}${r.rank === "deprecated" ? " (deprecated)" : ""}${r.reference ? ` [ref ${r.reference}]` : ""}`);
    const pageUrl = `https://www.wikidata.org/wiki/${top.id}`;
    return result("wikidata", wikidata.label, {
      findingsText: [
        `Wikidata item ${top.id} "${top.label}" (${top.description || "no description"}) ${pageUrl}`,
        `Other items with similar names (${hits.length - 1}): ${hits.slice(1).map((h) => `${h.id} ${h.label} (${h.description || ""})`).join("; ") || "none"}`,
        `Statements (${factLines.length} shown here; identifiers and media links are in the attachment, ${named.length} statements in total):`,
        ...factLines
      ].join("\n"),
      sources: [src(pageUrl, `Wikidata: ${top.label}`)],
      attachments: [{ name: `Wikidata statements: ${top.label}`, datasetId: `wikidata-${top.id}`, sourceUrl: pageUrl, query: entity, fetched: named.length, expected: named.length, rows: named }]
    });
  }
};

// ---------- Federal Register ----------
const federalRegister: SourceAdapter = {
  id: "federal_register",
  label: "Federal Register (US rules, proposed rules, notices, presidential documents)",
  use: "US federal regulation, agency actions, executive orders, rulemaking on any topic.",
  params: '{ "term": "search words" }',
  run: async (params) => {
    const term = str(params.term);
    const fields = ["title", "type", "publication_date", "agencies", "document_number", "html_url", "abstract"];
    let url = `https://www.federalregister.gov/api/v1/documents.json?per_page=1000&order=newest&conditions[term]=${encodeURIComponent(term)}&${fields.map((f) => `fields[]=${f}`).join("&")}`;
    const firstUrl = url;
    const rows: Array<Record<string, unknown>> = [];
    let expected: number | undefined;
    let pages = 0;
    while (url) {
      const page = await getJson<any>(url);
      pages += 1;
      expected = Number(page?.count) || expected;
      (page?.results || []).forEach((d: any) => rows.push({ ...d, agencies: (d.agencies || []).map((a: any) => a.name).join("; ") }));
      url = page?.next_page_url || "";
    }
    const complete = expected === undefined || rows.length >= expected;
    return result("federal_register", federalRegister.label, {
      findingsText: [
        `Federal Register search "${term}" (${firstUrl}): ${formatFetchCount({ fetched: rows.length, expected, complete })} in ${pages} ${plural(pages, 'page')}${complete ? "" : " - the API stops paging before the full count (it serves at most 10,000 results per search); narrow the term to see the rest"}.`,
        `By type: ${countBy(rows, (r) => str(r.type))}`,
        `By year: ${countBy(rows, (r) => str(r.publication_date).slice(0, 4))}`,
        `Newest 25 (all ${rows.length} attached):`,
        ...rows.slice(0, 25).map((r) => `- ${r.publication_date} ${r.type}: ${r.title} (${r.agencies}) ${r.html_url}`)
      ].join("\n"),
      sources: [src(firstUrl, `Federal Register: ${term}`)],
      attachments: [{ name: `Federal Register documents: ${term}`, datasetId: "federal-register", sourceUrl: firstUrl, query: term, expected, fetched: rows.length, rows }]
    });
  }
};

// ---------- Recalls ----------
const nhtsa: SourceAdapter = {
  id: "nhtsa_recalls",
  label: "NHTSA vehicle recalls and complaints",
  use: "A specific vehicle (make, model, model year): safety recalls and owner complaints.",
  params: '{ "make": "Toyota", "model": "Camry", "modelYear": "2020" }',
  run: async (params) => {
    const q = `make=${encodeURIComponent(str(params.make))}&model=${encodeURIComponent(str(params.model))}&modelYear=${encodeURIComponent(str(params.modelYear))}`;
    const recallUrl = `https://api.nhtsa.gov/recalls/recallsByVehicle?${q}`;
    const complaintUrl = `https://api.nhtsa.gov/complaints/complaintsByVehicle?${q}`;
    const recalls = await getJson<any>(recallUrl);
    const complaints = await getJson<any>(complaintUrl).catch(() => ({ results: [], count: undefined, error: true }));
    const rr: any[] = recalls?.results || [];
    const cr: any[] = complaints?.results || [];
    return result("nhtsa_recalls", nhtsa.label, {
      findingsText: [
        `NHTSA recalls for ${params.modelYear} ${params.make} ${params.model} (${recallUrl}): ${rr.length} of ${recalls?.Count ?? rr.length}.`,
        ...rr.map((r) => `- ${r.ReportReceivedDate} campaign ${r.NHTSACampaignNumber} ${r.Component}: ${str(r.Summary)} Remedy: ${str(r.Remedy)}`),
        `NHTSA complaints (${complaintUrl}): ${cr.length}${(complaints as any)?.error ? " (complaints request failed)" : ""}; by component: ${countBy(cr, (c) => str(c.components))}`
      ].join("\n"),
      sources: [src(recallUrl, "NHTSA recalls"), src(complaintUrl, "NHTSA complaints")],
      attachments: [
        { name: "NHTSA recalls", datasetId: "nhtsa-recalls", sourceUrl: recallUrl, query: q, fetched: rr.length, expected: recalls?.Count, rows: rr },
        { name: "NHTSA complaints", datasetId: "nhtsa-complaints", sourceUrl: complaintUrl, query: q, fetched: cr.length, expected: complaints?.count, rows: cr }
      ]
    });
  }
};

const cpsc: SourceAdapter = {
  id: "cpsc_recalls",
  label: "CPSC consumer product recalls",
  use: "Consumer products (appliances, toys, furniture, electronics, baby gear): official US recalls.",
  params: '{ "product": "product name or type", "manufacturer": "optional" }',
  run: async (params) => {
    const qs = new URLSearchParams({ format: "json" });
    if (str(params.product)) qs.set("ProductName", str(params.product));
    if (str(params.manufacturer)) qs.set("Manufacturer", str(params.manufacturer));
    const url = `https://www.saferproducts.gov/RestWebServices/Recall?${qs.toString()}`;
    const rows: any[] = await getJson<any[]>(url);
    const list = Array.isArray(rows) ? rows : [];
    return result("cpsc_recalls", cpsc.label, {
      findingsText: [
        `CPSC recalls (${url}): ${list.length} ${plural(list.length, 'record')}; by year: ${countBy(list, (r) => str(r.RecallDate).slice(0, 4))}`,
        `Newest 25 (all ${list.length} attached):`,
        ...list.sort((a, b) => str(b.RecallDate).localeCompare(str(a.RecallDate))).slice(0, 25).map((r) => `- ${str(r.RecallDate).slice(0, 10)} #${r.RecallNumber} ${r.Title} ${r.URL || ""}`)
      ].join("\n"),
      sources: [src(url, "CPSC recalls")],
      attachments: [{ name: "CPSC recalls", datasetId: "cpsc-recalls", sourceUrl: url, query: qs.toString(), fetched: list.length, expected: list.length, rows: list.map((r) => ({ RecallNumber: r.RecallNumber, RecallDate: r.RecallDate, Title: r.Title, URL: r.URL, Hazards: (r.Hazards || []).map((h: any) => h.Name).join("; "), Products: (r.Products || []).map((p: any) => p.Name).join("; ") })) }]
    });
  }
};

const openFda: SourceAdapter = {
  id: "openfda",
  label: "openFDA enforcement reports (drug, device and food recalls)",
  use: "Drugs, medical devices, foods/supplements: FDA recall enforcement reports.",
  params: '{ "term": "product or firm name", "kind": "drug" | "device" | "food" }',
  run: async (params) => {
    const kind = ["drug", "device", "food"].includes(str(params.kind)) ? str(params.kind) : "drug";
    const search = `"${str(params.term).replace(/"/g, "")}"`;
    const rows: any[] = [];
    let expected: number | undefined;
    let skip = 0;
    const firstUrl = `https://api.fda.gov/${kind}/enforcement.json?search=${encodeURIComponent(search)}&limit=1000`;
    const note: string[] = [];
    for (;;) {
      const url = `${firstUrl}&skip=${skip}`;
      let page: any;
      try { page = await getJson<any>(url); } catch (error) {
        if (skip === 0 && /404/.test(String(error))) break; // openFDA answers 404 for "no matches"
        throw error;
      }
      expected = page?.meta?.results?.total ?? expected;
      const batch = page?.results || [];
      rows.push(...batch);
      skip += batch.length;
      if (batch.length === 0 || (expected !== undefined && rows.length >= expected)) break;
      if (skip >= 25000) { note.push(`openFDA serves at most 25,000 records per search (skip limit); ${expected} matched`); break; }
    }
    return result("openfda", openFda.label, {
      findingsText: [
        `openFDA ${kind} enforcement reports for ${search} (${firstUrl}): ${formatFetchCount({ fetched: rows.length, expected: expected ?? rows.length, complete: expected === undefined || rows.length >= expected })}${note.length ? ` - ${note.join("; ")}` : ""}.`,
        `By classification: ${countBy(rows, (r) => str(r.classification))}; by status: ${countBy(rows, (r) => str(r.status))}`,
        `Newest 25 (all attached):`,
        ...rows.sort((a, b) => str(b.report_date).localeCompare(str(a.report_date))).slice(0, 25).map((r) => `- ${r.report_date} ${r.classification} ${r.recalling_firm}: ${str(r.product_description).slice(0, 300)} Reason: ${str(r.reason_for_recall)}`)
      ].join("\n"),
      sources: [src(firstUrl, `openFDA ${kind} enforcement`)],
      attachments: [{ name: `openFDA ${kind} enforcement: ${params.term}`, datasetId: `openfda-${kind}-enforcement`, sourceUrl: firstUrl, query: search, expected, fetched: rows.length, rows }]
    });
  }
};

// ---------- Economic statistics ----------
const worldBank: SourceAdapter = {
  id: "world_bank",
  label: "World Bank indicators",
  use: "Country-level statistics over time (GDP, population, inflation, poverty, emissions...). Give World Bank indicator codes.",
  params: '{ "country": "ISO3 code(s) separated by ; (e.g. USA;CHN) or all", "indicator": "code e.g. NY.GDP.MKTP.CD" }',
  run: async (params) => {
    const country = str(params.country) || "all";
    const indicator = str(params.indicator);
    const base = `https://api.worldbank.org/v2/country/${encodeURIComponent(country)}/indicator/${encodeURIComponent(indicator)}?format=json&per_page=20000`;
    const rows: any[] = [];
    let page = 1;
    let pagesTotal = 1;
    let expected: number | undefined;
    do {
      const data = await getJson<any>(`${base}&page=${page}`);
      if (!Array.isArray(data) || data[0]?.message) throw new Error(`World Bank: ${JSON.stringify(data?.[0]?.message || data).slice(0, 200)}`);
      pagesTotal = Number(data[0]?.pages) || 1;
      expected = Number(data[0]?.total) || expected;
      rows.push(...(data[1] || []));
      page += 1;
    } while (page <= pagesTotal);
    const name = rows[0]?.indicator?.value || indicator;
    const withValues = rows.filter((r) => r.value !== null);
    const byCountry = new Map<string, any[]>();
    withValues.forEach((r) => byCountry.set(r.country.value, [...(byCountry.get(r.country.value) || []), r]));
    return result("world_bank", worldBank.label, {
      findingsText: [
        `World Bank ${name} (${indicator}) for ${country} (${base}): ${formatFetchCount({ fetched: rows.length, expected, complete: expected === undefined || rows.length >= expected })}, ${withValues.length} with values.`,
        ...Array.from(byCountry.entries()).map(([c, list]) => `- ${c}: ${list.slice(0, 10).map((r) => `${r.date} ${Number(r.value).toLocaleString("en-US")}`).join("; ")}${list.length > 10 ? ` (+${list.length - 10} older years in the attachment)` : ""}`)
      ].join("\n"),
      sources: [src(base, `World Bank ${indicator}`)],
      attachments: [{ name: `World Bank ${indicator} ${country}`, datasetId: `worldbank-${indicator}`, sourceUrl: base, query: `${country} ${indicator}`, expected, fetched: rows.length, rows: rows.map((r) => ({ country: r.country?.value, iso3: r.countryiso3code, year: r.date, value: r.value })) }]
    });
  }
};

/**
 * Retries for BLS requests sent with the key. Seen live (2026-12-11): BLS answers 429 "Requests Per
 * Second Limit Exceeded" to Cloudflare's shared addresses now and then even with a key, and the
 * same request succeeds seconds later. Waits double from minDelayMs: 1+2+4+8+16+32 s.
 */
export const blsKeyedRetry = { retries: 6, minDelayMs: 1000 };

const bls: SourceAdapter = {
  id: "bls",
  label: "US Bureau of Labor Statistics time series",
  use: "US prices (CPI), employment, wages, unemployment by series id.",
  params: '{ "seriesId": "e.g. CUUR0000SA0 (CPI-U) or LNS14000000 (unemployment rate)" }',
  // The Worker sends the request with its BLS_API_KEY secret when one is set (v2 API, 20 years per
  // request) and without a key when not (as before: latest 3 years, and BLS may refuse Cloudflare's
  // shared addresses with HTTP 429). Its X-BLS-Key response header says which happened.
  run: async (params, ctx) => {
    const id = str(params.seriesId);
    const url = `https://api.bls.gov/publicAPI/v2/timeseries/data/${encodeURIComponent(id)}`;
    const thisYear = new Date().getUTCFullYear();
    const windowFor = (n: number) => ({ start: thisYear - (n + 1) * BLS_YEARS_PER_REQUEST + 1, end: thisYear - n * BLS_YEARS_PER_REQUEST });
    const fetchWindow = (w: { start: number; end: number }, retry = blsKeyedRetry) => fetchJsonWithRetry<any>(`${url}?startyear=${w.start}&endyear=${w.end}`, { retries: retry.retries, minDelayMs: retry.minDelayMs }, { portalUrl: "https://api.bls.gov" });
    const notProcessed = (data: any) => (data?.status !== "REQUEST_SUCCEEDED" ? (data?.message || []).join(" ") || String(data?.status || "no status in the response") : "");

    // The first request is retried as it always was (it may be keyless); the header then says whether the key was used.
    let first = await fetchWindow(windowFor(0), { retries: 2, minDelayMs: 400 });
    const keyState = first.headers.get(BLS_KEY_HEADER);
    if (!first.ok && first.status === 429 && keyState === "used") {
      ctx.log(`BLS: BLS refused the first request for ${id} with HTTP 429 even though the Worker sent its BLS_API_KEY (BLS limits requests per second, and Cloudflare's addresses are shared). Sending it again for up to about a minute.`, "warning");
      first = await fetchWindow(windowFor(0));
    }
    if (keyState === "not-set") {
      ctx.log(`BLS: no BLS_API_KEY is set on the Worker, so this request for ${id} went to BLS without a key. BLS may refuse keyless requests from Cloudflare's shared addresses (HTTP 429), and without a key it returns only the latest 3 years. To fix: register for a free key at https://data.bls.gov/registrationEngine/ and set it as the Worker secret BLS_API_KEY.`, "warning");
    }
    if (!first.ok) throw new Error(`BLS: ${(first as any).error || `HTTP ${first.status}`}${keyState === "not-set" && first.status === 429 ? " (BLS refused the request; no BLS_API_KEY is set on the Worker)" : ""}${keyState === "used" && first.status === 429 ? " (BLS refused every attempt even with the Worker's BLS_API_KEY: its requests-per-second limit, hit from Cloudflare's shared addresses)" : ""}`);
    const firstProblem = notProcessed(first.data);
    if (firstProblem) throw new Error(`BLS: ${firstProblem}`);

    const rows: any[] = [...(first.data?.Results?.series?.[0]?.data || [])];
    const notes: string[] = [...(first.data?.message || [])];
    let coverage = "";
    let incomplete = "";
    if (keyState === "used") {
      // Full series: older 20-year windows until one holds no observations.
      let requests = 1;
      let emptyWindow: { start: number; end: number } | null = null;
      for (let n = 1; ; n += 1) {
        const w = windowFor(n);
        if (w.end < 1) break;
        const res = await fetchWindow(w);
        requests += 1;
        const problem = !res.ok ? ((res as any).error || `HTTP ${res.status}`) : notProcessed(res.data);
        if (problem) {
          incomplete = `INCOMPLETE: the request for ${w.start}-${w.end} failed (${problem}); observations before ${w.end + 1} are missing`;
          ctx.log(`BLS: INCOMPLETE SERIES ${id}: the request for ${w.start}-${w.end} failed (${problem}). Observations before ${w.end + 1} are missing from this run.`, "error");
          break;
        }
        const older: any[] = res.data?.Results?.series?.[0]?.data || [];
        if (older.length === 0) { emptyWindow = w; break; }
        rows.push(...older);
        notes.push(...(res.data?.message || []));
      }
      const years = rows.map((r) => Number(r.year)).filter(Number.isFinite);
      const span = years.length ? `, ${Math.min(...years)}-${Math.max(...years)}` : "";
      coverage = `${span} (fetched with a BLS key, ${BLS_YEARS_PER_REQUEST} years per request, ${incomplete ? "not complete: see below" : `back to the first ${BLS_YEARS_PER_REQUEST} years with no observations`})`;
      ctx.log(`BLS: ${id} fetched with the Worker's BLS_API_KEY (v2 API): ${rows.length} ${plural(rows.length, 'observation')}${span}, in ${requests} ${plural(requests, 'request')} of ${BLS_YEARS_PER_REQUEST} years each${emptyWindow ? `; stopped at ${emptyWindow.start}-${emptyWindow.end}, the first ${BLS_YEARS_PER_REQUEST} years with no observations` : ""}.`, incomplete ? "warning" : "info");
    } else {
      coverage = " (fetched WITHOUT a key: BLS serves only the latest 3 years; set the Worker secret BLS_API_KEY for the full series)";
    }
    const uniqueNotes = Array.from(new Set(notes));
    return result("bls", bls.label, {
      findingsText: [
        `BLS series ${id} (${url}): ${rows.length} ${plural(rows.length, 'observation')}${coverage}.`,
        ...(incomplete ? [incomplete] : []),
        ...(rows.length > 24 ? [`Latest 24 shown here; all ${rows.length} are in the attachment.`] : []),
        ...rows.slice(0, 24).map((r) => `- ${r.year} ${r.periodName}: ${r.value}${r.latest === "true" ? " (latest)" : ""}`),
        ...(uniqueNotes.length ? [`BLS notes: ${uniqueNotes.join(" ")}`] : [])
      ].join("\n"),
      sources: [src(`https://data.bls.gov/timeseries/${id}`, `BLS ${id}`)],
      attachments: [{ name: `BLS ${id}`, datasetId: `bls-${id}`, sourceUrl: url, query: id, fetched: rows.length, rows }]
    });
  }
};

const fred: SourceAdapter = {
  id: "fred",
  label: "FRED (Federal Reserve Economic Data)",
  use: "US and international economic time series by FRED series id (e.g. GDP, CPIAUCSL, MORTGAGE30US).",
  params: '{ "seriesId": "FRED series id" }',
  run: async (params) => {
    const id = str(params.seriesId);
    const url = `https://api.stlouisfed.org/fred/series/observations?series_id=${encodeURIComponent(id)}&file_type=json`;
    const res = await fetchJsonWithRetry<any>(url, { retries: 1 }, { portalUrl: "https://api.stlouisfed.org" });
    if (!res.ok) {
      const msg = res.status === 503 ? "FRED: NEEDS KEY - no FRED_API_KEY is configured on the Worker; FRED data was not fetched" : `FRED: HTTP ${res.status}`;
      throw new Error(msg);
    }
    const obs: any[] = res.data?.observations || [];
    return result("fred", fred.label, {
      findingsText: [`FRED ${id} (https://fred.stlouisfed.org/series/${id}): ${obs.length} ${plural(obs.length, 'observation')}; latest 24:`, ...obs.slice(-24).map((o) => `- ${o.date}: ${o.value}`)].join("\n"),
      sources: [src(`https://fred.stlouisfed.org/series/${id}`, `FRED ${id}`)],
      attachments: [{ name: `FRED ${id}`, datasetId: `fred-${id}`, sourceUrl: `https://fred.stlouisfed.org/series/${id}`, query: id, fetched: obs.length, expected: res.data?.count, rows: obs }]
    });
  }
};

// ---------- Census ACS ----------
const ACS_VARIABLES: Record<string, string> = {
  B01003_001E: "Total population",
  B19013_001E: "Median household income (USD)",
  B25077_001E: "Median home value (USD)",
  B25064_001E: "Median gross rent (USD)",
  B25003_002E: "Owner-occupied housing units",
  B25003_003E: "Renter-occupied housing units",
  B17001_002E: "People below poverty level",
  B01002_001E: "Median age",
  B15003_022E: "Bachelor's degree (age 25+)",
  B23025_005E: "Unemployed (civilian labor force)"
};

export const fetchAcsProfile = async (geo: { forClause: string; inClause?: string; nameFilter?: string }) => {
  const vars = Object.keys(ACS_VARIABLES);
  const url = `https://api.census.gov/data/2023/acs/acs5?get=NAME,${vars.join(",")}&for=${encodeURIComponent(geo.forClause)}${geo.inClause ? `&in=${encodeURIComponent(geo.inClause)}` : ""}`;
  const res = await fetchJsonWithRetry<any>(url, { retries: 2 }, { portalUrl: "https://api.census.gov" });
  if (!res.ok) throw new Error(`Census ACS: HTTP ${res.status}${res.status === 403 || res.status === 401 ? " (key missing or invalid: set CENSUS_API_KEY on the Worker)" : ""}`);
  const [header, ...rowsRaw] = res.data as string[][];
  const rows = rowsRaw.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]])));
  const filtered = geo.nameFilter ? rows.filter((r) => String(r.NAME).toLowerCase().includes(geo.nameFilter!.toLowerCase())) : rows;
  const cite = "https://data.census.gov (American Community Survey 2019-2023 5-year estimates)";
  const text = filtered.map((r) => `${r.NAME}: ${vars.map((v) => `${ACS_VARIABLES[v]} ${Number(r[v]) < 0 ? "n/a" : Number(r[v]).toLocaleString("en-US")}`).join("; ")}`).join("\n");
  return { url, rows: filtered, text: `US Census ACS 5-year 2019-2023 (${url.replace(/&key=[^&]+/, "")}; ${cite}):\n${text || "no matching geography"}` };
};

const censusAcs: SourceAdapter = {
  id: "census_acs",
  label: "US Census American Community Survey (5-year)",
  use: "US places, counties, states: population, income, home values, rent, poverty, education, unemployment.",
  params: '{ "stateFips": "2-digit state FIPS, e.g. 48 for Texas", "level": "place" | "county" | "state", "name": "place or county name to match" }',
  run: async (params) => {
    const level = ["place", "county", "state"].includes(str(params.level)) ? str(params.level) : "place";
    const state = str(params.stateFips).padStart(2, "0");
    const acs = await fetchAcsProfile(level === "state"
      ? { forClause: `state:${state}` }
      : { forClause: `${level}:*`, inClause: `state:${state}`, nameFilter: str(params.name) });
    return result("census_acs", censusAcs.label, {
      findingsText: acs.text,
      sources: [src("https://data.census.gov", "US Census ACS 5-year")],
      attachments: [{ name: `Census ACS ${level} ${params.name || state}`, datasetId: "census-acs5-2023", sourceUrl: acs.url.replace(/&key=[^&]+/, ""), query: `${level} ${params.name || ""}`, fetched: acs.rows.length, expected: acs.rows.length, rows: acs.rows }]
    });
  }
};

// ---------- Texas registries (data.texas.gov, Socrata) ----------
const TX = "https://data.texas.gov";
const likeAny = (field: string, value: string) => `upper(${field}) like '%${value.toUpperCase().replace(/'/g, "''")}%'`;

const texasSocrata = (spec: {
  id: string; datasetId: string; label: string; use: string; params: string;
  where: (p: Record<string, any>) => string[]; fields: string[]; dropFields?: string[]; typeField?: string; dateField?: string;
}): SourceAdapter => ({
  id: spec.id,
  label: spec.label,
  use: spec.use,
  params: spec.params,
  run: async (params) => {
    const clauses = spec.where(params).filter(Boolean);
    if (clauses.length === 0) throw new Error(`${spec.label}: no search parameters given`);
    const where = clauses.join(" AND ");
    const fetched = await socrataFetchAll<Record<string, unknown>>({ portalUrl: TX, datasetId: spec.datasetId, where });
    if (fetched.errors.length && fetched.rows.length === 0) throw new Error(`${spec.label}: ${fetched.errors.join("; ")}`);
    const rows = fetched.rows.map((r) => {
      const copy = { ...r };
      (spec.dropFields || []).forEach((f) => delete copy[f]);
      Object.keys(copy).filter((k) => k.startsWith(":@")).forEach((k) => delete copy[k]);
      return copy;
    });
    const datasetUrl = `${TX}/d/${spec.datasetId}`;
    return result(spec.id, spec.label, {
      findingsText: [
        `${spec.label} (${datasetUrl}; query where ${where}): ${formatFetchCount(fetched)}.${fetched.errors.length ? ` Errors: ${fetched.errors.join("; ")}` : ""}`,
        spec.typeField ? `By ${spec.typeField}: ${countBy(rows, (r) => str(r[spec.typeField!]))}` : "",
        `${rows.length > 50 ? "First 50 records" : "Records"} (all ${rows.length} attached):`,
        ...rows.slice(0, 50).map((r) => `- ${rowLine(r, spec.fields)}`)
      ].filter(Boolean).join("\n"),
      sources: [src(datasetUrl, spec.label)],
      attachments: [{ name: spec.label, datasetId: spec.datasetId, sourceUrl: datasetUrl, query: where, expected: fetched.expected, fetched: rows.length, rows }]
    });
  }
});

const txSalesTax = texasSocrata({
  id: "texas_sales_tax_permits",
  datasetId: "jrea-zgmq",
  label: "Texas Comptroller: Active Sales Tax Permit Holders",
  use: "Texas businesses (shops, restaurants, retailers, repair shops): which outlets hold an active sales tax permit, outlet address, NAICS industry code, permit date. Search by business name and/or city and NAICS prefix.",
  params: '{ "name": "business name words (optional)", "city": "outlet city (optional)", "naicsPrefix": "NAICS code prefix, e.g. 8111 for auto repair (optional)", "zip": "optional" }',
  where: (p) => [str(p.name) && likeAny("outlet_name", str(p.name)), str(p.city) && `upper(outlet_city)='${str(p.city).toUpperCase().replace(/'/g, "''")}'`, str(p.naicsPrefix) && `starts_with(outlet_naics_code, '${str(p.naicsPrefix).replace(/\D/g, "")}')`, str(p.zip) && `starts_with(outlet_zip_code, '${str(p.zip).replace(/\D/g, "")}')`],
  fields: ["outlet_name", "outlet_address", "outlet_city", "outlet_zip_code", "outlet_naics_code", "outlet_permit_issue_date", "taxpayer_name"],
  dropFields: ["taxpayer_address"],
  typeField: "outlet_naics_code"
});

const txFranchise = texasSocrata({
  id: "texas_franchise_taxpayers",
  datasetId: "9cir-efmm",
  label: "Texas Comptroller: Active Franchise Taxpayers",
  use: "Texas companies (LLCs, corporations): legal entity registration, Secretary of State file number, charter date, status.",
  params: '{ "name": "company name words", "city": "optional" }',
  where: (p) => [str(p.name) && likeAny("taxpayer_name", str(p.name)), str(p.city) && `upper(taxpayer_city)='${str(p.city).toUpperCase().replace(/'/g, "''")}'`],
  fields: ["taxpayer_name", "taxpayer_city", "taxpayer_organizational_type", "secretary_of_state_sos_or_coa_file_number", "sos_charter_date", "sos_status_code", "right_to_transact_business_code"],
  typeField: "taxpayer_organizational_type"
});

const txTdlr = texasSocrata({
  id: "tdlr_licenses",
  datasetId: "7358-krk7",
  label: "Texas Department of Licensing and Regulation: All Licenses",
  use: "Texas licensed trades and businesses (electricians, A/C contractors, barbers, cosmetology, towing, tow operators, vehicle storage, auctioneers...): license type, number, expiry, business phone.",
  params: '{ "name": "business name words (optional)", "city": "city (optional)", "licenseType": "words of the license type (optional)" }',
  where: (p) => [str(p.name) && likeAny("business_name", str(p.name)), str(p.city) && likeAny("business_city_state_zip", str(p.city)), str(p.licenseType) && likeAny("license_type", str(p.licenseType))],
  fields: ["business_name", "license_type", "license_subtype", "license_number", "license_expiration_date_mmddccyy", "business_address_line1", "business_city_state_zip", "business_telephone"],
  // owner name, owner phone and mailing address are personal details: not used
  dropFields: ["owner_name", "owner_telephone", "mailing_address_line1", "mailing_address_line2", "mailing_address_city_state_zip", "mailing_address_county"],
  typeField: "license_type"
});

// ---------- Google Places (API New) ----------
export const GOOGLE_ATTRIBUTION = "Data from Google Maps";

const googlePlaces: SourceAdapter = {
  id: "google_places",
  label: "Google Places (business listings: hours, phone, rating, website, status)",
  use: "Local businesses: find the businesses that fit, with Google's hours, phone, rating, review count, website and open/closed status.",
  params: '{ "query": "what and where, e.g. independent auto repair shop Lakewood Dallas TX" }',
  onlyFor: ["local_business"],
  run: async (params, ctx) => {
    const textQuery = str(params.query);
    const places: any[] = [];
    let pageToken = "";
    let calls = 0;
    do {
      const res = await apiFetch("/api/places/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ textQuery, pageToken: pageToken || undefined })
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (body?.code === "places_no_key") throw new Error("Google Places: no API key configured (GOOGLE_PLACES_API_KEY on the Worker)");
        throw new Error(`Google Places: HTTP ${res.status} ${JSON.stringify(body?.error?.message || body?.error || "").slice(0, 200)}`);
      }
      calls += 1;
      recordPlacesCall("text_search");
      places.push(...(body?.places || []));
      pageToken = body?.nextPageToken || "";
    } while (pageToken);
    ctx.log(`Google Places: ${calls} Text Search ${plural(calls, 'request')} (Enterprise SKU, $0.035 each at list price) returned ${places.length} places for "${textQuery}".`);
    const fetchedAt = new Date().toISOString();
    // each row carries its own fetch time: the 30-day rule (placesRetention.ts) works per business
    const rows = places.map((p) => placeRowFromApi(p, fetchedAt));
    return result("google_places", googlePlaces.label, {
      findingsText: [
        `GOOGLE PLACES (${GOOGLE_ATTRIBUTION}; fetched ${fetchedAt}) for "${textQuery}": ${rows.length} places in ${calls} ${plural(calls, 'request')}. Cite each place by its Google Maps link and write "(Google Maps)" next to Google data.`,
        ...rows.map((r) => `- ${r.name} | ${r.type || ""} | ${r.address} | phone ${r.phone || "not listed"} | rating ${r.rating ?? "n/a"} (${r.ratingCount ?? 0} reviews) | ${r.status} | hours: ${r.hours || "not listed"} | website ${r.website || "none"} | ${r.googleMapsUri}`)
      ].join("\n"),
      sources: rows.map((r) => src(r.googleMapsUri || `https://www.google.com/maps/place/?q=place_id:${r.placeId}`, `${r.name} (Google Maps)`)),
      attachments: [{ name: `Google Places: ${textQuery}`, datasetId: "google-places", sourceUrl: "https://developers.google.com/maps/documentation/places/web-service/text-search", query: textQuery, fetched: rows.length, expected: rows.length, datasetUpdatedAt: fetchedAt, attribution: GOOGLE_ATTRIBUTION, rows }]
    });
  }
};

/**
 * Refresh one business of a saved report: one Place Details call (Enterprise SKU, $0.020 at list
 * price, after Google's monthly free calls), counted in the usage ledger.
 */
export const fetchPlaceDetails = async (placeId: string): Promise<PlaceRow> => {
  const res = await apiFetch("/api/places/details", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ placeId })
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (body?.code === "places_no_key") throw new Error("Google Places: no API key configured (GOOGLE_PLACES_API_KEY on the Worker)");
    throw new Error(`Google Places refresh failed: HTTP ${res.status} ${JSON.stringify(body?.error?.message || body?.error || "").slice(0, 200)}`);
  }
  recordPlacesCall("details");
  if (!body?.id) throw new Error("Google Places refresh returned no place.");
  return placeRowFromApi(body, new Date().toISOString());
};

export const OPEN_DATA_SOURCES: SourceAdapter[] = [
  wikidata, secEdgar, federalRegister, nhtsa, cpsc, openFda, worldBank, bls, fred, censusAcs,
  txSalesTax, txFranchise, txTdlr, googlePlaces
];

export const describeSourcesForRouter = (questionType: string) => OPEN_DATA_SOURCES
  .filter((s) => !s.onlyFor || s.onlyFor.includes(questionType))
  .map((s) => `- ${s.id}: ${s.label}. Use for: ${s.use} Params: ${s.params}`)
  .join("\n");

export const buildOpenDataRouterPrompt = (input: { topic: string; questionType: string; subject: string; entities: Record<string, string>; currentDate: string }) => `
    User request: "${input.topic}"
    Current date: ${input.currentDate}
    Question type: ${input.questionType}; subject: ${input.subject || "n/a"}; entities: ${JSON.stringify(input.entities)}

    Free official data sources available (queried before any web search):
${describeSourcesForRouter(input.questionType)}

    Choose EVERY source that could hold facts that answer this request, with its parameters. A source can be
    called more than once with different parameters (e.g. one call per company or per vehicle). Choose none
    when no source fits. Use exact codes where a source needs them (FIPS, NAICS, World Bank indicator, series ids).
    Return JSON only: { "calls": [ { "source": "<id>", "params": { ... }, "why": "<one line>" } ] }
`;

export type OpenDataPlanCall = { source: string; params: Record<string, any>; why?: string };

export const runOpenDataCalls = async (calls: OpenDataPlanCall[], ctx: SourceRunContext): Promise<SourceResult[]> => {
  const results = await Promise.all(calls.map(async (call) => {
    const adapter = OPEN_DATA_SOURCES.find((s) => s.id === call.source);
    if (!adapter) {
      ctx.log(`Open data: router chose unknown source "${call.source}"; skipped.`, "warning");
      return null;
    }
    if (adapter.onlyFor && !adapter.onlyFor.includes(ctx.questionType)) {
      ctx.log(`Open data: ${adapter.label} is used only for ${adapter.onlyFor.join(", ")} questions (owner rule); not called for "${ctx.questionType}".`, "info");
      return null;
    }
    try {
      const out = await adapter.run(call.params || {}, ctx);
      const counts = out.attachments.map((a) => `${a.name}: ${a.expected !== undefined ? `${a.fetched} of ${a.expected}` : a.fetched} records`).join("; ");
      ctx.log(`Open data: ${adapter.label} ${JSON.stringify(call.params)} -> ${counts || "no records"}`, "info");
      return out;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.log(`OPEN DATA FAILED: ${adapter.label} ${JSON.stringify(call.params)}: ${message}`, "error");
      return result(adapter.id, adapter.label, { error: message, findingsText: `${adapter.label}: NOT AVAILABLE in this run (${message}).` });
    }
  }));
  return results.filter((r): r is SourceResult => Boolean(r));
};

// ---------- Address context (any US address): census tract statistics + FEMA flood zone ----------
const FLOOD_LAYER = "https://services.arcgis.com/P3ePLMYs2RVChkJx/arcgis/rest/services/USA_Flood_Hazard_Reduced_Set_gdb/FeatureServer/0";

export const runAddressContextSources = async (address: string, ctx: SourceRunContext): Promise<SourceResult[]> => {
  const out: SourceResult[] = [];
  const geoUrl = `https://geocoding.geo.census.gov/geocoder/geographies/onelineaddress?address=${encodeURIComponent(address)}&benchmark=Public_AR_Current&vintage=Current_Current&layers=${encodeURIComponent("Census Tracts")}&format=json`;
  let match: any;
  try {
    const geo = await getJson<any>(geoUrl);
    match = geo?.result?.addressMatches?.[0];
  } catch (error) {
    ctx.log(`OPEN DATA FAILED: US Census geocoder for "${address}": ${error instanceof Error ? error.message : error}`, "error");
  }
  if (!match) {
    ctx.log(`Address context: the US Census geocoder found no match for "${address}"; tract statistics and flood zone not looked up.`, "warning");
    return [result("census_geographies", "US Census geocoder", { error: "no address match", findingsText: `US Census geocoder (${geoUrl}): no match for "${address}"; census tract statistics and FEMA flood zone were not looked up.` })];
  }
  const tract = match.geographies?.["Census Tracts"]?.[0];
  const { x, y } = match.coordinates || {};
  ctx.log(`Address context: Census geocoder matched "${match.matchedAddress}" at ${y}, ${x}; tract ${tract?.GEOID || "unknown"}.`);
  if (tract) {
    try {
      const acs = await fetchAcsProfile({ forClause: `tract:${tract.TRACT}`, inClause: `state:${tract.STATE} county:${tract.COUNTY}` });
      out.push(result("census_acs_tract", "US Census ACS 5-year (census tract)", {
        findingsText: `Neighborhood statistics for ${match.matchedAddress} (census tract ${tract.GEOID}, from ${geoUrl}):\n${acs.text}`,
        sources: [src("https://data.census.gov", `ACS 5-year: ${tract.NAME}`), src(geoUrl, "US Census geocoder")],
        attachments: [{ name: `Census ACS tract ${tract.GEOID}`, datasetId: "census-acs5-2023-tract", sourceUrl: acs.url.replace(/&key=[^&]+/, ""), query: tract.GEOID, fetched: acs.rows.length, expected: acs.rows.length, rows: acs.rows }]
      }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.log(`OPEN DATA FAILED: Census ACS tract ${tract.GEOID}: ${message}`, "error");
      out.push(result("census_acs_tract", "US Census ACS 5-year (census tract)", { error: message, findingsText: `Census ACS tract statistics: NOT AVAILABLE (${message}).` }));
    }
  }
  if (Number.isFinite(x) && Number.isFinite(y)) {
    const floodUrl = `${FLOOD_LAYER}/query?geometry=${x},${y}&geometryType=esriGeometryPoint&inSR=4326&spatialRel=esriSpatialRelIntersects&outFields=FLD_ZONE,ZONE_SUBTY,SFHA_TF,STATIC_BFE,DFIRM_ID,STUDY_TYP&returnGeometry=false&f=json`;
    try {
      const flood = await getJson<any>(floodUrl);
      if (flood?.error) throw new Error(JSON.stringify(flood.error).slice(0, 200));
      const zones = (flood?.features || []).map((f: any) => f.attributes);
      const text = zones.length
        ? zones.map((z: any) => `FEMA flood zone ${z.FLD_ZONE}${z.ZONE_SUBTY ? ` (${z.ZONE_SUBTY})` : ""}; special flood hazard area: ${z.SFHA_TF === "T" ? "YES" : "no"}${z.STATIC_BFE > 0 ? `; base flood elevation ${z.STATIC_BFE}` : ""}; FIRM ${z.DFIRM_ID}`).join("\n")
        : "The point is not inside any mapped FEMA flood hazard area in this layer (the reduced set holds zones A, AE, AH, AO, VE and shaded X); unmapped areas are minimal-hazard zone X or not yet studied. Confirm on the official FEMA Flood Map Service Center (https://msc.fema.gov).";
      out.push(result("fema_flood", "FEMA National Flood Hazard Layer (via Esri Living Atlas)", {
        findingsText: `Flood hazard at ${match.matchedAddress} (FEMA NFHL data, Esri Living Atlas USA Flood Hazard Reduced Set, ${floodUrl}):\n${text}`,
        sources: [src(floodUrl, "FEMA NFHL (Esri Living Atlas)"), src("https://msc.fema.gov/portal/home", "FEMA Flood Map Service Center")],
        attachments: [{ name: "FEMA flood zone at the address", datasetId: "fema-nfhl", sourceUrl: floodUrl, query: `${y},${x}`, fetched: zones.length, expected: zones.length, rows: zones }]
      }));
      ctx.log(`Address context: FEMA flood layer returned ${zones.length} ${plural(zones.length, 'zone')} at the address.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.log(`OPEN DATA FAILED: FEMA flood zone lookup: ${message}`, "error");
      out.push(result("fema_flood", "FEMA flood zone", { error: message, findingsText: `FEMA flood zone: NOT AVAILABLE (${message}).` }));
    }
  }
  return out;
};
