// Run-wide claim ledger. Every search agent adds the key claims it found (entity, attribute, value,
// cited URL, the sentence that states it). A claim is checked by reading the cited page through the
// open-data proxy; only when the page cannot confirm it does the agent run ONE neutral search
// (entity + attribute, never the value), and that search is shared by every agent in the run.
// Claims about the same entity and attribute with different values from different sources are
// marked "disputed"; the report must show both sources.

import { fetchBytesWithRetry } from "./openDataHttp";
import { extractPdfText, isPdfBytes, type PdfLine, type PdfReadResult } from "./pdfText";
import { OPEN_DATA_QUERY_CACHE_MAX_ENTRIES } from "../constants";

export type ClaimStatus = "pending" | "confirmed" | "unconfirmed" | "disputed";

export type Claim = {
  id: string;
  entity: string;
  attribute: string;
  value: string;
  sourceUrl: string;
  sentence: string;
  pageDate?: string;
  status: ClaimStatus;
  /** The sentence on the cited page that contains the value (when confirmed). */
  evidence?: string;
  /** Why the page could not confirm the claim. */
  checkNote?: string;
  agent?: string;
  /** Claim ids that state a different value for the same entity + attribute. */
  conflictsWith?: string[];
  /** Part of the answer to the user's question (gets a neutral search when the page does not confirm it). */
  answersQuestion?: boolean;
  /** Confirmed from the text of a PDF (evidence names the PDF page). */
  confirmedFromPdf?: boolean;
  /** A problem reading the cited page that applies even when the claim was confirmed ("PDF partly read: ..."). */
  pageNote?: string;
};

/** A cited page as the claim check read it. */
export type PageResult = {
  ok: boolean;
  text: string;
  note?: string;
  /** set for PDFs: every page's text, lines with page numbers, and any problem reading it */
  pdf?: PdfReadResult;
};

export type RawClaim = Partial<Pick<Claim, "entity" | "attribute" | "value" | "sourceUrl" | "sentence" | "pageDate">>;

// Units and number words written different ways on different pages mean the same value.
const UNIT_SYNONYMS: Array<[RegExp, string]> = [
  [/\b(kilometers|kilometres|kms)\b/g, "km"],
  [/\b(miles|mile)\b/g, "mi"],
  [/\b(bn|billions)\b/g, "billion"],
  [/\b(mn|mln|millions)\b/g, "million"],
  [/\b(percent|per cent)\b/g, "%"],
  [/(us\$|\busd\b|\bu\.s\. dollars\b|\bdollars\b)/g, " "],
  [/\ba\.m\./g, "am"],
  [/\bp\.m\./g, "pm"]
];

const norm = (text: string) => {
  let out = text.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "");
  // "8.8bn" -> "8.8 bn" (then bn -> billion)
  out = out.replace(/(\d)(billions?|millions?|bn|mn|mln|kms?|kilometers|kilometres|miles?|mi)\b/g, "$1 $2");
  for (const [re, to] of UNIT_SYNONYMS) out = out.replace(re, to);
  return out.replace(/[^a-z0-9.%$]+/g, " ").trim();
};

export const claimKey = (entity: string, attribute: string) => `${norm(entity)}|${norm(attribute)}`;

/** Strip tags, scripts and styles from an HTML page; plain text passes through. */
export const htmlToText = (html: string) => html
  .replace(/<script[\s\S]*?<\/script>/gi, " ")
  .replace(/<style[\s\S]*?<\/style>/gi, " ")
  .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
  .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr|td|th|section|article)>/gi, ". ")
  .replace(/<[^>]+>/g, " ")
  .replace(/&nbsp;/g, " ")
  .replace(/&amp;/g, "&")
  .replace(/&quot;/g, '"')
  .replace(/&#39;|&apos;/g, "'")
  .replace(/&lt;/g, "<")
  .replace(/&gt;/g, ">")
  .replace(/\s+/g, " ")
  .trim();

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/**
 * The parts of a value a page must contain to confirm it: every number (digits only, so
 * "$10,000,000,000" and "10000000000" match; "10 billion" keeps "10" and "billion") and every
 * other word longer than 2 letters. Month names also match their 3-letter abbreviation.
 */
export const valueTokens = (value: string): string[] => {
  const text = norm(value.replace(/(\d),(?=\d{3}\b)/g, "$1"));
  const tokens = text.split(/\s+/).map((t) => t.replace(/^[$.]+|[.%]+$/g, "")).filter(Boolean);
  const stop = new Set(["the", "and", "for", "with", "about", "approximately", "around", "roughly", "usd", "per", "from", "was", "were", "are", "its"]);
  return Array.from(new Set(tokens.filter((t) => /\d/.test(t) || (t.length > 2 && !stop.has(t)))));
};

const pageHasToken = (page: string, token: string) => {
  if (/^\d/.test(token)) {
    // digits must stand alone (so "2021" does not match "120215")
    return new RegExp(`(^|[^0-9])${token.replace(/\./g, "\\.")}([^0-9]|$)`).test(page);
  }
  const month = MONTHS.indexOf(token);
  if (month >= 0) return page.includes(token) || new RegExp(`\\b${token.slice(0, 3)}\\b`).test(page);
  return page.includes(token);
};

/**
 * Find the sentence on the page that states the claim: it must contain every value token and at
 * least one word of the attribute or entity. Returns that sentence or null.
 */
export const findConfirmingSentence = (pageText: string, claim: Pick<Claim, "entity" | "attribute" | "value">) => {
  const tokens = valueTokens(claim.value);
  if (tokens.length === 0) return null;
  const context = contextTokens(claim);
  const sentences = pageText.replace(/(\d),(?=\d{3}\b)/g, "$1").split(/(?<=[.!?])\s+|\s{2,}|\.\s/);
  // a value often sits in the sentence after its label ("Launch date: ... 25 December 2021"), so
  // check each sentence and each pair of neighbouring sentences
  for (let i = 0; i < sentences.length; i += 1) {
    for (const span of [sentences[i], `${sentences[i]} ${sentences[i + 1] || ""}`]) {
      if (spanStates(span, tokens, context)) return span.trim();
    }
  }
  return null;
};

const contextTokens = (claim: Pick<Claim, "entity" | "attribute">) => valueTokens(`${claim.attribute} ${claim.entity}`).filter((t) => !/^\d/.test(t));

/** A span states the value: every value token (units may come from the table caption) and one context word. */
const spanStates = (span: string, tokens: string[], context: string[], captionUnits: Set<string> = new Set()) => {
  const normalized = norm(span.replace(/(\d),(?=\d{3}\b)/g, "$1"));
  // caption units can stand in for a unit word, never for the whole value
  if (captionUnits.size > 0 && !tokens.some((t) => !captionUnits.has(t) && pageHasToken(normalized, t))) return false;
  if (!tokens.every((t) => pageHasToken(normalized, t) || captionUnits.has(t))) return false;
  if (context.length > 0 && !context.some((t) => normalized.includes(t))) return false;
  return true;
};

/** Units a page declares for its tables, e.g. "(dollars in millions)" -> million. */
const captionUnitsOf = (pageText: string) => {
  const units = new Set<string>();
  const re = /\bin (thousands|millions|billions|trillions)\b/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(pageText))) units.add(match[1].toLowerCase().replace(/s$/, ""));
  return units;
};

/**
 * PDF version: lines keep their layout (a table row is one line), so the claim is looked for in each
 * line and in runs of up to 3 neighbouring lines (a label and its value, or a sentence that wraps).
 * Table rows may take their unit from the page's caption ("dollars in millions").
 * Returns the matching text and its page number, or null.
 */
export const findConfirmingLines = (lines: PdfLine[], claim: Pick<Claim, "entity" | "attribute" | "value">) => {
  const tokens = valueTokens(claim.value);
  if (tokens.length === 0) return null;
  const context = contextTokens(claim);
  const unitsByPage = new Map<number, Set<string>>();
  const unitsFor = (page: number) => {
    if (!unitsByPage.has(page)) unitsByPage.set(page, captionUnitsOf(lines.filter((l) => l.page === page).map((l) => l.text).join("\n")));
    return unitsByPage.get(page)!;
  };
  for (const size of [1, 2, 3]) {
    for (let i = 0; i + size <= lines.length; i += 1) {
      const window = lines.slice(i, i + size);
      const span = window.map((l) => l.text).join(" ");
      const units = size === 1 ? unitsFor(window[0].page) : new Set<string>();
      if (spanStates(span, tokens, context, units)) return { text: span.trim(), page: window[0].page };
    }
  }
  return null;
};

/** Records from an authoritative listing (Google Places) that settle business details directly. */
export type ReferenceRecord = { name: string; url: string; label: string; fields: Record<string, string> };

const ATTRIBUTE_FIELDS: Array<[RegExp, string]> = [
  [/phone|telephone|contact number/, "phone"],
  [/hour|open|schedule/, "hours"],
  [/address|location/, "address"],
  [/website|url|site/, "website"],
  [/rating|stars|review count|reviews/, "rating"],
  [/status|closed|operational/, "status"]
];

const digits = (v: string) => v.replace(/\D/g, "");

export class ClaimLedger {
  private references: ReferenceRecord[] = [];
  private claims = new Map<string, Claim>();
  private byKey = new Map<string, string[]>();
  private pages = new Map<string, Promise<PageResult>>();
  private pdfs = new Map<string, PdfReadResult>();
  private neutralSearches = new Map<string, Promise<unknown>>();
  private counter = 0;
  readonly stats = { pagesFetched: 0, pagesFailed: 0, confirmed: 0, unconfirmed: 0, neutralSearches: 0, neutralSearchesReused: 0, settledByReference: 0, pdfsRead: 0, pdfsPartlyRead: 0, pdfsUnreadable: 0, pdfPagesRead: 0, confirmedFromPdf: 0 };

  addReferenceRecords(records: ReferenceRecord[]) {
    this.references.push(...records);
  }

  /** A business detail checked against the Places listing for the same business, if there is one. */
  private referenceCheck(claim: Claim): { record: ReferenceRecord; field: string; listed: string; agrees: boolean } | null {
    const attr = claim.attribute.toLowerCase();
    const field = ATTRIBUTE_FIELDS.find(([re]) => re.test(attr))?.[1];
    if (!field) return null;
    const businessName = (v: string) => norm(v).replace(/\b(and|the|llc|inc|co|corp|ltd)\b/g, " ").replace(/\s+/g, " ").trim();
    const entity = businessName(claim.entity);
    const record = this.references.find((r) => {
      const name = businessName(r.name);
      return name && (name === entity || name.includes(entity) || entity.includes(name));
    });
    if (!record) return null;
    const listed = String(record.fields[field] || "");
    if (!listed) return null;
    let agrees: boolean;
    if (field === "phone") agrees = digits(claim.value).slice(-10) !== "" && digits(listed).endsWith(digits(claim.value).slice(-10));
    else agrees = valueTokens(claim.value).every((t) => pageHasToken(norm(listed), t));
    return { record, field, listed, agrees };
  }

  constructor(private readonly fetchPage: (url: string) => Promise<PageResult> = defaultFetchPage) {}

  /** Every PDF the claim check opened this run, with how it went (status "read" means every page). */
  pdfReports(): Array<{ url: string; status: PdfReadResult["status"]; pageCount: number; pagesRead: number; note: string }> {
    return Array.from(this.pdfs.entries()).map(([url, pdf]) => ({ url, status: pdf.status, pageCount: pdf.pageCount, pagesRead: pdf.pagesRead, note: pdf.note }));
  }

  /** The ledger entry for a raw claim (same entity, attribute, value and source). */
  find(raw: RawClaim): Claim | undefined {
    const key = claimKey(String(raw.entity || ""), String(raw.attribute || ""));
    return (this.byKey.get(key) || []).map((id) => this.claims.get(id)!).find((c) => norm(c.value) === norm(String(raw.value || "")) && c.sourceUrl === String(raw.sourceUrl || "").trim());
  }

  add(raw: RawClaim, agent?: string): Claim | null {
    const entity = String(raw.entity || "").trim();
    const attribute = String(raw.attribute || "").trim();
    const value = String(raw.value || "").trim();
    const sourceUrl = String(raw.sourceUrl || "").trim();
    if (!entity || !attribute || !value) return null;
    const key = claimKey(entity, attribute);
    const same = (this.byKey.get(key) || []).map((id) => this.claims.get(id)!).find((c) => norm(c.value) === norm(value) && c.sourceUrl === sourceUrl);
    if (same) return same;
    this.counter += 1;
    const claim: Claim = {
      id: `c${this.counter}`,
      entity,
      attribute,
      value,
      sourceUrl,
      sentence: String(raw.sentence || "").trim(),
      pageDate: raw.pageDate ? String(raw.pageDate) : undefined,
      status: "pending",
      agent
    };
    this.claims.set(claim.id, claim);
    this.byKey.set(key, [...(this.byKey.get(key) || []), claim.id]);
    this.refreshConflicts(key);
    return claim;
  }

  /** Same entity + attribute, different value (no value contains the other's tokens) = disputed. */
  private refreshConflicts(key: string) {
    const group = (this.byKey.get(key) || []).map((id) => this.claims.get(id)!);
    for (const claim of group) {
      const mine = valueTokens(claim.value);
      const others = group.filter((other) => {
        if (other.id === claim.id || other.sourceUrl === claim.sourceUrl) return false;
        const theirs = valueTokens(other.value);
        const overlapMine = mine.every((t) => theirs.includes(t));
        const overlapTheirs = theirs.every((t) => mine.includes(t));
        return !overlapMine && !overlapTheirs;
      });
      claim.conflictsWith = others.map((o) => o.id);
    }
  }

  private page(url: string) {
    if (!this.pages.has(url)) {
      this.pages.set(url, this.fetchPage(url).then((result) => {
        if (result.ok) this.stats.pagesFetched += 1;
        else this.stats.pagesFailed += 1;
        if (result.pdf) {
          this.pdfs.set(url, result.pdf);
          this.stats.pdfPagesRead += result.pdf.pagesRead;
          if (result.pdf.status === "read") this.stats.pdfsRead += 1;
          else if (result.pdf.status === "partial") this.stats.pdfsPartlyRead += 1;
          else this.stats.pdfsUnreadable += 1;
        }
        return result;
      }));
    }
    return this.pages.get(url)!;
  }

  /** Read the cited page and look for the claim's value. */
  async verify(claim: Claim): Promise<Claim> {
    if (claim.status !== "pending") return claim;
    // Business details: the Places listing settles them; no page fetch or web re-check needed.
    const ref = this.referenceCheck(claim);
    if (ref) {
      this.stats.settledByReference += 1;
      if (ref.agrees) {
        claim.status = "confirmed";
        claim.evidence = `${ref.record.label} lists ${ref.field}: ${ref.listed} (${ref.record.url})`;
        this.stats.confirmed += 1;
      } else {
        claim.status = "unconfirmed";
        claim.checkNote = `${ref.record.label} lists ${ref.field} as "${ref.listed}" (${ref.record.url}); the cited source says "${claim.value}"`;
        this.stats.unconfirmed += 1;
      }
      return claim;
    }
    if (!/^https?:\/\//i.test(claim.sourceUrl)) {
      claim.status = "unconfirmed";
      claim.checkNote = "no cited URL";
      this.stats.unconfirmed += 1;
      return claim;
    }
    const page = await this.page(claim.sourceUrl);
    if (!page.ok) {
      claim.status = "unconfirmed";
      claim.checkNote = `cited page could not be read (${page.note || "fetch failed"})`;
      this.stats.unconfirmed += 1;
      return claim;
    }
    // a page that was only partly read says so on every claim checked against it
    if (page.note) claim.pageNote = page.note;
    if (page.pdf) {
      const pdf = page.pdf;
      const hit = findConfirmingLines(pdf.lines, claim);
      if (hit) {
        claim.status = "confirmed";
        claim.evidence = `${hit.text} (PDF page ${hit.page} of ${pdf.pageCount})`;
        claim.confirmedFromPdf = true;
        this.stats.confirmed += 1;
        this.stats.confirmedFromPdf += 1;
      } else {
        claim.status = "unconfirmed";
        claim.checkNote = pdf.status === "partial"
          ? `the cited PDF does not state this value in the ${pdf.pagesRead} of ${pdf.pageCount} pages that could be read`
          : `the cited PDF does not state this value (all ${pdf.pageCount} pages read)`;
        this.stats.unconfirmed += 1;
      }
      return claim;
    }
    const sentence = findConfirmingSentence(page.text, claim);
    if (sentence) {
      claim.status = "confirmed";
      claim.evidence = sentence;
      this.stats.confirmed += 1;
    } else {
      claim.status = "unconfirmed";
      claim.checkNote = "the cited page does not state this value";
      this.stats.unconfirmed += 1;
    }
    return claim;
  }

  /** True when a reference listing already settled this claim (no neutral web search needed). */
  settledByReference(claim: Claim) {
    return Boolean(claim.evidence?.includes(" lists ") || claim.checkNote?.includes(" lists "));
  }

  /** Neutral query for a claim the page could not confirm: entity + attribute, never the value. */
  neutralQuery(claim: Claim) {
    return `${claim.entity} ${claim.attribute}`.replace(/\s+/g, " ").trim();
  }

  /** Run fn once per entity + attribute for the whole run; later callers share the first result. */
  shareNeutralSearch<T>(claim: Claim, fn: (query: string) => Promise<T>): { promise: Promise<T>; reused: boolean } {
    const key = claimKey(claim.entity, claim.attribute);
    const existing = this.neutralSearches.get(key);
    if (existing) {
      this.stats.neutralSearchesReused += 1;
      return { promise: existing as Promise<T>, reused: true };
    }
    this.stats.neutralSearches += 1;
    const promise = fn(this.neutralQuery(claim));
    this.neutralSearches.set(key, promise);
    return { promise, reused: false };
  }

  private entitySearches = new Map<string, Array<{ attributes: Set<string>; query: string; promise: Promise<unknown> }>>();

  /**
   * Neutral search per entity: one query naming the entity and every attribute not yet searched
   * for it this run. Attributes already covered by an earlier search reuse that search's result.
   */
  shareEntitySearch<T>(claims: Claim[], fn: (query: string) => Promise<T>): Array<{ query: string; promise: Promise<T>; reused: boolean }> {
    if (claims.length === 0) return [];
    const entityKey = norm(claims[0].entity);
    const existing = this.entitySearches.get(entityKey) || [];
    const attrs = Array.from(new Set(claims.map((c) => norm(c.attribute))));
    const out: Array<{ query: string; promise: Promise<T>; reused: boolean }> = [];
    const missing: string[] = [];
    for (const attr of attrs) {
      const hit = existing.find((e) => e.attributes.has(attr));
      if (hit) {
        if (!out.some((o) => o.query === hit.query)) {
          this.stats.neutralSearchesReused += 1;
          out.push({ query: hit.query, promise: hit.promise as Promise<T>, reused: true });
        }
      } else {
        missing.push(attr);
      }
    }
    if (missing.length > 0) {
      const labels = missing.map((attr) => claims.find((c) => norm(c.attribute) === attr)!.attribute);
      const query = `${claims[0].entity} ${labels.join(", ")}`.replace(/\s+/g, " ").trim();
      const promise = fn(query);
      this.stats.neutralSearches += 1;
      existing.push({ attributes: new Set(missing), query, promise });
      this.entitySearches.set(entityKey, existing);
      out.push({ query, promise, reused: false });
    }
    return out;
  }

  all(): Claim[] {
    const list = Array.from(this.claims.values());
    for (const claim of list) {
      if (claim.conflictsWith && claim.conflictsWith.length > 0) claim.status = claim.status === "pending" ? "disputed" : claim.status;
    }
    return list;
  }

  disputed(): Claim[][] {
    const groups: Claim[][] = [];
    for (const ids of this.byKey.values()) {
      const group = ids.map((id) => this.claims.get(id)!);
      if (group.some((c) => (c.conflictsWith || []).length > 0)) groups.push(group);
    }
    return groups;
  }

  /** Text block for synthesis: every claim, grouped by check result. No claim is left out. */
  summaryForReport(): string {
    const all = this.all();
    if (all.length === 0) return "";
    const line = (c: Claim) => `- ${c.entity} | ${c.attribute} | ${c.value} | source ${c.sourceUrl || "none"}${c.pageDate ? ` (dated ${c.pageDate})` : ""}${c.evidence ? ` | page says: "${c.evidence}"` : ""}${c.checkNote ? ` | ${c.checkNote}` : ""}${c.pageNote ? ` | ${c.pageNote}` : ""}`;
    const disputed = this.disputed();
    const disputedIds = new Set(disputed.flat().map((c) => c.id));
    const confirmed = all.filter((c) => c.status === "confirmed" && !disputedIds.has(c.id));
    const unconfirmed = all.filter((c) => c.status !== "confirmed" && !disputedIds.has(c.id));
    const parts = [
      `CLAIM LEDGER (${all.length} claims; ${confirmed.length} confirmed on the cited page (${all.filter((c) => c.confirmedFromPdf && !disputedIds.has(c.id)).length} of them from PDF text), ${unconfirmed.length} not confirmed, ${disputed.length} disputed groups)`,
      ...this.pdfReports().filter((p) => p.status !== "read").map((p) => `PDF NOT FULLY READ: ${p.url}: ${p.note}`),
      "CONFIRMED (the cited page states the value):",
      ...(confirmed.length ? confirmed.map(line) : ["- none"]),
      "DISPUTED (sources state different values; show both sources under \"Disputed or Not Confirmed\"):",
      ...(disputed.length ? disputed.map((group) => `* ${group[0].entity} | ${group[0].attribute}\n${group.map((c) => `  ${line(c)} [${c.status}]`).join("\n")}`) : ["- none"]),
      "NOT CONFIRMED (the cited page did not state the value, or could not be read; report under \"Disputed or Not Confirmed\" unless another confirmed source states it):",
      ...(unconfirmed.length ? unconfirmed.map(line) : ["- none"])
    ];
    return parts.join("\n");
  }
}

/** Decide what a fetched page is and read its text: PDFs through pdf.js (every page), HTML/text as before. */
export const readFetchedPage = async (bytes: Uint8Array, contentType = "", declaredBytes?: number): Promise<PageResult> => {
  if (isPdfBytes(bytes) || /application\/pdf/i.test(contentType)) {
    const pdf = await extractPdfText(bytes, { declaredBytes });
    if (pdf.status === "read" || pdf.status === "partial") {
      return { ok: true, text: pdf.pages.join("\n\n"), pdf, note: pdf.status === "partial" ? pdf.note : undefined };
    }
    return { ok: false, text: "", pdf, note: pdf.note };
  }
  const charset = /charset=([^;]+)/i.exec(contentType)?.[1]?.trim().replace(/["']/g, "") || "utf-8";
  let decoded: string;
  try {
    decoded = new TextDecoder(charset).decode(bytes);
  } catch {
    decoded = new TextDecoder("utf-8").decode(bytes);
  }
  const text = htmlToText(decoded);
  if (declaredBytes && declaredBytes > bytes.length) {
    return text.length < 200
      ? { ok: false, text, note: `download cut off: ${bytes.length} of ${declaredBytes} bytes arrived` }
      : { ok: true, text, note: `page partly read: download cut off at ${bytes.length} of ${declaredBytes} bytes` };
  }
  if (text.length < 200) return { ok: false, text, note: "page has no readable text (script-only page or block page)" };
  return { ok: true, text };
};

// Pages read in the last 30 minutes (extracted text, not raw bytes: a PDF's text is far smaller).
const PAGE_CACHE_TTL_MS = 30 * 60 * 1000;
const pageCache = new Map<string, { expiresAt: number; result: PageResult }>();

const defaultFetchPage = async (url: string): Promise<PageResult> => {
  const cached = pageCache.get(url);
  if (cached && cached.expiresAt > Date.now()) return cached.result;
  try {
    const result = await fetchBytesWithRetry(url, { retries: 1, headers: { Accept: "text/html,text/plain,application/xhtml+xml,application/pdf,application/json;q=0.9,*/*;q=0.5" } }, { portalType: "claim_check" } as any);
    if (!result.ok || !(result.data instanceof Uint8Array)) {
      return { ok: false, text: "", note: (result as any).error || `HTTP ${result.status}` };
    }
    const declared = Number(result.headers.get("x-upstream-content-length") || 0) || undefined;
    const page = await readFetchedPage(result.data, result.headers.get("content-type") || "", declared);
    pageCache.set(url, { expiresAt: Date.now() + PAGE_CACHE_TTL_MS, result: page });
    while (pageCache.size > OPEN_DATA_QUERY_CACHE_MAX_ENTRIES) {
      const oldest = pageCache.keys().next().value;
      if (!oldest) break;
      pageCache.delete(oldest);
    }
    return page;
  } catch (error) {
    return { ok: false, text: "", note: error instanceof Error ? error.message : String(error) };
  }
};
