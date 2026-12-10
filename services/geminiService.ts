import { GoogleGenAI, Type } from "@google/genai";
import { buildAnswerLayout, type AnswerContext } from "./answerLayout";
import { resolveProxyBaseUrl } from "./proxyBaseUrl";
import { apiFetch } from "./apiClient";
import { GEMINI_MODEL_FAST, GEMINI_MODEL_REASONING } from "../constants";
import { isAddressLike } from "../data/verticalLogic";
import {
  MIN_EVIDENCE_AUTHORITATIVE_SOURCES,
  MIN_EVIDENCE_AUTHORITY_SCORE,
  MIN_EVIDENCE_TOTAL_SOURCES
} from "../constants";
import type { ModelOverrides, ModelRole, NormalizedSource, Skill, SourceNormalizationDiagnostics, ValidationStrictness } from "../types";
import type { TaxonomyProposalBundle } from "../data/researchTaxonomy";
import { parseJsonFromText, tryParseJsonFromText } from "./jsonUtils";
import { coerceReportData } from "./reportFormatter";
import {
  formatSourceDiagnosticsMessage,
  normalizeGeminiResponseSources,
  normalizeSourcesFromResponse,
  normalizeSourcesFromText,
  recordEmptySources
} from "./sourceNormalization";
import { writeRawSynthesisDebug } from "./storagePolicy";
import { fetchSocrataDiscoveryRag, fetchSocrataSodaRag } from "./socrataRagClient";
import { recordAiFailure, recordDuplicateSearchReused, recordGeminiResponse } from "./usageLedger";
import { SearchDedupe } from "./searchDedupe";
import { buildClassifierPrompt, extractQueryList, type ClassifierTaxonomyEntry } from "./queryUnderstanding";

const PROXY_BASE_URL = resolveProxyBaseUrl();
const USE_PROXY = PROXY_BASE_URL.length > 0;
let genAI: GoogleGenAI | null = null;

type RequestOptions = {
  signal?: AbortSignal;
};

export const initializeGemini = (apiKey?: string) => {
  if (USE_PROXY) return;
  if (!apiKey) throw new Error("Gemini API key required");
  genAI = new GoogleGenAI({ apiKey });
};

// Every Gemini call goes through here so the run's usage ledger sees it (record only, never blocks).
const callGemini = async (payload: { model: string; contents: any; config?: any }, options?: RequestOptions) => {
  try {
    const response: any = await callGeminiRaw(payload, options);
    recordGeminiResponse(payload.model, response);
    return response;
  } catch (error) {
    if ((error as any)?.name !== 'AbortError') recordAiFailure('google', error);
    throw error;
  }
};

const toSafeErrorMessage = (error: unknown) => {
  const raw = error instanceof Error ? error.message : String(error ?? "Unknown error");
  return raw.replace(/key=[A-Za-z0-9_-]+/gi, "key=[redacted]").replace(/AIza[0-9A-Za-z_-]+/g, "[redacted]");
};

const callGeminiRaw = async (payload: { model: string; contents: any; config?: any }, options?: RequestOptions) => {
  if (USE_PROXY) {
    const res = await apiFetch("/api/gemini/generateContent", {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: "include",
      body: JSON.stringify(payload),
      signal: options?.signal
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Gemini proxy error ${res.status}: ${text}`);
    }
    return res.json();
  }
  if (!genAI) throw new Error("Gemini not initialized");
  return genAI.models.generateContent({ ...(payload as any), signal: options?.signal } as any);
};

const storeRawSynthesis = (raw: string, attempt: "initial" | "retry") => {
  writeRawSynthesisDebug("gemini", attempt, raw);
  console.warn(`[SYNTHESIS RAW gemini ${attempt}]`, raw);
};

export const classifyResearchVertical = async (input: {
  topic: string;
  taxonomySummary: ClassifierTaxonomyEntry[];
  hintVerticalIds?: string[];
  contextText?: string;
}, _modelOverrides?: ModelOverrides, options?: RequestOptions) => {
  const prompt = buildClassifierPrompt({ ...input, currentDate: new Date().toDateString() });
  try {
    const response = await callGemini({
      model: GEMINI_MODEL_FAST,
      contents: prompt,
      config: { responseMimeType: "application/json" }
    }, options);
    return parseJsonFromText(response.text || "{}");
  } catch (error) {
    if ((error as any)?.name === 'AbortError') throw error;
    return { verticals: [], isUncertain: true, confidence: 0, error: toSafeErrorMessage(error) };
  }
};

export const extractResearchMethods = async (
  topic: string,
  sourceText: string,
  contextText?: string,
  _modelOverrides?: ModelOverrides,
  options?: RequestOptions
) => {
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
    Include a field \`ragEvidence\` on any Socrata-related method with the chunk ids you used (e.g., [\"section-purpose-1\"]). 
    If the RAG reference is "none", do NOT propose Socrata discovery or SODA requests.
    ${addressOrderDirective}
    Return JSON.
  `;

  try {
    const response = await callGemini({
      model: GEMINI_MODEL_FAST,
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            methods: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  query: { type: Type.STRING },
                  description: { type: Type.STRING },
                  ragEvidence: {
                    type: Type.ARRAY,
                    items: { type: Type.STRING }
                  }
                }
              }
            }
          }
        }
      }
    }, options);
    return parseJsonFromText(response.text || "{}");
  } catch (error) {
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
}, _modelOverrides?: ModelOverrides, options?: RequestOptions): Promise<TaxonomyProposalBundle> => {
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
    const response = await callGemini({
      model: GEMINI_MODEL_FAST,
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            tactics: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  verticalId: { type: Type.STRING },
                  subtopicId: { type: Type.STRING },
                  methodId: { type: Type.STRING },
                  template: { type: Type.STRING },
                  notes: { type: Type.STRING }
                }
              }
            },
            subtopics: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  verticalId: { type: Type.STRING },
                  id: { type: Type.STRING },
                  label: { type: Type.STRING },
                  description: { type: Type.STRING },
                  tactics: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        template: { type: Type.STRING },
                        notes: { type: Type.STRING }
                      }
                    }
                  }
                }
              }
            },
            verticals: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  id: { type: Type.STRING },
                  label: { type: Type.STRING },
                  description: { type: Type.STRING },
                  blueprintFields: { type: Type.ARRAY, items: { type: Type.STRING } },
                  subtopics: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        id: { type: Type.STRING },
                        label: { type: Type.STRING },
                        description: { type: Type.STRING },
                        tactics: {
                          type: Type.ARRAY,
                          items: {
                            type: Type.OBJECT,
                            properties: {
                              template: { type: Type.STRING },
                              notes: { type: Type.STRING }
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }, options);
    return parseJsonFromText(response.text || "{}");
  } catch (error) {
    return { tactics: [], subtopics: [], verticals: [] };
  }
};

export const validateReport = async (
  topic: string,
  report: any,
  preferredSources: string[] = [],
  validationStrictness: ValidationStrictness = "balanced",
  _modelOverrides?: ModelOverrides,
  options?: RequestOptions
) => {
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
    const response = await callGemini({
      model: GEMINI_MODEL_REASONING,
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            isValid: { type: Type.BOOLEAN },
            issues: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  sectionTitle: { type: Type.STRING },
                  claim: { type: Type.STRING },
                  problem: { type: Type.STRING },
                  missingCitations: { type: Type.ARRAY, items: { type: Type.STRING } },
                  citedSources: { type: Type.ARRAY, items: { type: Type.STRING } },
                  notes: { type: Type.STRING },
                  message: { type: Type.STRING }
                }
              }
            },
            confidence: { type: Type.NUMBER }
          }
        }
      }
    }, options);
    return parseJsonFromText(response.text || "{}");
  } catch (error) {
    return { isValid: false, issues: ["Validation failed."], confidence: 0 };
  }
};

// --- PHASE 1: SECTOR ANALYSIS ---
export const generateSectorAnalysis = async (
  topic: string,
  skills: Skill[] = [],
  contextText?: string,
  _modelOverrides?: ModelOverrides,
  options?: RequestOptions
) => {
  const currentDate = new Date().toDateString();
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

  const prompt = `
    Topic: "${topic}"
    Current Date: ${currentDate}
    Research Context (taxonomy + blueprint):
    ${contextText || "none"}

    Socrata RAG Reference (use ONLY if you propose Socrata discovery or SODA requests):
    Discovery API:
    ${formatRagHits(discoveryRag)}

    SODA API:
    ${formatRagHits(sodaRag)}
    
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
    The context lists "Search ideas" from templates and earlier runs: adapt the ones that fit into precise
    queries and ignore the rest; list every idea you used in "ideasUsed", copied exactly.
    If you include any Socrata discovery or SODA requests in an initialQuery, you MUST first consult the RAG reference above.
    Cite the exact parameter rules and endpoint format from the RAG in the sector output and include \`ragEvidence\` with the chunk ids you used (e.g., ["section-purpose-1"]).
    If the RAG reference is "none", do NOT propose Socrata discovery or SODA requests.
    
    Return JSON.
  `;

  try {
    const response = await callGemini({
      model: GEMINI_MODEL_REASONING,
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            sectors: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  name: { type: Type.STRING, description: "Name of the specialist agent (e.g. 'EconAnalyst')" },
                  focus: { type: Type.STRING, description: "The specific dimension to research" },
                  initialQuery: { type: Type.STRING, description: "The starting search query for this sector" },
                  ragEvidence: {
                    type: Type.ARRAY,
                    description: "RAG chunk ids used when proposing Socrata discovery or SODA requests",
                    items: { type: Type.STRING }
                  }
                }
              }
            },
            reasoning: { type: Type.STRING }
          }
        }
      }
    }, options);

    return parseJsonFromText(response.text || "{}");
  } catch (error) {
    if ((error as any)?.name === 'AbortError') throw error;
    console.error("Sector analysis failed:", error);
    return { sectors: [], reasoning: "Sector analysis failed.", error: toSafeErrorMessage(error) };
  }
};

// --- PHASE 2: RECURSIVE DEEP DRILL ---
const searchToolConfig = { tools: [{ googleSearch: {} }] };

const logSourceDiagnostics = (
  logCallback: ((msg: string) => void) | undefined,
  input: { model: string; query: string; diagnostics: SourceNormalizationDiagnostics }
) => {
  if (!logCallback) return;
  logCallback(formatSourceDiagnosticsMessage({ ...input, provider: "google" }));
};

type SearchResult = { text: string; sources: NormalizedSource[]; error?: string };

// Run-scoped: identical or near-identical searches inside one run reuse the first result.
const searchDedupe = new SearchDedupe<SearchResult>();
export const resetGeminiSearchDedupe = () => searchDedupe.reset();

const singleSearch = async (
  query: string,
  context: string = "",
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
  const promise = singleSearchUncached(query, context, logCallback, options);
  searchDedupe.remember(query, promise);
  const result = await promise;
  if (result.error) searchDedupe.forget(promise);
  return result;
};

const singleSearchUncached = async (
  query: string,
  context: string = "",
  logCallback?: (msg: string) => void,
  options?: RequestOptions
): Promise<SearchResult> => {
    try {
        const response = await callGemini({
            model: GEMINI_MODEL_FAST,
            contents: `Context: ${context}\n\nTask: Search for "${query}".\nExtract hard data, dates, and specific names.`,
            config: searchToolConfig
        }, options);

        const text = response.text || "";
        const normalization = normalizeGeminiResponseSources(response);
        let sources = normalization.sources;
        let fallbackDiagnostics: SourceNormalizationDiagnostics | null = null;

        if (sources.length === 0) {
          const responseFallback = normalizeSourcesFromResponse(response, "google");
          if (responseFallback.sources.length > 0) {
            sources = responseFallback.sources;
            fallbackDiagnostics = responseFallback.diagnostics;
            normalization.diagnostics.fallbackUsed = true;
          }
        }

        if (sources.length === 0 && text) {
          const fallback = normalizeSourcesFromText(text, "google");
          if (fallback.sources.length > 0) {
            sources = fallback.sources;
            fallbackDiagnostics = fallback.diagnostics;
            normalization.diagnostics.fallbackUsed = true;
          }
        }

        logSourceDiagnostics(logCallback, {
          model: GEMINI_MODEL_FAST,
          query,
          diagnostics: normalization.diagnostics
        });

        if (fallbackDiagnostics) {
          logSourceDiagnostics(logCallback, {
            model: GEMINI_MODEL_FAST,
            query,
            diagnostics: fallbackDiagnostics
          });
        }

        if (sources.length === 0 && text) {
          logCallback?.(`Warning: Gemini model \"${GEMINI_MODEL_FAST}\" returned text without sources for \"${query}\".`);
          recordEmptySources({ provider: "google", model: GEMINI_MODEL_FAST, query });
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
};

export const performDeepResearch = async (
  agentName: string,
  focus: string,
  initialQuery: string,
  logCallback: (msg: string) => void,
  options?: DeepResearchModelOptions
) => {
    const currentDate = new Date().toDateString();
    const questionLine = options?.researchQuestion ? ` Research question: ${options.researchQuestion}.` : '';
    
    // Step 1: Broad Search
    logCallback(`Initiating Level 1 Scan: "${initialQuery}"`);
    const level1 = await singleSearch(
      initialQuery,
      `Current Date: ${currentDate}. Agent: ${agentName}. Focus: ${focus}.${questionLine}`,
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

    // Step 2: Analyze & Generate Drill-Down Queries
    logCallback("Analyzing L1 data for gaps. Generating verification queries...");
    const drillDownPrompt = `
        Source Material: "${level1.text}"
        ${options?.researchQuestion ? `Research question: "${options.researchQuestion}"` : ''}
        
        You are ${agentName}. Your focus is ${focus}.
        Analyze the search results above.
        Identify 3 specific claims, numbers, or sub-topics that are VAGUE, SUSPICIOUS, or KEY to the topic but lack detail.
        
        Generate 3 specific follow-up Google Search queries to drill deeper into these specific points.
        Each query is sent verbatim to a search engine: use specific names, dates and numbers.
        Return JSON only, with this shape: { "queries": ["query 1", "query 2", "query 3"] }
    `;

    let drillQueries: string[] = [];
    const errors: string[] = [];
    try {
        const planResp = await callGemini({
            model: GEMINI_MODEL_FAST,
            contents: drillDownPrompt,
            config: {
                responseMimeType: "application/json",
                responseSchema: {
                    type: Type.OBJECT,
                    properties: {
                        queries: { type: Type.ARRAY, items: { type: Type.STRING } }
                    }
                }
            }
        }, { signal: options?.signal });
        const plan = parseJsonFromText(planResp.text || "{}");
        drillQueries = extractQueryList(plan);
        if (drillQueries.length === 0) {
          logCallback("Follow-up planner returned no queries; Level 2 drill-down not run for this agent.");
        }
    } catch (e) {
        if ((e as any)?.name === 'AbortError') throw e;
        const message = toSafeErrorMessage(e);
        errors.push(message);
        logCallback(`FOLLOW-UP PLANNING FAILED: ${message}. Level 2 drill-down not run for this agent.`);
    }

    // Step 3: Execute Parallel Drill-Downs
    let level2Results: SearchResult[] = [];
    if (drillQueries.length > 0) {
      logCallback(`Level 2 Drill-Down: Executing ${drillQueries.length} verification searches...`);
      level2Results = await Promise.all(
          drillQueries.map(q => singleSearch(q, `Verifying claims for ${focus}.${questionLine}`, logCallback, { signal: options?.signal }))
      );
    }
    level2Results.forEach((r) => { if (r.error) errors.push(r.error); });

    // Step 4: Synthesize Findings
    const allSources = [...level1.sources, ...level2Results.flatMap(r => r.sources)];
    // Remove duplicate URLs
    const uniqueSources = Array.from(new Map(allSources.map(item => [item.uri, item])).values());
    
    const combinedText = `
        LEVEL 1 FINDINGS (Broad):
        ${level1.text}
        
        LEVEL 2 FINDINGS (Deep Dive / Verification):
        ${level2Results.map((r, i) => `Query: ${drillQueries[i]}\nResult: ${r.error ? `[search failed: ${r.error}]` : r.text}`).join("\n---\n")}
    `;
    
    logCallback(`Research Complete. Indexed ${uniqueSources.length} unique sources.`);

    return {
        text: combinedText,
        sources: uniqueSources,
        errors,
        failedSearches: level2Results.filter(r => r.error).length,
        totalSearches: 1 + level2Results.length
    };
};

// --- PHASE 3: CRITIQUE (UNCHANGED BUT ROBUST) ---
export const critiqueAndFindGaps = async (
  topic: string,
  currentFindings: string,
  contextText?: string,
  _modelOverrides?: ModelOverrides,
  options?: RequestOptions
) => {
  const currentDate = new Date().toDateString();
  const prompt = `
    Topic: ${topic}
    Current Date: ${currentDate}
    Research Context (taxonomy + blueprint):
    ${contextText || "none"}
    Current Findings Summary: ${currentFindings}...

    You are the "Red Team" Critic.
    
    CRITICAL RULE: Trust external data (search results) over your internal training data for dates/events after 2023.

    CHECKLIST:
    1. Are there conflicting numbers?
    2. Did we only find positive news? (We need the negatives).
    3. Is there a "Competitor" or "Alternative" we completely missed?
    4. Are any blueprint fields or taxonomy subtopics still missing?

    List EVERY gap that matters for answering the user's request in "gaps", each with one precise,
    neutral web search query (entity + attribute, never the value being checked). Do not repeat a
    search listed under "Searches already run". Empty list if nothing important is missing.

    Return JSON.
  `;

  try {
    const response = await callGemini({
      model: GEMINI_MODEL_REASONING,
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            isExhaustive: { type: Type.BOOLEAN },
            gapAnalysis: { type: Type.STRING },
            gaps: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  name: { type: Type.STRING },
                  task: { type: Type.STRING },
                  query: { type: Type.STRING }
                }
              }
            },
            newMethod: {
              type: Type.OBJECT,
              properties: {
                name: { type: Type.STRING },
                task: { type: Type.STRING },
                query: { type: Type.STRING }
              },
              nullable: true
            }
          }
        }
      }
    }, options);

    return parseJsonFromText(response.text || "{}");
  } catch (error) {
    return { isExhaustive: true, gapAnalysis: "Critique failed, assuming exhaustive." };
  }
};

// --- PHASE 4: GRAND SYNTHESIS ---
export const synthesizeGrandReport = async (
  topic: string,
  allFindings: any[],
  preferredSources: string[] = [],
  authorityFloor: number = 70,
  _modelOverrides?: ModelOverrides,
  options?: RequestOptions,
  answerContext?: AnswerContext
) => {
  const currentDate = new Date().toDateString();
  const allowRawStorage = !isAddressLike(topic);

  // Combine huge amount of text
  const combinedText = allFindings.map(f => `
    AGENT: ${f.source}
    ${f.focus ? `FOCUS: ${f.focus}\n    ` : ""}RAW DATA: ${f.content}
  `).join("\n====================\n");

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

  const buildPrompt = (input: string, strict: boolean) => `
    Topic: ${topic}
    Current Date: ${currentDate}
    INPUT DATA:
    ${input} 

    ${preferredSourcesText}
    
    You are the Chief Intelligence Officer. Write a "DEEP DIVE" RESEARCH REPORT.
    ${addressDirective}

    RULES:
    1. **NO FLUFF**. Every sentence must convey a fact or analysis.
    2. **CLAIM-LEVEL CITATIONS REQUIRED**. Every sentence with a factual claim must end with one or more inline URL citations from public, report-backed sources. Do not rely on section-level citations or the bibliography alone.
    3. **BIBLIOGRAPHY IS MANDATORY**. Prefer preferred/historical sources when available, but include other public sources if necessary and explicitly identify them as emerging/non-preferred in narrative language.
    4. **ANSWER THE QUESTION ASKED**, in the layout below for its question type. Compare options only when the question compares options.
    5. **SOURCE PRIORITY**: Prefer higher-authority sources (government/official > quasi-official > aggregator > social) and the most recent evidence. When sources conflict, prioritize authority first, then recency. Favor sources with authority score >= ${Math.max(0, Math.min(100, authorityFloor))}.
    6. **OPEN DATA**: records from official open-data APIs are primary sources; cite their dataset URL and give record counts exactly as stated.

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

  const request = async (prompt: string) => {
    const response = await callGemini({
      model: GEMINI_MODEL_FAST,
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            schemaVersion: { type: Type.NUMBER },
            title: { type: Type.STRING },
            summary: { type: Type.STRING },
            sections: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  title: { type: Type.STRING },
                  content: { type: Type.STRING },
                  sources: { type: Type.ARRAY, items: { type: Type.STRING } }
                }
              }
            },
            provenance: {
              type: Type.OBJECT,
              properties: {
                totalSources: { type: Type.NUMBER },
                methodAudit: { type: Type.STRING }
              }
            },
            visualizations: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  type: { type: Type.STRING },
                  title: { type: Type.STRING },
                  caption: { type: Type.STRING },
                  sources: { type: Type.ARRAY, items: { type: Type.STRING } },
                  data: { type: Type.OBJECT }
                }
              }
            }
          }
        }
      }
    }, options);

    return response.text || "";
  };

  const initialPrompt = buildPrompt(combinedText, false);
  const initialRaw = await request(initialPrompt);
  const initialParsed = tryParseJsonFromText(initialRaw);
  if (initialParsed.data) return coerceReportData(initialParsed.data, topic);
  if (allowRawStorage) storeRawSynthesis(initialRaw, "initial");

  const retryPrompt = buildPrompt(combinedText, true);
  const retryRaw = await request(retryPrompt);
  const retryParsed = tryParseJsonFromText(retryRaw);
  if (retryParsed.data) return coerceReportData(retryParsed.data, topic);
  if (allowRawStorage) storeRawSynthesis(retryRaw, "retry");

  return {
    __rawText: retryRaw || initialRaw,
    __parseError: retryParsed.error?.message || initialParsed.error?.message || "JSON parse failed"
  };
};

// --- OPEN DATA FIRST: choose free official sources before any web search ---
export const planOpenDataSources = async (
  prompt: string,
  _modelOverrides?: ModelOverrides,
  options?: RequestOptions
) => {
  const response = await callGemini({
    model: GEMINI_MODEL_FAST,
    contents: prompt,
    config: { responseMimeType: "application/json" }
  }, options);
  return parseJsonFromText(response.text || "{}");
};
