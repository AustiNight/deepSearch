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
  /**
   * "fact": something that happened or is true (numbers, dates, decisions, statuses).
   * "view": an opinion, criticism, assessment or position someone holds. Views are recorded as
   * attributed ("X said Y", with the source), never disputed against each other, and get no
   * neutral search.
   */
  kind?: "fact" | "view";
  /** Who holds the view (person, organisation, group), as the source names them. */
  speaker?: string;
  /** How the cited page confirmed it: the value's words, or the quoted source sentence. */
  confirmedBy?: "value" | "sentence";
  /**
   * (E) The cited page did not confirm it, but another page fetched this run did (no new search):
   * that page's URL. The evidence is from that page.
   */
  confirmedOn?: string;
};

/** A cited page as the claim check read it. */
export type PageResult = {
  ok: boolean;
  text: string;
  note?: string;
  /** set for PDFs: every page's text, lines with page numbers, and any problem reading it */
  pdf?: PdfReadResult;
};

export type RawClaim = Partial<Pick<Claim, "entity" | "attribute" | "value" | "sourceUrl" | "sentence" | "pageDate" | "speaker">> & { kind?: string };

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
const spanStates = (span: string, tokens: string[], context: string[], captionUnits: Set<string> = new Set()) =>
  normalizedStates(norm(span.replace(/(\d),(?=\d{3}\b)/g, "$1")), tokens, context, captionUnits);

const normalizedStates = (normalized: string, tokens: string[], context: string[], captionUnits: Set<string> = new Set()) => {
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

// --- Quoted-sentence check (when the value's exact words are not on the page) ---

const SENTENCE_STOP = new Set(("the and for with that this from was were are has have had its their which said says will would also been " +
  "into about after over than not but they other more such these those there where when what who whom whose while being some any each " +
  "only very most much many may might can could should our out per via upon onto off has").split(" "));

/** A run of page text the quoted sentence can be matched against (HTML: 1-2 sentences; PDF: 1-3 lines). */
export type PageWindow = { text: string; words: Set<string>; normalized: string; page?: number; lines?: number };

const windowCache = new WeakMap<object, PageWindow[]>();

const toWindow = (text: string, page?: number, lines?: number): PageWindow => {
  const normalized = norm(text.replace(/(\d),(?=\d{3}\b)/g, "$1"));
  return { text: text.trim(), normalized, words: new Set(normalized.split(/\s+/).map((w) => w.replace(/^[$.]+|[.%]+$/g, ""))), page, lines };
};

/** Every window of a page, built once per page. */
export const pageWindows = (page: Pick<PageResult, "text" | "pdf">): PageWindow[] => {
  const cached = windowCache.get(page as object);
  if (cached) return cached;
  const windows: PageWindow[] = [];
  if (page.pdf) {
    const lines = page.pdf.lines;
    for (const size of [1, 2, 3]) {
      for (let i = 0; i + size <= lines.length; i += 1) {
        windows.push(toWindow(lines.slice(i, i + size).map((l) => l.text).join(" "), lines[i].page, size));
      }
    }
  } else {
    const sentences = page.text.split(/(?<=[.!?])\s+|\s{2,}|\.\s/).filter((x) => x.trim());
    for (let i = 0; i < sentences.length; i += 1) {
      windows.push(toWindow(sentences[i]));
      if (i + 1 < sentences.length) windows.push(toWindow(`${sentences[i]} ${sentences[i + 1]}`));
    }
  }
  windowCache.set(page as object, windows);
  return windows;
};

/** Content words of the quoted sentence (normalized, no stop words, 3+ letters or any number). */
export const sentenceWords = (sentence: string) => Array.from(new Set(
  norm(sentence.replace(/(\d),(?=\d{3}\b)/g, "$1")).split(/\s+/)
    .map((w) => w.replace(/^[$.]+|[.%]+$/g, ""))
    .filter((w) => (/\d/.test(w) || w.length > 2) && !SENTENCE_STOP.has(w))
));

/** Share of the quoted sentence's words a window must contain. */
export const QUOTED_SENTENCE_MIN_SHARE = 0.6;
/** Quoted sentences shorter than this (in content words) are too short to tell anything. */
export const QUOTED_SENTENCE_MIN_WORDS = 4;

/**
 * A: the cited page carries the sentence the extractor quoted, in close to the same words: at least
 * 60% of its content words in one window, and every number of the claim's value in that window
 * (so a wrong figure is never confirmed by a similar sentence). Best-matching window wins.
 */
export const findQuotedSentence = (windows: PageWindow[], claim: Pick<Claim, "sentence" | "value">) => {
  const words = sentenceWords(claim.sentence || "");
  if (words.length < QUOTED_SENTENCE_MIN_WORDS) return null;
  const numbers = valueTokens(claim.value).filter((t) => /^\d/.test(t));
  let best: { window: PageWindow; found: number } | null = null;
  for (const window of windows) {
    let found = 0;
    for (const w of words) if (window.words.has(w)) found += 1;
    if (found / words.length < QUOTED_SENTENCE_MIN_SHARE) continue;
    if (!numbers.every((n) => pageHasToken(window.normalized, n))) continue;
    if (!best || found > best.found || (found === best.found && window.text.length < best.window.text.length)) best = { window, found };
  }
  return best ? { text: best.window.text, page: best.window.page, found: best.found, total: words.length } : null;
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

/** Two entries are the same claim only if they are held by the same speaker (facts have none). */
const sameSpeaker = (claim: Pick<Claim, "speaker">, raw: Pick<RawClaim, "speaker">) => norm(claim.speaker || "") === norm(String(raw.speaker || ""));

/** The page names the speaker: any distinctive word of the name (e.g. "Stiell" for "Simon Stiell, UNFCCC"). */
const speakerNamedOn = (page: Pick<PageResult, "text">, speaker: string) => {
  const pageText = norm(page.text);
  const words = norm(speaker).split(/\s+/).filter((w) => w.length > 2 && !SENTENCE_STOP.has(w) && !["some", "several", "many", "observers", "critics", "groups", "countries"].includes(w));
  if (words.length === 0) return true; // "some observers", "critics": nobody specific to look for
  return words.some((w) => new RegExp(`(^|[^a-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`).test(pageText));
};

type PageMatch = { text: string; page?: number; by: "value" | "sentence"; detail?: string };

/** 1. the value's own words; 2. (A) the sentence the extractor quoted, in close to the same words. */
const matchOnPage = (page: PageResult, claim: Claim): PageMatch | null => {
  if (page.pdf) {
    const hit = findConfirmingLines(page.pdf.lines, claim);
    if (hit) return { text: hit.text, page: hit.page, by: "value" };
  } else {
    const hit = findConfirmingSentence(page.text, claim);
    if (hit) return { text: hit, by: "value" };
  }
  const quoted = findQuotedSentence(pageWindows(page), claim);
  if (quoted) return { text: quoted.text, page: quoted.page, by: "sentence", detail: `matches the quoted source sentence: ${quoted.found} of ${quoted.total} words` };
  return null;
};

/**
 * The same two checks run over the page's cached, already-normalized windows (E checks every claim
 * against every page of the run, so the page work is done once). A window is fully checked only if
 * it contains every value token as plain text.
 */
const captionCache = new WeakMap<object, Map<number, Set<string>>>();
const matchOnWindows = (page: PageResult, claim: Claim): PageMatch | null => {
  const windows = pageWindows(page);
  const tokens = valueTokens(claim.value);
  if (tokens.length > 0) {
    const context = contextTokens(claim);
    const none = new Set<string>();
    const unitsFor = (pageNumber: number) => {
      if (!captionCache.has(page)) captionCache.set(page, new Map());
      const byPage = captionCache.get(page)!;
      if (!byPage.has(pageNumber)) byPage.set(pageNumber, captionUnitsOf(page.pdf!.lines.filter((l) => l.page === pageNumber).map((l) => l.text).join("\n")));
      return byPage.get(pageNumber)!;
    };
    for (const window of windows) {
      const units = page.pdf && window.lines === 1 && window.page ? unitsFor(window.page) : none;
      if (!tokens.every((t) => units.has(t) || window.normalized.includes(MONTHS.includes(t) ? t.slice(0, 3) : t))) continue;
      if (normalizedStates(window.normalized, tokens, context, units)) return { text: window.text, page: window.page, by: "value" };
    }
  }
  const quoted = findQuotedSentenceIndexed(page, claim);
  if (quoted) return { text: quoted.text, page: quoted.page, by: "sentence", detail: `matches the quoted source sentence: ${quoted.found} of ${quoted.total} words` };
  return null;
};

/** word -> the windows that contain it, built once per page. */
const postingsCache = new WeakMap<object, Map<string, number[]>>();
const windowPostings = (page: PageResult) => {
  const cached = postingsCache.get(page);
  if (cached) return cached;
  const postings = new Map<string, number[]>();
  pageWindows(page).forEach((window, i) => {
    for (const word of window.words) {
      const list = postings.get(word);
      if (list) list.push(i);
      else postings.set(word, [i]);
    }
  });
  postingsCache.set(page, postings);
  return postings;
};

/** findQuotedSentence, counting words only in the windows that hold them (same result). */
const findQuotedSentenceIndexed = (page: PageResult, claim: Pick<Claim, "sentence" | "value">) => {
  const words = sentenceWords(claim.sentence || "");
  if (words.length < QUOTED_SENTENCE_MIN_WORDS) return null;
  const windows = pageWindows(page);
  const postings = windowPostings(page);
  const counts = new Map<number, number>();
  for (const w of words) for (const i of postings.get(w) || []) counts.set(i, (counts.get(i) || 0) + 1);
  const numbers = valueTokens(claim.value).filter((t) => /^\d/.test(t));
  let best: { window: PageWindow; found: number; index: number } | null = null;
  for (const [i, found] of counts) {
    if (found / words.length < QUOTED_SENTENCE_MIN_SHARE) continue;
    const window = windows[i];
    if (!numbers.every((n) => pageHasToken(window.normalized, n))) continue;
    if (!best || found > best.found || (found === best.found && (window.text.length < best.window.text.length || (window.text.length === best.window.text.length && i < best.index)))) best = { window, found, index: i };
  }
  return best ? { text: best.window.text, page: best.window.page, found: best.found, total: words.length } : null;
};

const matchEvidence = (page: PageResult, match: PageMatch) =>
  `${match.text}${page.pdf && match.page ? ` (PDF page ${match.page} of ${page.pdf.pageCount})` : ""}${match.detail ? ` (${match.detail})` : ""}`;

/** Whole-page text, words and numbers, built once per page: a quick test before matching windows (E). */
type PageIndex = { normalized: string; words: Set<string>; numbers: Set<string> };
const pageIndexCache = new WeakMap<object, PageIndex>();
const pageIndex = (page: PageResult): PageIndex => {
  const cached = pageIndexCache.get(page);
  if (cached) return cached;
  const text = page.pdf ? page.pdf.lines.map((l) => l.text).join(" ") : page.text;
  const normalized = norm(text.replace(/(\d),(?=\d{3}\b)/g, "$1"));
  // every run of digits and dots, and every run of its dot-separated parts: exactly the numbers
  // pageHasToken would find standing alone ("6.4" holds "6", "4" and "6.4")
  const numbers = new Set<string>();
  for (const run of normalized.match(/\d+(?:\.\d+)*/g) || []) {
    const parts = run.split(".");
    for (let i = 0; i < parts.length; i += 1) {
      for (let j = i; j < parts.length; j += 1) numbers.add(parts.slice(i, j + 1).join("."));
    }
  }
  const index = { normalized, numbers, words: new Set(normalized.split(/\s+/).map((w) => w.replace(/^[$.]+|[.%]+$/g, ""))) };
  pageIndexCache.set(page, index);
  return index;
};

const CAPTION_UNITS = new Set(["thousand", "million", "billion", "trillion"]);

/** What a page must hold to possibly confirm a claim, worked out once per claim. */
type ClaimNeeds = { numbers: string[]; words: string[]; sentence: string[] };
const claimNeeds = (claim: Claim): ClaimNeeds => {
  const tokens = valueTokens(claim.value);
  return {
    numbers: tokens.filter((t) => /^\d/.test(t)),
    words: tokens.filter((t) => !/^\d/.test(t)),
    sentence: sentenceWords(claim.sentence || "")
  };
};

/** Could this page possibly confirm the claim? (Never says no to a page a full match would accept.) */
const pageMightConfirm = (page: PageResult, needs: ClaimNeeds) => {
  const index = pageIndex(page);
  if (!needs.numbers.every((n) => index.numbers.has(n))) return false;
  const hasWord = (t: string) => {
    // a PDF table can take its unit from the caption ("dollars in millions")
    if (page.pdf && CAPTION_UNITS.has(t)) return true;
    const month = MONTHS.indexOf(t);
    return index.normalized.includes(month >= 0 ? t.slice(0, 3) : t);
  };
  if ((needs.numbers.length + needs.words.length) > 0 && needs.words.every(hasWord)) return true;
  if (needs.sentence.length < QUOTED_SENTENCE_MIN_WORDS) return false;
  return needs.sentence.filter((w) => index.words.has(w)).length / needs.sentence.length >= QUOTED_SENTENCE_MIN_SHARE;
};

// --- (F) Neutral checks grouped by subject words ---

const SUBJECT_STOP = new Set(["the", "a", "an", "of", "and", "for", "in", "on", "at", "to", "by", "with", "its", "s"]);
const subjectWord = (word: string) => (word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word);

/** The words that name a subject: "The COP31 summits" -> ["cop31", "summit"] (sorted, no stop words). */
export const subjectTokens = (entity: string): string[] => Array.from(new Set(
  norm(entity).split(/[^a-z0-9]+/).filter((w) => w && !SUBJECT_STOP.has(w)).map(subjectWord)
)).sort();

/** One neutral search: a subject and every claim whose subject contains its words. */
export type SubjectGroup = {
  key: string;
  /** the subject the search names (the shortest entity whose words all the others contain) */
  subject: string;
  claims: Claim[];
  /** every distinct entity in the group, as the claims name it */
  entities: string[];
};

type SubjectRoot = { key: string; tokens: string[]; subject: string };

/** (H) One pooled check request of a round: a subject and the facts still to find for it. */
export type CheckRequest = {
  id: string;
  /** subject-word key of its group (F) */
  key: string;
  subject: string;
  /** every distinct entity among its claims, as the claims name it */
  entities: string[];
  /** what to find: each claim's extra subject words and attribute (never a value) */
  labels: string[];
  /** the neutral query F would run for it: subject + labels */
  query: string;
  claims: Claim[];
};

/**
 * Group claims for neutral search by subject words: an entity joins the group of the most specific
 * other subject whose words it contains ("COP31 location" and "COP31 summit" join "COP31"), and so
 * on up to a subject that contains no other. Entities that share only some words stay apart (no
 * chaining through a third entity). Subjects of earlier searches this run can be roots too.
 */
export const groupBySubject = (claims: Claim[], earlierRoots: SubjectRoot[] = []): SubjectGroup[] => {
  const nodes = new Map<string, SubjectRoot & { claims: Claim[] }>();
  for (const claim of claims) {
    const tokens = subjectTokens(claim.entity);
    const key = tokens.length ? tokens.join(" ") : `=${norm(claim.entity)}`;
    if (!nodes.has(key)) nodes.set(key, { key, tokens, subject: claim.entity, claims: [] });
    const node = nodes.get(key)!;
    node.claims.push(claim);
    if (claim.entity.length < node.subject.length) node.subject = claim.entity;
  }
  const candidates: SubjectRoot[] = [...nodes.values(), ...earlierRoots.filter((r) => !nodes.has(r.key))];
  const parentOf = (node: SubjectRoot) => candidates
    .filter((o) => o.key !== node.key && o.tokens.length > 0 && o.tokens.length < node.tokens.length && o.tokens.every((t) => node.tokens.includes(t)))
    .sort((a, b) => b.tokens.length - a.tokens.length || a.subject.length - b.subject.length || a.key.localeCompare(b.key))[0];
  const rootOf = (node: SubjectRoot): SubjectRoot => {
    let current = node;
    for (let parent = parentOf(current); parent; parent = parentOf(current)) current = parent;
    return current;
  };
  const groups = new Map<string, SubjectGroup>();
  for (const node of nodes.values()) {
    const root = rootOf(node);
    if (!groups.has(root.key)) groups.set(root.key, { key: root.key, subject: root.subject, claims: [], entities: [] });
    const group = groups.get(root.key)!;
    group.claims.push(...node.claims);
    for (const c of node.claims) if (!group.entities.includes(c.entity)) group.entities.push(c.entity);
  }
  return Array.from(groups.values());
};

/** What a claim asks of its group's search: the entity words beyond the subject, then the attribute. */
export const subjectLabel = (group: Pick<SubjectGroup, "key">, claim: Claim) => {
  const rootWords = new Set(group.key.split(" "));
  const extra = claim.entity.split(/\s+/).filter((word) => {
    const token = subjectWord(norm(word).replace(/[^a-z0-9]+/g, ""));
    return token && !SUBJECT_STOP.has(token) && !rootWords.has(token);
  });
  return `${extra.join(" ")} ${claim.attribute}`.replace(/\s+/g, " ").trim();
};

export class ClaimLedger {
  private references: ReferenceRecord[] = [];
  private claims = new Map<string, Claim>();
  private byKey = new Map<string, string[]>();
  private pages = new Map<string, Promise<PageResult>>();
  private pdfs = new Map<string, PdfReadResult>();
  private neutralSearches = new Map<string, Promise<unknown>>();
  private counter = 0;
  readonly stats = { pagesFetched: 0, pagesFailed: 0, confirmed: 0, unconfirmed: 0, neutralSearches: 0, neutralSearchesReused: 0, settledByReference: 0, pdfsRead: 0, pdfsPartlyRead: 0, pdfsUnreadable: 0, pdfPagesRead: 0, confirmedFromPdf: 0, confirmedBySentence: 0, attributedViews: 0, viewsShownOnPage: 0, confirmedOnRunPage: 0, neutralSubjectsMerged: 0 };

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
    return (this.byKey.get(key) || []).map((id) => this.claims.get(id)!).find((c) => norm(c.value) === norm(String(raw.value || "")) && c.sourceUrl === String(raw.sourceUrl || "").trim() && sameSpeaker(c, raw));
  }

  add(raw: RawClaim, agent?: string): Claim | null {
    const entity = String(raw.entity || "").trim();
    const attribute = String(raw.attribute || "").trim();
    const value = String(raw.value || "").trim();
    const sourceUrl = String(raw.sourceUrl || "").trim();
    if (!entity || !attribute || !value) return null;
    const key = claimKey(entity, attribute);
    const same = (this.byKey.get(key) || []).map((id) => this.claims.get(id)!).find((c) => norm(c.value) === norm(value) && c.sourceUrl === sourceUrl && sameSpeaker(c, raw));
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
      agent,
      kind: String(raw.kind || "").toLowerCase() === "view" ? "view" : "fact",
      speaker: raw.speaker ? String(raw.speaker).trim() || undefined : undefined
    };
    if (claim.kind === "view") this.stats.attributedViews += 1;
    this.claims.set(claim.id, claim);
    this.byKey.set(key, [...(this.byKey.get(key) || []), claim.id]);
    this.refreshConflicts(key);
    return claim;
  }

  /** Same entity + attribute, different value (no value contains the other's tokens) = disputed. */
  private refreshConflicts(key: string) {
    // views are attributed to whoever holds them; two people disagreeing is not a disputed fact
    const group = (this.byKey.get(key) || []).map((id) => this.claims.get(id)!).filter((c) => c.kind !== "view");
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

  private verifying = new Map<string, Promise<Claim>>();

  /**
   * Read the cited page and look for the claim's value. Once per claim: agents that extracted the
   * same claim share one check (and it is counted once).
   */
  verify(claim: Claim): Promise<Claim> {
    if (claim.status !== "pending") return Promise.resolve(claim);
    if (!this.verifying.has(claim.id)) this.verifying.set(claim.id, this.check(claim));
    return this.verifying.get(claim.id)!;
  }

  private async check(claim: Claim): Promise<Claim> {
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
    const pdf = page.pdf;
    const match = matchOnPage(page, claim);
    // (B) a view counts as shown on the page only if the page also names whoever holds it
    const speakerMissing = claim.kind === "view" && claim.speaker && !speakerNamedOn(page, claim.speaker);
    if (match && !speakerMissing) {
      claim.status = "confirmed";
      claim.confirmedBy = match.by;
      claim.evidence = matchEvidence(page, match);
      this.stats.confirmed += 1;
      if (pdf) {
        claim.confirmedFromPdf = true;
        this.stats.confirmedFromPdf += 1;
      }
      if (match.by === "sentence") this.stats.confirmedBySentence += 1;
      if (claim.kind === "view") this.stats.viewsShownOnPage += 1;
      return claim;
    }
    claim.status = "unconfirmed";
    if (match && speakerMissing) {
      claim.checkNote = `the cited ${pdf ? "PDF" : "page"} has this view but does not name ${claim.speaker}`;
    } else if (pdf) {
      claim.checkNote = pdf.status === "partial"
        ? `the cited PDF does not state this value in the ${pdf.pagesRead} of ${pdf.pageCount} pages that could be read`
        : `the cited PDF does not state this value (all ${pdf.pageCount} pages read)`;
    } else {
      claim.checkNote = "the cited page does not state this value";
    }
    this.stats.unconfirmed += 1;
    return claim;
  }

  /**
   * Which checked claims get a neutral web search: facts that answer the question and that neither
   * their page nor a reference listing confirmed. Background facts and views get none; their notes
   * say so (views are reported as said by whoever holds them).
   */
  planNeutralChecks(claims: Claim[]): { toSearch: Claim[]; background: Claim[]; views: Claim[] } {
    const unsettled = claims.filter((c) => c.status !== "confirmed" && !this.settledByReference(c));
    const views = unsettled.filter((c) => c.kind === "view");
    const facts = unsettled.filter((c) => c.kind !== "view");
    const toSearch = facts.filter((c) => c.answersQuestion);
    const background = facts.filter((c) => !c.answersQuestion);
    background.forEach((c) => {
      if (!/no verification search/.test(c.checkNote || "")) c.checkNote = `${c.checkNote || "not confirmed"}; background detail, no verification search`;
    });
    views.forEach((c) => {
      if (!/no verification search/.test(c.checkNote || "")) c.checkNote = `${c.checkNote || "not confirmed"}; attributed view, reported as said by ${c.speaker || "the source"}, no verification search`;
    });
    return { toSearch, background, views };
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

  private groupSearches = new Map<string, Array<{ attributes: Set<string>; query: string; promise: Promise<unknown> }>>();
  private subjectRoots = new Map<string, SubjectRoot>();

  /** One search per group key naming every label not yet searched for it this run; covered labels reuse. */
  private shareGroupSearch<T>(key: string, subject: string, labels: string[], fn: (query: string) => Promise<T>): Array<{ query: string; promise: Promise<T>; reused: boolean }> {
    const existing = this.groupSearches.get(key) || [];
    const out: Array<{ query: string; promise: Promise<T>; reused: boolean }> = [];
    const missing: string[] = [];
    for (const label of labels) {
      const attr = norm(label);
      if (missing.some((m) => norm(m) === attr)) continue;
      const hit = existing.find((e) => e.attributes.has(attr));
      if (hit) {
        if (!out.some((o) => o.query === hit.query)) {
          this.stats.neutralSearchesReused += 1;
          out.push({ query: hit.query, promise: hit.promise as Promise<T>, reused: true });
        }
      } else {
        missing.push(label);
      }
    }
    if (missing.length > 0) {
      const query = `${subject} ${missing.join(", ")}`.replace(/\s+/g, " ").trim();
      const promise = fn(query);
      this.stats.neutralSearches += 1;
      existing.push({ attributes: new Set(missing.map(norm)), query, promise });
      this.groupSearches.set(key, existing);
      out.push({ query, promise, reused: false });
    }
    return out;
  }

  /**
   * Neutral search per entity: one query naming the entity and every attribute not yet searched
   * for it this run. Attributes already covered by an earlier search reuse that search's result.
   */
  shareEntitySearch<T>(claims: Claim[], fn: (query: string) => Promise<T>): Array<{ query: string; promise: Promise<T>; reused: boolean }> {
    if (claims.length === 0) return [];
    return this.shareGroupSearch(`entity:${norm(claims[0].entity)}`, claims[0].entity, claims.map((c) => c.attribute), fn);
  }

  /**
   * (F) Group claims for neutral search by subject words, using this run's earlier subjects as
   * possible roots too. Counts the entities merged into another subject's search.
   */
  groupForNeutralSearch(claims: Claim[]): SubjectGroup[] {
    const groups = groupBySubject(claims, Array.from(this.subjectRoots.values()));
    for (const group of groups) {
      this.stats.neutralSubjectsMerged += group.entities.filter((e) => e !== group.subject).length;
    }
    return groups;
  }

  /** (F) One search per subject group, naming each claim's extra subject words and attribute. */
  shareSubjectSearch<T>(group: SubjectGroup, fn: (query: string) => Promise<T>): Array<{ query: string; promise: Promise<T>; reused: boolean }> {
    if (group.claims.length === 0) return [];
    if (!this.subjectRoots.has(group.key) && !group.key.startsWith("=")) {
      this.subjectRoots.set(group.key, { key: group.key, tokens: group.key.split(" "), subject: group.subject });
    }
    return this.shareGroupSearch(`subject:${group.key}`, group.subject, group.claims.map((c) => subjectLabel(group, c)), fn);
  }

  private checkRequestCounter = 0;

  /**
   * (H) The round's pooled check requests: every agent's unconfirmed facts grouped once by subject
   * words (F), one request per subject naming each fact not yet searched for it this run. Nothing
   * is searched here. Facts an earlier search of this run already covers are returned as
   * `alreadyCovered` (they need no new search).
   */
  poolCheckRequests(claims: Claim[]): { requests: CheckRequest[]; alreadyCovered: Array<{ claim: Claim; query: string }> } {
    const requests: CheckRequest[] = [];
    const alreadyCovered: Array<{ claim: Claim; query: string }> = [];
    for (const group of this.groupForNeutralSearch(claims)) {
      const existing = this.groupSearches.get(`subject:${group.key}`) || [];
      const labels: string[] = [];
      const missingClaims: Claim[] = [];
      const reusedQueries = new Set<string>();
      for (const claim of group.claims) {
        const label = subjectLabel(group, claim);
        const hit = existing.find((e) => e.attributes.has(norm(label)));
        if (hit) {
          alreadyCovered.push({ claim, query: hit.query });
          reusedQueries.add(hit.query);
          continue;
        }
        missingClaims.push(claim);
        if (!labels.some((l) => norm(l) === norm(label))) labels.push(label);
      }
      this.stats.neutralSearchesReused += reusedQueries.size;
      if (missingClaims.length === 0) continue;
      this.checkRequestCounter += 1;
      requests.push({
        id: `k${this.checkRequestCounter}`,
        key: group.key,
        subject: group.subject,
        entities: Array.from(new Set(missingClaims.map((c) => c.entity))),
        labels,
        query: `${group.subject} ${labels.join(", ")}`.replace(/\s+/g, " ").trim(),
        claims: missingClaims
      });
    }
    return { requests, alreadyCovered };
  }

  /** (H) A pooled search was launched for these requests: later rounds reuse it instead of searching again. */
  recordPooledSearch(requests: CheckRequest[], query: string, promise: Promise<unknown>) {
    this.stats.neutralSearches += 1;
    for (const request of requests) {
      if (!this.subjectRoots.has(request.key) && !request.key.startsWith("=")) {
        this.subjectRoots.set(request.key, { key: request.key, tokens: request.key.split(" "), subject: request.subject });
      }
      const existing = this.groupSearches.get(`subject:${request.key}`) || [];
      existing.push({ attributes: new Set(request.labels.map(norm)), query, promise });
      this.groupSearches.set(`subject:${request.key}`, existing);
    }
  }

  /** Add a note to a claim's check result (shown on its line in the report's claim ledger). */
  annotate(claims: Claim[], note: string) {
    for (const claim of claims) {
      if ((claim.checkNote || "").includes(note)) continue;
      claim.checkNote = claim.checkNote ? `${claim.checkNote}; ${note}` : note;
    }
  }

  /**
   * (E) Before any neutral search: look for unconfirmed facts on the other pages this run has
   * already fetched (any agent's cited pages, waiting for fetches already under way). No new fetch
   * or search. A claim found there is confirmed, with that page as its evidence.
   */
  async confirmFromRunPages(claims: Claim[]): Promise<{ confirmed: Claim[]; pagesChecked: number }> {
    const entries = Array.from(this.pages.entries());
    const settled = await Promise.allSettled(entries.map(([, promise]) => promise));
    const readable: Array<[string, PageResult]> = [];
    settled.forEach((result, i) => {
      if (result.status === "fulfilled" && result.value.ok) readable.push([entries[i][0], result.value]);
    });
    const confirmed: Claim[] = [];
    for (const claim of claims) {
      if (claim.status === "confirmed" || claim.kind === "view") continue;
      // let the page repaint between claims (each one is matched against every page of the run)
      await new Promise((resolve) => setTimeout(resolve, 0));
      // another agent holding the same claim may have confirmed it meanwhile
      if ((claim.status as ClaimStatus) === "confirmed") continue;
      const needs = claimNeeds(claim);
      for (const [url, page] of readable) {
        if (url === claim.sourceUrl || !pageMightConfirm(page, needs)) continue;
        const match = matchOnWindows(page, claim);
        if (!match) continue;
        claim.status = "confirmed";
        claim.confirmedBy = match.by;
        claim.confirmedOn = url;
        claim.evidence = matchEvidence(page, match);
        claim.checkNote = `${claim.checkNote || "not confirmed on the cited page"}; confirmed instead on ${url}, a page already fetched this run (no new search)`;
        this.stats.unconfirmed -= 1;
        this.stats.confirmedOnRunPage += 1;
        if (page.pdf) {
          claim.confirmedFromPdf = true;
          this.stats.confirmedFromPdf += 1;
        }
        if (match.by === "sentence") this.stats.confirmedBySentence += 1;
        confirmed.push(claim);
        break;
      }
    }
    return { confirmed, pagesChecked: readable.length };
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
    const facts = all.filter((c) => c.kind !== "view");
    const views = all.filter((c) => c.kind === "view");
    const disputed = this.disputed();
    const disputedIds = new Set(disputed.flat().map((c) => c.id));
    const confirmed = facts.filter((c) => c.status === "confirmed" && !c.confirmedOn && !disputedIds.has(c.id));
    const confirmedElsewhere = facts.filter((c) => c.status === "confirmed" && c.confirmedOn && !disputedIds.has(c.id));
    const unconfirmed = facts.filter((c) => c.status !== "confirmed" && !disputedIds.has(c.id));
    const elsewhereLine = (c: Claim) => `- ${c.entity} | ${c.attribute} | ${c.value} | cited ${c.sourceUrl || "none"} (did not state it) | confirmed on ${c.confirmedOn}: "${c.evidence}"`;
    const viewLine = (c: Claim) => `- ${c.speaker || "the source (no speaker named)"} on ${c.entity}: ${c.value} | source ${c.sourceUrl || "none"}${c.pageDate ? ` (dated ${c.pageDate})` : ""} | ${c.status === "confirmed" ? `shown on the cited page: "${c.evidence}"` : `not shown on the cited page (${c.checkNote || "not checked"})`}${c.pageNote ? ` | ${c.pageNote}` : ""}`;
    const parts = [
      `CLAIM LEDGER (${all.length} claims: ${facts.length} facts, ${views.length} attributed views; facts: ${confirmed.length} confirmed on the cited page (${confirmed.filter((c) => c.confirmedFromPdf).length} from PDF text, ${confirmed.filter((c) => c.confirmedBy === "sentence").length} by the quoted source sentence), ${confirmedElsewhere.length} confirmed on another page fetched this run, ${unconfirmed.length} not confirmed, ${disputed.length} disputed groups)`,
      ...this.pdfReports().filter((p) => p.status !== "read").map((p) => `PDF NOT FULLY READ: ${p.url}: ${p.note}`),
      "CONFIRMED (the cited page states the value, or carries the quoted source sentence):",
      ...(confirmed.length ? confirmed.map(line) : ["- none"]),
      "CONFIRMED ON ANOTHER PAGE FETCHED THIS RUN (the cited page did not state it; cite the confirming page):",
      ...(confirmedElsewhere.length ? confirmedElsewhere.map(elsewhereLine) : ["- none"]),
      "DISPUTED (sources state different values; show both sources under \"Disputed or Not Confirmed\"):",
      ...(disputed.length ? disputed.map((group) => `* ${group[0].entity} | ${group[0].attribute}\n${group.map((c) => `  ${line(c)} [${c.status}]`).join("\n")}`) : ["- none"]),
      "NOT CONFIRMED (the cited page did not state the value, or could not be read; report under \"Disputed or Not Confirmed\" unless another confirmed source states it):",
      ...(unconfirmed.length ? unconfirmed.map(line) : ["- none"]),
      "ATTRIBUTED VIEWS (opinions, criticisms, assessments and positions; write each as who said it, e.g. \"<speaker> said ...\", with its source; views are not fact-checked by search and are not disputes):",
      ...(views.length ? views.map(viewLine) : ["- none"])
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
