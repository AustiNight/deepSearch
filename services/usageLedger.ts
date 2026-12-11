// Run-scoped usage ledger: counts tokens, web-search calls and failed AI calls for the
// current research run, and prices them at the provider's published list rates.
//
// DISPLAY ONLY. Nothing here limits, gates or stops a run; it only reports what was spent.
//
// Pricing source (OpenAI, standard tier, short context <=272K input tokens), checked 2026-12-09:
//   https://developers.openai.com/api/docs/pricing  (formerly platform.openai.com/docs/pricing)
//   - per 1M tokens (input / cached input / output)
//   - "Web search preview (reasoning models): $10.00 / 1k calls; search content tokens billed at
//     the model's per-token rates" and "Web search (incl. images): $10.00 / 1k calls". The gpt-6
//     family is a reasoning family (responses report reasoning_tokens), so $10 / 1k applies.
//     Search content tokens already appear in the response's usage.input_tokens.
// Models not in the table are shown as "unpriced" in the UI (never silently priced at $0).

export type ModelPrice = { input: number; cachedInput: number; output: number };

export const PRICING_SOURCE_URL = 'https://developers.openai.com/api/docs/pricing';
export const PRICING_CHECKED_ON = '2026-12-09';

export const OPENAI_PRICES_PER_1M: Record<string, ModelPrice> = {
  'gpt-6-luna': { input: 0.10, cachedInput: 0.01, output: 0.50 },
  'gpt-6.1-terra': { input: 1.00, cachedInput: 0.05, output: 5.00 },
  'gpt-6.2-sol': { input: 2.00, cachedInput: 0.10, output: 10.00 },
  'gpt-6.1-sol': { input: 2.00, cachedInput: 0.10, output: 10.00 },
  'gpt-6-sol': { input: 2.00, cachedInput: 0.20, output: 10.00 },
  'gpt-6.2-astra': { input: 8.00, cachedInput: 0.40, output: 40.00 },
  'gpt-6-astra': { input: 10.00, cachedInput: 1.00, output: 50.00 }
};

export const OPENAI_WEB_SEARCH_PER_CALL = 10.0 / 1000;

// Long-context pricing (model pages, e.g. https://developers.openai.com/api/docs/models/gpt-6.2-sol,
// checked 2026-12-11): a request with more than 272K input tokens is billed at 2x the input and
// cached-input rates and 1.5x the output rate, for the whole request.
export const OPENAI_LONG_CONTEXT_INPUT_TOKENS = 272_000;
export const OPENAI_LONG_CONTEXT_INPUT_MULTIPLIER = 2;
export const OPENAI_LONG_CONTEXT_OUTPUT_MULTIPLIER = 1.5;

// Google Places API (New), list prices from https://developers.google.com/maps/billing-and-pricing/pricing
// (checked 2026-12-10): Text Search Enterprise $35 per 1,000 requests after 1,000 free a month;
// Place Details Enterprise $20 per 1,000 after 1,000 free a month. The panel shows list price
// (it cannot see how much of the monthly free allowance is left).
export const PLACES_PRICING_SOURCE_URL = 'https://developers.google.com/maps/billing-and-pricing/pricing';
export const PLACES_TEXT_SEARCH_ENTERPRISE_PER_CALL = 35.0 / 1000;
export const PLACES_DETAILS_ENTERPRISE_PER_CALL = 20.0 / 1000;

export type UsageModelTotals = {
  provider: 'openai' | 'google';
  model: string;
  calls: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  webSearchCalls: number;
  priced: boolean;
  costUsd: number;
};

export type UsageFailure = {
  at: number;
  provider: 'openai' | 'google';
  kind: string;
  message: string;
};

export type UsageSnapshot = {
  runId: string | null;
  startedAt: number | null;
  calls: number;
  failedCalls: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  webSearchCalls: number;
  duplicateSearchesReused: number;
  /** Calls OpenAI refused for a per-minute rate limit that were waited out and sent again. */
  rateLimitRetries: number;
  /** Total time spent waiting before those retries. */
  rateLimitWaitMs: number;
  costUsd: number;
  tokenCostUsd: number;
  webSearchCostUsd: number;
  placesTextSearchCalls: number;
  placesDetailsCalls: number;
  placesCostUsd: number;
  /** Model requests that ran a web search (research and verification), and what they cost in all (tokens + searches). */
  searchRequests: number;
  searchRequestCostUsd: number;
  /** The part of those that were pooled verification searches. */
  checkRequests: number;
  checkRequestCostUsd: number;
  /** Requests over 272K input tokens (billed at long-context rates) and the extra that cost. */
  longContextCalls: number;
  longContextExtraUsd: number;
  unpricedModels: string[];
  byModel: UsageModelTotals[];
  failures: UsageFailure[];
  pricingSource: string;
  pricingCheckedOn: string;
};

const matchOpenAIPrice = (model: string): ModelPrice | null => {
  const m = (model || '').trim().toLowerCase();
  if (!m) return null;
  if (OPENAI_PRICES_PER_1M[m]) return OPENAI_PRICES_PER_1M[m];
  // Dated snapshots (e.g. gpt-6-luna-2026-10-01) price like their base id. Longest prefix wins.
  const keys = Object.keys(OPENAI_PRICES_PER_1M).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    if (m.startsWith(`${key}-`)) return OPENAI_PRICES_PER_1M[key];
  }
  return null;
};

type Listener = (snapshot: UsageSnapshot) => void;

let runId: string | null = null;
let startedAt: number | null = null;
let byModel = new Map<string, UsageModelTotals>();
let failures: UsageFailure[] = [];
let failedCalls = 0;
let duplicateSearchesReused = 0;
let rateLimitRetries = 0;
let rateLimitWaitMs = 0;
let placesTextSearchCalls = 0;
let placesDetailsCalls = 0;
let searchRequests = 0;
let searchRequestCostUsd = 0;
let checkRequests = 0;
let checkRequestCostUsd = 0;
let longContextCalls = 0;
let longContextExtraUsd = 0;
const listeners = new Set<Listener>();
let notifyScheduled = false;

const emptyTotals = (provider: 'openai' | 'google', model: string): UsageModelTotals => ({
  provider,
  model,
  calls: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  webSearchCalls: 0,
  priced: provider === 'openai' ? Boolean(matchOpenAIPrice(model)) : false,
  costUsd: 0
});

const placesCost = () => placesTextSearchCalls * PLACES_TEXT_SEARCH_ENTERPRISE_PER_CALL + placesDetailsCalls * PLACES_DETAILS_ENTERPRISE_PER_CALL;

/** Count one billed Google Places request. */
export const recordPlacesCall = (sku: 'text_search' | 'details') => {
  if (sku === 'text_search') placesTextSearchCalls += 1;
  else placesDetailsCalls += 1;
  notify();
};

export const getUsageSnapshot = (): UsageSnapshot => {
  const models = Array.from(byModel.values()).map((m) => ({ ...m }));
  let tokenCostUsd = 0;
  let webSearchCostUsd = 0;
  for (const m of models) {
    if (m.provider === 'openai') {
      webSearchCostUsd += m.webSearchCalls * OPENAI_WEB_SEARCH_PER_CALL;
      const price = matchOpenAIPrice(m.model);
      if (price) {
        const uncached = Math.max(0, m.inputTokens - m.cachedInputTokens);
        tokenCostUsd += (uncached * price.input + m.cachedInputTokens * price.cachedInput + m.outputTokens * price.output) / 1e6;
      }
    }
  }
  const sum = (key: keyof UsageModelTotals) => models.reduce((acc, m) => acc + (Number(m[key]) || 0), 0);
  return {
    runId,
    startedAt,
    calls: sum('calls'),
    failedCalls,
    inputTokens: sum('inputTokens'),
    cachedInputTokens: sum('cachedInputTokens'),
    outputTokens: sum('outputTokens'),
    reasoningTokens: sum('reasoningTokens'),
    webSearchCalls: sum('webSearchCalls'),
    duplicateSearchesReused,
    rateLimitRetries,
    rateLimitWaitMs,
    costUsd: tokenCostUsd + longContextExtraUsd + webSearchCostUsd + placesCost(),
    tokenCostUsd: tokenCostUsd + longContextExtraUsd,
    webSearchCostUsd,
    placesTextSearchCalls,
    placesDetailsCalls,
    placesCostUsd: placesCost(),
    searchRequests,
    searchRequestCostUsd,
    checkRequests,
    checkRequestCostUsd,
    longContextCalls,
    longContextExtraUsd,
    unpricedModels: models.filter((m) => !m.priced).map((m) => `${m.provider}:${m.model}`),
    byModel: models,
    failures: failures.slice(),
    pricingSource: PRICING_SOURCE_URL,
    pricingCheckedOn: PRICING_CHECKED_ON
  };
};

const notify = () => {
  if (notifyScheduled) return;
  notifyScheduled = true;
  const flush = () => {
    notifyScheduled = false;
    const snap = getUsageSnapshot();
    listeners.forEach((fn) => {
      try { fn(snap); } catch (_) { /* listener errors must not break accounting */ }
    });
  };
  if (typeof queueMicrotask === 'function') queueMicrotask(flush);
  else Promise.resolve().then(flush);
};

export const subscribeUsage = (fn: Listener) => {
  listeners.add(fn);
  fn(getUsageSnapshot());
  return () => { listeners.delete(fn); };
};

export const resetUsageLedger = (nextRunId: string | null = null) => {
  runId = nextRunId;
  startedAt = nextRunId ? Date.now() : null;
  byModel = new Map();
  failures = [];
  failedCalls = 0;
  duplicateSearchesReused = 0;
  rateLimitRetries = 0;
  rateLimitWaitMs = 0;
  placesTextSearchCalls = 0;
  placesDetailsCalls = 0;
  searchRequests = 0;
  searchRequestCostUsd = 0;
  checkRequests = 0;
  checkRequestCostUsd = 0;
  longContextCalls = 0;
  longContextExtraUsd = 0;
  notify();
};

const bucket = (provider: 'openai' | 'google', model: string) => {
  const key = `${provider}:${model || 'unknown'}`;
  let entry = byModel.get(key);
  if (!entry) {
    entry = emptyTotals(provider, model || 'unknown');
    byModel.set(key, entry);
  }
  return entry;
};

/** Record an OpenAI Responses API result (usage + web_search_call items). */
export const recordOpenAIResponse = (requestedModel: string, resp: any, kind?: 'check') => {
  const model = typeof resp?.model === 'string' && resp.model ? resp.model : requestedModel;
  // Bucket by requested id so the UI shows the ids the app chose; price by the served id.
  const entry = bucket('openai', requestedModel || model);
  if (!entry.priced && matchOpenAIPrice(model)) entry.priced = true;
  const usage = resp?.usage || {};
  entry.calls += 1;
  entry.inputTokens += Number(usage.input_tokens) || 0;
  entry.cachedInputTokens += Number(usage.input_tokens_details?.cached_tokens) || 0;
  entry.outputTokens += Number(usage.output_tokens) || 0;
  entry.reasoningTokens += Number(usage.output_tokens_details?.reasoning_tokens) || 0;
  const output = Array.isArray(resp?.output) ? resp.output : [];
  const webSearches = output.filter((item: any) => item?.type === 'web_search_call').length;
  entry.webSearchCalls += webSearches;
  // This one request's cost, for the measured cost per search request (verification checkpoint).
  const price = matchOpenAIPrice(model) || matchOpenAIPrice(requestedModel);
  const inputTokens = Number(usage.input_tokens) || 0;
  const cachedTokens = Number(usage.input_tokens_details?.cached_tokens) || 0;
  const outputTokens = Number(usage.output_tokens) || 0;
  const inputCost = price ? (Math.max(0, inputTokens - cachedTokens) * price.input + cachedTokens * price.cachedInput) / 1e6 : 0;
  const outputCost = price ? (outputTokens * price.output) / 1e6 : 0;
  let extra = 0;
  if (inputTokens > OPENAI_LONG_CONTEXT_INPUT_TOKENS) {
    longContextCalls += 1;
    extra = inputCost * (OPENAI_LONG_CONTEXT_INPUT_MULTIPLIER - 1) + outputCost * (OPENAI_LONG_CONTEXT_OUTPUT_MULTIPLIER - 1);
    longContextExtraUsd += extra;
  }
  const requestCost = inputCost + outputCost + extra + webSearches * OPENAI_WEB_SEARCH_PER_CALL;
  if (webSearches > 0 || kind === 'check') {
    searchRequests += 1;
    searchRequestCostUsd += requestCost;
  }
  if (kind === 'check') {
    checkRequests += 1;
    checkRequestCostUsd += requestCost;
  }
  notify();
};

/** Record a Gemini generateContent result (usageMetadata when the proxy returns it). */
export const recordGeminiResponse = (model: string, resp: any) => {
  const entry = bucket('google', model);
  const usage = resp?.usageMetadata || {};
  entry.calls += 1;
  entry.inputTokens += Number(usage.promptTokenCount) || 0;
  entry.cachedInputTokens += Number(usage.cachedContentTokenCount) || 0;
  entry.outputTokens += (Number(usage.candidatesTokenCount) || 0) + (Number(usage.thoughtsTokenCount) || 0);
  entry.reasoningTokens += Number(usage.thoughtsTokenCount) || 0;
  const candidates = Array.isArray(resp?.candidates) ? resp.candidates : [];
  entry.webSearchCalls += candidates.reduce((acc: number, c: any) => {
    const queries = c?.groundingMetadata?.webSearchQueries;
    return acc + (Array.isArray(queries) ? queries.length : 0);
  }, 0);
  notify();
};

const classifyFailure = (message: string) => {
  const lower = message.toLowerCase();
  if (/abort/.test(lower)) return 'aborted';
  if (/failed to fetch|networkerror|network error|load failed|err_|fetch failed/.test(lower)) return 'network';
  if (/\b401\b|\b403\b|access authentication|cf_authorization|unauthori[sz]ed|forbidden/.test(lower)) return 'auth';
  if (/\b429\b|rate limit|quota/.test(lower)) return 'rate_limit';
  if (/not configured|api key required/.test(lower)) return 'config';
  if (/\b5\d\d\b/.test(lower)) return 'server';
  if (/\b4\d\d\b/.test(lower)) return 'request';
  return 'other';
};

export const recordAiFailure = (provider: 'openai' | 'google', error: unknown) => {
  const raw = error instanceof Error ? error.message : String(error ?? 'Unknown error');
  const message = raw
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]')
    .replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]');
  const kind = classifyFailure(message);
  if (kind === 'aborted') return;
  failedCalls += 1;
  failures.push({ at: Date.now(), provider, kind, message });
  notify();
};

/** Count one rate-limit retry (the call was refused with 429 and is sent again after waitMs). */
export const recordRateLimitRetry = (waitMs: number) => {
  rateLimitRetries += 1;
  rateLimitWaitMs += Math.max(0, waitMs);
  notify();
};

export const recordDuplicateSearchReused = () => {
  duplicateSearchesReused += 1;
  notify();
};

export const formatUsd = (value: number) => {
  if (!Number.isFinite(value)) return '$0.00';
  if (value > 0 && value < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
};

export const formatTokens = (value: number) => {
  if (!Number.isFinite(value)) return '0';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
};

/** Human summary of the most common failure cause, for banners. */
export const summarizeFailures = (snapshot: UsageSnapshot) => {
  if (snapshot.failures.length === 0) return null;
  const counts = new Map<string, number>();
  snapshot.failures.forEach((f) => counts.set(f.kind, (counts.get(f.kind) || 0) + 1));
  const [topKind] = Array.from(counts.entries()).sort((a, b) => b[1] - a[1])[0];
  const latest = [...snapshot.failures].reverse().find((f) => f.kind === topKind) || snapshot.failures[snapshot.failures.length - 1];
  return { kind: topKind, count: snapshot.failures.length, message: latest.message };
};
