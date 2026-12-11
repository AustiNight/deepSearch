import type {
  ModelOverrides,
  ModelRole,
  NormalizedSource,
  Skill,
  SourceNormalizationDiagnostics,
  ValidationStrictness
} from "../types";
import { plural } from "./plural";
import { isAddressLike } from "../data/verticalLogic";
import {
  MIN_EVIDENCE_AUTHORITATIVE_SOURCES,
  MIN_EVIDENCE_AUTHORITY_SCORE,
  MIN_EVIDENCE_TOTAL_SOURCES
} from "../constants";
import type { TaxonomyProposalBundle } from "../data/researchTaxonomy";
import { REPORT_SCHEMA } from "../data/reportSchema";
import { parseJsonFromText, tryParseJsonFromText } from "./jsonUtils";
import { coerceReportData } from "./reportFormatter";
import { getOpenAIModelDefaults, resolveModelForRole } from "./modelOverrides";
import {
  formatSourceDiagnosticsMessage,
  normalizeOpenAIResponseSources,
  normalizeSourcesFromResponse,
  normalizeSourcesFromText,
  recordEmptySources
} from "./sourceNormalization";
import { readLogModelsPreference, writeRawSynthesisDebug } from "./storagePolicy";
import { fetchSocrataDiscoveryRag, fetchSocrataSodaRag } from "./socrataRagClient";
import { recordAiFailure, recordDuplicateSearchReused, recordOpenAIResponse, recordRateLimitRetry } from "./usageLedger";
import { SearchDedupe } from "./searchDedupe";
import { buildClassifierPrompt, extractQueryList, type ClassifierTaxonomyEntry } from "./queryUnderstanding";
import { buildAnswerLayout, type AnswerContext } from "./answerLayout";
import { ClaimLedger, type Claim, type RawClaim } from "./claimLedger";

const OPENAI_API_URL = "https://api.openai.com/v1/responses";
import { resolveProxyBaseUrl } from "./proxyBaseUrl";
import { apiFetch, directFetch } from "./apiClient";
import { sendWithRateLimitRetry } from "./rateLimitRetry";
import { isContextLengthError, plannedInputChars, maxInputTokensFor, writeFromAllEvidence, readAllEvidenceInParts, type EvidenceBlock, type SynthesisInfo, type PartsReadInfo } from "./synthesisChunks";
import { normalizeCritiqueGaps } from "./critiqueGaps";

const PROXY_BASE_URL = resolveProxyBaseUrl();
const USE_PROXY = PROXY_BASE_URL.length > 0;

let openAIKey: string | null = null;

type RequestOptions = {
  signal?: AbortSignal;
  /** Run-log line for each rate-limit retry of this call (falls back to the run-wide logger). */
  onRetry?: (message: string) => void;
  /** 'check': a pooled verification search (its cost is measured apart, for the checkpoint's estimate). */
  usageKind?: 'check';
  /**
   * The caller handles a "too long for the model" refusal itself (it splits the input and sends it
   * again), so such a refusal is not counted as a failed call. It is still logged by the caller.
   */
  contextRefusalHandled?: boolean;
};

// Run-wide logger for rate-limit retries of calls that have no agent log of their own.
let rateLimitLogger: ((message: string) => void) | null = null;
export const setRateLimitLogger = (fn: ((message: string) => void) | null) => {
  rateLimitLogger = fn;
};

export const initializeOpenAI = (apiKey?: string) => {
  if (USE_PROXY) return;
  if (!apiKey) throw new Error("OpenAI API key required");
  openAIKey = apiKey;
};

const ensureOpenAIReady = () => {
  if (USE_PROXY) return;
  if (!openAIKey) throw new Error("OpenAI API key required");
};

const loggedModelRoles = new Set<ModelRole>();
const shouldLogResolvedModels = () => {
  return readLogModelsPreference();
};

const resolveRoleModel = (role: ModelRole, overrides?: ModelOverrides) => {
  const model = resolveModelForRole(role, overrides, getOpenAIModelDefaults());
  if (shouldLogResolvedModels() && !loggedModelRoles.has(role)) {
    console.info(`[OpenAI] Using model "${model}" for role "${role}".`);
    loggedModelRoles.add(role);
  }
  return model;
};

// A call refused for a per-minute rate limit (429) is waited out and sent again (retry-after is
// honoured when given); each retry is logged. Quota / per-day 429s fail as before, with the reason.
const requestOpenAIRaw = async (body: Record<string, unknown>, options?: RequestOptions) => {
  const send = () => {
    if (USE_PROXY) {
      return apiFetch("/api/openai/responses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(body),
        signal: options?.signal
      });
    }
    ensureOpenAIReady();
    return directFetch(OPENAI_API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${openAIKey}`,
      },
      body: JSON.stringify(body),
      signal: options?.signal
    });
  };
  const { res, bodyText, decision } = await sendWithRateLimitRetry(send, {
    signal: options?.signal,
    onRetry: ({ attempt, waitMs, decision: why }) => {
      recordRateLimitRetry(waitMs);
      const line = `RATE LIMIT: OpenAI refused a ${String(body.model || "model")} call (429, ${why.reason}). Waiting ${(waitMs / 1000).toFixed(1)}s (${why.waitSource === "backoff" ? "no retry-after given; backoff" : why.waitSource}), then retry ${attempt}.`;
      console.warn(`[OpenAI] ${line}`);
      (options?.onRetry || rateLimitLogger)?.(line);
    }
  });
  if (!res.ok) {
    const text = bodyText ?? await res.text();
    const note = decision && !decision.retryable ? ` [not retried: ${decision.reason}]` : "";
    throw new Error(`${USE_PROXY ? "OpenAI proxy error" : "OpenAI API error"} ${res.status}: ${text}${note}`);
  }
  return res.json();
};

// Every OpenAI call goes through here so the run's usage ledger (tokens, web searches, cost,
// failures) sees all of them. The ledger only records; it never blocks a call.
const requestOpenAI = async (body: Record<string, unknown>, options?: RequestOptions) => {
  try {
    const json = await requestOpenAIRaw(body, options);
    recordOpenAIResponse(String(body.model || ""), json, options?.usageKind);
    if (json?.status === "failed" && json?.error) {
      recordAiFailure("openai", new Error(`OpenAI response failed: ${json.error?.message || JSON.stringify(json.error)}`));
    }
    return json;
  } catch (error) {
    const handledRefusal = options?.contextRefusalHandled && isContextLengthError(error);
    if ((error as any)?.name !== "AbortError" && !handledRefusal) recordAiFailure("openai", error);
    throw error;
  }
};

const extractOutputText = (resp: any): string => {
  if (typeof resp?.output_text === "string") return resp.output_text;
  const output = Array.isArray(resp?.output) ? resp.output : [];
  const parts: string[] = [];

  for (const item of output) {
    if (item?.type !== "message" || !Array.isArray(item?.content)) continue;
    for (const part of item.content) {
      if (typeof part?.text === "string") parts.push(part.text);
      if (part?.type === "output_text" && typeof part?.text === "string") parts.push(part.text);
    }
  }

  return parts.join("");
};

const logSourceDiagnostics = (
  logCallback: ((msg: string) => void) | undefined,
  input: { model: string; query: string; diagnostics: SourceNormalizationDiagnostics }
) => {
  if (!logCallback) return;
  logCallback(formatSourceDiagnosticsMessage({ ...input, provider: "openai" }));
};

const supportsJsonSchema = (model: string) => {
  const normalized = model.toLowerCase();
  // json_schema structured output is supported by the gpt-4o/4.1 and all gpt-5/gpt-6 families.
  return /^gpt-(4o|4\.1|5|6)/.test(normalized);
};

const WEB_SEARCH_TOOL_PRIMARY = "web_search_preview";
const WEB_SEARCH_TOOL_FALLBACK = "web_search";
const WEB_SEARCH_TOOL_REJECTION_PATTERN = /(tools?\[\d+\]\.type|invalid.*tool|unknown.*tool|unsupported.*tool|web_search_preview|web_search)/i;

const toSafeErrorMessage = (error: unknown) => {
  const raw = error instanceof Error ? error.message : String(error ?? "Unknown error");
  const scrubbed = raw
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]")
    .replace(/sk-[A-Za-z0-9_-]+/g, "[redacted]");
  return scrubbed;
};

const shouldRetryWithLegacyWebSearch = (message: string) => {
  return WEB_SEARCH_TOOL_REJECTION_PATTERN.test(message);
};

const isValidReportData = (data: any) => {
  if (!data || typeof data !== "object") return false;
  if (typeof data.title !== "string") return false;
  if (typeof data.summary !== "string") return false;
  if (!Array.isArray(data.sections)) return false;
  for (const section of data.sections) {
    if (!section || typeof section !== "object") return false;
    if (typeof section.title !== "string") return false;
    if (typeof section.content !== "string") return false;
    if (!Array.isArray(section.sources)) return false;
  }
  if (data.visualizations !== undefined && !Array.isArray(data.visualizations)) return false;
  return true;
};

const jsonRequest = async (model: string, prompt: string, options?: RequestOptions) => {
  const resp = await requestOpenAI({
    model,
    input: prompt,
    text: { format: { type: "json_object" } },
  }, options);
  const text = extractOutputText(resp);
  return parseJsonFromText(text || "{}");
};

export const classifyResearchVertical = async (input: {
  topic: string;
  taxonomySummary: ClassifierTaxonomyEntry[];
  hintVerticalIds?: string[];
  contextText?: string;
}, modelOverrides?: ModelOverrides, options?: RequestOptions) => {
  ensureOpenAIReady();
  const model = resolveRoleModel('overseer_planning', modelOverrides);
  const prompt = buildClassifierPrompt({ ...input, currentDate: new Date().toDateString() });
  try {
    return await jsonRequest(model, prompt, options);
  } catch (error) {
    if ((error as any)?.name === 'AbortError') throw error;
    return { verticals: [], isUncertain: true, confidence: 0, error: toSafeErrorMessage(error) };
  }
};

export const extractResearchMethods = async (
  topic: string,
  sourceText: string,
  contextText?: string,
  modelOverrides?: ModelOverrides,
  options?: RequestOptions
) => {
  ensureOpenAIReady();
  const model = resolveRoleModel('method_discovery', modelOverrides);
  const formatRagHits = (hits: Array<{ id: string; text: string; doc_id?: string }>) => {
    if (!hits || hits.length === 0) return "none";
    return hits
      .map((hit) => `- [${hit.id}${hit.doc_id ? `|${hit.doc_id}` : ""}] ${hit.text}`)
      .join("\n");
  };
  const [discoveryRag, sodaRag] = await Promise.all([
    fetchSocrataDiscoveryRag().catch(() => []),
    fetchSocrataSodaRag().catch(() => [])
  ]);
  const addressOrderDirective = isAddressLike(topic)
    ? `
    Address-first order required:
    1) Parcel/address datasets (assessor/CAD, tax roll, parcel map)
    2) Jurisdictional records (permits, code enforcement, zoning/land use, recorder)
    3) Neighborhood/tract context
    4) City/metro context labeled as "non-local context"
    If you include city/metro queries, append "(non-local context)" to the query.
    `
    : '';
  const prompt = `
    Topic: "${topic}"
    Research Context (taxonomy + blueprint):
    ${contextText || "none"}

    Socrata RAG Reference (use ONLY if you propose Socrata discovery or SODA requests):
    Discovery API:
    ${formatRagHits(discoveryRag)}

    SODA API:
    ${formatRagHits(sodaRag)}

    SOURCE TEXT:
    ${sourceText}

    Extract multiple distinct research methods and concrete search queries that would help research the topic.
    Use the context to avoid duplicating existing tactic templates and to cover blueprint fields.
    Before composing any Socrata discovery or SODA request, consult the RAG reference above.
    If you propose Socrata discovery or SODA requests, you MUST cite the exact parameter rules and endpoint format from the RAG reference above.
    Include a field "ragEvidence" on any Socrata-related method with the chunk ids you used (e.g., ["section-purpose-1"]).
    If the RAG reference is "none", do NOT propose Socrata discovery or SODA requests.
    ${addressOrderDirective}
    Return JSON.
  `;
  try {
    return await jsonRequest(model, prompt, options);
  } catch (_) {
    return { methods: [] };
  }
};

export const proposeTaxonomyGrowth = async (input: {
  topic: string;
  agentName: string;
  agentFocus: string;
  findingsText: string;
  taxonomySummary: Array<{ id: string; label: string; subtopics: Array<{ id: string; label: string }> }>;
  hintVerticalIds?: string[];
}, modelOverrides?: ModelOverrides, options?: RequestOptions): Promise<TaxonomyProposalBundle> => {
  ensureOpenAIReady();
  const model = resolveRoleModel('overseer_planning', modelOverrides);
  const summaryLines = input.taxonomySummary.map((v) => {
    const subs = v.subtopics.map(s => `${s.id} (${s.label})`).join(", ");
    return `${v.id} (${v.label}): ${subs}`;
  }).join("\n");
  const hints = Array.isArray(input.hintVerticalIds) && input.hintVerticalIds.length > 0
    ? input.hintVerticalIds.join(", ")
    : "none";

  const prompt = `
    Topic: "${input.topic}"
    Agent: ${input.agentName}
    Focus: ${input.agentFocus}
    Vertical Hints: ${hints}

    Existing Taxonomy (verticals and subtopics):
    ${summaryLines}

    Findings Snippet:
    ${input.findingsText}

    Propose taxonomy growth for future research. Focus on NEW search query templates (tactics) that are not already in the taxonomy.
    Use placeholders like {topic}, {name}, {company}, {companyDomain}, {product}, {brandDomain}, {city}, {cityExpanded}, {cityMetro}, {county}, {countyPrimary}, {countyMetro}, {countyRegion}, {countyExpanded}, {state}, {address}, {propertyAuthorityPrimary}, {propertyAuthoritySecondary}, {year}, {event}, {concept}, {title}, {condition}, {drug}, {law}, {statuteCitation}, {billName}.
    Prefer adding tactics to existing subtopics. Only propose a new subtopic or vertical if the taxonomy clearly lacks coverage.

    Return JSON with:
    - tactics: [{ verticalId, subtopicId, template, notes? }]
    - subtopics: [{ verticalId, id?, label, description?, tactics: [{ template, notes? }] }]
    - verticals: [{ id?, label, description?, blueprintFields, subtopics: [{ id?, label, tactics: [{ template, notes? }] }] }]

    Limits: max 5 tactics, max 1 subtopic, max 1 vertical. If nothing useful, return empty arrays.
  `;

  try {
    return await jsonRequest(model, prompt, options);
  } catch (_) {
    return { tactics: [], subtopics: [], verticals: [] };
  }
};

export const validateReport = async (
  topic: string,
  report: any,
  preferredSources: string[] = [],
  validationStrictness: ValidationStrictness = "balanced",
  modelOverrides?: ModelOverrides,
  options?: RequestOptions
) => {
  ensureOpenAIReady();
  const model = resolveRoleModel('validation', modelOverrides);
  const strictnessDirective = validationStrictness === "strict"
    ? "Apply strict validation. Mark uncertain support as unsupported_claim."
    : validationStrictness === "permissive"
      ? "Apply permissive validation. Only flag clearly unsupported claims."
      : "Apply balanced validation with practical citation checks.";
  const prompt = `
    Topic: "${topic}"
    Preferred/Historical Sources:
    ${preferredSources.join('\n')}
    Validation strictness: ${validationStrictness}

    Report JSON:
    ${JSON.stringify(report)}

    You are an independent reviewer. Verify that claims include inline citations from report-backed public sources.
    ${strictnessDirective}
    Flag any unsupported claims, fabricated links, or missing citations.
    Return JSON with:
    - isValid: boolean
    - confidence: number (0-1)
    - issues: array of objects with:
      - sectionTitle: string
      - claim: string (short excerpt)
      - problem: one of "missing_citation", "unsupported_claim", "fabricated_link", "source_not_allowed", "other"
      - missingCitations?: string[] (expected sources or "none" if unknown)
      - citedSources?: string[] (sources found in the report for this claim)
      - notes?: string
      - message: string (human-readable; must mention section + missing citations if applicable)
  `;
  try {
    return await jsonRequest(model, prompt, options);
  } catch (_) {
    return { isValid: false, issues: ["Validation failed."], confidence: 0 };
  }
};

const storeRawSynthesis = (raw: string, attempt: "initial" | "retry") => {
  writeRawSynthesisDebug("openai", attempt, raw);
  console.warn(`[SYNTHESIS RAW openai ${attempt}]`, raw);
};

const jsonRequestWithRaw = async (model: string, prompt: string, options?: RequestOptions) => {
  const format = supportsJsonSchema(model)
    ? { type: "json_schema", name: "deep_dive_report", schema: REPORT_SCHEMA, strict: true }
    : { type: "json_object" };
  const resp = await requestOpenAI({
    model,
    input: prompt,
    text: { format }
  }, options);
  const raw = extractOutputText(resp);
  const parsed = tryParseJsonFromText(raw || "");
  return { raw: raw || "", parsed };
};

// --- PHASE 1: SECTOR ANALYSIS ---
export const generateSectorAnalysis = async (
  topic: string,
  skills: Skill[] = [],
  contextText?: string,
  modelOverrides?: ModelOverrides,
  options?: RequestOptions
) => {
  ensureOpenAIReady();
  const model = resolveRoleModel('sector_analysis', modelOverrides);
  const currentDate = new Date().toDateString();
  const formatRagHits = (hits: Array<{ id: string; text: string; doc_id?: string }>) => {
    if (!hits || hits.length === 0) return "none";
    return hits
      .map((hit) => `- [${hit.id}${hit.doc_id ? `|${hit.doc_id}` : ""}] ${hit.text}`)
      .join("\n");
  };
  // The Socrata API reference is only useful for address/property topics; for other topics it was
  // noise that asked the model for API calls nothing executes.
  const includeSocrata = isAddressLike(topic);
  const [discoveryRag, sodaRag] = includeSocrata
    ? await Promise.all([
      fetchSocrataDiscoveryRag().catch(() => []),
      fetchSocrataSodaRag().catch(() => [])
    ])
    : [[], []];
  const socrataBlock = includeSocrata
    ? `
    Socrata RAG Reference (use ONLY if you propose Socrata discovery or SODA requests):
    Discovery API:
    ${formatRagHits(discoveryRag)}

    SODA API:
    ${formatRagHits(sodaRag)}
`
    : "";

  const prompt = `
    Topic: "${topic}"
    Current Date: ${currentDate}
    Research Context (taxonomy + blueprint):
    ${contextText || "none"}
${socrataBlock}
    You are the Research Director. We need a 360-degree view of this topic.
    Break this topic down into the DISTINCT SECTORS or DIMENSIONS it genuinely needs, each requiring separate
    investigation: a narrow factual question usually needs 3-6, a broad topic 8-12. Do not add a sector whose
    search would repeat one of the "Direct Searches" listed in the context; cover what they miss.
    Examples: "Economic Impact", "Technical Architecture", "Competitor Landscape", "Historical Context", "Future Risks".
    If the topic is a specific question, the first sectors must answer each part of the question directly.

    Do NOT just give generic names. Make the tasks specific and include a concrete initialQuery for each sector.
    Each initialQuery is sent verbatim to a web search engine: write it as a precise search query built
    from the subject and specific terms (names, dates, places, numbers), never the user's whole question.
    Ensure sectors collectively cover blueprint fields and key taxonomy subtopics that matter for this question.
    The context lists "Search ideas" from templates and earlier runs. They are ideas only: adapt the ones
    that fit this question into precise queries, and ignore the rest (for example, book/film review sites
    do not fit a question about car repair shops). List every idea you used or adapted in "ideasUsed",
    copied exactly as written in the context.
    If the context includes open-data results, do not plan searches for facts they already answer;
    plan searches for what they do not cover.

    Return JSON with this shape:
    { "sectors": [{ "name": string, "focus": string, "initialQuery": string }], "ideasUsed": string[], "reasoning": string }
  `;

  try {
    return await jsonRequest(model, prompt, options);
  } catch (error) {
    if ((error as any)?.name === 'AbortError') throw error;
    console.error("Sector analysis failed:", error);
    return { sectors: [], reasoning: "Sector analysis failed.", error: toSafeErrorMessage(error) };
  }
};

// --- PHASE 2: RECURSIVE DEEP DRILL ---
type SearchResult = { text: string; sources: NormalizedSource[]; error?: string };

// Run-scoped: identical or near-identical searches inside one run reuse the first result.
const searchDedupe = new SearchDedupe<SearchResult>();
export const resetOpenAISearchDedupe = () => searchDedupe.reset();

const singleSearch = async (
  query: string,
  context: string,
  model: string,
  logCallback?: (msg: string) => void,
  options?: RequestOptions
): Promise<SearchResult> => {
  const earlier = searchDedupe.find(query);
  if (earlier) {
    const reused = await earlier.value;
    if (!reused.error) {
      recordDuplicateSearchReused();
      logCallback?.(
        earlier.exact
          ? `REUSED: duplicate search skipped; using results already fetched this run for "${earlier.query}".`
          : `REUSED: "${query}" repeats "${earlier.query}" (same search or same entity and facts); using its results instead of searching again.`
      );
      return reused;
    }
  }
  const promise = singleSearchUncached(query, context, model, logCallback, options);
  searchDedupe.remember(query, promise);
  const result = await promise;
  if (result.error) searchDedupe.forget(promise);
  return result;
};

const singleSearchUncached = async (
  query: string,
  context: string,
  model: string,
  logCallback?: (msg: string) => void,
  options?: RequestOptions
): Promise<SearchResult> => {
  ensureOpenAIReady();
  try {
    const input = `Context: ${context}\n\nTask: Search for "${query}".\nExtract hard data, dates, and specific names.`;
    const searchOptions: RequestOptions = { ...options, onRetry: options?.onRetry || logCallback };
    const requestSearch = (toolType: string) => {
      return requestOpenAI({
        model,
        input,
        tools: [{ type: toolType }],
        tool_choice: "auto",
      }, searchOptions);
    };

    let response: any;
    try {
      response = await requestSearch(WEB_SEARCH_TOOL_PRIMARY);
    } catch (firstError) {
      const firstMessage = toSafeErrorMessage(firstError);
      if (!shouldRetryWithLegacyWebSearch(firstMessage)) {
        throw firstError;
      }
      logCallback?.(`Web search tool "${WEB_SEARCH_TOOL_PRIMARY}" rejected. Retrying with "${WEB_SEARCH_TOOL_FALLBACK}".`);
      response = await requestSearch(WEB_SEARCH_TOOL_FALLBACK);
    }

    const text = extractOutputText(response);
    const normalization = normalizeOpenAIResponseSources(response);
    let sources = normalization.sources;
    let fallbackDiagnostics: SourceNormalizationDiagnostics | null = null;

    if (sources.length === 0) {
      const responseFallback = normalizeSourcesFromResponse(response, "openai");
      if (responseFallback.sources.length > 0) {
        sources = responseFallback.sources;
        fallbackDiagnostics = responseFallback.diagnostics;
        normalization.diagnostics.fallbackUsed = true;
      }
    }

    if (sources.length === 0 && text) {
      const fallback = normalizeSourcesFromText(text, "openai");
      if (fallback.sources.length > 0) {
        sources = fallback.sources;
        fallbackDiagnostics = fallback.diagnostics;
        normalization.diagnostics.fallbackUsed = true;
      }
    }

    logSourceDiagnostics(logCallback, {
      model,
      query,
      diagnostics: normalization.diagnostics
    });

    if (fallbackDiagnostics) {
      logSourceDiagnostics(logCallback, {
        model,
        query,
        diagnostics: fallbackDiagnostics
      });
    }

    if (sources.length === 0 && text) {
      logCallback?.(`Warning: OpenAI model "${model}" returned text without sources for "${query}".`);
      recordEmptySources({ provider: "openai", model, query });
    }

    return { text, sources };
  } catch (e) {
    if ((e as any)?.name === 'AbortError') throw e;
    const message = toSafeErrorMessage(e);
    logCallback?.(`SEARCH FAILED for "${query}": ${message}`);
    console.warn(`Search failed for ${query}`, e);
    return { text: "", sources: [], error: message };
  }
};

type DeepResearchModelOptions = {
  modelOverrides?: ModelOverrides;
  role?: ModelRole;
  l1Role?: ModelRole;
  l2Role?: ModelRole;
  signal?: AbortSignal;
  /** The user's original request, so follow-up searches stay on what was asked. */
  researchQuestion?: string;
  /** Run-wide claim ledger shared by every agent (claims, page checks, neutral searches). */
  claimLedger?: ClaimLedger;
  /** false: return the L1 search only (used when the text only feeds the classifier). */
  claimCheck?: boolean;
  /**
   * (H) true: the agent checks its claims on their cited pages and stops there. Its unconfirmed
   * facts are pooled with every other agent's and searched once per round, after the verification
   * checkpoint (Overseer judgement, then the user's approval). The agent launches no search of its own.
   */
  poolNeutralChecks?: boolean;
};

const POOLED_CHECKS_NOTE = "pooled with every other agent's unconfirmed facts and searched once for the whole round, after the verification checkpoint; see the \"Verification checks\" findings and the claim ledger";

/** An agent's findings text: its search results and each of its claims with the claim's current check result. */
export const renderResearchText = (level1Text: string, claims: Claim[], neutralBlock: string) => {
  const claimLines = claims.map((c) => `- [${c.status.toUpperCase()}${c.confirmedOn ? ` ON ${c.confirmedOn}` : ''}]${c.kind === 'view' ? ` [VIEW of ${c.speaker || 'the source'}]` : ''} ${c.entity} | ${c.attribute} | ${c.value} | ${c.sourceUrl || 'no URL'}${c.evidence ? ` | page says: "${c.evidence}"` : ''}${c.checkNote ? ` | ${c.checkNote}` : ''}${c.pageNote ? ` | ${c.pageNote}` : ''}`);
  return `
    LEVEL 1 FINDINGS (Broad):
    ${level1Text}

    CLAIM CHECK (each claim read against its cited page):
    ${claimLines.join("\n    ") || 'no claims extracted'}

    NEUTRAL CHECKS (claims the cited page did not confirm; searched by entity + attribute only):
    ${neutralBlock}
  `;
};

/** The same text for an agent whose checks were pooled (statuses as they stand now). */
export const renderPooledResearchText = (level1Text: string, claims: Claim[]) => renderResearchText(level1Text, claims, POOLED_CHECKS_NOTE);

export const performDeepResearch = async (
  agentName: string,
  focus: string,
  initialQuery: string,
  logCallback: (msg: string) => void,
  options?: DeepResearchModelOptions
) => {
  ensureOpenAIReady();
  const currentDate = new Date().toDateString();
  const overrideRole = options?.role;
  const l1Role = overrideRole ?? options?.l1Role ?? 'deep_research_l1';
  const l2Role = overrideRole ?? options?.l2Role ?? 'deep_research_l2';
  const l1Model = resolveRoleModel(l1Role, options?.modelOverrides);
  const l2Model = resolveRoleModel(l2Role, options?.modelOverrides);
  const questionLine = options?.researchQuestion ? ` Research question: ${options.researchQuestion}.` : '';

  // Step 1: Broad Search
  logCallback(`Initiating Level 1 Scan: "${initialQuery}"`);
  const level1 = await singleSearch(
    initialQuery,
    `Current Date: ${currentDate}. Agent: ${agentName}. Focus: ${focus}.${questionLine}`,
    l1Model,
    logCallback,
    { signal: options?.signal }
  );

  if (level1.error) {
    return { text: "", sources: [], errors: [level1.error], failedSearches: 1, totalSearches: 1 };
  }
  if (!level1.text) {
    logCallback("Level 1 search returned no text; no follow-up searches to plan.");
    return { text: "", sources: level1.sources, errors: [], failedSearches: 0, totalSearches: 1 };
  }

  if (options?.claimCheck === false) {
    logCallback("L1 only: this search feeds the classifier; claims are checked in the research rounds.");
    return { text: level1.text, sources: level1.sources, errors: [], failedSearches: 0, totalSearches: 1 };
  }

  // Step 2: pull the key claims out of the L1 results (each with its cited URL and sentence).
  logCallback("Extracting claims from L1 results and checking each against its cited page...");
  const claimPrompt = `
    Source Material (web search results; inline links are the citations):
    """${level1.text}"""
    ${options?.researchQuestion ? `Research question: "${options.researchQuestion}"` : ''}

    You are ${agentName}. Your focus is ${focus}.
    List EVERY factual claim in the source material that bears on the research question or the focus:
    numbers, dates, names, places, prices, statuses, outcomes, contact details.
    For each claim give:
    - entity: what the claim is about (a specific name, e.g. "James Webb Space Telescope")
    - attribute: the property stated (e.g. "launch date", "total development cost", "phone number")
    - value: the value exactly as the source states it
    - sourceUrl: the URL cited for that sentence (copy it exactly from the inline link; "" if none)
    - sentence: the sentence from the source material that states it
    - pageDate: the source's publication or update date if the material gives one, else ""
    - answersQuestion: true if the claim is part of the answer to the research question itself
      (for example the launch date asked for, a shop's phone number or hours when those were asked);
      false for background and side details
    - kind: "fact" for something that happened or is true (a number, date, name, decision adopted,
      vote, status, price, contact detail); "view" for an opinion, criticism, assessment, prediction,
      praise or position that someone holds (for example "climate groups called the deal weak",
      "Saudi Arabia opposed the fossil-fuel wording", "analysts expect delays")
    - speaker: for a view, who holds it (the person, organisation or group the source names, e.g.
      "Simon Stiell, UNFCCC", "Climate Action Network"); "" for a fact or when the source names nobody
    Return JSON only, with this shape: { "claims": [ { "entity": string, "attribute": string, "value": string, "sourceUrl": string, "sentence": string, "pageDate": string, "answersQuestion": boolean, "kind": "fact" | "view", "speaker": string } ] }
  `;

  const errors: string[] = [];
  const ledger = options?.claimLedger || new ClaimLedger();
  let claims: Claim[] = [];
  try {
    const extracted = await jsonRequest(l2Model, claimPrompt, { signal: options?.signal, onRetry: logCallback });
    const rawClaims: RawClaim[] = Array.isArray(extracted?.claims) ? extracted.claims : [];
    claims = rawClaims.map((raw) => ledger.add(raw, agentName)).filter((c): c is Claim => Boolean(c));
    rawClaims.forEach((raw: any, index) => {
      const claim = ledger.find(raw);
      if (claim && raw?.answersQuestion === true) claim.answersQuestion = true;
      void index;
    });
    if (claims.length === 0) logCallback("Claim extraction returned no claims; nothing to verify for this agent.");
  } catch (e) {
    if ((e as any)?.name === 'AbortError') throw e;
    const message = toSafeErrorMessage(e);
    errors.push(message);
    logCallback(`CLAIM EXTRACTION FAILED: ${message}. Claims from this agent are not verified.`);
  }

  // Step 3: check every claim on its cited page; one neutral search per entity+attribute (run-wide)
  // only for claims the page could not confirm.
  await Promise.all(claims.map((claim) => ledger.verify(claim)));
  const confirmedCount = claims.filter((c) => c.status === 'confirmed').length;
  if (options?.poolNeutralChecks) {
    // (H) No searches from this agent: the round pools every agent's unconfirmed facts.
    Array.from(new Set(claims.map((c) => c.pageNote).filter((n): n is string => Boolean(n)))).forEach((note) => logCallback(`CLAIM CHECK WARNING: ${note}`));
    const viewCount = claims.filter((c) => c.kind === 'view').length;
    const unconfirmedFacts = claims.filter((c) => c.kind !== 'view' && c.status !== 'confirmed');
    logCallback(`Claim check: ${confirmedCount} of ${claims.length} ${plural(claims.length, 'claim')} confirmed on their cited pages (${claims.filter((c) => ledger.settledByReference(c)).length} settled by a Google Maps listing, ${claims.filter((c) => c.confirmedFromPdf).length} from PDF text, ${claims.filter((c) => c.confirmedBy === 'sentence').length} by the quoted source sentence); ${viewCount} attributed ${plural(viewCount, 'view')} (no searches for views); ${unconfirmedFacts.length} ${plural(unconfirmedFacts.length, 'fact')} not confirmed (${unconfirmedFacts.filter((c) => /could not be read|no cited URL/.test(c.checkNote || '')).length} with an unreadable or missing page). This agent launches no verification search: unconfirmed facts are pooled for the round's verification checkpoint.`);
    const uniquePooledSources = Array.from(new Map(level1.sources.map((item: any) => [item.uri, item])).values());
    logCallback(`Research Complete. Indexed ${uniquePooledSources.length} unique ${plural(uniquePooledSources.length, 'source')}.`);
    return {
      text: renderPooledResearchText(level1.text, claims),
      level1Text: level1.text,
      sources: uniquePooledSources,
      errors,
      claims,
      failedSearches: 0,
      totalSearches: 1
    };
  }
  // Neutral searches are for facts that answer the question; side details the cited page did not
  // confirm stay in the ledger as "not confirmed" (and are reported that way), without a search.
  // Views (opinions, criticisms) are reported as attributed to whoever holds them, never searched.
  const { toSearch: planned, background: unsettledBackground, views: unsettledViews } = ledger.planNeutralChecks(claims);
  // (E) before any search: the other pages this run already fetched may state these facts (no new cost)
  const runPages = await ledger.confirmFromRunPages([...planned, ...unsettledBackground]);
  const toSearch = planned.filter((c) => c.status !== 'confirmed');
  const unreadable = claims.filter((c) => /could not be read|no cited URL/.test(c.checkNote || '')).length;
  const notStated = claims.filter((c) => /does not state/.test(c.checkNote || '')).length;
  const byListing = claims.filter((c) => ledger.settledByReference(c)).length;
  const fromPdf = claims.filter((c) => c.confirmedFromPdf).length;
  const bySentence = claims.filter((c) => c.confirmedBy === 'sentence').length;
  const viewCount = claims.filter((c) => c.kind === 'view').length;
  const onRunPages = runPages.confirmed.length;
  Array.from(new Set(claims.map((c) => c.pageNote).filter((n): n is string => Boolean(n)))).forEach((note) => logCallback(`CLAIM CHECK WARNING: ${note}`));
  logCallback(`Claim check: ${confirmedCount + onRunPages} of ${claims.length} ${plural(claims.length, 'claim')} confirmed (${onRunPages} on another page already fetched this run, ${byListing} settled by a Google Maps listing, ${fromPdf} from PDF text, ${bySentence} by the quoted source sentence); ${viewCount} attributed ${plural(viewCount, 'view')} (${unsettledViews.length} not shown on the cited page; no searches for views); ${notStated} not stated on the cited page; ${unreadable} cited page unreadable or missing; ${toSearch.length} ${plural(toSearch.length, 'fact')} answer the question and go to neutral searches grouped by subject words; ${unsettledBackground.filter((c) => c.status !== 'confirmed').length} background ${plural(unsettledBackground.filter((c) => c.status !== 'confirmed').length, 'detail')} left as not confirmed.`);
  if (onRunPages > 0) {
    logCallback(`RUN PAGES: ${onRunPages} of ${planned.length + unsettledBackground.length} unconfirmed ${plural(planned.length + unsettledBackground.length, 'fact')} confirmed on other pages already fetched this run (${runPages.pagesChecked} ${plural(runPages.pagesChecked, 'page')} checked; no new search): ${runPages.confirmed.map((c) => `${c.entity} ${c.attribute} on ${c.confirmedOn}`).join('; ')}`);
  } else {
    logCallback(`RUN PAGES: none of ${planned.length + unsettledBackground.length} unconfirmed ${plural(planned.length + unsettledBackground.length, 'fact')} found on the ${runPages.pagesChecked} other pages already fetched this run.`);
  }
  // (F) One neutral search per subject: entities that contain a shorter subject's words share its
  // search ("COP31 location" and "COP31 summit" go with "COP31"), naming every attribute still
  // unconfirmed (never the values). Attributes another agent already searched reuse that search.
  const neutral: Array<{ claim: Claim; query: string; reused: boolean; result: SearchResult }> = [];
  const groups = ledger.groupForNeutralSearch(toSearch);
  const merges = groups.filter((g) => g.entities.length > 1 || g.entities[0] !== g.subject);
  if (toSearch.length > 0) {
    logCallback(`NEUTRAL CHECK GROUPS: ${toSearch.length} ${plural(toSearch.length, 'fact')}, ${new Set(toSearch.map((c) => c.entity.toLowerCase().trim())).size} distinct ${plural(new Set(toSearch.map((c) => c.entity.toLowerCase().trim())).size, 'subject')}, grouped by subject words into ${groups.length} ${plural(groups.length, 'search')}.${merges.length ? ` Merged: ${merges.map((g) => `"${g.subject}" <- ${g.entities.filter((e) => e !== g.subject).map((e) => `"${e}"`).join(', ')}`).join('; ')}` : ''}`);
  }
  await Promise.all(groups.map(async (group) => {
    const shared = ledger.shareSubjectSearch(group, (q) => singleSearch(q, `Find these facts about ${group.subject}, each with its source and date.${questionLine}`, l2Model, logCallback, { signal: options?.signal }));
    for (const entry of shared) {
      if (entry.reused) logCallback(`REUSED: neutral check "${entry.query}" already run by another agent this run.`);
      const result = await entry.promise as SearchResult;
      neutral.push({ claim: group.claims[0], query: entry.query, reused: entry.reused, result });
    }
  }));
  neutral.forEach((n) => { if (n.result.error && !n.reused) errors.push(n.result.error); });
  const ran = neutral.filter((n) => !n.reused);

  // Step 4: combine
  const allSources = [...level1.sources, ...neutral.flatMap(n => n.result.sources)];
  const uniqueSources = Array.from(new Map(allSources.map((item: any) => [item.uri, item])).values());

  const combinedText = renderResearchText(
    level1.text,
    claims,
    neutral.map((n) => `Query: ${n.query}${n.reused ? ' (shared with another agent)' : ''}\nResult: ${n.result.error ? `[search failed: ${n.result.error}]` : n.result.text}`).join("\n---\n") || 'none needed'
  );

  logCallback(`Research Complete. Indexed ${uniqueSources.length} unique ${plural(uniqueSources.length, 'source')}.`);

  return {
    text: combinedText,
    sources: uniqueSources,
    errors,
    claims,
    failedSearches: ran.filter(n => n.result.error).length,
    totalSearches: 1 + ran.length
  };
};

// --- VERIFICATION CHECKPOINT (H + gates) ---

/** Gate 1: the Overseer model judges the round's pooled check requests (prompt built in verificationCheckpoint.ts). */
export const judgeVerificationRound = async (
  prompt: string,
  modelOverrides?: ModelOverrides,
  options?: RequestOptions
) => {
  ensureOpenAIReady();
  const model = resolveRoleModel('overseer_planning', modelOverrides);
  return jsonRequest(model, prompt, options);
};

/** One approved verification search (neutral: the query names the subject and the facts wanted, never a value). */
export const runVerificationSearch = async (
  query: string,
  subject: string,
  logCallback: (msg: string) => void,
  options?: { modelOverrides?: ModelOverrides; signal?: AbortSignal; researchQuestion?: string }
): Promise<SearchResult> => {
  ensureOpenAIReady();
  const model = resolveRoleModel('deep_research_l2', options?.modelOverrides);
  const questionLine = options?.researchQuestion ? ` Research question: ${options.researchQuestion}.` : '';
  return singleSearch(query, `Find these facts about ${subject}, each with its source and date.${questionLine}`, model, logCallback, { signal: options?.signal, usageKind: 'check' });
};

// --- PHASE 3: CRITIQUE ---
export type CritiqueHooks = {
  /** progress and warnings for the run log (input size, parts, provider refusals, parts not read) */
  log?: (message: string, level?: "info" | "warning" | "error") => void;
  /** tests: the model's maximum input tokens */
  maxInputTokens?: number;
};

/**
 * The red team reads EVERY finding of the run. One request when they fit; when they are longer
 * than the model accepts, they are split at finding and paragraph boundaries, each part is
 * critiqued, and the part critiques are combined in one more request (see synthesisChunks.ts).
 * Nothing is truncated. `partsInfo` on the result says how the findings were read.
 */
export const critiqueAndFindGaps = async (
  topic: string,
  currentFindings: string | EvidenceBlock[],
  contextText?: string,
  modelOverrides?: ModelOverrides,
  options?: RequestOptions,
  hooks?: CritiqueHooks
) => {
  ensureOpenAIReady();
  const model = resolveRoleModel('critique', modelOverrides);
  const log = hooks?.log || (() => {});
  const blocks: EvidenceBlock[] = typeof currentFindings === "string" ? [{ label: "findings", text: currentFindings }] : currentFindings;

  const currentDate = new Date().toDateString();
  const head = `
    Topic: ${topic}
    Current Date: ${currentDate}
    Research Context (taxonomy + blueprint):
    ${contextText || "none"}`;
  const role = `
    You are the "Red Team" Critic.

    CRITICAL RULE: Trust external data (search results) over your internal training data for dates/events after 2023.
`;
  const queryRules = `Write queries neutrally: name the entity and the attribute, never the
    value being checked. Do not repeat a search listed under "Searches already run".`;
  const buildPrompt = (findings: string, part?: { index: number; total: number }) => `${head}
    ${part ? `The findings of this run are too long for one request, so they are read in ${part.total} parts. This is PART ${part.index + 1} OF ${part.total}.
    You see ONLY this part; the other parts are critiqued separately and all critiques are combined afterwards.
    ` : ""}Current Findings Summary: ${findings}...
${role}
    CHECKLIST:
    1. Are there conflicting numbers or claims? (A conflict needs a search that settles it.)
    2. Did we only find positive news? (We need the negatives).
    3. Is there a "Competitor" or "Alternative" we completely missed?
    4. Is any part of the user's question still unanswered, or any blueprint field that matters for it missing?

    List EVERY gap that matters for answering the user's request, each with one precise web search
    query that would fill it. ${queryRules} If nothing
    important is missing, return an empty list.
    ${part ? `
    Because another part may hold what this part lacks, also fill "established": the facts THIS part
    settles for the user's question (exact values, dates, names, each with its source URL), the
    negatives and alternatives it covers, and every figure or claim that conflicts inside this part.
    The combining step uses it to drop gaps another part already fills and to spot conflicts between parts.
    ` : ""}
    Return JSON only, with this shape:
    { "isExhaustive": boolean, "gapAnalysis": string, ${part ? `"established": string, ` : ""}"gaps": [{ "name": string, "task": string, "query": string }] }
  `;

  // A request refused as too long is split and sent again; it is not a failed call.
  const critiqueOptions: RequestOptions = { ...options, contextRefusalHandled: true };
  let info: PartsReadInfo | undefined;
  try {
    const read = await readAllEvidenceInParts<any>({
      tag: "RED TEAM",
      what: "red-team critique",
      model,
      blocks,
      budgetChars: plannedInputChars(model, hooks?.maxInputTokens),
      overheadChars: buildPrompt("", { index: 0, total: 1 }).length + 400,
      maxInputTokens: hooks?.maxInputTokens ?? maxInputTokensFor(model),
      whole: (input) => jsonRequest(model, buildPrompt(input), critiqueOptions),
      part: (part, index, total) => jsonRequest(model, buildPrompt(part.text, { index, total }), critiqueOptions),
      log
    });
    info = read.info;
    if (read.whole !== null) return { ...read.whole, partsInfo: info };

    // Combine the part critiques. Every part's gaps go in; only the combining model's stated
    // removals (a gap another part fills, or a duplicate) come out, and the log names them.
    const partGaps = read.parts.map((p) => normalizeCritiqueGaps(p.result));
    const allGaps = partGaps.flat();
    const union = normalizeCritiqueGaps({ gaps: allGaps });
    const unionCritique = () => ({
      isExhaustive: read.parts.every((p) => p.result?.isExhaustive === true) && union.length === 0 && info!.lostParts.length === 0,
      gapAnalysis: read.parts.map((p, i) => `Part ${i + 1} of ${read.parts.length}: ${String(p.result?.gapAnalysis || "").trim() || "(no analysis)"}`).join(" | "),
      gaps: union,
      partsInfo: info
    });
    const combinePrompt = `${head}
${role}
    The findings of this run were too long for one request, so they were read in ${read.parts.length} parts and each
    part was critiqued on its own. Below, for every part: the facts it established, its gap analysis
    and the gaps it listed. A part's critic saw only that part.

    Combine them into ONE critique of the whole run:
    - Keep every gap that no part's established facts fill.
    - Merge gaps that ask for the same thing into one gap with one query.
    - Remove a gap ONLY when another part's established facts state exactly what it asks for; list each
      removed gap in "removed" with its query and which part fills it.
    - Add a gap, with a search that settles it, wherever the established facts of different parts conflict.
    - A part marked PART NOT READ could not be read at all: say so in gapAnalysis.
    ${queryRules}

    Return JSON only, with this shape:
    { "isExhaustive": boolean, "gapAnalysis": string, "gaps": [{ "name": string, "task": string, "query": string }], "removed": [{ "query": string, "reason": string }] }

    CRITIQUES OF THE PARTS:
    ${read.parts.map((p, i) => `
    --- PART ${i + 1} OF ${read.parts.length} (findings from: ${p.labels.join("; ")}) ---
    ESTABLISHED: ${String(p.result?.established || "").trim() || "(nothing stated)"}
    GAP ANALYSIS: ${String(p.result?.gapAnalysis || "").trim() || "(none)"}
    GAPS: ${partGaps[i].length ? partGaps[i].map((g) => `\n    - ${g.name} | ${g.task} | query: ${g.query}`).join("") : "none"}`).join("\n")}
    ${info.lostParts.map((p) => `
    --- PART NOT READ: ${p.chars.toLocaleString()} characters from ${p.labels.join(", ")} could not be read (${p.reason}) ---`).join("\n")}
  `;
    const partWord = `${read.parts.length} part critique${read.parts.length === 1 ? "" : "s"}`;
    const gapWord = (n: number) => `${n} gap${n === 1 ? "" : "s"}`;
    try {
      const combined = await jsonRequest(model, combinePrompt, options);
      const gaps = normalizeCritiqueGaps(combined);
      const removed: Array<{ query: string; reason: string }> = (Array.isArray(combined?.removed) ? combined.removed : [])
        .map((r: any) => ({ query: String(r?.query || "").trim(), reason: String(r?.reason || "").trim() }))
        .filter((r: { query: string }) => r.query);
      log(`RED TEAM IN PARTS: ${partWord} listed ${gapWord(allGaps.length)} in all; combined into ${gaps.length}.${removed.length ? ` ${gapWord(removed.length)} removed because another part fills ${removed.length === 1 ? "it" : "them"}: ${removed.map((r) => `"${r.query}" (${r.reason || "no reason given"})`).join("; ")}.` : ""}`, "info");
      return { ...combined, gaps, partsInfo: info };
    } catch (error) {
      if ((error as any)?.name === 'AbortError') throw error;
      log(`RED TEAM IN PARTS: combining the ${partWord} failed (${toSafeErrorMessage(error)}). All ${gapWord(union.length)} the parts listed are kept as they are (duplicates and gaps another part fills were not removed).`, "warning");
      return unionCritique();
    }
  } catch (error) {
    if ((error as any)?.name === 'AbortError') throw error;
    return { isExhaustive: true, gapAnalysis: "Critique failed (AI call error); gap fill not run.", gaps: [], error: toSafeErrorMessage(error), partsInfo: info };
  }
};

// --- PHASE 4: GRAND SYNTHESIS ---
export type SynthesisHooks = {
  /** progress and warnings for the run log (parts, provider refusals, evidence that could not be read) */
  log?: (message: string, level?: "info" | "warning" | "error") => void;
  /** how the evidence reached the writer (one request, or condensed in parts) */
  onInfo?: (info: SynthesisInfo) => void;
  /** tests: the model's maximum input tokens */
  maxInputTokens?: number;
};

export const synthesizeGrandReport = async (
  topic: string,
  allFindings: any[],
  preferredSources: string[] = [],
  authorityFloor: number = 70,
  modelOverrides?: ModelOverrides,
  options?: RequestOptions,
  answerContext?: AnswerContext,
  hooks?: SynthesisHooks
) => {
  ensureOpenAIReady();
  const model = resolveRoleModel('synthesis', modelOverrides);
  const currentDate = new Date().toDateString();
  const allowRawStorage = !isAddressLike(topic);

  // Every finding in full, one block each. If all of it is more than the model accepts in one
  // request, it is condensed part by part (never truncated): see synthesisChunks.ts.
  const evidenceBlocks: EvidenceBlock[] = allFindings.map(f => ({
    label: String(f.source || 'finding'),
    text: `
    AGENT: ${f.source}
    ${f.focus ? `FOCUS: ${f.focus}\n    ` : ""}${f.query ? `SEARCH: ${f.query}\n    ` : ""}RAW DATA: ${f.content}
  `
  }));

  const preferredSourcesText = preferredSources.length > 0
    ? `PREFERRED / HISTORICALLY SUCCESSFUL SOURCES (ordered by authority + recency; use as guidance, not an exclusive allowlist):\n${preferredSources.join('\n')}\n`
    : `PREFERRED SOURCES: none provided\n`;

  const addressDirective = isAddressLike(topic)
    ? `
    ADDRESS DOSSIER REQUIREMENTS (address-like topic detected):
    - Resolve parcel/address identifiers first (parcel/account, legal description if present).
    - Include official records: appraisal district / assessor, tax collector, county clerk deed chain, zoning, permits/inspections, code violations, GIS parcel map, flood/insurance risk.
    - Address-first order: parcel/address datasets → jurisdictional records → neighborhood/tract context → city/metro context (label city/metro as non-local).
    - Governance/Economy sections must be Data Gaps if parcel/address evidence is missing; do not use macro-only claims.
    - Add a "Property Dossier" section with subsections: Parcel & Legal, Ownership/Transfers, Tax & Appraisal, Zoning/Land Use, Permits & Code, Hazards/Environmental, Neighborhood Context, Data Gaps & Next Steps.
    - If a data item is not found, write the exact label "Source not found" (no synonyms) and list the exact portal/record system or endpoint that should contain it.
    - The "Data Gaps & Next Steps" subsection is REQUIRED and must enumerate every missing record/field with an exact portal/endpoint pointer (URL if known, otherwise portal name + endpoint path + query entry point).
    - Evidence thresholds: minimum total sources ${MIN_EVIDENCE_TOTAL_SOURCES}, minimum authoritative sources ${MIN_EVIDENCE_AUTHORITATIVE_SOURCES}, and at least one source with authorityScore >= ${MIN_EVIDENCE_AUTHORITY_SCORE}. If unmet, explicitly note the shortfall in "Data Gaps & Next Steps".
    `
    : '';

  const buildPrompt = (input: string, strict: boolean, condensedNote = "") => `
    Topic: ${topic}
    Current Date: ${currentDate}
    ${condensedNote}INPUT DATA:
    ${input}

    ${preferredSourcesText}

    You are the Chief Intelligence Officer. Write a "DEEP DIVE" RESEARCH REPORT.
    ${addressDirective}

    RULES:
    1. **NO FLUFF**. Every sentence must convey a fact or analysis.
    2. **CLAIM-LEVEL CITATIONS REQUIRED**. Every sentence with a factual claim must end with one or more inline URL citations from public, report-backed sources. Do not rely on section-level citations or the bibliography alone.
    3. **BIBLIOGRAPHY IS MANDATORY**. Prefer preferred/historical sources when available, but include other public sources if necessary and explicitly identify them as emerging/non-preferred in narrative language.
    4. **ANSWER THE QUESTION ASKED**, in the layout below for its question type. Compare options only when the question compares options.
    5. **SOURCE PRIORITY**: Prefer higher-authority sources (government/official > quasi-official > aggregator > social) and the most recent evidence. When sources conflict, prioritize authority first, then recency, and SHOW the conflict (both sources) instead of hiding it. Favor sources with authority score >= ${Math.max(0, Math.min(100, authorityFloor))}.
    6. **OPEN DATA**: records from official open-data APIs are primary sources; cite their dataset URL and give record counts exactly as stated ("N of N records").
    7. **CLAIM LEDGER**: the input starts with a claim ledger. A claim marked CONFIRMED was found on its cited page; state it with that citation. Claims under DISPUTED or NOT CONFIRMED go in the "Disputed or Not Confirmed" section with every source named, unless a confirmed claim settles them. Never present an unconfirmed value as settled fact.

    ${buildAnswerLayout({ ...(answerContext || {}), addressLike: isAddressLike(topic) })}
    - **Visualizations (optional)**: If a chart or image would clarify the data, include a \`visualizations\` array.
      Chart schema: { type: "bar"|"line"|"area", title, caption?, sources: [urls], data: { labels: string[], series: [{ name, data: number[] }], unit? } }.
      Image schema: { type: "image", title, caption?, sources: [urls], data: { url, alt?, width?, height? } }.
      Keep charts to max 4 series and max 24 points. If no visualization is needed, return \`visualizations: []\`.

    OUTPUT JSON FIELDS:
    { schemaVersion: 1, title, summary, sections, visualizations, provenance }

    Tone: plain, precise, rigorous.

    ${strict ? "Return ONLY a valid JSON object. Do not include markdown, code fences, or extra text." : "Return JSON."}
  `;

  // A request refused as too long is split and sent again below; it is not a failed call.
  const synthesisOptions: RequestOptions = { ...options, contextRefusalHandled: true };
  const writeFinal = async (input: string, condensed: { parts: number; passes: number } | null) => {
    const note = condensed
      ? `NOTE: the evidence gathered was too long for one request, so the INPUT DATA below is evidence notes condensed from ALL of it (${condensed.parts} parts). Treat the notes as the evidence; keep every claim-ledger marking they carry.\n    `
      : "";
    const initialPrompt = buildPrompt(input, false, note);
    const initial = await jsonRequestWithRaw(model, initialPrompt, synthesisOptions);
    const initialParsed = initial.parsed.data;
    if (initialParsed && isValidReportData(initialParsed) && initialParsed.sections.length > 0) {
      return coerceReportData(initialParsed, topic);
    }
    if (initial.raw && allowRawStorage) storeRawSynthesis(initial.raw, "initial");
    const initialFallback = initialParsed ? coerceReportData(initialParsed, topic) : null;

    const retryPrompt = buildPrompt(input, true, note);
    const retry = await jsonRequestWithRaw(model, retryPrompt, synthesisOptions);
    const retryParsed = retry.parsed.data;
    if (retryParsed && isValidReportData(retryParsed) && retryParsed.sections.length > 0) {
      return coerceReportData(retryParsed, topic);
    }
    if (retry.raw && allowRawStorage) storeRawSynthesis(retry.raw, "retry");
    if (retryParsed) {
      return coerceReportData(retryParsed, topic);
    }
    if (initialFallback) {
      return initialFallback;
    }

    return {
      __rawText: retry.raw || initial.raw,
      __parseError: retry.parsed.error?.message || initial.parsed.error?.message || "JSON parse failed"
    };
  };

  // One part of the evidence -> notes that keep every fact, figure, source URL and ledger marking.
  const digest = async (part: { labels: string[]; text: string }, index: number, total: number, pass: number) => {
    const resp = await requestOpenAI({
      model,
      input: `
    Topic: ${topic}
    Current Date: ${currentDate}

    You are preparing evidence notes for the writer of a research report. The evidence gathered is too
    long for one request, so it is read in ${total} parts${pass > 1 ? ` (this is condensing pass ${pass}: the part below is already notes)` : ""}. The writer will see ONLY your notes for this
    part, so the notes must carry everything the report could need from it.

    Write down EVERY fact, figure, date, name, place, decision, status, contact detail, record count,
    quote, attributed opinion (with who holds it) and disagreement between sources in this part that
    bears on the topic, each with the URL of its source exactly as written. Keep exact values: do not
    round, do not merge different values, do not resolve conflicts. Keep every claim-ledger marking on
    the fact it belongs to (CONFIRMED, CONFIRMED ON ANOTHER PAGE, DISPUTED, NOT CONFIRMED, attributed
    view, and notes such as "verification search not run"). Keep open gaps, failed searches and
    "not available" notices. Leave out only navigation text, repetition and wording that carries no
    information. Add nothing that is not in the part.

    Return plain text notes under the same headings as the part (AGENT: ..., claim ledger sections).

    PART ${index + 1} OF ${total}:
    ${part.text}
  `
    }, synthesisOptions);
    return extractOutputText(resp);
  };

  const maxInputTokens = hooks?.maxInputTokens ?? maxInputTokensFor(model);
  const { result, info } = await writeFromAllEvidence({
    model,
    blocks: evidenceBlocks,
    budgetChars: plannedInputChars(model, hooks?.maxInputTokens),
    finalOverheadChars: buildPrompt("", true, "").length + 400,
    maxInputTokens,
    writeFinal,
    digest,
    log: hooks?.log
  });
  hooks?.onInfo?.(info);
  return result;
};

// --- OPEN DATA FIRST: choose free official sources before any web search ---
export const planOpenDataSources = async (
  prompt: string,
  modelOverrides?: ModelOverrides,
  options?: RequestOptions
) => {
  ensureOpenAIReady();
  const model = resolveRoleModel('overseer_planning', modelOverrides);
  return jsonRequest(model, prompt, options);
};
