import { useState, useCallback, useRef, useEffect } from 'react';
import { plural } from '../services/plural';
import { RunError, Agent, AgentStatus, AgentType, LogEntry, FinalReport, Finding, Skill, LLMProvider, ExhaustionMetrics, ModelOverrides, ModelRole, NormalizedSource, PrimaryRecordCoverage, Jurisdiction, SourceTaxonomy, RunConfig, RunMetrics, EvidenceRecoveryMetrics, ConfidenceQualityMetrics, ParcelResolutionMetrics, ReportSection, EvidenceGateDecision, DataGap, OpenDatasetMetadata, PriorityWeights, OperatorTuning, OperatorSnapshot, OperatorPhaseCard, OperatorExplainabilityEvent, SourceLearningStats, CheckpointDecision, VerificationCheckpointPrompt } from '../types';
import { initializeGemini, generateSectorAnalysis as generateSectorAnalysisGemini, performDeepResearch as performDeepResearchGemini, critiqueAndFindGaps as critiqueAndFindGapsGemini, synthesizeGrandReport as synthesizeGrandReportGemini, extractResearchMethods as extractResearchMethodsGemini, validateReport as validateReportGemini, proposeTaxonomyGrowth as proposeTaxonomyGrowthGemini, classifyResearchVertical as classifyResearchVerticalGemini, planOpenDataSources as planOpenDataSourcesGemini } from '../services/geminiService';
import { initializeOpenAI, generateSectorAnalysis as generateSectorAnalysisOpenAI, performDeepResearch as performDeepResearchOpenAI, critiqueAndFindGaps as critiqueAndFindGapsOpenAI, synthesizeGrandReport as synthesizeGrandReportOpenAI, extractResearchMethods as extractResearchMethodsOpenAI, validateReport as validateReportOpenAI, proposeTaxonomyGrowth as proposeTaxonomyGrowthOpenAI, classifyResearchVertical as classifyResearchVerticalOpenAI, planOpenDataSources as planOpenDataSourcesOpenAI, judgeVerificationRound, runVerificationSearch, renderPooledResearchText } from '../services/openaiService';
import { buildCheckPool, buildCheckpointPrompt, buildOverseerPrompt, checkpointReportSection, claimLabel, describeCheckpoint, estimateRoundCost, ledgerCounts, parseOverseerVerdict, resolveCountdownSeconds, STOP_REASON_TEXT, verdictFromFailure, type CheckpointRecord, type OverseerVerdict } from '../services/verificationCheckpoint';
import { synthesisReportSection, partsReadReportSection, type SynthesisInfo, type PartsReadInfo } from '../services/synthesisChunks';
import { formatUsd } from '../services/usageLedger';
import { buildReportFromRawText, coerceReportData, looksLikeJsonText } from '../services/reportFormatter';
import { buildEvidenceGateReasons, classifySourceType, evaluateEvidence, scoreAuthority } from '../services/evidenceGating';
import { applySectionConfidences, buildCitationRegistry, buildPropertyDossier } from '../services/propertyDossier';
import { applyScaleCompatibility, enforceAddressEvidencePolicy, ScaleCompatibilityIssue } from '../services/addressEvidencePolicy';
import { enforceCompliance } from '../services/complianceEnforcement';
import { evaluateSloGate } from '../services/sloGate';
import { getPortalErrorMetrics, resetPortalErrorMetrics } from '../services/portalErrorTelemetry';
import {
  INITIAL_OVERSEER_ID,
  METHOD_TEMPLATES_GENERAL,
  METHOD_TEMPLATES_ADDRESS,
  METHOD_DISCOVERY_TEMPLATES_GENERAL,
  METHOD_DISCOVERY_TEMPLATES_PERSON,
  METHOD_DISCOVERY_TEMPLATES_ADDRESS,
  SYSTEM_TEST_PHRASE,
  SYSTEM_TEST_VERTICAL_ID,
  MIN_AGENT_COUNT,
  MAX_AGENT_COUNT,
  MAX_METHOD_AGENTS,
  MIN_SEARCH_ROUNDS,
  MAX_SEARCH_ROUNDS,
  EARLY_STOP_DIMINISHING_SCORE,
  EARLY_STOP_NOVELTY_RATIO,
  EARLY_STOP_NEW_DOMAINS,
  EARLY_STOP_NEW_SOURCES,
  MIN_EVIDENCE_TOTAL_SOURCES,
  MIN_EVIDENCE_AUTHORITATIVE_SOURCES,
  MIN_EVIDENCE_AUTHORITY_SCORE,
  MAX_EXTERNAL_CALLS_PER_RUN,
  RUN_TOTAL_TIME_BUDGET_MS,
  DEFAULT_ESTIMATED_CALL_LATENCY_MS,
  DEFAULT_PRIORITY_WEIGHTS
} from '../constants';
import { getResearchTaxonomy, summarizeTaxonomy, vetAndPersistTaxonomyProposals, listTacticsForVertical, expandTacticTemplates } from '../data/researchTaxonomy';
import { inferVerticalHints, isAddressLike, isSystemTestTopic, VERTICAL_SEED_QUERIES } from '../data/verticalLogic';
import { normalizeAddressVariants } from '../services/addressNormalization';
import { evaluatePrimaryRecordCoverage } from '../services/primaryRecordCoverage';
import { getOpenDatasetHints, primeOpenDataPortalHints } from '../services/openDataPortalService';
import { buildOpenDataPortalCandidates } from '../services/openDataPortalCandidates';
import { buildUnsupportedJurisdictionGap, classifyAddressScope, AddressScopeClassification } from '../services/addressScope';
import { resolveParcelFromOpenDataPortal } from '../services/openDataParcelResolution';
import { runOpenDataParcelResolutionPhase } from '../services/openDataPhase3C';
import { resolveCityOpenDataProfile } from '../services/cityOpenDataProfiles';
import { normalizeCritiqueGaps } from '../services/critiqueGaps';
import { ClaimLedger } from '../services/claimLedger';
import { buildOpenDataRouterPrompt, runAddressContextSources, runOpenDataCalls, type OpenDataPlanCall, type SourceResult } from '../services/openDataSources';
import type { OpenDataAttachment } from '../services/dallasEvidencePack';
import { normalizeSourcesFromText } from '../services/sourceNormalization';
import {
  buildIndividualRecallQueries,
  buildIndividualVerificationQueries,
  buildPersonNameVariants,
  computeIndividualSourceCoverage,
  extractLikelyPersonName
} from '../services/personDiscovery';
import { redactSensitiveTextWithPatterns } from '../services/redaction';
import { getUsageSnapshot, resetUsageLedger, summarizeFailures } from '../services/usageLedger';
import { heuristicSubject, parseQueryUnderstanding, type QueryUnderstanding } from '../services/queryUnderstanding';
import { resetOpenAISearchDedupe, setRateLimitLogger } from '../services/openaiService';
import { resetGeminiSearchDedupe } from '../services/geminiService';
import {
  EVIDENCE_RECOVERY_CACHE_TTL_MS,
  EVIDENCE_RECOVERY_MAX_CACHE_ENTRIES,
  readEvidenceRecoveryCache,
  readKnowledgeBaseRaw,
  readSkillsRaw,
  writeEvidenceRecoveryCache,
  writeKnowledgeBaseRaw
} from '../services/storagePolicy';

const generateId = () => {
  return Date.now().toString(36) + Math.random().toString(36).substring(2, 9);
};

const normalizeDomain = (url: string) => {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host.startsWith('www.') ? host.slice(4) : host;
  } catch (_) {
    return '';
  }
};

const PHASE_CARD_IDS: Array<OperatorPhaseCard["phase"]> = ["0.5", "2", "2B", "3B", "4"];

const defaultOperatorTuning = (): OperatorTuning => ({
  explorationRatio: 0.35,
  preferredDomainWeight: 0.7,
  noveltyFloor: 0.2,
  authorityFloor: 70,
  validationStrictness: "balanced",
  phaseBudgets: {
    phase05: 6,
    phase2b: 8,
    phase3b: 8
  },
  sourcePolicy: {
    preferred: {},
    suppressed: {},
    blocked: []
  }
});

const emptyOperatorSnapshot = (): OperatorSnapshot => ({
  phase: "idle",
  elapsedMs: 0,
  callsUsed: 0,
  callsBudget: MAX_EXTERNAL_CALLS_PER_RUN,
  newDomains: 0,
  newSources: 0,
  authoritativeRatio: 0,
  preferredHitRate: 0,
  citationSurvivalRate: 0,
  blockedSources: 0
});

const emptyPhaseCards = (): OperatorPhaseCard[] => PHASE_CARD_IDS.map((phase) => ({
  phase,
  status: "idle",
  elapsedMs: 0,
  novelty: 0,
  preferredHitRate: 0
}));

const clamp01 = (value: number) => clamp(value, 0, 1);

const normalizeOperatorTuning = (raw?: Partial<OperatorTuning> | null): OperatorTuning => {
  const defaults = defaultOperatorTuning();
  const strictness = raw?.validationStrictness === "strict" || raw?.validationStrictness === "permissive"
    ? raw.validationStrictness
    : "balanced";
  return {
    explorationRatio: clamp01(Number(raw?.explorationRatio ?? defaults.explorationRatio)),
    preferredDomainWeight: clamp01(Number(raw?.preferredDomainWeight ?? defaults.preferredDomainWeight)),
    noveltyFloor: clamp01(Number(raw?.noveltyFloor ?? defaults.noveltyFloor)),
    authorityFloor: clamp(Number(raw?.authorityFloor ?? defaults.authorityFloor), 0, 100),
    validationStrictness: strictness,
    phaseBudgets: {
      phase05: Math.max(1, Math.floor(Number(raw?.phaseBudgets?.phase05 ?? defaults.phaseBudgets.phase05))),
      phase2b: Math.max(1, Math.floor(Number(raw?.phaseBudgets?.phase2b ?? defaults.phaseBudgets.phase2b))),
      phase3b: Math.max(1, Math.floor(Number(raw?.phaseBudgets?.phase3b ?? defaults.phaseBudgets.phase3b)))
    },
    sourcePolicy: {
      preferred: Object.fromEntries(
        Object.entries(raw?.sourcePolicy?.preferred || {}).map(([domain, weight]) => [String(domain).toLowerCase(), clamp01(Number(weight))])
      ),
      suppressed: Object.fromEntries(
        Object.entries(raw?.sourcePolicy?.suppressed || {}).map(([domain, penalty]) => [String(domain).toLowerCase(), clamp01(Number(penalty))])
      ),
      blocked: uniqueList((raw?.sourcePolicy?.blocked || []).map((domain) => String(domain).toLowerCase()))
    }
  };
};

const domainMatchesRule = (domain: string, ruleDomain: string) => {
  if (!domain || !ruleDomain) return false;
  return domain === ruleDomain || domain.endsWith(`.${ruleDomain}`);
};

const getPolicyWeightForDomain = (weights: Record<string, number>, domain: string) => {
  if (!domain) return 0;
  let best = 0;
  for (const [ruleDomain, weight] of Object.entries(weights || {})) {
    if (domainMatchesRule(domain, ruleDomain)) {
      best = Math.max(best, clamp01(Number(weight)));
    }
  }
  return best;
};

const isBlockedByPolicy = (blockedDomains: string[], domain: string) => {
  for (const blocked of blockedDomains || []) {
    if (domainMatchesRule(domain, blocked)) return true;
  }
  return false;
};

const SOURCE_TRACKING_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'gclid',
  'fbclid',
  'yclid',
  'ref',
  'ref_src'
]);

const normalizeSourceUriForMatch = (value: string) => {
  const input = String(value || '').trim();
  if (!input) return '';
  try {
    const url = new URL(input);
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    const path = url.pathname.replace(/\/+$/, '');
    url.hash = '';
    for (const key of Array.from(url.searchParams.keys())) {
      const lower = key.toLowerCase();
      if (lower.startsWith('utm_') || SOURCE_TRACKING_PARAMS.has(lower)) {
        url.searchParams.delete(key);
      }
    }
    const query = url.searchParams.toString();
    return `${url.protocol.toLowerCase()}//${host}${path}${query ? `?${query}` : ''}`;
  } catch (_) {
    return input.toLowerCase().replace(/\/+$/, '');
  }
};

const buildAllowedSourceLookup = (allowedSources: string[]) => {
  const exact = new Set(allowedSources);
  const canonicalToAllowed = new Map<string, string>();
  for (const source of allowedSources) {
    const canonical = normalizeSourceUriForMatch(source);
    if (!canonical || canonicalToAllowed.has(canonical)) continue;
    canonicalToAllowed.set(canonical, source);
  }
  return { exact, canonicalToAllowed };
};

const resolveAllowedSourceUri = (
  sourceUri: string,
  lookup: { exact: Set<string>; canonicalToAllowed: Map<string, string> }
) => {
  if (lookup.exact.has(sourceUri)) return sourceUri;
  const canonical = normalizeSourceUriForMatch(sourceUri);
  if (!canonical) return null;
  return lookup.canonicalToAllowed.get(canonical) || null;
};

const buildDiagnosticsSection = (input: {
  rawSourceCount: number;
  allowedSourceCount: number;
  filteredOutCount: number;
  canonicalMatchedCount: number;
  blockedSourceCount: number;
  datasetComplianceCount: number;
  openDataGapCount: number;
  primaryRecordCoverage?: PrimaryRecordCoverage;
}): ReportSection => {
  const coveredPrimary = input.primaryRecordCoverage?.entries?.filter((entry) => entry.status === 'covered').length || 0;
  const missingPrimary = input.primaryRecordCoverage?.missing?.length || 0;
  const coverageStatus = input.primaryRecordCoverage
    ? input.primaryRecordCoverage.complete ? 'complete' : 'incomplete'
    : 'n/a';
  const lines = [
    '| Metric | Value |',
    '| --- | --- |',
    `| Raw sources collected | ${input.rawSourceCount} |`,
    `| Report-backed public sources | ${input.allowedSourceCount} |`,
    `| Source links filtered out | ${input.filteredOutCount} |`,
    `| Canonical URL remaps applied | ${input.canonicalMatchedCount} |`,
    `| Restricted/non-public sources blocked | ${input.blockedSourceCount} |`,
    `| Dataset policy entries | ${input.datasetComplianceCount} |`,
    `| Open-data data gaps logged | ${input.openDataGapCount} |`,
    `| Primary records covered | ${coveredPrimary} |`,
    `| Primary records missing | ${missingPrimary} |`,
    `| Primary coverage status | ${coverageStatus} |`
  ];
  return {
    title: 'Diagnostics',
    content: lines.join('\n'),
    sources: []
  };
};

const uniqueList = (items: string[]) => Array.from(new Set(items.filter(Boolean)));

const URL_TOKEN_PATTERN = /(?:https?:\/\/|www\.)[^\s<>")\]]+/gi;
const SOURCE_PLACEHOLDER_PATTERN = /(?:\{[^}]+\}|%7B[^%]+%7D)/i;

const extractUrlTokens = (value: string): string[] => {
  if (!value) return [];
  const tokens = String(value).match(URL_TOKEN_PATTERN) || [];
  return tokens
    .map((token) => token.replace(/[)\].,;:!?]+$/g, '').trim())
    .map((token) => /^www\./i.test(token) ? `https://${token}` : token)
    .filter(Boolean);
};

const toNormalizedSourceCandidate = (uri: string, title?: string): NormalizedSource | null => {
  const trimmed = String(uri || '').trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  if (SOURCE_PLACEHOLDER_PATTERN.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (!parsed.hostname || /[{}]/.test(parsed.hostname)) return null;
  } catch (_) {
    return null;
  }
  return {
    uri: trimmed,
    title: title || normalizeDomain(trimmed) || 'Official source',
    domain: normalizeDomain(trimmed),
    provider: 'system',
    kind: 'citation'
  };
};

const buildFallbackAllowedSources = (input: {
  topic: string;
  findings: Finding[];
  dataGaps: DataGap[];
  jurisdiction?: Jurisdiction;
  addressLike?: boolean;
}) => {
  const urls: string[] = [];
  const textFragments: string[] = [input.topic];
  for (const finding of input.findings || []) {
    if (typeof (finding as any)?.url === 'string') {
      urls.push(...extractUrlTokens((finding as any).url));
    }
    if (typeof (finding as any)?.content === 'string') {
      textFragments.push((finding as any).content);
    }
  }
  for (const gap of input.dataGaps || []) {
    if (typeof gap?.description === 'string') textFragments.push(gap.description);
    if (typeof gap?.reason === 'string') textFragments.push(gap.reason);
    const expected = Array.isArray(gap?.expectedSources) ? gap.expectedSources : [];
    for (const sourcePointer of expected) {
      if (sourcePointer?.endpoint) urls.push(sourcePointer.endpoint);
      if (sourcePointer?.portalUrl) urls.push(sourcePointer.portalUrl);
      if (typeof sourcePointer?.query === 'string') textFragments.push(sourcePointer.query);
      if (typeof sourcePointer?.notes === 'string') textFragments.push(sourcePointer.notes);
    }
  }
  buildOpenDataPortalCandidates(input.jurisdiction, {
    includeHeuristicPortals: !input.addressLike
  }).forEach((portal) => {
    urls.push(portal);
  });
  if (input.addressLike) {
    urls.push(
      'https://geocoding.geo.census.gov/geocoder/',
      'https://msc.fema.gov/portal/home'
    );
  }

  const fallbackText = textFragments.filter(Boolean).join('\n');
  if (fallbackText) {
    const normalized = normalizeSourcesFromText(fallbackText, 'system');
    normalized.sources.forEach((source) => {
      if (source?.uri) urls.push(source.uri);
    });
  }

  const deduped = new Map<string, NormalizedSource>();
  for (const uri of urls) {
    const normalized = toNormalizedSourceCandidate(uri);
    if (!normalized) continue;
    const key = normalizeSourceUriForMatch(normalized.uri);
    if (!key || deduped.has(key)) continue;
    deduped.set(key, normalized);
  }
  return Array.from(deduped.values());
};

const citationToNormalizedSource = (source: any): NormalizedSource | null => {
  const url = typeof source?.url === 'string' ? source.url.trim() : '';
  if (!url) return null;
  return {
    uri: url,
    title: typeof source?.title === 'string' ? source.title : 'Open data source',
    domain: normalizeDomain(url),
    provider: 'system',
    kind: 'citation'
  };
};


const ADDRESS_METHOD_DISCOVERY_PRIORITY = [
  {
    id: 'parcel',
    pattern: /parcel|assessor|appraiser|cad\b|tax roll|tax assessor|tax collector|property card|property record|property appraiser|property tax|apn|pin|parcel map|cadastral|cadastre|situs|gis parcel|appraisal district/
  },
  {
    id: 'jurisdiction',
    pattern: /permit|code enforcement|code violation|zoning|land use|planning|deed|recorder|clerk|treasurer|inspection|case log|casefile|citation|311|911|police|incident|service request|complaint|violation/
  },
  { id: 'neighborhood', pattern: /neighborhood|tract|block group|census|district/ },
  { id: 'macro', pattern: /citywide|city of|cityof|metro|metropolitan|countywide|regional|region|statewide|state of|national|county/ }
];

const OPEN_DATA_DISCOVERY_KEYWORDS = [
  'parcel',
  'assessor',
  'appraiser',
  'tax roll',
  'tax assessor',
  'tax collector',
  'property card',
  'property record',
  'property appraiser',
  'property tax',
  'apn',
  'pin',
  'parcel map',
  'cad',
  'cadastral',
  'cadastre',
  'situs',
  'gis',
  'permit',
  'code enforcement',
  'code violation',
  'zoning',
  'land use',
  'planning',
  'deed',
  'recorder',
  'clerk',
  'treasurer',
  'inspection',
  'case log',
  'casefile',
  'citation',
  '311',
  '911',
  'police',
  'incident',
  'service request',
  'complaint',
  'violation',
  'neighborhood',
  'tract',
  'block group',
  'census',
  'citywide',
  'metro',
  'metropolitan',
  'countywide',
  'regional',
  'region',
  'statewide',
  'state of',
  'national',
  'county'
];

const labelNonLocalContext = (query: string) =>
  query.toLowerCase().includes('non-local') ? query : `${query} (non-local context)`;

const extractOpenDataHintKeywords = (dataset: OpenDatasetMetadata) => {
  const tags = Array.isArray(dataset.tags) ? dataset.tags : [];
  const text = `${dataset.title || ''} ${tags.join(' ')}`.toLowerCase();
  const matches = OPEN_DATA_DISCOVERY_KEYWORDS.filter((keyword) => text.includes(keyword));
  return uniqueList(matches);
};

const buildOpenDataDiscoveryQuery = (dataset: OpenDatasetMetadata) => {
  const keywords = extractOpenDataHintKeywords(dataset);
  const keywordText = keywords.length > 0 ? ` ${keywords.join(' ')}` : '';
  return `${dataset.portalUrl} "${dataset.title}"${keywordText}`;
};

const categorizeMethodDiscoveryQuery = (query: string) => {
  const text = query.toLowerCase();
  for (let i = 0; i < ADDRESS_METHOD_DISCOVERY_PRIORITY.length; i += 1) {
    if (ADDRESS_METHOD_DISCOVERY_PRIORITY[i].pattern.test(text)) {
      return { priority: i, labelNonLocal: ADDRESS_METHOD_DISCOVERY_PRIORITY[i].id === 'macro' };
    }
  }
  return { priority: ADDRESS_METHOD_DISCOVERY_PRIORITY.length, labelNonLocal: false };
};

const orderAddressMethodDiscoveryQueries = (queries: string[]) => {
  const uniqueQueries = uniqueList(queries);
  const scored = uniqueQueries.map((query, index) => {
    const category = categorizeMethodDiscoveryQuery(query);
    const labeledQuery = category.labelNonLocal ? labelNonLocalContext(query) : query;
    return { query: labeledQuery, priority: category.priority, index };
  });
  scored.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.index - b.index;
  });
  return uniqueList(scored.map(item => item.query));
};

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const buildAddressRedactionPatterns = (topic: string) => {
  if (!isAddressLike(topic)) return [];
  const cleaned = topic.trim();
  if (!cleaned) return [];
  const tokens = uniqueList([cleaned, ...normalizeAddressVariants(cleaned)]);
  return tokens
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map((token) => {
      const parts = token.trim().split(/\s+/).filter(Boolean).map(escapeRegExp);
      const pattern = parts.length > 0 ? parts.join('\\s+') : escapeRegExp(token);
      return new RegExp(pattern, 'gi');
    });
};

const hashString = (value: string) => {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
};

const MAX_VALIDATION_SNIPPET_CHARS = 240;

const formatValidationIssue = (issue: any) => {
  if (typeof issue === 'string') return issue;
  if (!issue || typeof issue !== 'object') return String(issue);
  if (typeof issue.message === 'string' && issue.message.trim().length > 0) {
    return issue.message.trim();
  }
  const parts: string[] = [];
  const section = issue.sectionTitle || issue.section || issue.sectionId;
  if (section) parts.push(`Section: ${section}`);
  const rawClaim = issue.claim || issue.claimExcerpt || issue.statement;
  if (typeof rawClaim === 'string' && rawClaim.trim().length > 0) {
    const cleaned = rawClaim.replace(/\s+/g, ' ').trim();
    const snippet = cleaned.length > MAX_VALIDATION_SNIPPET_CHARS
      ? `${cleaned.slice(0, MAX_VALIDATION_SNIPPET_CHARS - 3)}...`
      : cleaned;
    parts.push(`Claim: "${snippet}"`);
  }
  const problem = issue.problem || issue.type || issue.issueType;
  if (problem) parts.push(`Issue: ${problem}`);
  const missing = Array.isArray(issue.missingCitations)
    ? issue.missingCitations
    : Array.isArray(issue.missingSources)
      ? issue.missingSources
      : [];
  if (missing.length > 0) parts.push(`Missing citations: ${missing.join(', ')}`);
  const cited = Array.isArray(issue.citedSources)
    ? issue.citedSources
    : Array.isArray(issue.sources)
      ? issue.sources
      : [];
  if (cited.length > 0) parts.push(`Cited sources: ${cited.join(', ')}`);
  const notes = issue.notes || issue.reason;
  if (notes) parts.push(`Notes: ${notes}`);
  if (parts.length > 0) return parts.join(' | ');
  try {
    return JSON.stringify(issue);
  } catch (_) {
    return String(issue);
  }
};

const EVIDENCE_RECOVERY_MAX_ATTEMPTS = 3;
const EVIDENCE_RECOVERY_BASE_DELAY_MS = 700;
const EVIDENCE_RECOVERY_MAX_QUERIES = 6;
const EVIDENCE_RECOVERY_PRIORITY_SCORE_MIN = 4;
const EVIDENCE_RECOVERY_MAX_FALLBACK_QUERIES = 2;

type EvidenceRecoveryCacheEntry = {
  text: string;
  sources: NormalizedSource[];
  timestamp: number;
};

type EvidenceRecoveryCache = Record<string, EvidenceRecoveryCacheEntry>;

type EvidenceRecoveryErrorCode =
  | 'threshold_unmet'
  | 'recovery_failed'
  | 'recovery_exhausted';

const EVIDENCE_RECOVERY_ERROR_TAXONOMY: Record<EvidenceRecoveryErrorCode, { severity: 'info' | 'warning' | 'error'; summary: string }> = {
  threshold_unmet: {
    severity: 'warning',
    summary: 'Evidence thresholds not met for address-like topic.'
  },
  recovery_failed: {
    severity: 'warning',
    summary: 'Evidence recovery search failed to return sources.'
  },
  recovery_exhausted: {
    severity: 'error',
    summary: 'Evidence recovery exhausted and thresholds remain unmet.'
  }
};

const loadEvidenceRecoveryCache = (): EvidenceRecoveryCache => {
  const stored = readEvidenceRecoveryCache();
  return stored && typeof stored === 'object' ? (stored as EvidenceRecoveryCache) : {};
};

const saveEvidenceRecoveryCache = (cache: EvidenceRecoveryCache) => {
  writeEvidenceRecoveryCache(cache);
};

const pruneEvidenceRecoveryCache = (cache: EvidenceRecoveryCache) => {
  const now = Date.now();
  const entries = Object.entries(cache)
    .filter(([_, entry]) => entry && typeof entry.timestamp === 'number' && now - entry.timestamp <= EVIDENCE_RECOVERY_CACHE_TTL_MS)
    .sort((a, b) => b[1].timestamp - a[1].timestamp)
    .slice(0, EVIDENCE_RECOVERY_MAX_CACHE_ENTRIES);
  return Object.fromEntries(entries);
};

const buildEvidenceRecoveryCacheKey = (provider: LLMProvider, topic: string, query: string) => {
  const normalizedQuery = query.toLowerCase().replace(/\s+/g, ' ').trim();
  const normalizedTopic = topic.toLowerCase().replace(/\s+/g, ' ').trim();
  const digest = hashString(`${provider}:${normalizedTopic}:${normalizedQuery}`);
  return `v2:${digest}`;
};

const createAbortError = (reason: string) => {
  const error = new Error(reason);
  (error as any).name = 'AbortError';
  return error;
};

const wait = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (!signal) {
    setTimeout(() => resolve(), ms);
    return;
  }
  if (signal.aborted) {
    reject(createAbortError('Run aborted'));
    return;
  }
  const timeout = setTimeout(() => {
    cleanup();
    resolve();
  }, ms);
  const onAbort = () => {
    clearTimeout(timeout);
    cleanup();
    reject(createAbortError('Run aborted'));
  };
  const cleanup = () => {
    signal.removeEventListener('abort', onAbort);
  };
  signal.addEventListener('abort', onAbort, { once: true });
});

const normalizeForMatch = (value: string) => {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
};

const estimateRecencyScore = (source: NormalizedSource) => {
  const now = new Date();
  const text = `${source.title || ''} ${source.snippet || ''} ${source.uri || ''}`;
  const isoMatches = text.match(/\b(19\d{2}|20\d{2})[-/](0[1-9]|1[0-2])[-/](0[1-9]|[12]\d|3[01])\b/g);
  if (isoMatches && isoMatches.length > 0) {
    const lastMatch = isoMatches[isoMatches.length - 1];
    const date = new Date(lastMatch.replace(/\//g, '-'));
    if (!Number.isNaN(date.getTime())) {
      const ageDays = Math.max(0, (now.getTime() - date.getTime()) / (1000 * 60 * 60 * 24));
      return clamp(1 - ageDays / (365 * 5), 0, 1);
    }
  }
  const yearMatches = text.match(/\b(19\d{2}|20\d{2})\b/g);
  if (yearMatches && yearMatches.length > 0) {
    const currentYear = now.getFullYear();
    const maxYear = Math.max(...yearMatches.map((value) => Number(value)).filter(Number.isFinite));
    if (Number.isFinite(maxYear)) {
      const boundedYear = Math.min(currentYear + 1, Math.max(1990, maxYear));
      const ageYears = Math.max(0, currentYear - boundedYear);
      return clamp(1 - ageYears / 10, 0, 1);
    }
  }
  return 0.5;
};

type ScoredSource = {
  source: NormalizedSource;
  sourceType: SourceTaxonomy;
  authorityScore: number;
  recencyScore: number;
  combinedScore: number;
};

const rankSourcesByAuthorityAndRecency = (sources: NormalizedSource[]) => {
  const scored: ScoredSource[] = sources.map((source) => {
    const sourceType = classifySourceType(source);
    const authorityScore = scoreAuthority(source);
    const recencyScore = estimateRecencyScore(source);
    const combinedScore = Math.round(authorityScore * 0.7 + recencyScore * 30);
    return { source, sourceType, authorityScore, recencyScore, combinedScore };
  });

  const bestByUri = new Map<string, ScoredSource>();
  for (const entry of scored) {
    const existing = bestByUri.get(entry.source.uri);
    if (!existing || entry.combinedScore > existing.combinedScore) {
      bestByUri.set(entry.source.uri, entry);
    }
  }

  return Array.from(bestByUri.values()).sort((a, b) => {
    if (b.combinedScore !== a.combinedScore) return b.combinedScore - a.combinedScore;
    if (b.authorityScore !== a.authorityScore) return b.authorityScore - a.authorityScore;
    return (a.source.domain || '').localeCompare(b.source.domain || '');
  });
};

const getSlotValue = (slots: Record<string, unknown>, key: string) =>
  Array.isArray(slots[key]) ? String(slots[key]?.[0] || '').trim() : '';

const buildJurisdictionFromSlots = (
  slots: Record<string, unknown>,
  addressLike: boolean,
  addressScope?: AddressScopeClassification
): Jurisdiction | undefined => {
  if (!addressLike) return undefined;
  const state = getSlotValue(slots, 'state');
  const county = getSlotValue(slots, 'countyPrimary') || getSlotValue(slots, 'county');
  const city = getSlotValue(slots, 'city');
  const hasAny = Boolean(state || county || city);
  const country = addressScope?.scope === 'non_us'
    ? (addressScope.country || 'non-US')
    : 'US';
  return hasAny
    ? {
        country,
        state: state || undefined,
        county: county || undefined,
        city: city || undefined
      }
    : country ? { country } : undefined;
};

const roundMetric = (value: number, digits = 3) => {
  const factor = Math.pow(10, digits);
  return Math.round(value * factor) / factor;
};

const SCALE_COMPATIBILITY_REPORT_PENALTY = 0.85;

const computeConfidenceQualityProxy = (
  sections: ReportSection[],
  primaryRecordCoverage?: PrimaryRecordCoverage,
  scaleCompatibilityIssues: ScaleCompatibilityIssue[] = []
): ConfidenceQualityMetrics => {
  const confidences = sections
    .map(section => (typeof section.confidence === 'number' ? section.confidence : null))
    .filter((value): value is number => Number.isFinite(value));
  if (confidences.length === 0) {
    return {
      averageSectionConfidence: 0,
      minSectionConfidence: 0,
      sectionsMeasured: 0,
      proxyScore: 0
    };
  }
  const average = confidences.reduce((sum, value) => sum + value, 0) / confidences.length;
  const min = Math.min(...confidences);
  const coveragePenalty = primaryRecordCoverage && !primaryRecordCoverage.complete ? 0.85 : 1;
  const scaleCompatibilityPenalty = scaleCompatibilityIssues.length > 0 ? SCALE_COMPATIBILITY_REPORT_PENALTY : 1;
  const proxyScore = clamp(average * coveragePenalty * scaleCompatibilityPenalty, 0, 1);
  return {
    averageSectionConfidence: roundMetric(average),
    minSectionConfidence: roundMetric(min),
    sectionsMeasured: confidences.length,
    coveragePenalty,
    scaleCompatibilityPenalty,
    proxyScore: roundMetric(proxyScore)
  };
};

const deriveParcelResolutionMetrics = (
  primaryRecordCoverage?: PrimaryRecordCoverage,
  addressLike?: boolean
): ParcelResolutionMetrics | undefined => {
  if (!addressLike) return undefined;
  const entry = primaryRecordCoverage?.entries?.find(item => item.recordType === 'assessor_parcel');
  if (!entry) {
    return {
      attempted: false,
      success: false,
      failureReason: 'not_attempted',
      derivedFrom: 'primary_record_coverage'
    };
  }
  const success = entry.status === 'covered';
  const attempted = entry.status !== 'unavailable';
  const failureReason = success
    ? undefined
    : entry.status === 'unavailable' || entry.status === 'restricted'
      ? 'data_unavailable'
      : entry.status === 'missing' || entry.status === 'partial' || entry.status === 'unknown'
        ? 'parcel_not_found'
        : undefined;

  return {
    attempted,
    success,
    method: success ? 'assessor' : undefined,
    ambiguity: false,
    failureReason,
    derivedFrom: 'primary_record_coverage'
  };
};

const buildEvidenceRecoveryQueries = (slots: Record<string, unknown>, addressDirectQueries: string[]) => {
  const addresses = Array.isArray(slots.address)
    ? slots.address.map(value => String(value || '').trim()).filter(Boolean)
    : [];
  const address = addresses[0] || '';
  const addressQuoted = address ? `"${address}"` : '';
  const city = Array.isArray(slots.city) ? String(slots.city[0] || '').trim() : '';
  const county = Array.isArray(slots.countyPrimary) ? String(slots.countyPrimary[0] || '').trim() : '';
  const state = Array.isArray(slots.state) ? String(slots.state[0] || '').trim() : '';
  const authorityPrimary = Array.isArray(slots.propertyAuthorityPrimary) ? String(slots.propertyAuthorityPrimary[0] || '').trim() : '';
  const authoritySecondary = Array.isArray(slots.propertyAuthoritySecondary) ? String(slots.propertyAuthoritySecondary[0] || '').trim() : '';

  const baseQueries = [
    `${county} ${authorityPrimary} parcel search`,
    `${county} ${authorityPrimary} property search`,
    `${county} assessor property card`,
    `${county} tax assessor parcel`,
    `${county} tax collector property`,
    `${county} recorder deed search`,
    `${county} GIS parcel map`,
    `${county} zoning GIS`,
    `${addressQuoted} ${authorityPrimary}`.trim(),
    `${addressQuoted} assessor`.trim(),
    `${addressQuoted} "property appraiser"`.trim(),
    `${addressQuoted} GIS parcel`.trim(),
    `${addressQuoted} parcel map site:.gov`.trim(),
    `${addressQuoted} property card site:.gov`.trim(),
    `${city ? `"${city}"` : ''} ${authoritySecondary} ${address}`.trim(),
    `${addressQuoted} ${city ? `"${city}"` : ''} ${state}`.trim()
  ].filter(Boolean);

  const openDataHints = getOpenDatasetHints(["parcel", "zoning", "permit", "code", "311", "911"]);
  const portalQueries = openDataHints.map((dataset) => `${dataset.portalUrl} "${dataset.title}"`);

  return uniqueList([...baseQueries, ...addressDirectQueries, ...portalQueries]);
};

const scoreEvidenceRecoveryQuery = (query: string) => {
  const lower = query.toLowerCase();
  let score = 0;
  if (lower.includes('assessor') || lower.includes('appraiser') || lower.includes('appraisal district')) score += 3;
  if (lower.includes('parcel') || lower.includes('property card')) score += 3;
  if (lower.includes('gis')) score += 3;
  if (lower.includes('tax') || lower.includes('collector')) score += 2;
  if (lower.includes('recorder') || lower.includes('clerk') || lower.includes('deed')) score += 2;
  if (lower.includes('zoning') || lower.includes('permit')) score += 1;
  if (lower.includes('site:.gov') || lower.includes('site:.us')) score += 2;
  return score;
};

const STATE_NAME_TO_CODE: Record<string, string> = {
  'alabama': 'AL',
  'alaska': 'AK',
  'arizona': 'AZ',
  'arkansas': 'AR',
  'california': 'CA',
  'colorado': 'CO',
  'connecticut': 'CT',
  'delaware': 'DE',
  'florida': 'FL',
  'georgia': 'GA',
  'hawaii': 'HI',
  'idaho': 'ID',
  'illinois': 'IL',
  'indiana': 'IN',
  'iowa': 'IA',
  'kansas': 'KS',
  'kentucky': 'KY',
  'louisiana': 'LA',
  'maine': 'ME',
  'maryland': 'MD',
  'massachusetts': 'MA',
  'michigan': 'MI',
  'minnesota': 'MN',
  'mississippi': 'MS',
  'missouri': 'MO',
  'montana': 'MT',
  'nebraska': 'NE',
  'nevada': 'NV',
  'new hampshire': 'NH',
  'new jersey': 'NJ',
  'new mexico': 'NM',
  'new york': 'NY',
  'north carolina': 'NC',
  'north dakota': 'ND',
  'ohio': 'OH',
  'oklahoma': 'OK',
  'oregon': 'OR',
  'pennsylvania': 'PA',
  'rhode island': 'RI',
  'south carolina': 'SC',
  'south dakota': 'SD',
  'tennessee': 'TN',
  'texas': 'TX',
  'utah': 'UT',
  'vermont': 'VT',
  'virginia': 'VA',
  'washington': 'WA',
  'west virginia': 'WV',
  'wisconsin': 'WI',
  'wyoming': 'WY',
  'district of columbia': 'DC'
};

const STATE_NAME_REGEX = new RegExp(
  `\\b(${Object.keys(STATE_NAME_TO_CODE).sort((a, b) => b.length - a.length).map((name) => name.replace(/\\s+/g, '\\\\s+')).join('|')})\\b`,
  'i'
);

const normalizeStateCode = (value: string) => {
  const trimmed = value.trim();
  if (trimmed.length === 2 && /^[a-z]{2}$/i.test(trimmed)) return trimmed.toUpperCase();
  const mapped = STATE_NAME_TO_CODE[trimmed.toLowerCase()];
  return mapped || '';
};

const extractLocationHint = (topic: string) => {
  const match = topic.match(/\b(?:of|in|from|near|around|outside|outside of)\s+([^,]+(?:,\s*[^,]+)?)$/i);
  return match ? match[1].trim() : topic.trim();
};

const stripZipFromStateToken = (value: string) => {
  const cleaned = value.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const tokens = cleaned.split(' ').filter(Boolean);
  if (tokens.length === 0) return cleaned;
  const last = tokens[tokens.length - 1];
  if (/^\d{5}(?:-\d{4})?$/.test(last)) {
    return tokens.slice(0, -1).join(' ');
  }
  return cleaned;
};

const STREET_SUFFIX_HINTS = new Set([
  'aly', 'ave', 'av', 'avenue', 'blvd', 'boulevard', 'cir', 'circle', 'ct', 'court',
  'dr', 'drive', 'expy', 'expressway', 'fwy', 'freeway', 'hwy', 'highway', 'ln', 'lane',
  'loop', 'pkwy', 'parkway', 'pl', 'place', 'plz', 'plaza', 'rd', 'road', 'sq', 'square',
  'st', 'street', 'ter', 'terrace', 'trl', 'trail', 'way'
]);

const extractTrailingCityFromAddressPrefix = (value: string) => {
  const cleaned = value.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const tokens = cleaned.split(' ').filter(Boolean);
  if (tokens.length < 3 || !/^\d+[a-z]?$/i.test(tokens[0])) return '';
  let suffixIndex = -1;
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i].toLowerCase().replace(/[^a-z]/g, '');
    if (STREET_SUFFIX_HINTS.has(token)) {
      suffixIndex = i;
    }
  }
  if (suffixIndex < 0 || suffixIndex >= tokens.length - 1) return '';
  const cityTokens = tokens
    .slice(suffixIndex + 1)
    .map((token) => token.replace(/^[^a-z]+/i, '').replace(/[^a-z.'-]+$/i, ''))
    .filter((token) => /^[a-z][a-z.'-]*$/i.test(token));
  if (cityTokens.length === 0 || cityTokens.length > 4) return '';
  return cityTokens.join(' ');
};

const normalizeCityCandidate = (value: string) => {
  const trailingCity = extractTrailingCityFromAddressPrefix(value);
  if (trailingCity) return trailingCity;
  const trimmed = value.trim().replace(/^[,\s]+|[,\s]+$/g, '');
  if (!trimmed || /^\d/.test(trimmed)) return '';
  return trimmed;
};

const parseCityState = (value: string): { city: string; state: string } => {
  const cleaned = value.replace(/\s+/g, ' ').trim();
  if (!cleaned) return { city: '', state: '' };

  const commaParts = cleaned.split(',').map(p => p.trim()).filter(Boolean);
  if (commaParts.length >= 2) {
    const stateToken = stripZipFromStateToken(commaParts[commaParts.length - 1]);
    const stateCandidate = normalizeStateCode(stateToken);
    if (stateCandidate) {
      const cityCandidate = commaParts.length >= 3
        ? commaParts[commaParts.length - 2]
        : commaParts[0];
      return { city: normalizeCityCandidate(cityCandidate), state: stateCandidate };
    }
  }

  const abbrMatch = cleaned.match(/^(.*)\s+([A-Za-z]{2})(?:\s+\d{5}(?:-\d{4})?)?$/);
  if (abbrMatch) {
    const stateCandidate = normalizeStateCode(abbrMatch[2]);
    if (stateCandidate) {
      return { city: normalizeCityCandidate(abbrMatch[1]), state: stateCandidate };
    }
  }

  const nameMatch = cleaned.match(new RegExp(`^(.*)\\s+${STATE_NAME_REGEX.source}(?:\\s+\\d{5}(?:-\\d{4})?)?$`, 'i'));
  if (nameMatch) {
    const stateCandidate = normalizeStateCode(nameMatch[2]);
    if (stateCandidate) {
      return { city: normalizeCityCandidate(nameMatch[1]), state: stateCandidate };
    }
  }

  return { city: '', state: '' };
};

const extractCityStateFromTopic = (topic: string) => {
  const hint = extractLocationHint(topic);
  const parsedHint = parseCityState(hint);
  if (parsedHint.city || parsedHint.state) return parsedHint;
  return parseCityState(topic);
};

const collectFindingsText = (findings: Array<{ content?: string }>) => {
  const combined = findings.map(f => f.content || '').join(' ');
  return normalizeForMatch(combined);
};

const extractSourceDomainsFromFindings = (findings: Array<{ rawSources?: any[] }>) => {
  const domains: string[] = [];
  findings.forEach((finding: any) => {
    const sources = Array.isArray(finding?.rawSources) ? finding.rawSources : [];
    sources.forEach((source: any) => {
      const uri = typeof source === 'string' ? source : source?.uri;
      const domain = normalizeDomain(uri || '');
      if (domain) domains.push(domain);
    });
  });
  return uniqueList(domains);
};

const collectRawSourcesFromFindings = (findings: Array<{ rawSources?: any[] }>) => {
  const out: Array<{ uri?: string; domain?: string; title?: string; snippet?: string }> = [];
  findings.forEach((finding: any) => {
    const sources = Array.isArray(finding?.rawSources) ? finding.rawSources : [];
    sources.forEach((source: any) => {
      if (typeof source === 'string') {
        out.push({ uri: source });
        return;
      }
      if (!source || typeof source !== 'object') return;
      out.push({
        uri: typeof source.uri === 'string' ? source.uri : undefined,
        domain: typeof source.domain === 'string' ? source.domain : undefined,
        title: typeof source.title === 'string' ? source.title : undefined,
        snippet: typeof source.snippet === 'string' ? source.snippet : undefined
      });
    });
  });
  return out;
};

const countNameVariantsUsed = (usedQueries: Set<string>, nameVariants: string[]) => {
  const normalizedQueries = Array.from(usedQueries).map(normalizeForMatch);
  const normalizedVariants = uniqueList(nameVariants.map(normalizeForMatch)).filter(Boolean);
  let matched = 0;
  normalizedVariants.forEach(variant => {
    if (normalizedQueries.some(query => query.includes(variant))) {
      matched += 1;
    }
  });
  return matched;
};

const evaluateVerticalExhaustion = (context: {
  topic: string;
  selectedVerticalIds: string[];
  nameVariants: string[];
  usedQueries: Set<string>;
  findings: Array<{ content?: string; rawSources?: any[] }>;
  addressLike: boolean;
  companyDomainHint?: string;
  brandDomainHint?: string;
}) => {
  const reasons: string[] = [];
  if (context.selectedVerticalIds.length === 0) {
    return { blockEarlyStop: false, reasons };
  }

  const findingsText = collectFindingsText(context.findings);
  const sourceDomains = extractSourceDomainsFromFindings(context.findings);
  const hasKeyword = (keywords: string[]) => keywords.some(keyword => findingsText.includes(keyword));
  const hasDomain = (domain?: string) => {
    if (!domain) return false;
    const normalized = normalizeDomain(domain);
    return sourceDomains.some(d => d === normalized || d.endsWith(`.${normalized}`));
  };

  if (context.selectedVerticalIds.includes('individual')) {
    const profileKeywords = [
      'official website',
      'biography',
      'profile',
      'interview',
      'instagram',
      'facebook',
      'linkedin',
      'tiktok',
      'youtube',
      'twitter',
      'x.com'
    ];
    const profileDomainHints = [
      'instagram.com',
      'facebook.com',
      'linkedin.com',
      'tiktok.com',
      'youtube.com',
      'x.com',
      'twitter.com'
    ];
    const employmentKeywords = [
      'employed',
      'employment',
      'works at',
      'worked at',
      'working at',
      'job title',
      'occupation',
      'position',
      'ceo',
      'founder',
      'president',
      'director',
      'manager',
      'engineer',
      'consultant',
      'attorney',
      'professor',
      'teacher',
      'nurse',
      'doctor',
      'researcher',
      'analyst'
    ];
    const employmentFound = hasKeyword(employmentKeywords);
    const profileSignalsFound = hasKeyword(profileKeywords)
      || sourceDomains.some((domain) => profileDomainHints.some((hint) => domain === hint || domain.endsWith(`.${hint}`)));
    const variantTarget = context.nameVariants.length === 0 ? 0 : Math.min(5, context.nameVariants.length);
    const variantsUsed = countNameVariantsUsed(context.usedQueries, context.nameVariants);
    if (!employmentFound && !profileSignalsFound && variantTarget > 0) {
      reasons.push(`Individual: no profile signals found; ${variantsUsed}/${variantTarget} name variants attempted.`);
    } else if (!employmentFound && !profileSignalsFound && variantTarget === 0) {
      reasons.push('Individual: no employment/profile signal found.');
    }
  }

  if (context.selectedVerticalIds.includes('corporation')) {
    const corpKeywords = [
      'headquarters',
      'founded',
      'incorporated',
      'revenue',
      'funding',
      'subsidiary',
      'executive team',
      'ceo',
      'cfo',
      'annual report',
      '10-k',
      'ownership',
      'acquired'
    ];
    const domainHit = hasDomain(context.companyDomainHint);
    if (!domainHit && !hasKeyword(corpKeywords)) {
      reasons.push('Corporation: missing leadership/financials/ownership signals.');
    }
  }

  if (context.selectedVerticalIds.includes('product')) {
    const productKeywords = [
      'datasheet',
      'manual',
      'spec',
      'specification',
      'price',
      'msrp',
      'firmware',
      'release notes',
      'features'
    ];
    const domainHit = hasDomain(context.brandDomainHint);
    if (!domainHit && !hasKeyword(productKeywords)) {
      reasons.push('Product: missing specs/pricing/support signals.');
    }
  }

  if (context.selectedVerticalIds.includes('location')) {
    const locationKeywords = context.addressLike
      ? ['parcel', 'assessor', 'tax collector', 'property card', 'assessment']
      : ['population', 'city council', 'mayor', 'zoning', 'budget', 'county', 'police', 'crime rate'];
    if (!hasKeyword(locationKeywords)) {
      reasons.push('Location: missing governance or parcel/assessment signals.');
    }
  }

  if (context.selectedVerticalIds.includes('event')) {
    const eventKeywords = [
      'timeline',
      'official report',
      'press release',
      'aftermath',
      'casualties',
      'sequence of events',
      'investigation'
    ];
    if (!hasKeyword(eventKeywords)) {
      reasons.push('Event: missing timeline or primary source signals.');
    }
  }

  if (context.selectedVerticalIds.includes('technical_concept')) {
    const technicalKeywords = [
      'implementation',
      'github',
      'benchmark',
      'performance',
      'paper',
      'arxiv',
      'api',
      'tutorial'
    ];
    if (!hasKeyword(technicalKeywords)) {
      reasons.push('Technical concept: missing implementation or academic signals.');
    }
  }

  if (context.selectedVerticalIds.includes('nontechnical_concept')) {
    const nontechnicalKeywords = [
      'definition',
      'origin',
      'etymology',
      'theory',
      'critique',
      'history',
      'movement'
    ];
    if (!hasKeyword(nontechnicalKeywords)) {
      reasons.push('Non-technical concept: missing definition or historical signals.');
    }
  }

  if (context.selectedVerticalIds.includes('creative_work')) {
    const creativeKeywords = [
      'plot',
      'ending',
      'review',
      'box office',
      'director',
      'author',
      'cast',
      'release'
    ];
    if (!hasKeyword(creativeKeywords)) {
      reasons.push('Creative work: missing reception or plot/credit signals.');
    }
  }

  if (context.selectedVerticalIds.includes('reception')) {
    const receptionKeywords = [
      'review',
      'reviews',
      'rating',
      'ratings',
      'critic',
      'critics',
      'audience',
      'sentiment',
      'award',
      'awards',
      'score',
      'metacritic',
      'rottentomatoes',
      'goodreads',
      'imdb'
    ];
    if (!hasKeyword(receptionKeywords)) {
      reasons.push('Reception: missing review, ratings, or awards signals.');
    }
  }

  if (context.selectedVerticalIds.includes('medical_subject')) {
    const medicalKeywords = [
      'symptoms',
      'treatment',
      'clinical',
      'prevalence',
      'mortality',
      'guidelines',
      'diagnosis'
    ];
    if (!hasKeyword(medicalKeywords)) {
      reasons.push('Medical subject: missing clinical or treatment signals.');
    }
  }

  if (context.selectedVerticalIds.includes('legal_matter')) {
    const legalKeywords = [
      'statute',
      'regulation',
      'case',
      'holding',
      'jurisdiction',
      'opinion',
      'legal analysis'
    ];
    if (!hasKeyword(legalKeywords)) {
      reasons.push('Legal matter: missing statutory or case-law signals.');
    }
  }

  return { blockEarlyStop: reasons.length > 0, reasons };
};

type WeightedVertical = { id: string; weight: number; reason?: string };
type TacticPackEntry = {
  verticalId: string;
  verticalLabel: string;
  subtopicId: string;
  subtopicLabel: string;
  methodId: string;
  methodLabel: string;
  expanded: Array<{
    id: string;
    template: string;
    query: string;
    slots: Record<string, string>;
    unresolvedSlots: string[];
    verticalId: string;
    subtopicId: string;
    methodId: string;
    provenance?: any[];
    verticalLabel: string;
    subtopicLabel: string;
    methodLabel: string;
  }>;
};

type ClassificationSummary = {
  verticals: WeightedVertical[];
  selected: WeightedVertical[];
  confidence: number;
  isUncertain: boolean;
  notes?: string;
};

type ExhaustionTracker = {
  rounds: ExhaustionMetrics[];
  seenQueries: Set<string>;
  seenSources: Set<string>;
  seenDomains: Set<string>;
};

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

const recordExhaustionRound = (
  tracker: ExhaustionTracker,
  label: string,
  queries: string[],
  sources: string[]
) => {
  const uniqueQueries = uniqueList(queries);
  const newQueries = uniqueQueries.filter(q => !tracker.seenQueries.has(q));
  const queryNoveltyRatio = newQueries.length / Math.max(1, uniqueQueries.length);

  const uniqueSources = uniqueList(sources);
  const newSources = uniqueSources.filter(s => !tracker.seenSources.has(s));
  const uniqueDomains = uniqueList(uniqueSources.map(src => normalizeDomain(src)).filter(Boolean));
  const newDomains = uniqueDomains.filter(d => !tracker.seenDomains.has(d));

  const domainGain = newDomains.length / Math.max(1, uniqueDomains.length);
  const sourceGain = newSources.length / Math.max(1, uniqueSources.length);
  const diminishingReturnsScore = clamp(
    1 - (0.4 * domainGain + 0.3 * sourceGain + 0.3 * clamp(queryNoveltyRatio, 0, 1)),
    0,
    1
  );

  const metrics: ExhaustionMetrics = {
    round: tracker.rounds.length + 1,
    label,
    totalQueries: queries.length,
    uniqueQueries: uniqueQueries.length,
    queryNoveltyRatio,
    newDomains: newDomains.length,
    totalDomains: tracker.seenDomains.size + newDomains.length,
    newSources: newSources.length,
    totalSources: tracker.seenSources.size + newSources.length,
    diminishingReturnsScore
  };

  newQueries.forEach(q => tracker.seenQueries.add(q));
  newSources.forEach(s => tracker.seenSources.add(s));
  newDomains.forEach(d => tracker.seenDomains.add(d));
  tracker.rounds.push(metrics);

  return metrics;
};

const computeExhaustionScore = (metrics: ExhaustionMetrics) => {
  const noveltyScore = clamp(1 - metrics.queryNoveltyRatio, 0, 1);
  const domainScore = clamp(1 - metrics.newDomains / Math.max(1, metrics.totalDomains), 0, 1);
  const sourceScore = clamp(1 - metrics.newSources / Math.max(1, metrics.totalSources), 0, 1);
  return clamp(
    0.5 * metrics.diminishingReturnsScore + 0.2 * noveltyScore + 0.15 * domainScore + 0.15 * sourceScore,
    0,
    1
  );
};

const formatWeightedVerticals = (verticals: WeightedVertical[]) => {
  return verticals.map(v => `${v.id} (${v.weight.toFixed(2)})`).join(', ');
};

const extractDomainFromTopic = (topic: string) => {
  const match = topic.match(/([a-z0-9-]+\.)+[a-z]{2,}/i);
  if (!match) return '';
  const raw = match[0].toLowerCase();
  return raw.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
};

const extractCityFromTopic = (topic: string) => {
  const parsed = extractCityStateFromTopic(topic);
  return parsed.city || '';
};

const extractCountyFromTopic = (topic: string) => {
  const match = topic.match(/([a-zA-Z\\s]+)\\s+county\\b/i);
  return match ? match[0].trim() : '';
};

const extractStateFromTopic = (topic: string) => {
  const parsed = extractCityStateFromTopic(topic);
  return parsed.state || '';
};

type MetroExpansion = {
  id: string;
  label: string;
  state: string;
  cityAliases: string[];
  cities: string[];
  coreCounties: string[];
  outerCounties: string[];
};

const METRO_EXPANSIONS: MetroExpansion[] = [
  {
    id: 'dallas_fort_worth',
    label: 'Dallas-Fort Worth-Arlington',
    state: 'TX',
    cityAliases: [
      'dallas',
      'fort worth',
      'arlington',
      'plano',
      'irving',
      'garland',
      'frisco',
      'mckinney',
      'denton',
      'richardson',
      'lewisville',
      'mesquite',
      'carrollton',
      'grand prairie'
    ],
    cities: [
      'Dallas',
      'Fort Worth',
      'Arlington',
      'Plano',
      'Irving',
      'Garland',
      'Frisco',
      'McKinney',
      'Denton',
      'Richardson',
      'Lewisville',
      'Mesquite',
      'Carrollton',
      'Grand Prairie'
    ],
    coreCounties: [
      'Dallas',
      'Tarrant',
      'Collin',
      'Denton',
      'Ellis',
      'Hunt',
      'Johnson',
      'Kaufman',
      'Parker',
      'Rockwall',
      'Wise'
    ],
    outerCounties: [
      'Erath',
      'Navarro',
      'Palo Pinto',
      'Hood',
      'Somervell'
    ]
  }
];

const MAX_CITY_EXPANSION = 14;
const MAX_COUNTY_EXPANSION = 18;

const formatCityName = (city: string) => {
  return city.trim();
};

const formatCountyWithState = (county: string, state: string) => {
  if (!county) return '';
  const base = /\\bcounty\\b/i.test(county) ? county : `${county} County`;
  if (!state) return base;
  const normalized = base.toLowerCase();
  if (normalized.includes(`, ${state.toLowerCase()}`) || normalized.endsWith(` ${state.toLowerCase()}`)) {
    return base;
  }
  return `${base}, ${state}`;
};

const findMetroExpansion = (city: string, state: string) => {
  if (!city || !state) return undefined;
  const normalizedCity = normalizeForMatch(city);
  return METRO_EXPANSIONS.find(metro =>
    metro.state === state && metro.cityAliases.includes(normalizedCity)
  );
};

const buildGeoExpansion = (city: string, state: string, county: string) => {
  const metro = findMetroExpansion(city, state);
  const primaryCity = city ? formatCityName(city) : '';
  const primaryCounty = county ? formatCountyWithState(county, state) : '';
  const metroCities = (metro?.cities || []).map(name => formatCityName(name));
  const coreCounties = (metro?.coreCounties || []).map(name => formatCountyWithState(name, state));
  const regionCounties = uniqueList([
    ...(metro?.coreCounties || []),
    ...(metro?.outerCounties || [])
  ]).map(name => formatCountyWithState(name, state));

  const metroCityList = uniqueList([primaryCity, ...metroCities].filter(Boolean)).slice(0, MAX_CITY_EXPANSION);
  const metroCountyList = uniqueList([primaryCounty || coreCounties[0], ...coreCounties].filter(Boolean)).slice(0, MAX_COUNTY_EXPANSION);
  const regionCountyList = uniqueList([primaryCounty || coreCounties[0], ...regionCounties].filter(Boolean)).slice(0, MAX_COUNTY_EXPANSION);

  return {
    primaryCity,
    metroCities: metroCityList,
    primaryCounty: primaryCounty || (coreCounties[0] || ''),
    metroCounties: metroCountyList,
    regionCounties: regionCountyList
  };
};

const buildPropertyAuthorityTerms = (state: string) => {
  if (state === 'TX') {
    return {
      primary: ['"central appraisal district"'],
      secondary: ['"appraisal district"', '"tax assessor-collector"']
    };
  }
  return {
    primary: ['"assessor"'],
    secondary: ['"property appraiser"', '"tax collector"', '"recorder of deeds"']
  };
};

const normalizeHandle = (topic: string) => {
  const cleaned = topic.toLowerCase().replace(/[^a-z0-9]/g, '');
  return cleaned.length >= 3 ? cleaned.slice(0, 24) : '';
};

const buildSlotValues = (
  topic: string,
  nameVariants: string[],
  addressLike: boolean,
  understanding?: QueryUnderstanding,
  subject?: string
) => {
  // Templates are filled with the extracted subject/entities, never the whole question.
  // Address topics keep the address itself (it is already an entity).
  const rawTopic = topic.trim();
  const cleaned = addressLike ? rawTopic : ((subject || '').trim() || rawTopic);
  const ent = understanding?.entities || {};
  const pick = (value?: string) => (value && value.trim() ? [value.trim()] : [cleaned]);
  const addressVariants = addressLike ? uniqueList(normalizeAddressVariants(cleaned)) : [];
  const addressSlotValues = addressLike
    ? (addressVariants.length > 0 ? addressVariants : [cleaned])
    : [];
  const topicVariants = addressLike
    ? (addressSlotValues.length > 0 ? addressSlotValues : [cleaned])
    : [cleaned];
  const domain = extractDomainFromTopic(rawTopic);
  const city = (ent.city || '').trim() || extractCityFromTopic(rawTopic);
  const county = (ent.county || '').trim() || extractCountyFromTopic(rawTopic);
  const stateRaw = (ent.state || '').trim();
  const state = (/^[A-Za-z]{2}$/.test(stateRaw) ? stateRaw.toUpperCase() : '') || extractStateFromTopic(rawTopic);
  const geoExpansion = buildGeoExpansion(city, state, county);
  const propertyAuthorityTerms = buildPropertyAuthorityTerms(state);
  const handle = normalizeHandle(cleaned);
  const names = nameVariants.length > 0 ? nameVariants : pick(ent.person);
  const alternatives = (understanding?.alternatives || []).filter(a => a.toLowerCase() !== cleaned.toLowerCase());
  const countyValue = county ? [formatCountyWithState(county, state)] : [];
  const countyPrimary = geoExpansion.primaryCounty ? [geoExpansion.primaryCounty] : countyValue;
  const countyMetro = geoExpansion.metroCounties.length > 0 ? geoExpansion.metroCounties : countyPrimary;
  const countyRegion = geoExpansion.regionCounties.length > 0 ? geoExpansion.regionCounties : countyMetro;
  const cityMetro = geoExpansion.metroCities.length > 0 ? geoExpansion.metroCities : (city ? [city] : []);
  const cityExpanded = cityMetro;

  return {
    topic: topicVariants,
    name: names,
    handle: handle ? [handle] : [],
    hometown: city ? [city] : [],
    company: pick(ent.company),
    companyDomain: domain ? [domain] : [],
    product: pick(ent.product),
    brandDomain: domain ? [domain] : [],
    city: city ? [city] : [],
    cityExpanded,
    cityMetro,
    county: countyPrimary,
    countyPrimary,
    countyMetro,
    countyRegion,
    countyExpanded: countyRegion,
    propertyAuthorityPrimary: propertyAuthorityTerms.primary,
    propertyAuthoritySecondary: propertyAuthorityTerms.secondary,
    address: addressSlotValues,
    event: pick(ent.event),
    concept: pick(ent.concept),
    alternative: alternatives,
    opposingConcept: [],
    title: pick(ent.title),
    condition: pick(ent.condition),
    drug: ent.drug ? [ent.drug] : [],
    law: pick(ent.law),
    statuteCitation: [],
    billName: [],
    caseName: pick(ent.caseName || ent.law),
    opposing: [],
    legalAction: [],
    state: state ? [state] : [],
    stateOrCountry: state ? [state] : []
  };
};

const buildAddressDirectQueries = (slots: Record<string, unknown>) => {
  const addresses = Array.isArray(slots.address)
    ? slots.address.map(value => String(value || '').trim()).filter(Boolean)
    : [];
  if (addresses.length === 0) return [];
  const city = Array.isArray(slots.city) ? String(slots.city[0] || '') : '';
  const county = Array.isArray(slots.countyPrimary) ? String(slots.countyPrimary[0] || '') : '';
  const state = Array.isArray(slots.state) ? String(slots.state[0] || '') : '';
  const authorityPrimary = Array.isArray(slots.propertyAuthorityPrimary) ? String(slots.propertyAuthorityPrimary[0] || '') : '';
  const authoritySecondary = Array.isArray(slots.propertyAuthoritySecondary) ? String(slots.propertyAuthoritySecondary[0] || '') : '';

  return uniqueList(addresses.flatMap((address) => {
    const addressQuoted = `"${address}"`;
    return [
      `${addressQuoted} "property search"`,
      `${addressQuoted} "property card"`,
      `${addressQuoted} parcel`,
      `${addressQuoted} "parcel map"`,
      `${addressQuoted} zoning`,
      `${addressQuoted} permits`,
      `${addressQuoted} "code violations"`,
      `${addressQuoted} "tax records"`,
      `${addressQuoted} "assessment history"`,
      `${addressQuoted} GIS`,
      `${city ? `"${city}"` : ''} ${authorityPrimary} ${address}`.trim(),
      `${county ? `"${county}"` : ''} ${authorityPrimary} ${address}`.trim(),
      `${county ? `"${county}"` : ''} ${authoritySecondary} ${address}`.trim(),
      `${addressQuoted} ${city ? `"${city}"` : ''} ${state}`.trim()
    ];
  })).filter(Boolean);
};

const buildTacticPacks = (
  taxonomy: { verticals: any[] },
  selectedVerticalIds: string[],
  slots: Record<string, unknown>,
  relevantSubtopics?: Set<string>
) => {
  const packs: TacticPackEntry[] = [];
  const expandedAll: TacticPackEntry['expanded'] = [];
  const useRelevance = Boolean(relevantSubtopics && relevantSubtopics.size > 0);
  const relevantVerticals = new Set(Array.from(relevantSubtopics || []).map(key => key.split(':')[0]));

  for (const vertical of taxonomy.verticals || []) {
    if (!selectedVerticalIds.includes(vertical.id) && !(useRelevance && relevantVerticals.has(vertical.id))) continue;
    for (const subtopic of vertical.subtopics || []) {
      if (useRelevance && !relevantSubtopics!.has(`${vertical.id}:${subtopic.id}`)) continue;
      const expandedForSubtopic: TacticPackEntry['expanded'] = [];
      for (const method of subtopic.methods || []) {
        const expanded = expandTacticTemplates(method.tactics || [], slots, { allowUnresolved: false });
        const hydrated = expanded.map((item) => ({
          ...item,
          verticalId: vertical.id,
          subtopicId: subtopic.id,
          methodId: method.id,
          verticalLabel: vertical.label,
          subtopicLabel: subtopic.label,
          methodLabel: method.label || method.id
        }));
        expandedForSubtopic.push(...hydrated);
      }
      if (expandedForSubtopic.length > 0) {
        const entry: TacticPackEntry = {
          verticalId: vertical.id,
          verticalLabel: vertical.label,
          subtopicId: subtopic.id,
          subtopicLabel: subtopic.label,
          methodId: expandedForSubtopic[0].methodId,
          methodLabel: expandedForSubtopic[0].methodLabel,
          expanded: expandedForSubtopic
        };
        packs.push(entry);
        expandedAll.push(...expandedForSubtopic);
      }
    }
  }

  return { packs, expandedAll };
};

const normalizeClassification = (
  raw: any,
  validIds: Set<string>,
  fallbackHints: string[]
): ClassificationSummary => {
  const rawVerticals = Array.isArray(raw?.verticals) ? raw.verticals : [];
  let verticals: WeightedVertical[] = rawVerticals
    .map((entry: any) => ({
      id: String(entry?.id || '').trim(),
      weight: Number(entry?.weight),
      reason: typeof entry?.reason === 'string' ? entry.reason : undefined
    }))
    .filter(v => v.id && validIds.has(v.id));

  if (verticals.length === 0) {
    const fallback = fallbackHints.filter(id => validIds.has(id));
    verticals = fallback.length > 0
      ? fallback.map(id => ({ id, weight: 1 / fallback.length }))
      : [{ id: 'general_discovery', weight: 1 }];
  }

  const sum = verticals.reduce((acc, v) => acc + (Number.isFinite(v.weight) ? v.weight : 0), 0);
  if (sum <= 0) {
    const uniform = 1 / verticals.length;
    verticals = verticals.map(v => ({ ...v, weight: uniform }));
  } else {
    verticals = verticals.map(v => ({ ...v, weight: v.weight / sum }));
  }

  verticals.sort((a, b) => b.weight - a.weight);

  const top = verticals[0];
  const second = verticals[1];
  const confidence = clamp(
    typeof raw?.confidence === 'number' ? raw.confidence : top.weight,
    0,
    1
  );
  const isUncertain =
    raw?.isUncertain === true ||
    confidence < 0.6 ||
    top.weight < 0.5 ||
    (second ? top.weight - second.weight < 0.1 : false);

  let selected = verticals.filter(v => v.weight >= 0.25 || (top && top.weight - v.weight <= 0.15 && v.weight >= 0.1));
  if (selected.length === 0) selected = [top];
  if (selected.length > 1) selected = selected.filter(v => v.id !== 'general_discovery');
  if (selected.length === 0) selected = [top];

  return {
    verticals,
    selected,
    confidence,
    isUncertain,
    notes: typeof raw?.notes === 'string' ? raw.notes : undefined
  };
};

const buildVerticalSeedSectors = (
  selected: WeightedVertical[],
  verticalLabels: Map<string, string>,
  topic: string,
  sectorWeights: PriorityWeights['sector']
) => {
  return selected.map((vertical) => {
    const label = verticalLabels.get(vertical.id) || vertical.id;
    const queryTemplate = VERTICAL_SEED_QUERIES[vertical.id] || '{topic} overview';
    const initialQuery = queryTemplate.replace('{topic}', topic);
    const baseWeight = typeof vertical.weight === 'number' ? vertical.weight : 0.3;
    const seedBase = typeof sectorWeights?.verticalSeedBase === 'number' ? sectorWeights.verticalSeedBase : 0.3;
    return {
      name: `Vertical: ${label}`,
      focus: `Vertical branch: ${label}`,
      initialQuery,
      priority: Math.max(0, Math.min(1, baseWeight + seedBase))
    };
  });
};

const dedupeParagraphs = (text: string) => {
  const parts = text.split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    if (seen.has(part)) continue;
    seen.add(part);
    out.push(part);
  }
  return out.join('\n\n');
};

const DEFAULT_METHOD_AUDIT = "Deep Drill Protocol: 3-Stage Recursive Verification.";
const INDIVIDUAL_SOURCE_CLASS_MINIMUMS = {
  official: 1,
  news: 1,
  social: 1
} as const;


const buildNarrativeMessage = (phase: string, decision: string, action: string, outcome?: string) => {
  const parts = [phase, `Decision: ${decision}`, `Action: ${action}`];
  if (outcome) parts.push(`Outcome: ${outcome}`);
  return parts.join(' | ');
};

type KnowledgeBase = {
  domains: string[];
  methods: string[];
  lastUpdated: number;
};

const loadKnowledgeBase = (): KnowledgeBase => {
  const parsed = readKnowledgeBaseRaw();
  if (parsed && typeof parsed === 'object') {
    return {
      domains: Array.isArray((parsed as any).domains) ? (parsed as any).domains : [],
      methods: Array.isArray((parsed as any).methods) ? (parsed as any).methods : [],
      lastUpdated: typeof (parsed as any).lastUpdated === 'number' ? (parsed as any).lastUpdated : Date.now()
    };
  }
  return { domains: [], methods: [], lastUpdated: Date.now() };
};

const saveKnowledgeBase = (kb: KnowledgeBase) => {
  writeKnowledgeBaseRaw(kb);
};

export const useOverseer = () => {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [report, setReport] = useState<FinalReport | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [findings, setFindings] = useState<Finding[]>([]);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [operatorSnapshot, setOperatorSnapshot] = useState<OperatorSnapshot>(() => emptyOperatorSnapshot());
  const [operatorPhaseCards, setOperatorPhaseCards] = useState<OperatorPhaseCard[]>(() => emptyPhaseCards());
  const [operatorExplainability, setOperatorExplainability] = useState<OperatorExplainabilityEvent[]>([]);
  const [sourceLearningUpdate, setSourceLearningUpdate] = useState<SourceLearningStats[] | null>(null);
  const [operatorTuning, setOperatorTuning] = useState<OperatorTuning>(() => defaultOperatorTuning());
  const [runError, setRunError] = useState<RunError | null>(null);
  // Verification checkpoint (gate 2): set while the run is paused waiting for the user's decision.
  const [checkpoint, setCheckpoint] = useState<VerificationCheckpointPrompt | null>(null);
  const checkpointResolverRef = useRef<((decision: CheckpointDecision) => void) | null>(null);
  const resolveCheckpoint = useCallback((decision: 'approve' | 'stop') => {
    checkpointResolverRef.current?.(decision);
  }, []);
  
  const findingsRef = useRef<Finding[]>([]);
  const runVersionRef = useRef(0);
  const runIdRef = useRef<string | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const isRunningRef = useRef(false);
  const operatorTuningRef = useRef<OperatorTuning>(defaultOperatorTuning());
  const queuedOperatorTuningRef = useRef<OperatorTuning | null>(null);
  const phaseBudgetUsageRef = useRef<{ phase05: number; phase2b: number; phase3b: number }>({ phase05: 0, phase2b: 0, phase3b: 0 });

  useEffect(() => {
    try {
      const parsed = readSkillsRaw();
      if (Array.isArray(parsed)) setSkills(parsed as Skill[]);
    } catch (e) {
      console.error("Failed to load skills", e);
    }
  }, []);

  useEffect(() => {
    isRunningRef.current = isRunning;
  }, [isRunning]);

  useEffect(() => {
    operatorTuningRef.current = operatorTuning;
  }, [operatorTuning]);

  const queueExplainability = useCallback((text: string) => {
    setOperatorExplainability((prev) => {
      const next = [...prev, { id: generateId(), timestamp: Date.now(), text }];
      return next.slice(-80);
    });
  }, []);

  const setPhaseCardState = useCallback((phase: OperatorPhaseCard["phase"], updates: Partial<OperatorPhaseCard>) => {
    setOperatorPhaseCards((prev) => prev.map((card) => (
      card.phase === phase ? { ...card, ...updates } : card
    )));
  }, []);

  const updateOperatorTuningLive = useCallback((
    nextTuning: Partial<OperatorTuning>,
    options?: { disruptive?: boolean }
  ) => {
    const merged = normalizeOperatorTuning({ ...operatorTuningRef.current, ...nextTuning });
    const current = operatorTuningRef.current;
    const budgetCutBelowUsage =
      merged.phaseBudgets.phase05 < phaseBudgetUsageRef.current.phase05
      || merged.phaseBudgets.phase2b < phaseBudgetUsageRef.current.phase2b
      || merged.phaseBudgets.phase3b < phaseBudgetUsageRef.current.phase3b;
    const newBlockAdded = merged.sourcePolicy.blocked.some((domain) => !current.sourcePolicy.blocked.includes(domain));
    const disruptive = options?.disruptive || budgetCutBelowUsage || newBlockAdded;
    if (isRunningRef.current && disruptive) {
      queuedOperatorTuningRef.current = merged;
      queueExplainability('queued disruptive tuning update for next checkpoint');
      return;
    }
    queuedOperatorTuningRef.current = null;
    operatorTuningRef.current = merged;
    setOperatorTuning(merged);
    queueExplainability('applied live operator tuning update');
  }, [queueExplainability]);

  const appendLog = (agentId: string, agentName: string, message: string, type: LogEntry['type'] = 'info') => {
    setLogs(prev => [...prev, {
      id: generateId(),
      timestamp: Date.now(),
      agentId,
      agentName,
      message,
      type
    }]);
  };

  const applyAgentUpdate = (id: string, updates: Partial<Agent>) => {
    setAgents(prev => prev.map(a => a.id === id ? { ...a, ...updates } : a));
  };

  const appendAgent = (agent: Agent) => {
    setAgents(prev => [...prev, agent]);
  };

  const logResetEvent = (input: { reason: string; runId: string | null; cancellationStatus: string }) => {
    console.info('[Overseer] run reset', input);
  };

  const resetRun = useCallback((reason = 'user_reset') => {
    const activeRunId = runIdRef.current;
    const controller = abortControllerRef.current;
    let cancellationStatus = 'no-controller';
    if (controller) {
      if (!controller.signal.aborted) {
        controller.abort(reason);
      }
      cancellationStatus = controller.signal.aborted ? 'aborted' : 'pending';
    }
    logResetEvent({ reason, runId: activeRunId, cancellationStatus });
    runVersionRef.current += 1;
    abortControllerRef.current = null;
    runIdRef.current = null;
    setIsRunning(false);
    isRunningRef.current = false;
    setAgents([]);
    setLogs([]);
    setReport(null);
    setRunError(null);
    setFindings([]);
    setCheckpoint(null);
    checkpointResolverRef.current = null;
    setOperatorSnapshot(emptyOperatorSnapshot());
    setOperatorPhaseCards(emptyPhaseCards());
    setOperatorExplainability([]);
    setSourceLearningUpdate(null);
    findingsRef.current = [];
    phaseBudgetUsageRef.current = { phase05: 0, phase2b: 0, phase3b: 0 };
    queuedOperatorTuningRef.current = null;
    resetUsageLedger(null);
    const runStartedAt = Date.now();
    const runMetrics: RunMetrics = {};
  }, []);

  /** Show a previously saved report (history) without running anything. */
  const showSavedReport = useCallback((saved: FinalReport) => {
    resetRun('open_saved_report');
    setReport(saved);
  }, [resetRun]);

  // Swap the shown report without resetting the run (a Places refresh on a saved report).
  const replaceReport = useCallback((next: FinalReport) => {
    setReport(next);
  }, []);

  const startResearch = useCallback(async (
    topic: string,
    provider: LLMProvider,
    apiKey: string,
    runConfig?: RunConfig & { modelOverrides?: ModelOverrides; operatorTuning?: OperatorTuning; sourceLearning?: SourceLearningStats[] }
  ) => {
    const previousRunId = runIdRef.current;
    const previousController = abortControllerRef.current;
    if (previousController && !previousController.signal.aborted) {
      previousController.abort('new_run');
      logResetEvent({
        reason: 'new_run',
        runId: previousRunId,
        cancellationStatus: previousController.signal.aborted ? 'aborted' : 'pending'
      });
    }

    const runVersion = runVersionRef.current + 1;
    runVersionRef.current = runVersion;
    const runId = generateId();
    runIdRef.current = runId;
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const { signal } = controller;

    const isActive = () => runVersionRef.current === runVersion && !signal.aborted;
    const ensureActive = () => {
      if (!isActive()) {
        throw createAbortError('Run aborted');
      }
    };
    const runSafely = async <T,>(promise: Promise<T>) => {
      ensureActive();
      const result = await promise;
      ensureActive();
      return result;
    };

    const addressLike = isAddressLike(topic);
    const addressRedactionPatterns = buildAddressRedactionPatterns(topic);
    const allowEvidenceRecoveryCache = !addressLike;
    const initialOperatorTuning = normalizeOperatorTuning(runConfig?.operatorTuning || operatorTuningRef.current);
    operatorTuningRef.current = initialOperatorTuning;
    setOperatorTuning(initialOperatorTuning);
    const sourceLearningSeed = Array.isArray(runConfig?.sourceLearning) ? runConfig.sourceLearning : [];
    const sourceLearningByDomain = new Map(sourceLearningSeed.map((entry) => [entry.domain, entry]));

    // Agents whose searches all failed. They stay FAILED even if a later step tries to mark them
    // COMPLETE, and their "complete" log lines are shown as errors.
    const failedAgentIds = new Map<string, string>();
    const addLog = (agentId: string, agentName: string, message: string, type: LogEntry['type'] = 'info') => {
      if (!isActive()) return;
      if (type === 'success' && failedAgentIds.has(agentId)) {
        message = `FAILED: ${failedAgentIds.get(agentId)} (${message})`;
        type = 'error';
      }
      const safeMessage = redactSensitiveTextWithPatterns(message, addressRedactionPatterns);
      appendLog(agentId, agentName, safeMessage, type);
    };
    const updateAgent = (id: string, updates: Partial<Agent>) => {
      if (!isActive()) return;
      if (updates.status === AgentStatus.COMPLETE && failedAgentIds.has(id)) {
        applyAgentUpdate(id, {
          ...updates,
          status: AgentStatus.FAILED,
          reasoning: [`Search failed: ${failedAgentIds.get(id)}`, ...(updates.reasoning || [])]
        });
        return;
      }
      applyAgentUpdate(id, updates);
    };
    const addAgent = (agent: Agent) => {
      if (!isActive()) return;
      appendAgent(agent);
    };
    const setReportSafe = (nextReport: FinalReport | null) => {
      if (!isActive()) return;
      setReport(nextReport);
    };
    const setIsRunningSafe = (value: boolean) => {
      if (runVersionRef.current !== runVersion) return;
      isRunningRef.current = value;
      setIsRunning(value);
    };
    const pushFinding = (finding: Finding | any) => {
      if (!isActive()) return;
      findingsRef.current.push(finding);
    };

    setIsRunningSafe(true);
    setAgents([]);
    setLogs([]);
    setReport(null);
    setRunError(null);
    setCheckpoint(null);
    checkpointResolverRef.current = null;
    resetUsageLedger(runId);
    resetOpenAISearchDedupe();
    resetGeminiSearchDedupe();
    setFindings([]);
    setOperatorSnapshot(emptyOperatorSnapshot());
    setOperatorPhaseCards(emptyPhaseCards());
    setOperatorExplainability([]);
    setSourceLearningUpdate(null);
    findingsRef.current = [];
    phaseBudgetUsageRef.current = { phase05: 0, phase2b: 0, phase3b: 0 };
    queuedOperatorTuningRef.current = null;
    resetPortalErrorMetrics();
    const runStartedAt = Date.now();
    const runMetrics: RunMetrics = {};
    const evidenceGateDecisions: EvidenceGateDecision[] = [];
    let preSynthesisGatePassed: boolean | null = null;
    let postSynthesisGatePassed: boolean | null = null;

    const resolveNumber = (value: any, fallback: number) => {
      const n = Number(value);
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
    };
    const envMin = resolveNumber(process.env.MIN_AGENT_COUNT, MIN_AGENT_COUNT);
    const envMax = resolveNumber(process.env.MAX_AGENT_COUNT, MAX_AGENT_COUNT);
    const envMaxMethod = resolveNumber(process.env.MAX_METHOD_AGENTS, MAX_METHOD_AGENTS);
    const envMaxExternalCalls = resolveNumber(process.env.MAX_EXTERNAL_CALLS_PER_RUN, MAX_EXTERNAL_CALLS_PER_RUN);
    const envLatencyBudgetMs = resolveNumber(process.env.RUN_TOTAL_TIME_BUDGET_MS, RUN_TOTAL_TIME_BUDGET_MS);
    const envEstimatedCallLatencyMs = resolveNumber(process.env.ESTIMATED_CALL_LATENCY_MS, DEFAULT_ESTIMATED_CALL_LATENCY_MS);

    const minAgents = Math.max(1, resolveNumber(runConfig?.minAgents, envMin));
    const maxAgents = Math.max(minAgents, resolveNumber(runConfig?.maxAgents, envMax));
    const maxMethodAgents = Math.max(1, resolveNumber(runConfig?.maxMethodAgents, envMaxMethod));
    const forceExhaustion = runConfig?.forceExhaustion === true;
    const minRounds = Math.max(1, resolveNumber(runConfig?.minRounds, MIN_SEARCH_ROUNDS));
    const maxRounds = Math.max(minRounds, resolveNumber(runConfig?.maxRounds, MAX_SEARCH_ROUNDS));
    const earlyStopDiminishingScore = clamp(
      Number.isFinite(Number(runConfig?.earlyStopDiminishingScore))
        ? Number(runConfig?.earlyStopDiminishingScore)
        : EARLY_STOP_DIMINISHING_SCORE,
      0,
      1
    );
    const earlyStopNoveltyRatio = clamp(
      Number.isFinite(Number(runConfig?.earlyStopNoveltyRatio))
        ? Number(runConfig?.earlyStopNoveltyRatio)
        : EARLY_STOP_NOVELTY_RATIO,
      0,
      1
    );
    const earlyStopNewDomains = Math.max(0, resolveNumber(runConfig?.earlyStopNewDomains, EARLY_STOP_NEW_DOMAINS));
    const earlyStopNewSources = Math.max(0, resolveNumber(runConfig?.earlyStopNewSources, EARLY_STOP_NEW_SOURCES));
    const estimatedCallLatencyMs = Math.max(500, resolveNumber(runConfig?.estimatedCallLatencyMs, envEstimatedCallLatencyMs));
    const resolvePriorityWeights = (input?: PriorityWeights) => {
      const methodDefaults = DEFAULT_PRIORITY_WEIGHTS.method;
      const sectorDefaults = DEFAULT_PRIORITY_WEIGHTS.sector;
      const methodInput = input?.method || {};
      const sectorInput = input?.sector || {};
      const clampWeight = (value: unknown, fallback: number) => {
        const n = Number(value);
        if (!Number.isFinite(n)) return fallback;
        return clamp(n, 0, 1);
      };
      return {
        method: {
          llm_method_discovery: clampWeight(methodInput.llm_method_discovery, methodDefaults.llm_method_discovery),
          address_direct: clampWeight(methodInput.address_direct, methodDefaults.address_direct),
          knowledge_base_method: clampWeight(methodInput.knowledge_base_method, methodDefaults.knowledge_base_method),
          knowledge_base_domain: clampWeight(methodInput.knowledge_base_domain, methodDefaults.knowledge_base_domain),
          method_template_fallback: clampWeight(methodInput.method_template_fallback, methodDefaults.method_template_fallback)
        },
        sector: {
          subtopicBoost: clampWeight(sectorInput.subtopicBoost, sectorDefaults.subtopicBoost),
          verticalSeedBase: clampWeight(sectorInput.verticalSeedBase, sectorDefaults.verticalSeedBase),
          rawSectorBase: clampWeight(sectorInput.rawSectorBase, sectorDefaults.rawSectorBase),
          fallback: clampWeight(sectorInput.fallback, sectorDefaults.fallback)
        }
      };
    };
    const priorityWeights = resolvePriorityWeights(runConfig?.priorityWeights);
    const modelOverrides = runConfig?.modelOverrides;
    const requestOptions = { signal };
    const knowledgeBase = loadKnowledgeBase();
    let evidenceRecoveryCache = allowEvidenceRecoveryCache
      ? pruneEvidenceRecoveryCache(loadEvidenceRecoveryCache())
      : {};
    const usedQueries = new Set<string>();
    const methodCandidateQueries: string[] = [];
    const methodQuerySources = new Map<string, string[]>();
    const methodQueryMeta = new Map<string, { source: string; verticalId?: string; subtopicId?: string; methodId?: string; tacticId?: string; template?: string }>();
    const exhaustionTracker: ExhaustionTracker = {
      rounds: [],
      seenQueries: new Set<string>(),
      seenSources: new Set<string>(),
      seenDomains: new Set<string>()
    };
    const taxonomy = getResearchTaxonomy();
    const taxonomySummary = summarizeTaxonomy(taxonomy);
    const taxonomySummaryForClassifier = taxonomy.verticals
      .filter(v => v.id !== SYSTEM_TEST_VERTICAL_ID)
      .map(v => ({
        id: v.id,
        label: v.label,
        description: v.description,
        blueprintFields: v.blueprintFields,
        subtopics: (v.subtopics || []).map(sub => ({ id: sub.id, label: sub.label, description: sub.description }))
      }));
    const verticalLabels = new Map(taxonomy.verticals.map(v => [v.id, v.label]));
    let taxonomyProposalBudget = Math.min(4, maxAgents);
    let taxonomyGrowthQueue = Promise.resolve();

    const METHOD_QUERY_PRIORITY: Record<string, number> = {
      llm_method_discovery: priorityWeights.method.llm_method_discovery,
      address_direct: priorityWeights.method.address_direct,
      knowledge_base_method: priorityWeights.method.knowledge_base_method,
      knowledge_base_domain: priorityWeights.method.knowledge_base_domain,
      method_template_fallback: priorityWeights.method.method_template_fallback
    };

    const extractSiteDomain = (query: string) => {
      const match = query.match(/\bsite:([^\s]+)/i);
      if (!match?.[1]) return "";
      return match[1].toLowerCase().replace(/^www\./, "");
    };

    const scoreMethodQuery = (query: string) => {
      const tuning = operatorTuningRef.current;
      const meta = methodQueryMeta.get(query);
      const base = METHOD_QUERY_PRIORITY[meta?.source || 'method_template_fallback']
        ?? METHOD_QUERY_PRIORITY.method_template_fallback;
      const quotedBonus = query.includes('"') ? 0.05 : 0;
      const domain = extractSiteDomain(query);
      const preferredWeight = getPolicyWeightForDomain(tuning.sourcePolicy.preferred, domain);
      const suppressedWeight = getPolicyWeightForDomain(tuning.sourcePolicy.suppressed, domain);
      const historicalBoost = domain ? clamp01((sourceLearningByDomain.get(domain)?.citationSurvivalRate || 0) * 0.15) : 0;
      const domainBias = (1 - tuning.explorationRatio) * tuning.preferredDomainWeight;
      const policyBoost = domainBias * (preferredWeight + historicalBoost);
      const policyPenalty = domainBias * suppressedWeight;
      return base + quotedBonus + policyBoost - policyPenalty;
    };

    const performanceBudget = {
      maxExternalCalls: envMaxExternalCalls,
      latencyBudgetMs: envLatencyBudgetMs
    };
    const performanceState = {
      externalCallsUsed: 0,
      externalCallBudgetExceeded: false,
      latencyBudgetExceeded: false
    };
    let openDataPortalDataGaps: DataGap[] = [];
    let cityProfileDataGaps: DataGap[] = [];
    // Full open-data record sets, attached to the report as downloads (never sampled).
    const openDataAttachments: OpenDataAttachment[] = [];

    const registerMethodQuery = (
      query: string,
      meta: { source: string; verticalId?: string; subtopicId?: string; methodId?: string; tacticId?: string; template?: string }
    ) => {
      const trimmed = query.trim();
      if (!trimmed) return;
      if (!methodQueryMeta.has(trimmed)) {
        methodQueryMeta.set(trimmed, meta);
      }
    };
    
    // --- 0. INITIALIZATION ---
    const overseerId = INITIAL_OVERSEER_ID;
    const overseer: Agent = {
      id: overseerId,
      name: 'Overseer Alpha',
      type: AgentType.OVERSEER,
      status: AgentStatus.THINKING,
      task: 'Orchestrate Deep Drill Protocol',
      reasoning: ['Initializing...', 'Loading Skill Matrix...'],
      findings: []
    };
    addAgent(overseer);
    const classifyPhaseCard = (phaseText: string): OperatorPhaseCard["phase"] | null => {
      if (/PHASE 0\.5/i.test(phaseText)) return "0.5";
      if (/PHASE 2B/i.test(phaseText)) return "2B";
      if (/PHASE 2/i.test(phaseText)) return "2";
      if (/PHASE 3B/i.test(phaseText)) return "3B";
      if (/PHASE 4/i.test(phaseText)) return "4";
      return null;
    };

    const applyCheckpointTuning = (checkpoint: "phase05" | "phase2" | "phase3b" | "phase4") => {
      if (queuedOperatorTuningRef.current) {
        operatorTuningRef.current = queuedOperatorTuningRef.current;
        setOperatorTuning(queuedOperatorTuningRef.current);
        queuedOperatorTuningRef.current = null;
        queueExplainability(`applied queued tuning at ${checkpoint} checkpoint`);
      }
      queueExplainability(`checkpoint reached: ${checkpoint}`);
    };

    const updateSnapshot = (input: Partial<OperatorSnapshot>) => {
      const elapsed = Date.now() - runStartedAt;
      const current = operatorTuningRef.current;
      setOperatorSnapshot((prev) => ({
        ...prev,
        elapsedMs: elapsed,
        callsBudget: performanceBudget.maxExternalCalls,
        callsUsed: performanceState.externalCallsUsed,
        blockedSources: prev.blockedSources,
        ...input,
        authoritativeRatio: clamp01(Number(input.authoritativeRatio ?? prev.authoritativeRatio)),
        preferredHitRate: clamp01(Number(input.preferredHitRate ?? prev.preferredHitRate)),
        citationSurvivalRate: clamp01(Number(input.citationSurvivalRate ?? prev.citationSurvivalRate)),
        phase: input.phase || prev.phase || "idle",
        stopReason: input.stopReason ?? prev.stopReason
      }));
      if (current.validationStrictness === "strict") {
        // minor no-op branch to keep strictness visible in runtime path
      }
    };

    const logOperator = (
      phase: string,
      decision: string,
      action: string,
      outcome?: string,
      type: LogEntry['type'] = 'info'
    ) => {
      addLog(overseerId, overseer.name, buildNarrativeMessage(phase, decision, action, outcome), type);
      const phaseCard = classifyPhaseCard(phase);
      if (phaseCard) {
        const elapsedMs = Date.now() - runStartedAt;
        const status = type === "success" ? "complete" : type === "warning" ? "stopped" : "running";
        setPhaseCardState(phaseCard, { status, elapsedMs, reason: outcome || action });
      }
      queueExplainability(`${phase}: ${decision} -> ${action}${outcome ? ` (${outcome})` : ""}`);
      updateSnapshot({ phase, stopReason: type === "warning" ? outcome || action : undefined });
    };
    // Rate-limit retries of calls without an agent log of their own (planner, red team, synthesis)
    // show in the overseer log.
    setRateLimitLogger((line) => addLog(overseerId, overseer.name, line, 'warning'));

    type DeepResearchResult = {
      text: string;
      sources: NormalizedSource[];
      skipped?: boolean;
      skipReason?: 'latency_budget' | 'external_call_budget';
      errors?: string[];
      failedSearches?: number;
      totalSearches?: number;
      failed?: boolean;
      /** Claims pulled from this agent's search results (claim ledger). */
      claims?: any[];
      /** The agent's search results alone (its findings text is re-rendered when claim statuses change). */
      level1Text?: string;
    };
    const agentOutcomes = { ran: 0, failed: 0 };
    // One claim ledger per run: claims, cited-page checks and neutral searches shared by all agents.
    const claimLedger = new ClaimLedger();
    const runSourceUris = new Set<string>();
    const runSourceDomains = new Set<string>();

    const formatGuardDetail = (phase: string, query?: string) => {
      if (!query) return phase;
      const trimmed = query.length > 90 ? `${query.slice(0, 87)}...` : query;
      return `${phase} | ${trimmed}`;
    };

    const canUseExternalCall = (_phase: string, _query?: string) => {
      const tuning = operatorTuningRef.current;
      const queryDomain = typeof _query === "string"
        ? ((_query.match(/\bsite:([^\s]+)/i)?.[1] || "").toLowerCase().replace(/^www\./, ""))
        : "";
      if (queryDomain && isBlockedByPolicy(tuning.sourcePolicy.blocked, queryDomain)) {
        return { allowed: false, reason: 'external_call_budget', detail: `blocked domain policy: ${queryDomain}` };
      }
      const getPhaseBudgetKey = (phase: string): "phase05" | "phase2b" | "phase3b" | null => {
        if (/PHASE 0\.5/i.test(phase)) return "phase05";
        if (/PHASE 2B/i.test(phase)) return "phase2b";
        if (/PHASE 3B/i.test(phase)) return "phase3b";
        return null;
      };
      const phaseBudgetKey = getPhaseBudgetKey(_phase);
      if (phaseBudgetKey) {
        const used = phaseBudgetUsageRef.current[phaseBudgetKey];
        const limit = tuning.phaseBudgets[phaseBudgetKey];
        if (used >= limit) {
          return { allowed: false, reason: 'external_call_budget', detail: `${phaseBudgetKey} budget exhausted (${used}/${limit})` };
        }
        phaseBudgetUsageRef.current[phaseBudgetKey] = used + 1;
      }
      performanceState.externalCallsUsed += 1;
      updateSnapshot({});
      return { allowed: true, reason: null, detail: undefined };
    };

    const markAgentSkipped = (agentId: string, agentName: string, reason: 'latency_budget' | 'external_call_budget', phase: string, query?: string) => {
      const detail = formatGuardDetail(phase, query);
      if (reason === 'latency_budget') {
        performanceState.latencyBudgetExceeded = true;
      }
      if (reason === 'external_call_budget') {
        performanceState.externalCallBudgetExceeded = true;
      }
      updateAgent(agentId, {
        status: AgentStatus.SKIPPED,
        reasoning: [`performance guardrail: ${reason}`, detail]
      });
      addLog(agentId, agentName, `Skipped external call (${reason}).`, 'warning');
    };

    let performDeepResearchFn: typeof performDeepResearchOpenAI | typeof performDeepResearchGemini | null = null;
    const recentCallLatencies: number[] = [];

    const runDeepResearchWithGuards = async (
      agentId: string,
      agentName: string,
      phase: string,
      focus: string,
      query: string,
      logFn: (msg: string) => void,
      options?: { modelOverrides?: ModelOverrides; role?: ModelRole; l1Role?: ModelRole; l2Role?: ModelRole; signal?: AbortSignal }
    ): Promise<DeepResearchResult> => {
      const guard = canUseExternalCall(phase, query);
      if (!guard.allowed) {
        markAgentSkipped(agentId, agentName, guard.reason, phase, query);
        return { text: '', sources: [], skipped: true, skipReason: guard.reason };
      }
      if (!performDeepResearchFn) {
        throw new Error('performDeepResearch not initialized');
      }
      const startedAt = Date.now();
      const result = await runSafely(performDeepResearchFn(
        agentName,
        focus,
        query,
        logFn,
        // (H) no agent launches verification searches: unconfirmed facts are pooled per round
        { researchQuestion: topic, claimLedger, poolNeutralChecks: true, ...options }
      )) as DeepResearchResult;
      agentOutcomes.ran += 1;
      (result?.sources || []).forEach((src: any) => {
        if (!src?.uri) return;
        runSourceUris.add(src.uri);
        const domain = normalizeDomain(src.uri);
        if (domain) runSourceDomains.add(domain);
      });
      updateSnapshot({ newSources: runSourceUris.size, newDomains: runSourceDomains.size });
      const errors = Array.isArray(result?.errors) ? result.errors : [];
      if (errors.length > 0 && (!result.sources || result.sources.length === 0)) {
        // Zero sources because the calls failed: this agent did not complete its job.
        const cause = errors[errors.length - 1];
        failedAgentIds.set(agentId, cause);
        agentOutcomes.failed += 1;
        updateAgent(agentId, { status: AgentStatus.FAILED, reasoning: [`Search failed: ${cause}`] });
        addLog(agentId, agentName, `FAILED: ${errors.length} search ${plural(errors.length, 'call')} failed and no sources were found. Cause: ${cause}`, 'error');
        result.failed = true;
      } else if (errors.length > 0) {
        addLog(agentId, agentName, `${errors.length} of ${result.totalSearches ?? '?'} search ${plural(result.totalSearches ?? '?', 'call')} failed; continuing with ${result.sources.length} ${plural(result.sources.length, 'source')} from the rest. Last error: ${errors[errors.length - 1]}`, 'warning');
      }
      const elapsed = Date.now() - startedAt;
      if (Number.isFinite(elapsed) && elapsed > 0) {
        recentCallLatencies.push(elapsed);
        if (recentCallLatencies.length > 12) {
          recentCallLatencies.shift();
        }
      }
      return result as DeepResearchResult;
    };

    const estimateCallLatencyMs = () => {
      if (recentCallLatencies.length === 0) return estimatedCallLatencyMs;
      const sorted = [...recentCallLatencies].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      const median = sorted.length % 2 === 1
        ? sorted[mid]
        : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
      return Math.max(500, median);
    };

    const planBudgetedCalls = <T,>(input: {
      candidates: Array<{ item: T; priority: number; label?: string }>;
      phase: string;
      minSpacingMs: number;
      maxSpacingMs: number;
      deadlineMs?: number;
    }) => {
      const estimatedMs = Math.max(750, estimateCallLatencyMs());
      const ordered = [...input.candidates].sort((a, b) => {
        if (b.priority !== a.priority) return b.priority - a.priority;
        return 0;
      });
      const allowed = ordered;
      const skipped: Array<{ item: T; priority: number; label?: string }> = [];
      const spacingMs = allowed.length > 1
        ? clamp(Math.floor(estimatedMs * 0.35), input.minSpacingMs, input.maxSpacingMs)
        : 0;
      return {
        allowed,
        skipped,
        spacingMs,
        remainingMs: Number.POSITIVE_INFINITY,
        estimatedMs,
        limitingReason: null
      };
    };

    const recordEvidenceGate = (
      stage: EvidenceGateDecision['stage'],
      input: Omit<EvidenceGateDecision, 'stage' | 'recordedAt'>
    ) => {
      const status = input.status || (input.passed ? 'clear' : 'soft_fail');
      const decision: EvidenceGateDecision = {
        stage,
        status,
        passed: input.passed,
        reasons: input.reasons && input.reasons.length > 0 ? input.reasons : undefined,
        metrics: input.metrics,
        recordedAt: new Date().toISOString()
      };
      evidenceGateDecisions.push(decision);
      const stageLabel = stage.replace(/_/g, ' ').toUpperCase();
      const reasonText = decision.reasons?.slice(0, 2).join(' | ');
      logOperator(
        `EVIDENCE GATE: ${stageLabel}`,
        decision.passed ? 'gate clear' : 'soft-fail',
        decision.metrics ? `sources ${decision.metrics.totalSources ?? 'n/a'}` : 'capture gate decision',
        reasonText,
        decision.passed ? 'success' : 'warning'
      );
    };
    logOperator('PHASE 0: INIT', 'start run', 'initialize providers + taxonomy', `topic "${topic}"`, 'action');
    let failureContext = 'run initialization';
    try {
      if (isSystemTestTopic(topic)) {
        logOperator(
          'PHASE 0: SYSTEM TEST',
          'detected test phrase',
          'bypass external LLM and run smoke flow',
          `vertical ${SYSTEM_TEST_VERTICAL_ID}`,
          'success'
        );

        const testSource = {
          uri: 'https://example.com/system-test',
          title: 'System Test Source',
          domain: 'example.com',
          provider: 'system',
          kind: 'web'
        };
        const testFinding: Finding = {
          source: 'System Test Researcher',
          content: 'System test search executed with minimal tokens.',
          confidence: 1,
          url: testSource.uri
        };

        const researcherId = generateId();
        const researcher: Agent = {
          id: researcherId,
          name: 'System Test Researcher',
          type: AgentType.RESEARCHER,
          status: AgentStatus.SEARCHING,
          task: 'System test search',
          reasoning: [`Test phrase: ${SYSTEM_TEST_PHRASE}`],
          findings: [],
          parentId: overseerId
        };
        addAgent(researcher);
        addLog(researcherId, researcher.name, 'Deployed for system test.', 'info');
        await wait(60, signal);
        updateAgent(researcherId, {
          status: AgentStatus.COMPLETE,
          findings: [testFinding],
          reasoning: ['Completed minimal token search.']
        });
        addLog(researcherId, researcher.name, 'System test search complete.', 'success');
        pushFinding({ ...testFinding, rawSources: [testSource] } as any);

        const criticId = generateId();
        const critic: Agent = {
          id: criticId,
          name: 'System Test Critic',
          type: AgentType.CRITIC,
          status: AgentStatus.ANALYZING,
          task: 'System test critique',
          reasoning: ['Validate minimal agent coverage.'],
          findings: [],
          parentId: overseerId
        };
        addAgent(critic);
        addLog(criticId, critic.name, 'Running critique pass.', 'info');
        await wait(40, signal);
        updateAgent(criticId, {
          status: AgentStatus.COMPLETE,
          reasoning: ['No gaps detected in system test.']
        });
        addLog(criticId, critic.name, 'Critique complete.', 'success');

        const synthesizerId = generateId();
        const synthesizer: Agent = {
          id: synthesizerId,
          name: 'System Test Synthesizer',
          type: AgentType.SYNTHESIZER,
          status: AgentStatus.THINKING,
          task: 'System test synthesis',
          reasoning: ['Compile system test report.'],
          findings: [],
          parentId: overseerId
        };
        addAgent(synthesizer);
        addLog(synthesizerId, synthesizer.name, 'Synthesizing system test report.', 'info');
        await wait(40, signal);
        updateAgent(synthesizerId, {
          status: AgentStatus.COMPLETE,
          reasoning: ['Report ready.']
        });
        addLog(synthesizerId, synthesizer.name, 'Synthesis complete.', 'success');

        const agentSummary = 'Agents spawned: Overseer Alpha, System Test Researcher, System Test Critic, System Test Synthesizer.';
        setReportSafe({
          title: 'System Test Report',
          summary: `System test mode executed. ${agentSummary}`,
          sections: [
            {
              title: 'System Test Summary',
              content: `Test phrase detected. Vertical ${SYSTEM_TEST_VERTICAL_ID} selected. ${agentSummary}`,
              sources: [testSource.uri]
            }
          ],
          visualizations: [],
          provenance: {
            totalSources: 1,
            methodAudit: 'System test run'
          },
          schemaVersion: 1,
          runCost: getUsageSnapshot(),
          query: topic,
          completedAt: Date.now()
        });

        updateAgent(overseerId, { status: AgentStatus.COMPLETE });
        logOperator(
          'PHASE 0: SYSTEM TEST',
          'complete',
          'deliver system test report',
          'minimal token path executed',
          'success'
        );
        setIsRunningSafe(false);
        return;
      }
      if (provider === 'openai') {
        initializeOpenAI(apiKey);
      } else {
        initializeGemini(apiKey);
      }

      const generateSectorAnalysis = provider === 'openai' ? generateSectorAnalysisOpenAI : generateSectorAnalysisGemini;
      performDeepResearchFn = provider === 'openai' ? performDeepResearchOpenAI : performDeepResearchGemini;
      const critiqueAndFindGaps = provider === 'openai' ? critiqueAndFindGapsOpenAI : critiqueAndFindGapsGemini;
      const synthesizeGrandReport = provider === 'openai' ? synthesizeGrandReportOpenAI : synthesizeGrandReportGemini;
      const extractResearchMethods = provider === 'openai' ? extractResearchMethodsOpenAI : extractResearchMethodsGemini;
      const validateReport = provider === 'openai' ? validateReportOpenAI : validateReportGemini;
      const proposeTaxonomyGrowth = provider === 'openai' ? proposeTaxonomyGrowthOpenAI : proposeTaxonomyGrowthGemini;
      const classifyResearchVertical = provider === 'openai' ? classifyResearchVerticalOpenAI : classifyResearchVerticalGemini;
      const planOpenDataSources = provider === 'openai' ? planOpenDataSourcesOpenAI : planOpenDataSourcesGemini;

      const validVerticalIds = new Set(taxonomy.verticals.map(v => v.id));
      const hintVerticals = inferVerticalHints(topic);
      let classificationRaw = await runSafely(classifyResearchVertical({
        topic,
        taxonomySummary: taxonomySummaryForClassifier,
        hintVerticalIds: hintVerticals
      }, modelOverrides, requestOptions));
      if (classificationRaw?.error) {
        // The very first AI call failed: nothing after it can work. Stop now with the real cause.
        failureContext = 'planning call (classification)';
        throw new Error(String(classificationRaw.error));
      }
      let classification = normalizeClassification(classificationRaw, validVerticalIds, hintVerticals);
      let understanding = parseQueryUnderstanding(classificationRaw, topic);
      const weightSummary = classification.verticals.map(v => `${v.id}:${v.weight.toFixed(2)}`).join(', ') || 'none';
      const selectedSummary = classification.selected.map(v => `${v.id}:${v.weight.toFixed(2)}`).join(', ') || 'none';
      logOperator(
        'PHASE 0: VERTICAL CLASSIFICATION',
        `select ${selectedSummary}${classification.isUncertain ? ' (uncertain)' : ''}`,
        `weights ${weightSummary}`,
        `confidence ${classification.confidence.toFixed(2)}`,
        'action'
      );

      if (classification.isUncertain) {
        // Discovery runs the planner's own direct searches (fixed templates are never sent as searches).
        const discoveryQueries = uniqueList(understanding.searchQueries).slice(0, Math.min(2, maxMethodAgents));

        if (discoveryQueries.length > 0) {
          logOperator(
            'PHASE 0B: GENERAL DISCOVERY',
            'reduce classification uncertainty',
            `spawn ${discoveryQueries.length} ${plural(discoveryQueries.length, 'scout')}`,
            `queries ${discoveryQueries.join(' | ')}`,
            'action'
          );
          const discoveryTexts: string[] = [];
          for (let i = 0; i < discoveryQueries.length; i++) {
            ensureActive();
            const query = discoveryQueries[i];
            const agentId = generateId();
            const agent: Agent = {
              id: agentId,
              name: `General Discovery ${i + 1}`,
              type: AgentType.RESEARCHER,
              status: AgentStatus.SEARCHING,
              task: 'General discovery',
              reasoning: [`Discovery query: ${query}`],
              findings: [],
              parentId: overseerId
            };
            addAgent(agent);
            addLog(agentId, agent.name, `Deployed for: ${query}`, 'info');

            const result = await runDeepResearchWithGuards(
              agentId,
              agent.name,
              'PHASE 0B: GENERAL DISCOVERY',
              'General discovery',
              query,
              (msg) => addLog(agentId, agent.name, msg, 'info'),
              { modelOverrides, signal, claimCheck: false } as any
            );
            if (result.skipped) {
              usedQueries.add(query);
              continue;
            }

            updateAgent(agentId, {
              status: AgentStatus.COMPLETE,
              reasoning: [`Indexed ${result.sources.length} ${plural(result.sources.length, 'source')}`, `Data Volume: ${result.text.length} chars`]
            });
            addLog(agentId, agent.name, `General Discovery Complete. Sources Vetted: ${result.sources.length}`, 'success');
            usedQueries.add(query);
            if (result.text) discoveryTexts.push(result.text);
          }

          // Full discovery text goes to the classifier (no truncation).
          const contextText = discoveryTexts.join('\n');
          if (contextText.trim()) {
            classificationRaw = await runSafely(classifyResearchVertical({
              topic,
              taxonomySummary: taxonomySummaryForClassifier,
              hintVerticalIds: hintVerticals,
              contextText
            }, modelOverrides, requestOptions));
            classification = normalizeClassification(classificationRaw, validVerticalIds, hintVerticals);
            const reparsed = parseQueryUnderstanding(classificationRaw, topic);
            if (reparsed.subject || reparsed.relevantSubtopics.length > 0) understanding = reparsed;
            const reweightSummary = classification.verticals.map(v => `${v.id}:${v.weight.toFixed(2)}`).join(', ') || 'none';
            const reselectedSummary = classification.selected.map(v => `${v.id}:${v.weight.toFixed(2)}`).join(', ') || 'none';
            logOperator(
              'PHASE 0B: RECLASSIFY',
              `select ${reselectedSummary}${classification.isUncertain ? ' (uncertain)' : ''}`,
              `weights ${reweightSummary}`,
              `confidence ${classification.confidence.toFixed(2)}`,
              'action'
            );
          }
        }
      }

      const selectedVerticals = classification.selected;
      const selectedVerticalIds = selectedVerticals.map(v => v.id);

      // --- QUERY UNDERSTANDING: subject + entities drive every search template ---
      let searchSubject = addressLike ? topic.trim() : understanding.subject;
      if (!searchSubject) {
        searchSubject = heuristicSubject(topic);
        logOperator(
          'PHASE 0: QUERY UNDERSTANDING',
          'planner returned no subject',
          'derive subject from the request text',
          `subject "${searchSubject}" (heuristic; searches may be less precise)`,
          'warning'
        );
      }
      const relevantSubtopicSet = new Set(
        understanding.relevantSubtopics.filter(key => {
          const [vId, sId] = key.split(':');
          return taxonomy.verticals.some(v => v.id === vId && (v.subtopics || []).some(sub => sub.id === sId));
        })
      );
      const entitySummary = Object.entries(understanding.entities).map(([k, v]) => `${k}=${v}`).join(', ') || 'none';
      logOperator(
        'PHASE 0: QUERY UNDERSTANDING',
        `subject "${searchSubject}" · type ${understanding.questionType}${understanding.timeSensitive ? ' · time-sensitive' : ''}`,
        `entities ${entitySummary}${understanding.alternatives.length > 0 ? ` · compare ${understanding.alternatives.join(' vs ')}` : ''}`,
        relevantSubtopicSet.size > 0
          ? `relevant subtopics ${Array.from(relevantSubtopicSet).join(', ')}`
          : 'planner marked no subtopics relevant; using every subtopic of the selected verticals',
        relevantSubtopicSet.size > 0 ? 'action' : 'warning'
      );
      if (understanding.ambiguityNote) {
        logOperator(
          'PHASE 0: QUERY UNDERSTANDING',
          'request is ambiguous',
          'research the readings below; the report should separate them',
          understanding.ambiguityNote,
          'warning'
        );
      }
      const personTopic = understanding.entities.person || (addressLike ? topic : searchSubject);
      const nameVariants = selectedVerticalIds.includes('individual') ? buildPersonNameVariants(personTopic) : [];
      const personNameHint = selectedVerticalIds.includes('individual') ? extractLikelyPersonName(personTopic) : '';
      const blueprintSelections = selectedVerticalIds.map(id => {
        const vertical = taxonomy.verticals.find(v => v.id === id);
        return {
          id,
          label: vertical?.label || id,
          fields: vertical?.blueprintFields || []
        };
      });

      if (selectedVerticals.length > 1) {
        logOperator(
          'PHASE 0: HYBRID BRANCHING',
          'multiple verticals selected',
          'prepare parallel subtopic packs',
          `verticals ${selectedVerticalIds.join(' + ')}`,
          'action'
        );
      }

      if (blueprintSelections.length > 0) {
        const blueprintSummary = blueprintSelections
          .map(b => `${b.label}: ${b.fields.join(', ') || 'no fields'}`)
          .join(' | ');
        logOperator(
          'PHASE 0: BLUEPRINT',
          'load expected fields',
          `fields ${blueprintSummary}`,
          `verticals ${selectedVerticalIds.join(', ') || 'none'}`,
          'info'
        );
      }

      if (nameVariants.length > 0) {
        logOperator(
          'PHASE 0: NAME VARIANTS',
          'expand person aliases',
          'generate search variants',
          `variants ${nameVariants.join(' | ')}`,
          'info'
        );
      }

      const slotValues = buildSlotValues(topic, nameVariants, addressLike, understanding, searchSubject);
      const slotValuesAny = slotValues as Record<string, unknown>;
      const addressScope = addressLike ? classifyAddressScope({ topic, slots: slotValuesAny }) : undefined;
      const jurisdiction = buildJurisdictionFromSlots(slotValuesAny, addressLike, addressScope);
      // re-use derived jurisdiction from earlier slot parsing
      const enforceUsOnlyPolicy = false;
      const unsupportedJurisdictionGap = null;
      const companyDomainHint = Array.isArray(slotValuesAny.companyDomain) ? String(slotValuesAny.companyDomain[0] || '') : '';
      const brandDomainHint = Array.isArray(slotValuesAny.brandDomain) ? String(slotValuesAny.brandDomain[0] || '') : '';
      const { packs: tacticPacks, expandedAll: expandedTactics } = buildTacticPacks(taxonomy, selectedVerticalIds, slotValues, relevantSubtopicSet);
      const topicVariants = addressLike && Array.isArray(slotValuesAny.topic)
        ? slotValuesAny.topic.map(value => String(value || '').trim()).filter(Boolean)
        : [searchSubject];
      const addressDirectQueries = addressLike && !enforceUsOnlyPolicy
        ? buildAddressDirectQueries(slotValues as Record<string, unknown>)
        : [];
      if (addressDirectQueries.length > 0) {
        const parcelPackIndex = tacticPacks.findIndex(pack => pack.verticalId === 'location' && pack.subtopicId === 'parcel_real_estate');
        const addressExpanded = addressDirectQueries.map((query, index) => ({
          id: `location-parcel-address-direct-${index + 1}`,
          template: query,
          query,
          slots: {},
          unresolvedSlots: [],
          verticalId: 'location',
          subtopicId: 'parcel_real_estate',
          methodId: 'address_direct',
          verticalLabel: 'Location (City / Region / Property)',
          subtopicLabel: 'Parcel/Real Estate',
          methodLabel: 'Address Direct'
        }));
        if (parcelPackIndex >= 0) {
          tacticPacks[parcelPackIndex].expanded.push(...addressExpanded);
        } else if (selectedVerticalIds.includes('location')) {
          tacticPacks.push({
            verticalId: 'location',
            verticalLabel: 'Location (City / Region / Property)',
            subtopicId: 'parcel_real_estate',
            subtopicLabel: 'Parcel/Real Estate',
            methodId: 'address_direct',
            methodLabel: 'Address Direct',
            expanded: addressExpanded
          });
        }
        expandedTactics.push(...addressExpanded);
      }
      const tacticPackQueries = uniqueList(expandedTactics.map(t => t.query));
      const subtopicSeedQueries = uniqueList(
        tacticPacks.map(pack => pack.expanded[0]?.query).filter(Boolean) as string[]
      );
      const subtopicLabelMap = new Map<string, string>();
      const methodLabelMap = new Map<string, string>();
      tacticPacks.forEach(pack => {
        subtopicLabelMap.set(`${pack.verticalId}:${pack.subtopicId}`, pack.subtopicLabel);
        methodLabelMap.set(`${pack.verticalId}:${pack.subtopicId}:${pack.methodId}`, pack.methodLabel);
      });

      const uniqueTemplates = uniqueList(expandedTactics.map(t => t.template));
      const coverageByVertical = new Map<string, { subtopics: number; tactics: number }>();
      tacticPacks.forEach(pack => {
        const entry = coverageByVertical.get(pack.verticalId) || { subtopics: 0, tactics: 0 };
        entry.subtopics += 1;
        entry.tactics += pack.expanded.length;
        coverageByVertical.set(pack.verticalId, entry);
      });
      const coverageSummary = Array.from(coverageByVertical.entries()).map(([id, stats]) => {
        const label = verticalLabels.get(id) || id;
        return `${label}: ${stats.subtopics} subtopics, ${stats.tactics} tactics`;
      }).join(' | ') || 'none';
      logOperator(
        'PHASE 0.7: COVERAGE',
        `select ${selectedVerticalIds.length} verticals`,
        `tactic packs ${tacticPacks.length}, tactics ${expandedTactics.length}`,
        coverageSummary,
        'info'
      );

      tacticPacks.forEach(pack => {
        const templates = uniqueList(pack.expanded.map(t => t.template));
        logOperator(
          'PHASE 0.7: TACTIC PACK',
          `select ${pack.verticalLabel} · ${pack.subtopicLabel}`,
          `templates ${templates.join(' | ')}`,
          `expanded ${pack.expanded.length} queries`,
          'info'
        );
      });

      const selectedTaxonomySummary = taxonomySummary.filter(v => selectedVerticalIds.includes(v.id));
      const taxonomySummaryText = selectedTaxonomySummary
        .map(v => {
          const verticalDesc = v.description ? ` - ${v.description}` : '';
          const subtopicText = v.subtopics
            .map(s => s.description ? `${s.label} (${s.id}): ${s.description}` : `${s.label} (${s.id})`)
            .join(', ');
          return `${v.label} (${v.id})${verticalDesc}: ${subtopicText}`;
        })
        .join(' | ');
      const blueprintSummaryText = blueprintSelections
        .map(b => `${b.label} (${b.id}): ${b.fields.join(', ') || 'none'}`)
        .join(' | ');
      // Every template goes to the planner as an idea (no 40-item cut).
      const templateContextText = uniqueTemplates.join(' | ');
      const researchContextText = [
        `User Request: ${topic}`,
        `Subject: ${searchSubject}`,
        `Question Type: ${understanding.questionType}${understanding.timeSensitive ? ' (time-sensitive: prefer the newest sources)' : ''}`,
        `Entities: ${entitySummary}`,
        ...(understanding.ambiguityNote ? [`Ambiguity: ${understanding.ambiguityNote}`] : []),
        `Direct Searches (already planned): ${understanding.searchQueries.join(' | ') || 'none'}`,
        `Selected Verticals: ${selectedVerticals.map(v => `${v.id}:${v.weight.toFixed(2)}`).join(', ') || 'none'}`,
        `Blueprint Fields: ${blueprintSummaryText || 'none'}`,
        `Taxonomy Subtopics: ${taxonomySummaryText || 'none'}`,
        `Tactic Templates (ideas only): ${templateContextText || 'none'}`
      ].join('\n');

      const buildPackLabelForQuery = (query: string) => {
        const meta = methodQueryMeta.get(query);
        if (!meta?.verticalId) return '';
        const verticalLabel = verticalLabels.get(meta.verticalId) || meta.verticalId;
        const subtopicLabel = meta.subtopicId
          ? (subtopicLabelMap.get(`${meta.verticalId}:${meta.subtopicId}`) || meta.subtopicId)
          : '';
        const methodLabel = meta.methodId
          ? (methodLabelMap.get(`${meta.verticalId}:${meta.subtopicId}:${meta.methodId}`) || meta.methodId)
          : '';
        return [verticalLabel, subtopicLabel, methodLabel].filter(Boolean).join(' · ');
      };

      const buildAgentNameForQuery = (base: string, query: string, index: number) => {
        const packLabel = buildPackLabelForQuery(query);
        const ordinal = index + 1;
        return packLabel ? `${base} · ${packLabel} #${ordinal}` : `${base} ${ordinal}`;
      };

      for (const tactic of expandedTactics) {
        registerMethodQuery(tactic.query, {
          source: 'taxonomy',
          verticalId: tactic.verticalId,
          subtopicId: tactic.subtopicId,
          methodId: tactic.methodId,
          tacticId: tactic.id,
          template: tactic.template
        });
      }

      const enqueueTaxonomyGrowth = (context: { agentId: string; agentName: string; focus: string; resultText: string }) => {
        if (taxonomyProposalBudget <= 0) return;
        if (!context.resultText || context.resultText.length < 400) return;
        taxonomyProposalBudget -= 1;
        const hintVerticals = selectedVerticalIds.length > 0 ? selectedVerticalIds : inferVerticalHints(topic);
        // Full findings text (no 8,000-character cut).
        const snippet = context.resultText;

        taxonomyGrowthQueue = taxonomyGrowthQueue.then(async () => {
          if (!isActive()) return;
          try {
            const proposals = await runSafely(proposeTaxonomyGrowth({
              topic,
              agentName: context.agentName,
              agentFocus: context.focus,
              findingsText: snippet,
              taxonomySummary,
              hintVerticalIds: hintVerticals
            }, modelOverrides, requestOptions));
            const vetResult = vetAndPersistTaxonomyProposals(proposals, {
              topic,
              agentId: context.agentId,
              agentName: context.agentName,
              note: `focus:${context.focus}`
            });
            if (vetResult.accepted > 0) {
              const acceptedPreview = vetResult.acceptedItems.slice(0, 5).join(' | ');
              logOperator(
                'PHASE 2: TAXONOMY GROWTH',
                `accept ${vetResult.accepted} proposals`,
                `templates ${acceptedPreview || 'none'}`,
                `provenance agent=${context.agentName} focus=${context.focus}`,
                'success'
              );
            }
            if (vetResult.rejected > 0) {
              const rejectedPreview = vetResult.rejectedItems
                .slice(0, 5)
                .map(item => `${item.item} (${item.reason})`)
                .join(' | ');
              logOperator(
                'PHASE 2: TAXONOMY GROWTH',
                `reject ${vetResult.rejected} proposals`,
                `templates ${rejectedPreview || 'none'}`,
                `provenance agent=${context.agentName} focus=${context.focus}`,
                'warning'
              );
            }
          } catch (e: any) {
            logOperator(
              'PHASE 2: TAXONOMY GROWTH',
              'error while vetting proposals',
              'skip persistence',
              e?.message || 'Unknown error',
              'warning'
            );
          }
        });
      };

      // Open-data findings that already answer part of the question (filled by the open-data router).
      let openDataContextText = '';

      // --- OPEN DATA FIRST (address): city open-data profile runs before any web search ---
      const cityProfile = addressLike && !enforceUsOnlyPolicy
        ? resolveCityOpenDataProfile(jurisdiction)
        : undefined;
      if (cityProfile) {
        const phaseLabel = cityProfile.phaseLabel || `PHASE 3D: CITY PROFILE (${cityProfile.id.toUpperCase()})`;
        const guard = canUseExternalCall(phaseLabel, topic);
        if (!guard.allowed) {
          logOperator(
            phaseLabel,
            'performance guardrail',
            `skip ${cityProfile.label} city profile`,
            guard.detail,
            'warning'
          );
        } else {
          logOperator(
            phaseLabel,
            `run ${cityProfile.label} city evidence profile`,
            `query city-specific open data sources for ${cityProfile.label}`,
            undefined,
            'action'
          );
          const profileResult = await runSafely(cityProfile.run({
            address: topic,
            jurisdiction,
            log: (message) => logOperator(phaseLabel, 'open data', message, undefined, /INCOMPLETE|UNAVAILABLE|SCHEMA|failed|error/i.test(message) ? 'warning' : 'info')
          }));
          if (profileResult && Array.isArray((profileResult as any).attachments)) {
            openDataAttachments.push(...(profileResult as any).attachments);
          }
          if (profileResult && typeof profileResult === 'object') {
            cityProfileDataGaps = Array.isArray((profileResult as any).dataGaps) ? (profileResult as any).dataGaps : [];
            const profileSources = Array.isArray((profileResult as any).sources) ? (profileResult as any).sources : [];
            const findingsText = typeof (profileResult as any).findingsText === 'string' ? (profileResult as any).findingsText : '';
            if (findingsText && profileSources.length > 0) {
              const profileFinding: Finding = {
                source: `${cityProfile.label} Open Data Profile`,
                content: findingsText,
                confidence: 0.9,
                url: profileSources.map((s: any) => s.uri).filter(Boolean).join(', ')
              };
              pushFinding({ ...profileFinding, rawSources: profileSources } as any);
              openDataContextText += `\n${cityProfile.label} open data (already fetched; do not search the web for these facts):\n${findingsText}`;
              const attemptSummary = Array.isArray((profileResult as any).queryAttempts)
                ? (profileResult as any).queryAttempts
                  .map((entry: any) => `${entry.datasetTitle || entry.datasetId || 'unknown'} ${entry.queryType || 'query'}: ${entry.matched ?? 0}${entry.expected !== undefined ? ` of ${entry.expected}` : ''} rows${entry.error ? ` (${entry.error})` : ''}`)
                  .join(' | ')
                : undefined;
              logOperator(
                phaseLabel,
                `${cityProfile.label} profile complete`,
                `sources ${profileSources.length}`,
                attemptSummary,
                'success'
              );
            } else {
              const attemptSummary = Array.isArray((profileResult as any).queryAttempts)
                ? (profileResult as any).queryAttempts
                  .map((entry: any) => `${entry.datasetTitle || entry.datasetId || 'unknown'} ${entry.queryType || 'query'}: ${entry.matched ?? 0}${entry.expected !== undefined ? ` of ${entry.expected}` : ''} rows${entry.error ? ` (${entry.error})` : ''}`)
                  .join(' | ')
                : undefined;
              logOperator(
                phaseLabel,
                'no open data findings',
                `${cityProfile.label} profile returned no usable records`,
                attemptSummary,
                'warning'
              );
            }
          }
        }
      }


      // --- OPEN DATA FIRST (every question type): free official sources chosen by a router call ---
      {
        const phaseLabel = 'PHASE 0.4: OPEN DATA FIRST';
        const odLog = (message: string, level: 'info' | 'warning' | 'error' = 'info') =>
          logOperator(phaseLabel, 'open data', message, undefined, level === 'error' ? 'error' : level === 'warning' ? 'warning' : 'info');
        const sourceCtx = { questionType: understanding.questionType, log: odLog };
        const odResults: SourceResult[] = [];
        if (addressLike && !enforceUsOnlyPolicy) {
          odResults.push(...await runSafely(runAddressContextSources(topic, sourceCtx)));
        }
        let plannedCalls: OpenDataPlanCall[] = [];
        try {
          const plan = await runSafely(planOpenDataSources(
            buildOpenDataRouterPrompt({
              topic,
              questionType: understanding.questionType,
              subject: searchSubject,
              entities: understanding.entities as Record<string, string>,
              currentDate: new Date().toDateString()
            }),
            modelOverrides,
            requestOptions
          ));
          plannedCalls = Array.isArray((plan as any)?.calls) ? (plan as any).calls.filter((c: any) => c && typeof c.source === 'string') : [];
        } catch (e: any) {
          if (e?.name === 'AbortError') throw e;
          odLog(`OPEN DATA ROUTER FAILED: ${e?.message || e}. No free data sources were chosen; web search only.`, 'error');
        }
        // Owner decision 2026-12-10: Google Places is used for every local-business question.
        if (understanding.questionType === 'local_business' && !plannedCalls.some((c) => c.source === 'google_places')) {
          plannedCalls.push({ source: 'google_places', params: { query: understanding.searchQueries[0] || topic }, why: 'local-business question (owner rule)' });
        }
        logOperator(
          phaseLabel,
          plannedCalls.length > 0 ? `query ${plannedCalls.length} free data source ${plural(plannedCalls.length, 'call')}` : 'no free data source fits this question',
          plannedCalls.map((c) => `${c.source} ${JSON.stringify(c.params)}`).join(' | ') || 'web search only',
          plannedCalls.map((c) => c.why).filter(Boolean).join(' | ') || undefined,
          'action'
        );
        if (plannedCalls.length > 0) {
          odResults.push(...await runSafely(runOpenDataCalls(plannedCalls, sourceCtx)));
        }
        for (const r of odResults) {
          openDataAttachments.push(...r.attachments);
          if (r.sourceId === 'google_places') {
            const rows = r.attachments.flatMap((a) => a.rows) as Array<Record<string, any>>;
            claimLedger.addReferenceRecords(rows.map((row) => ({
              name: String(row.name || ''),
              url: String(row.googleMapsUri || ''),
              label: 'Google Maps',
              fields: {
                phone: String(row.phone || ''),
                hours: String(row.hours || ''),
                address: String(row.address || ''),
                website: String(row.website || ''),
                rating: row.rating !== undefined ? `${row.rating} (${row.ratingCount ?? 0} reviews)` : '',
                status: String(row.status || '')
              }
            })));
          }
          if (r.findingsText) {
            pushFinding({
              source: `Open data: ${r.label}`,
              content: r.findingsText,
              confidence: r.error ? 0 : 0.95,
              url: r.sources.map((x) => x.uri).join(', '),
              rawSources: r.sources
            } as any);
            openDataContextText += `\n${r.label}${r.error ? ' (NOT AVAILABLE)' : ' (already fetched; do not search the web for these facts)'}:\n${r.findingsText}`;
          }
        }
        const failed = odResults.filter((r) => r.error);
        if (failed.length > 0) {
          logOperator(phaseLabel, `${failed.length} ${plural(failed.length, 'source')} not available`, 'listed in the report', failed.map((r) => `${r.label}: ${r.error}`).join(' | '), 'warning');
        }
      }

      // --- PHASE 0.5: SEARCH IDEAS (formerly method discovery) ---
      // Fixed templates are never sent to the search engine as-is. Template queries, "how to research"
      // ideas, saved domains and saved methods all go to the sector planner as ideas; only queries the
      // planner writes (or adapts) are run. The full idea list is logged so it is visible.
      applyCheckpointTuning("phase05");
      const discoveryTemplates = (selectedVerticalIds.includes('location') && isAddressLike(topic))
        ? METHOD_DISCOVERY_TEMPLATES_ADDRESS
        : (selectedVerticalIds.includes('individual') ? METHOD_DISCOVERY_TEMPLATES_PERSON : METHOD_DISCOVERY_TEMPLATES_GENERAL);
      const discoveryTopics = nameVariants.length > 0
        ? nameVariants
        : (selectedVerticalIds.includes('individual') && personNameHint ? [personNameHint] : topicVariants);
      const discoveryTemplateQueries = uniqueList(
        discoveryTemplates.flatMap(t => discoveryTopics.map(name => t.replace('{topic}', name)))
      );
      const individualRecallQueries = selectedVerticalIds.includes('individual')
        ? buildIndividualRecallQueries({
          topic,
          nameVariants: discoveryTopics,
          city: extractCityFromTopic(topic),
          state: extractStateFromTopic(topic),
          domainHint: extractDomainFromTopic(topic)
        })
        : [];
      const openDataDiscoveryHints = addressLike && !enforceUsOnlyPolicy
        ? getOpenDatasetHints(["parcel", "zoning", "permit", "code", "311", "911"])
        : [];
      const openDataDiscoveryQueries = openDataDiscoveryHints.map(buildOpenDataDiscoveryQuery);
      const savedDomainIdeas = uniqueList(knowledgeBase.domains || []);
      const savedMethodIdeas = uniqueList(
        (knowledgeBase.methods || []).flatMap((q) =>
          q.includes('{topic}') ? topicVariants.map(value => q.replace('{topic}', value)) : [q]
        )
      );
      const plannerIdeaQueries = uniqueList([
        ...addressDirectQueries,
        ...individualRecallQueries,
        ...openDataDiscoveryQueries,
        ...tacticPackQueries,
        ...discoveryTemplateQueries,
        ...savedMethodIdeas
      ]);
      const plannerIdeasText = [
        `Search ideas (from templates and earlier runs; adapt the useful ones into precise queries, ignore the rest; never copy one that does not fit the question): ${plannerIdeaQueries.join(' | ') || 'none'}`,
        `Domains cited in earlier validated reports (on any topic; use only if relevant): ${savedDomainIdeas.join(', ') || 'none'}`
      ].join('\n');
      logOperator(
        'PHASE 0.5: SEARCH IDEAS',
        `${plannerIdeaQueries.length} template/method ideas + ${savedDomainIdeas.length} saved domains`,
        'pass to the sector planner as ideas; no template is searched as-is',
        plannerIdeaQueries.join(' | ') || 'none',
        'info'
      );
      setPhaseCardState("0.5", { status: "skipped", reason: "templates are planner ideas; no method-discovery searches" });

      // --- PHASE 1: DIMENSIONAL MAPPING (SECTORS) ---
      logOperator(
        'PHASE 1: DIMENSIONAL MAPPING',
        'derive sector plan',
        'request sector analysis with taxonomy + blueprint context',
        undefined,
        'action'
      );
      const sectorPlan = await runSafely(generateSectorAnalysis(
        topic,
        skills,
        `${researchContextText}\n${plannerIdeasText}${openDataContextText ? `\n${openDataContextText}` : ''}`,
        modelOverrides,
        requestOptions
      ));
      {
        const usedIdeas = new Set(
          (Array.isArray(sectorPlan?.ideasUsed) ? sectorPlan.ideasUsed : [])
            .map((idea: unknown) => String(idea || '').toLowerCase().trim())
            .filter(Boolean)
        );
        const unusedIdeas = plannerIdeaQueries.filter(idea => !usedIdeas.has(idea.toLowerCase().trim()));
        logOperator(
          'PHASE 1: DIMENSIONAL MAPPING',
          `planner used ${plannerIdeaQueries.length - unusedIdeas.length} of ${plannerIdeaQueries.length} search ideas`,
          'ideas not used are listed here and were not searched',
          unusedIdeas.join(' | ') || 'none',
          'info'
        );
      }
      const rawSectors = sectorPlan && Array.isArray(sectorPlan.sectors) ? sectorPlan.sectors : [];
      const queryTopic = topicVariants.length > 0 ? topicVariants[0] : searchSubject;
      if (sectorPlan?.error) {
        logOperator(
          'PHASE 1: DIMENSIONAL MAPPING',
          'sector planner call failed',
          'continue with the direct searches only (templates are not run as searches)',
          String(sectorPlan.error),
          'error'
        );
      }
      // Direct searches from query understanding answer the question itself; they run first.
      const directSectors = understanding.searchQueries.map((query, index) => ({
        name: `Direct Answer ${index + 1}`,
        focus: `Answer the request: ${topic}`,
        initialQuery: query,
        priority: 1
      }));
      let sectors = [
        ...directSectors,
        ...rawSectors.map((sector: any, index: number) => {
          const name = sector?.name || sector?.title || `Researcher ${index + 1}`;
          const focus = sector?.focus || sector?.dimension || name || "General Research";
          const initialQuery = sector?.initialQuery || sector?.initial_query || `${queryTopic} ${focus}`;
          const rawPriority = typeof sector?.priority === 'number' ? sector.priority : priorityWeights.sector.rawSectorBase;
          return { ...sector, name, focus, initialQuery, priority: clamp(rawPriority, 0, 1) };
        }),
      ];

      // De-duplicate by the query itself (case, quotes and spacing ignored).
      const sectorSeen = new Set<string>();
      const droppedDuplicateSectors: string[] = [];
      sectors = sectors.filter((sector) => {
        const key = String(sector.initialQuery || '').toLowerCase().replace(/["'“”]/g, '').replace(/\s+/g, ' ').trim();
        if (!key || sectorSeen.has(key)) {
          droppedDuplicateSectors.push(sector.initialQuery);
          return false;
        }
        sectorSeen.add(key);
        return true;
      });
      if (droppedDuplicateSectors.length > 0) {
        logOperator(
          'PHASE 1: DIMENSIONAL MAPPING',
          `merge ${droppedDuplicateSectors.length} duplicate sector queries`,
          'run each distinct search once',
          droppedDuplicateSectors.join(' | '),
          'info'
        );
      }

      updateAgent(overseerId, { 
        reasoning: [...overseer.reasoning, `Identified ${sectors.length} critical sectors`, ...sectors.map((s:any) => `• ${s.name}: ${s.focus}`)],
        status: AgentStatus.THINKING
      });

      if (sectors.length === 0) {
        sectors.push({ name: "General Researcher", focus: "Overview", initialQuery: queryTopic });
        logOperator(
          'PHASE 1: DIMENSIONAL MAPPING',
          'no planner or direct searches',
          'run one search on the subject',
          queryTopic,
          'warning'
        );
      }
      if (sectors.length < minAgents) {
        logOperator(
          'PHASE 1: DIMENSIONAL MAPPING',
          `planner wrote ${sectors.length} ${plural(sectors.length, 'search')} (Min Agents setting is ${minAgents})`,
          'no template top-up: only planner-written searches run',
          undefined,
          'info'
        );
      }
      if (sectors.length > maxAgents) {
        const trimmed = sectors.slice(0, maxAgents);
        logOperator(
          'PHASE 1: AGENT CAP',
          `planned ${sectors.length} sectors, Max Agents setting is ${maxAgents}`,
          `run the first ${maxAgents} (direct answers and planner sectors first)`,
          `not run: ${sectors.slice(maxAgents).map((s: any) => s.initialQuery).join(' | ')}`,
          'warning'
        );
        sectors = trimmed;
      }
      sectors.forEach((s: any) => usedQueries.add(s.initialQuery));

      // Everything the red team reads: every finding's full text (no truncation).
      // Every finding in full, one block each: the red team splits at these boundaries when the
      // findings are longer than its model accepts in one request (never truncated).
      const buildCritiqueBlocks = () => findingsRef.current.map((f: any) => ({ label: String(f.source || 'finding'), text: `AGENT: ${f.source}\n${f.content}` }));
      const buildCritiqueInput = () => buildCritiqueBlocks().map((b) => b.text).join('\n\n');

      // --- PHASE 2: GAP-DRIVEN SEARCH ROUNDS ---
      // Round 1 runs the planner's searches. After every round the red team (Phase 3) reads the
      // findings and names the gaps that remain, each with a precise search; the next round runs
      // exactly those searches. The loop ends when the red team finds no gaps. Leftover templates,
      // saved domains and saved methods are never run as searches (they were planner ideas).
      logOperator(
        'PHASE 2: LOOP CONFIG',
        'gap-driven rounds',
        `round 1 = planner searches; later rounds = red-team gap searches; Max Rounds setting ${maxRounds}`,
        'the loop stops when the red team reports no gaps',
        'info'
      );
      setPhaseCardState("2B", { status: "skipped", reason: "template method audit replaced by gap-driven rounds" });
      setPhaseCardState("3B", { status: "skipped", reason: "template exhaustion scouts replaced by gap-driven rounds" });

      type PlannedSearch = { name: string; focus: string; initialQuery: string; priority?: number; role?: ModelRole };

      const runSearchRound = async (phaseLabel: string, planned: PlannedSearch[], roundQueries: string[], roundSources: string[]) => {
        const candidates = planned.map((search) => ({
          item: search,
          priority: typeof search.priority === 'number' ? search.priority : 0.5,
          label: search.initialQuery
        }));
        const plan = planBudgetedCalls({ candidates, phase: phaseLabel, minSpacingMs: 250, maxSpacingMs: 1500 });
        const runnable = plan.allowed.map(entry => entry.item);
        const promises = runnable.map(async (search: PlannedSearch, index: number) => {
          const delayMs = plan.spacingMs * index;
          if (delayMs > 0) await wait(delayMs, signal);
          ensureActive();
          usedQueries.add(search.initialQuery);
          roundQueries.push(search.initialQuery);
          const agentId = generateId();
          const agent: Agent = {
            id: agentId,
            name: search.name,
            type: AgentType.RESEARCHER,
            status: AgentStatus.SEARCHING,
            task: search.focus,
            reasoning: [`Starting Level 1 Search: ${search.initialQuery}`],
            findings: [],
            parentId: overseerId
          };
          addAgent(agent);
          addLog(agentId, agent.name, `Deployed for: ${search.focus}`, 'info');
          const result = await runDeepResearchWithGuards(
            agentId,
            agent.name,
            phaseLabel,
            search.focus,
            search.initialQuery,
            (msg) => addLog(agentId, agent.name, msg, 'info'),
            search.role
              ? { modelOverrides, role: search.role, signal }
              : { modelOverrides, l1Role: 'deep_research_l1', l2Role: 'deep_research_l2', signal }
          );
          if (result.skipped) return;
          roundSources.push(...result.sources.map(s => s.uri).filter(Boolean));
          enqueueTaxonomyGrowth({ agentId, agentName: agent.name, focus: search.focus, resultText: result.text || '' });
          const newFinding: Finding = {
            source: agent.name,
            content: result.text,
            confidence: 0.9,
            url: result.sources.map(s => s.uri).join(', ')
          };
          if (!result.failed) {
            updateAgent(agentId, {
              status: AgentStatus.COMPLETE,
              findings: [newFinding],
              reasoning: [`Indexed ${result.sources.length} ${plural(result.sources.length, 'source')}`, `Data Volume: ${result.text.length} chars`]
            });
            addLog(agentId, agent.name, `Search complete. Sources Vetted: ${result.sources.length}`, 'success');
          }
          pushFinding({ ...newFinding, focus: search.focus, query: search.initialQuery, rawSources: result.sources, claims: result.claims, level1Text: result.level1Text } as any);
        });
        await runSafely(Promise.all(promises));
      };

      // --- VERIFICATION CHECKPOINT (H + two gates; owner design 2026-12-11) ---
      // H: no agent launches its own verification searches. After a round, every agent's
      //    unconfirmed facts are pooled, looked for on the pages already fetched this run (E) and
      //    grouped once by subject words (F) into one set of check requests.
      // Gate 1: the Overseer model judges whether the checks are a good investment and returns an
      //    optimised list of searches. "No" -> straight to the report, with its reason shown.
      // Gate 2: the user sees the reasoning and a cost estimate and decides. The run is paused
      //    (nothing is in flight) until "Approve more", "Stop — write report" or the countdown ends.
      const checkpointRecords: CheckpointRecord[] = [];
      const checkpointSeen = new Set<string>();
      const stopState: { stop: { kind: 'overseer_no' | 'stop' | 'timeout'; label: string } | null } = { stop: null };
      const countdownSeconds = resolveCountdownSeconds(runConfig?.checkpointCountdownSeconds);
      // "Always ask me" (setting, default off): the gate 2 dialog is shown even when the Overseer says no.
      const alwaysAsk = runConfig?.checkpointAlwaysAsk === true;

      // Agents' findings text shows each claim's status; refresh it when the pool changes statuses.
      const refreshPooledFindingTexts = () => {
        findingsRef.current.forEach((f: any) => {
          if (typeof f?.level1Text === 'string' && Array.isArray(f?.claims)) {
            f.content = renderPooledResearchText(f.level1Text, f.claims);
          }
        });
      };

      const waitForCheckpointDecision = (prompt: VerificationCheckpointPrompt) => new Promise<CheckpointDecision>((resolve, reject) => {
        if (!isActive()) {
          reject(createAbortError('Run aborted'));
          return;
        }
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const cleanup = () => {
          settled = true;
          if (timer) clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          if (checkpointResolverRef.current === finish) checkpointResolverRef.current = null;
        };
        const finish = (decision: CheckpointDecision) => {
          if (settled) return;
          cleanup();
          if (runVersionRef.current === runVersion) setCheckpoint(null);
          resolve(decision);
        };
        const onAbort = () => {
          if (settled) return;
          cleanup();
          reject(createAbortError('Run aborted'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => finish('timeout'), Math.max(0, prompt.deadlineAt - Date.now()));
        checkpointResolverRef.current = finish;
        setCheckpoint(prompt);
      });

      const runVerificationCheckpoint = async (
        round: number,
        label: string,
        roundQueries?: string[],
        roundSources?: string[]
      ): Promise<'continue' | 'stop'> => {
        const fresh = claimLedger.all().filter((c) => !checkpointSeen.has(c.id));
        if (fresh.length === 0) return 'continue';
        fresh.forEach((c) => checkpointSeen.add(c.id));
        const phase = `PHASE 2D: VERIFICATION CHECKPOINT (${label.toUpperCase()})`;

        // H: pool, E once over every page of the run, F once across all agents.
        const pool = await runSafely(buildCheckPool(claimLedger, fresh));
        if (pool.alreadyCovered.length > 0) {
          pool.alreadyCovered.forEach(({ claim, query }) => claimLedger.annotate([claim], `covered by a verification search already run this run: "${query}"`));
        }
        refreshPooledFindingTexts();
        const distinctSubjects = new Set(pool.toSearch.map((c) => c.entity.toLowerCase().trim())).size;
        logOperator(
          phase,
          `pooled claim check: ${fresh.length} new claims from every agent`,
          `${pool.toSearch.length} ${plural(pool.toSearch.length, 'fact')} that ${plural(pool.toSearch.length, 'answers', 'answer')} the question ${plural(pool.toSearch.length, 'is', 'are')} not confirmed on any page -> ${pool.requests.length} check ${plural(pool.requests.length, 'request')} (${distinctSubjects} distinct ${plural(distinctSubjects, 'subject')} grouped by subject words)`,
          `${pool.confirmedOnRunPages.length} ${plural(pool.confirmedOnRunPages.length, 'fact')} confirmed just now on other pages already fetched this run (${pool.pagesChecked} ${plural(pool.pagesChecked, 'page')} checked, no cost); ${pool.alreadyCovered.length} ${plural(pool.alreadyCovered.length, 'fact')} already covered by an earlier verification search; ${pool.background.length} background ${plural(pool.background.length, 'detail')} left as not confirmed; ${pool.views.length} attributed ${plural(pool.views.length, 'view')} not shown on their page (views get no search). No agent launched a verification search of its own.`,
          'info'
        );
        if (pool.requests.length === 0) {
          logOperator(phase, 'nothing to verify by search', 'no checkpoint needed', undefined, 'info');
          return 'continue';
        }

        // Nothing may run behind the checkpoint: let queued background model calls finish first.
        await runSafely(taxonomyGrowthQueue);

        const counts = ledgerCounts(claimLedger);
        const usageAtGate1 = getUsageSnapshot();
        const record: CheckpointRecord = {
          round,
          label: `Verification checkpoint, ${label}`,
          pooledFacts: pool.toSearch.length,
          requests: pool.requests.length,
          confirmedOnRunPages: pool.confirmedOnRunPages.length,
          overseer: 'yes',
          overseerReasoning: '',
          verifiedSummary: '',
          lackingSummary: '',
          costSoFarUsd: usageAtGate1.costUsd,
          queriesRun: [],
          queriesFailed: [],
          skippedByOverseer: [],
          notSearched: []
        };
        checkpointRecords.push(record);

        const requestClaims = pool.requests.flatMap((r) => r.claims);
        const finishStop = (kind: 'overseer_no' | 'stop' | 'timeout'): 'stop' => {
          stopState.stop = { kind, label };
          const reason = STOP_REASON_TEXT[kind];
          claimLedger.annotate(requestClaims, `verification search NOT run: ${reason}`);
          record.notSearched = requestClaims.map((c) => ({ claim: claimLabel(c), reason }));
          refreshPooledFindingTexts();
          pushFinding({ source: record.label, content: describeCheckpoint(record), confidence: 1, rawSources: [] } as any);
          return 'stop';
        };

        // --- Gate 1: the Overseer's judgement ---
        updateAgent(overseerId, { status: AgentStatus.THINKING });
        logOperator(
          phase,
          'gate 1: ask the Overseer whether these checks are a good investment',
          `${pool.requests.length} check ${plural(pool.requests.length, 'request')} sent with the ${counts.confirmedFacts} ${plural(counts.confirmedFacts, 'fact')} already confirmed`,
          pool.requests.map((r) => `[${r.id}] ${r.query}`).join(' | '),
          'action'
        );
        let verdict: OverseerVerdict;
        try {
          const raw = await runSafely(judgeVerificationRound(
            buildOverseerPrompt({
              question: topic,
              round,
              pool,
              ledger: claimLedger,
              costSoFarUsd: usageAtGate1.costUsd,
              estimate: estimateRoundCost(pool.requests.length, usageAtGate1),
              alwaysAsk
            }),
            modelOverrides,
            requestOptions
          ));
          verdict = parseOverseerVerdict(raw, pool.requests, { alwaysAsk });
        } catch (e: any) {
          if (e?.name === 'AbortError') throw e;
          verdict = verdictFromFailure(pool.requests, String(e?.message || e));
        }
        record.overseerReasoning = verdict.reasoning;
        record.verifiedSummary = verdict.verifiedSummary;
        record.lackingSummary = verdict.lackingSummary;
        if (verdict.error) {
          record.overseer = 'failed';
          record.overseerError = verdict.error;
          logOperator(
            phase,
            'gate 1 FAILED: the Overseer gave no usable judgement',
            'the unoptimised checks go to the user, who decides',
            verdict.error,
            'error'
          );
        } else if (!verdict.worthIt && alwaysAsk) {
          record.overseer = 'no';
          record.askedAnyway = true;
          logOperator(
            phase,
            'gate 1: the Overseer says another verification round is NOT worth its cost',
            `"Always ask me" is on, so the decision goes to the user with ${verdict.queries.length} ${plural(verdict.queries.length, 'search')}${verdict.skipped.length ? `; ${verdict.skipped.length} left out` : ''}`,
            `Overseer's reason: ${verdict.reasoning || '(none given)'} | searches: ${verdict.queries.map((q) => `"${q.query}"`).join(' ; ')}${verdict.skipped.length ? ` | left out: ${verdict.skipped.map((x) => `${x.request.subject} (${x.reason})`).join(' ; ')}` : ''}`,
            'warning'
          );
        } else if (!verdict.worthIt) {
          record.overseer = 'no';
          logOperator(
            phase,
            'gate 1: the Overseer says another verification round is NOT worth its cost',
            `no verification searches; write the report now (${pool.toSearch.length} ${plural(pool.toSearch.length, 'fact')} ${plural(pool.toSearch.length, 'stays', 'stay')} marked not confirmed)`,
            `Overseer's reason: ${verdict.reasoning || '(none given)'}`,
            'warning'
          );
          return finishStop('overseer_no');
        } else {
          logOperator(
            phase,
            'gate 1: the Overseer says another verification round may be worth it',
            `${pool.requests.length} check ${plural(pool.requests.length, 'request')} optimised into ${verdict.queries.length} ${plural(verdict.queries.length, 'search')}${verdict.skipped.length ? `; ${verdict.skipped.length} left out` : ''}${verdict.keptOriginal.length ? `; ${verdict.keptOriginal.length} it did not place keep their own query` : ''}`,
            `Overseer's reason: ${verdict.reasoning || '(none given)'} | searches: ${verdict.queries.map((q) => `"${q.query}"`).join(' ; ')}${verdict.skipped.length ? ` | left out: ${verdict.skipped.map((x) => `${x.request.subject} (${x.reason})`).join(' ; ')}` : ''}`,
            'info'
          );
        }

        // --- Gate 2: the user's decision (the run is paused; nothing is in flight) ---
        const usageAtGate2 = getUsageSnapshot();
        const estimate = estimateRoundCost(verdict.queries.length, usageAtGate2);
        const prompt = buildCheckpointPrompt({
          id: generateId(),
          round,
          question: topic,
          verdict,
          pool,
          counts,
          costSoFarUsd: usageAtGate2.costUsd,
          estimate,
          countdownSeconds,
          now: Date.now()
        });
        record.costSoFarUsd = usageAtGate2.costUsd;
        record.estimateUsd = estimate.estimateUsd;
        record.estimateBasis = estimate.basis;
        record.countdownSeconds = countdownSeconds;
        record.verifiedSummary = prompt.verifiedSummary;
        record.lackingSummary = prompt.lackingSummary;
        record.skippedByOverseer = prompt.skipped;
        logOperator(
          phase,
          'gate 2: ask the user (run paused)',
          `waiting up to ${countdownSeconds}s for "Approve more" or "Stop — write report"; no answer = stop and write the report`,
          `cost so far ${formatUsd(usageAtGate2.costUsd)}; estimated cost of the round ${estimate.estimateUsd === null ? 'unknown' : `about ${formatUsd(estimate.estimateUsd)}`} (${estimate.basis})`,
          'action'
        );
        const decision = await waitForCheckpointDecision(prompt);
        ensureActive();
        record.userDecision = decision;
        if (decision !== 'approve') {
          logOperator(
            phase,
            decision === 'stop' ? 'gate 2: the user chose "Stop — write report"' : `gate 2: no answer in ${countdownSeconds}s`,
            `no verification searches; write the report now (${pool.toSearch.length} ${plural(pool.toSearch.length, 'fact')} ${plural(pool.toSearch.length, 'stays', 'stay')} marked not confirmed)`,
            STOP_REASON_TEXT[decision],
            'warning'
          );
          return finishStop(decision);
        }
        logOperator(phase, 'gate 2: the user approved the round', `run ${verdict.queries.length} verification ${plural(verdict.queries.length, 'search')}`, undefined, 'success');

        verdict.skipped.forEach((entry) => {
          const reason = `left out of the verification round by the Overseer: ${entry.reason}`;
          claimLedger.annotate(entry.request.claims, `verification search NOT run: ${reason}`);
          record.notSearched.push(...entry.request.claims.map((c) => ({ claim: claimLabel(c), reason })));
        });

        // --- The approved round: every optimised search, once ---
        const agentId = generateId();
        const agentName = `Verification (${label})`;
        addAgent({
          id: agentId,
          name: agentName,
          type: AgentType.RESEARCHER,
          status: AgentStatus.SEARCHING,
          task: `Verification searches approved at the checkpoint (${verdict.queries.length})`,
          reasoning: verdict.queries.map((q) => q.query),
          findings: [],
          parentId: overseerId
        });
        const results = await runSafely(Promise.all(verdict.queries.map(async (q) => {
          usedQueries.add(q.query);
          const subjects = Array.from(new Set(q.requests.map((r) => r.subject))).join('; ');
          const promise = runVerificationSearch(q.query, subjects, (msg) => addLog(agentId, agentName, msg, 'info'), { modelOverrides, signal, researchQuestion: topic });
          claimLedger.recordPooledSearch(q.requests, q.query, promise);
          const result = await promise;
          const claims = q.requests.flatMap((r) => r.claims);
          if (result.error) {
            claimLedger.annotate(claims, `verification search FAILED (${label}): "${q.query}": ${result.error}`);
            addLog(agentId, agentName, `VERIFICATION SEARCH FAILED: "${q.query}": ${result.error}`, 'error');
          } else {
            claimLedger.annotate(claims, `verification search run (${label}): "${q.query}"; its result is under "Verification checks"`);
          }
          return { q, claims, result };
        })));
        const usageAfter = getUsageSnapshot();
        record.actualUsd = Math.max(0, usageAfter.costUsd - usageAtGate2.costUsd);
        record.queriesRun = results.filter((r) => !r.result.error).map((r) => r.q.query);
        record.queriesFailed = results.filter((r) => r.result.error).map((r) => r.q.query);
        const checkSources = results.flatMap((r) => r.result.sources);
        checkSources.forEach((src: any) => {
          if (!src?.uri) return;
          runSourceUris.add(src.uri);
          const domain = normalizeDomain(src.uri);
          if (domain) runSourceDomains.add(domain);
        });
        roundQueries?.push(...verdict.queries.map((q) => q.query));
        roundSources?.push(...checkSources.map((src: any) => src.uri).filter(Boolean));
        refreshPooledFindingTexts();
        pushFinding({
          source: `Verification checks (${label})`,
          content: [
            `VERIFICATION CHECKS (${label}): searches approved at the verification checkpoint for facts no page of this run confirmed. Each search names a subject and the facts wanted, never the value being checked. A result settles a NOT CONFIRMED claim only if it states the fact with a source.`,
            ...results.map((r) => `Query: ${r.q.query}\nFacts checked: ${r.claims.map((c) => `${c.entity} | ${c.attribute}`).join('; ')}\nResult: ${r.result.error ? `[search failed: ${r.result.error}]` : r.result.text}`)
          ].join('\n---\n'),
          confidence: 0.9,
          url: checkSources.map((src: any) => src.uri).join(', '),
          rawSources: checkSources
        } as any);
        pushFinding({ source: record.label, content: describeCheckpoint(record), confidence: 1, rawSources: [] } as any);
        updateAgent(agentId, {
          status: AgentStatus.COMPLETE,
          reasoning: [`${record.queriesRun.length} ${plural(record.queriesRun.length, 'search')} run, ${record.queriesFailed.length} failed`, `Indexed ${checkSources.length} ${plural(checkSources.length, 'source')}`]
        });
        logOperator(
          phase,
          'verification round complete',
          `${record.queriesRun.length} ${plural(record.queriesRun.length, 'search')} run${record.queriesFailed.length ? `, ${record.queriesFailed.length} FAILED` : ''}`,
          `actual cost ${formatUsd(record.actualUsd)} (estimate ${estimate.estimateUsd === null ? 'unknown' : formatUsd(estimate.estimateUsd)}); run cost now ${formatUsd(usageAfter.costUsd)}`,
          record.queriesFailed.length ? 'warning' : 'success'
        );
        return 'continue';
      };

      let roundSearches: PlannedSearch[] = sectors as PlannedSearch[];
      let unsearchedGaps: Array<{ name: string; task: string; query: string }> = [];
      let loopStopReason: string | null = null;
      let loopStopRound: number | null = null;
      const critiqueRounds: Array<{ round: number; gapAnalysis: string; gaps: number }> = [];
      // How the red team read the findings in each round where they did not fit in one request.
      const critiquePartsInfos: PartsReadInfo[] = [];

      for (let round = 1; round <= maxRounds; round += 1) {
        ensureActive();
        applyCheckpointTuning("phase2");
        const phaseLabel = `PHASE 2: DEEP DRILL (ROUND ${round}/${maxRounds})`;
        const roundQueries: string[] = [];
        const roundSources: string[] = [];
        if (roundSearches.length === 0) {
          loopStopReason = 'no searches planned';
          loopStopRound = round;
          break;
        }
        logOperator(
          phaseLabel,
          round === 1 ? 'run planner searches' : 'run red-team gap searches',
          `spawn ${roundSearches.length} ${plural(roundSearches.length, 'agent')}`,
          `queries ${roundSearches.map(s => s.initialQuery).join(' | ')}`,
          'action'
        );
        await runSearchRound(phaseLabel, roundSearches, roundQueries, roundSources);
        if (agentOutcomes.ran > 0 && agentOutcomes.failed === agentOutcomes.ran) {
          const summary = summarizeFailures(getUsageSnapshot());
          failureContext = `all ${agentOutcomes.ran} research ${plural(agentOutcomes.ran, 'agent')} failed`;
          throw new Error(summary?.message || 'every search call failed');
        }

        // Person questions: backfill missing source classes (gap-driven, as before).
        const individualCoverageBeforeVerification = selectedVerticalIds.includes('individual')
          ? computeIndividualSourceCoverage(
              collectRawSourcesFromFindings(findingsRef.current as Array<{ rawSources?: any[] }>),
              INDIVIDUAL_SOURCE_CLASS_MINIMUMS
            )
          : null;
        const verificationQueriesToRun = individualCoverageBeforeVerification && !individualCoverageBeforeVerification.meetsAll
          ? buildIndividualVerificationQueries({
              topic,
              nameVariants,
              city: extractCityFromTopic(topic),
              state: extractStateFromTopic(topic),
              domainHint: extractDomainFromTopic(topic),
              missingClasses: individualCoverageBeforeVerification.missing
            }).filter((query) => !usedQueries.has(query))
          : [];
        if (verificationQueriesToRun.length > 0) {
          const laneLabel = `PHASE 2C: VERIFICATION LANE (ROUND ${round}/${maxRounds})`;
          logOperator(
            laneLabel,
            'backfill missing source classes',
            `spawn ${verificationQueriesToRun.length} ${plural(verificationQueriesToRun.length, 'agent')}`,
            `missing ${individualCoverageBeforeVerification?.missing.join(', ')} | queries ${verificationQueriesToRun.join(' | ')}`,
            'action'
          );
          await runSearchRound(
            laneLabel,
            verificationQueriesToRun.map((query, index) => ({
              name: buildAgentNameForQuery(`Verification R${round}`, query, index),
              focus: 'Source-class verification',
              initialQuery: query,
              role: 'method_audit' as ModelRole
            })),
            roundQueries,
            roundSources
          );
        }

        // H + gates: pool this round's unconfirmed facts; the Overseer, then the user, decide on the searches.
        const checkpointOutcome = await runVerificationCheckpoint(round, `round ${round}`, roundQueries, roundSources);

        const metrics = recordExhaustionRound(exhaustionTracker, `round_${round}`, roundQueries, roundSources);
        logOperator(
          `PHASE 2: ROUND METRICS (ROUND ${round}/${maxRounds})`,
          'record novelty (display only; the loop stops on gaps, not on these numbers)',
          `novelty ${metrics.queryNoveltyRatio.toFixed(2)} newDomains ${metrics.newDomains}/${metrics.totalDomains} newSources ${metrics.newSources}/${metrics.totalSources}`,
          `queries ${metrics.uniqueQueries}/${metrics.totalQueries}`,
          'info'
        );
        const roundDomains = uniqueList(roundSources.map((uri) => normalizeDomain(uri)).filter(Boolean));
        const preferredDomainHits = roundDomains.filter((domain) => {
          const policyPreferred = getPolicyWeightForDomain(operatorTuningRef.current.sourcePolicy.preferred, domain) > 0;
          const historical = (sourceLearningByDomain.get(domain)?.runsValidated || 0) > 0;
          return policyPreferred || historical;
        }).length;
        const preferredHitRate = roundDomains.length > 0 ? preferredDomainHits / roundDomains.length : 0;
        setPhaseCardState("2", {
          novelty: clamp01(metrics.queryNoveltyRatio),
          preferredHitRate: clamp01(preferredHitRate),
          elapsedMs: Date.now() - runStartedAt,
          status: "running"
        });
        updateSnapshot({ preferredHitRate: clamp01(preferredHitRate) });

        if (checkpointOutcome === 'stop') {
          loopStopReason = `verification checkpoint: ${stopState.stop ? STOP_REASON_TEXT[stopState.stop.kind] : 'stopped'}; going straight to the report`;
          loopStopRound = round;
          break;
        }

        // --- PHASE 3: RED TEAM (after every round) ---
        updateAgent(overseerId, { status: AgentStatus.ANALYZING });
        const redTeamLabel = `PHASE 3: RED TEAM (AFTER ROUND ${round})`;
        logOperator(redTeamLabel, 'audit for contradictions + gaps', 'read every finding of the run', undefined, 'action');
        const critiqueContext = [
          researchContextText,
          `Searches already run (do not repeat them): ${Array.from(usedQueries).join(' | ') || 'none'}`
        ].join('\n');
        const critique = await runSafely(provider === 'openai'
          ? critiqueAndFindGapsOpenAI(
            topic,
            buildCritiqueBlocks(),
            critiqueContext,
            modelOverrides,
            requestOptions,
            {
              // Findings longer than the critic's input limit are read in parts, never truncated.
              log: (message, level) => logOperator(redTeamLabel, 'read every finding of the run', message, undefined, level === 'error' ? 'error' : level === 'warning' ? 'warning' : 'info')
            }
          )
          : critiqueAndFindGaps(
            topic,
            buildCritiqueInput(),
            critiqueContext,
            modelOverrides,
            requestOptions
          ));
        const critiqueParts = (critique as any)?.partsInfo as PartsReadInfo | undefined;
        if (critiqueParts && (critiqueParts.chunked || critiqueParts.lostParts.length > 0)) {
          critiquePartsInfos.push({ ...critiqueParts, what: `red-team critique after round ${round}` });
        }
        if (critique?.error) {
          logOperator(redTeamLabel, 'red-team call failed', 'no gap searches this round', String(critique.error), 'error');
        }
        const gaps = normalizeCritiqueGaps(critique).filter(gap => !usedQueries.has(gap.query));
        critiqueRounds.push({ round, gapAnalysis: String(critique?.gapAnalysis || ''), gaps: gaps.length });
        if (gaps.length === 0) {
          logOperator(redTeamLabel, 'no remaining gaps', 'stop searching', String(critique?.gapAnalysis || '') || undefined, 'success');
          loopStopReason = 'red team found no remaining gaps';
          loopStopRound = round;
          break;
        }
        logOperator(
          redTeamLabel,
          `${gaps.length} ${plural(gaps.length, 'gap')} found`,
          round < maxRounds ? `run ${gaps.length} gap ${plural(gaps.length, 'search')} in round ${round + 1}` : 'Max Rounds reached',
          `${String(critique?.gapAnalysis || '')} | ${gaps.map(g => `${g.name}: ${g.query}`).join(' | ')}`,
          'warning'
        );
        if (round === maxRounds) {
          unsearchedGaps = gaps;
          logOperator(
            redTeamLabel,
            `${gaps.length} ${plural(gaps.length, 'gap')} NOT searched: Max Rounds setting (${maxRounds}) reached`,
            'listed in the report as open gaps; raise Max Rounds to search them',
            gaps.map(g => g.query).join(' | '),
            'warning'
          );
          loopStopReason = 'max rounds reached with open gaps';
          loopStopRound = round;
          break;
        }
        roundSearches = gaps.map(gap => ({
          name: `Gap Hunter: ${gap.name}`,
          focus: gap.task,
          initialQuery: gap.query,
          priority: 0.8,
          role: 'gap_hunter' as ModelRole
        }));
      }
      logOperator(
        'PHASE 2: LOOP EXIT',
        loopStopReason || 'rounds complete',
        'halt additional rounds',
        loopStopRound ? `round ${loopStopRound}` : undefined,
        'info'
      );
      if (unsearchedGaps.length > 0) {
        pushFinding({
          source: 'Red Team (open gaps)',
          content: `OPEN GAPS NOT SEARCHED (Max Rounds setting ${maxRounds} reached). Report these as open questions, not as findings:\n${unsearchedGaps.map(g => `- ${g.name}: ${g.task} (suggested search: ${g.query})`).join('\n')}`,
          confidence: 0,
          rawSources: []
        } as any);
      }

      // --- PHASE 3C: OPEN DATA PARCEL RESOLUTION (ADDRESS-LIKE) ---
      if (addressLike && !enforceUsOnlyPolicy) {
        let portalCandidates = buildOpenDataPortalCandidates(jurisdiction, {
          includeHeuristicPortals: false
        });
        if (portalCandidates.length > 0) {
          const primingCandidates: string[] = [];
          const primeBudget = Math.min(2, portalCandidates.length);
          portalCandidates.slice(0, primeBudget).forEach((portalUrl) => {
            const guard = canUseExternalCall('PHASE 3C: OPEN DATA PRIME', portalUrl);
            if (!guard.allowed) {
              logOperator(
                'PHASE 3C: OPEN DATA PRIME',
                'performance guardrail',
                `skip portal priming for ${portalUrl}`,
                guard.reason || 'guardrail',
                'warning'
              );
              return;
            }
            primingCandidates.push(portalUrl);
          });
          if (primingCandidates.length > 0) {
            const primeResult = await runSafely(primeOpenDataPortalHints({
              portalCandidates: primingCandidates,
              jurisdiction,
              maxPortals: primingCandidates.length
            }));
            if (primeResult && typeof primeResult === 'object' && (primeResult as any).datasetsDiscovered > 0) {
              logOperator(
                'PHASE 3C: OPEN DATA PRIME',
                'seeded dataset index',
                `discovered ${(primeResult as any).datasetsDiscovered} ${plural((primeResult as any).datasetsDiscovered, 'dataset')}`,
                Array.isArray((primeResult as any).primedPortals)
                  ? (primeResult as any).primedPortals.slice(0, 3).join(' | ')
                  : undefined,
                'info'
              );
            }
          }
          portalCandidates = buildOpenDataPortalCandidates(jurisdiction, {
            includeHeuristicPortals: false
          });
        }
        if (portalCandidates.length === 0) {
          logOperator(
            'PHASE 3C: OPEN DATA PARCEL',
            'no portal candidates',
            'skip generic open data parcel resolution',
            'index has no parcel portal hints',
            'warning'
          );
        } else {
          logOperator(
            'PHASE 3C: OPEN DATA PARCEL',
            'attempt generic parcel resolution',
            `try ${portalCandidates.length} open data portal candidates`,
            portalCandidates.slice(0, 3).join(' | '),
            'action'
          );
          const phase3cResult = await runSafely(runOpenDataParcelResolutionPhase(
            {
              topic,
              jurisdiction,
              portalCandidates,
              phaseLabel: 'PHASE 3C: OPEN DATA PARCEL'
            },
            {
              canUseExternalCall,
              normalizeSource: citationToNormalizedSource,
              resolvePortal: (args) => runSafely(resolveParcelFromOpenDataPortal(args))
            }
          ));
          if (phase3cResult && typeof phase3cResult === 'object') {
            const attempts = Array.isArray((phase3cResult as any).attempts) ? (phase3cResult as any).attempts : [];
            attempts
              .filter((attempt: any) => attempt?.skipped)
              .forEach((attempt: any) => {
                logOperator(
                  'PHASE 3C: OPEN DATA PARCEL',
                  'performance guardrail',
                  `skip portal ${attempt.portalUrl}`,
                  attempt.skipReason || 'guardrail',
                  'warning'
                );
              });
            const phase3cDataGaps = Array.isArray((phase3cResult as any).dataGaps) ? (phase3cResult as any).dataGaps : [];
            if (phase3cDataGaps.length > 0) {
              openDataPortalDataGaps.push(...phase3cDataGaps);
            }
            const findingPayloads = Array.isArray((phase3cResult as any).findings)
              ? (phase3cResult as any).findings
              : (phase3cResult as any).finding
                ? [(phase3cResult as any).finding]
                : [];
            const successfulFindings = findingPayloads
              .filter((entry: any) => entry && Array.isArray(entry.sources) && entry.sources.length > 0);

            if (successfulFindings.length > 0) {
              successfulFindings.forEach((findingPayload: any) => {
                const finding: Finding = {
                  source: 'Open Data Parcel Resolution',
                  content: `Portal ${findingPayload.portalUrl} resolved parcel reference ${findingPayload.parcelId || 'unknown'} using ${findingPayload.method || 'open_data'} workflow across ${findingPayload.datasetCount || 0} ${plural(findingPayload.datasetCount || 0, 'dataset')}.`,
                  confidence: 0.88,
                  url: findingPayload.sources.map((source: NormalizedSource) => source.uri).join(', ')
                };
                pushFinding({ ...finding, rawSources: findingPayload.sources } as any);
              });
              const totalSources = successfulFindings.reduce((sum: number, entry: any) => {
                const count = Array.isArray(entry?.sources) ? entry.sources.length : 0;
                return sum + count;
              }, 0);
              logOperator(
                'PHASE 3C: OPEN DATA PARCEL',
                'parcel evidence recovered',
                `capture ${totalSources} ${plural(totalSources, 'source')} from ${successfulFindings.length} ${plural(successfulFindings.length, 'portal')}`,
                successfulFindings.slice(0, 3).map((entry: any) => entry.portalUrl).join(' | '),
                'success'
              );
            }
          }
        }
      }

      // --- PHASE 3C: EVIDENCE RECOVERY (ADDRESS-LIKE) ---
      let evidenceRecoveryMetrics: EvidenceRecoveryMetrics | undefined;
      if (addressLike && !enforceUsOnlyPolicy) {
        const evidenceRecoveryStart = Date.now();
        const collectSources = () => findingsRef.current.flatMap((f: any) => Array.isArray(f.rawSources) ? f.rawSources : []);
        let evidenceStatus = evaluateEvidence(collectSources());
        evidenceRecoveryMetrics = {
          needed: !evidenceStatus.meetsAll,
          attempted: false,
          success: evidenceStatus.meetsAll,
          executedQueries: 0,
          sourcesRecovered: 0,
          totalQueries: 0,
          latencyMs: 0
        };
        if (!evidenceStatus.meetsAll && stopState.stop) {
          logOperator(
            'PHASE 3C: EVIDENCE RECOVERY',
            'evidence recovery searches NOT run',
            'research was stopped at the verification checkpoint; going straight to the report',
            `${STOP_REASON_TEXT[stopState.stop.kind]} | sources total ${evidenceStatus.totalSources}, authoritative ${evidenceStatus.authoritativeSources}`,
            'warning'
          );
        } else if (!evidenceStatus.meetsAll) {
          logOperator(
            'PHASE 3C: EVIDENCE RECOVERY',
            EVIDENCE_RECOVERY_ERROR_TAXONOMY.threshold_unmet.summary,
            'prioritize authoritative property records + GIS layers',
            `sources total ${evidenceStatus.totalSources}, authoritative ${evidenceStatus.authoritativeSources}, maxAuthorityScore ${evidenceStatus.maxAuthorityScore}`,
            'warning'
          );

          const recoveryQueries = buildEvidenceRecoveryQueries(slotValuesAny, addressDirectQueries);
          const scoredQueries = recoveryQueries
            .map(query => ({ query, score: scoreEvidenceRecoveryQuery(query) }))
            .sort((a, b) => b.score - a.score);
          const queryScoreMap = new Map(scoredQueries.map(item => [item.query, item.score]));

          const neededTotal = Math.max(0, MIN_EVIDENCE_TOTAL_SOURCES - evidenceStatus.totalSources);
          const neededAuthoritative = Math.max(0, MIN_EVIDENCE_AUTHORITATIVE_SOURCES - evidenceStatus.authoritativeSources);
          const targetQueries = Math.min(
            EVIDENCE_RECOVERY_MAX_QUERIES,
            Math.max(1, neededTotal + neededAuthoritative)
          );
          const candidateQueries = scoredQueries.filter(({ query }) => !usedQueries.has(query));
          const priorityQueries = candidateQueries.filter(({ score }) => score >= EVIDENCE_RECOVERY_PRIORITY_SCORE_MIN);
          const fallbackQueries = candidateQueries
            .filter(({ score }) => score < EVIDENCE_RECOVERY_PRIORITY_SCORE_MIN)
            .slice(0, EVIDENCE_RECOVERY_MAX_FALLBACK_QUERIES);
          const queriesToRun = [...priorityQueries, ...fallbackQueries]
            .slice(0, targetQueries)
            .map(item => item.query);
          const recoveryCandidates = queriesToRun.map(query => ({
            item: query,
            priority: queryScoreMap.get(query) ?? 0,
            label: query
          }));
          const recoveryPlan = planBudgetedCalls({
            candidates: recoveryCandidates,
            phase: 'PHASE 3C: EVIDENCE RECOVERY',
            minSpacingMs: 350,
            maxSpacingMs: 1500
          });
          const runnableQueries = recoveryPlan.allowed.map(entry => entry.item);
          const skippedQueries = recoveryPlan.skipped.map(entry => entry.item);

          evidenceRecoveryMetrics.totalQueries = runnableQueries.length + skippedQueries.length;
          evidenceRecoveryMetrics.attempted = runnableQueries.length > 0;

          if (runnableQueries.length === 0 && skippedQueries.length === 0) {
            logOperator(
              'PHASE 3C: EVIDENCE RECOVERY',
              'no recovery queries available',
              'skip recovery pass',
              'all candidate queries already used',
              'warning'
            );
          } else {
            const recoverySources: string[] = [];
            const executedRecoveryQueries: string[] = [];

            skippedQueries.forEach((query: string, index: number) => {
              const agentId = generateId();
              const agentName = buildAgentNameForQuery('Evidence Recovery', query, index);
              const agent: Agent = {
                id: agentId,
                name: agentName,
                type: AgentType.RESEARCHER,
                status: AgentStatus.SEARCHING,
                task: 'Evidence recovery',
                reasoning: [`Recovery query: ${query}`],
                findings: [],
                parentId: overseerId
              };
              addAgent(agent);
              markAgentSkipped(
                agentId,
                agentName,
                (recoveryPlan.limitingReason || 'latency_budget') as 'latency_budget' | 'external_call_budget',
                'PHASE 3C: EVIDENCE RECOVERY',
                query
              );
              usedQueries.add(query);
            });

            for (const [index, query] of runnableQueries.entries()) {
              ensureActive();
              if (index > 0 && recoveryPlan.spacingMs > 0) {
                await wait(recoveryPlan.spacingMs, signal);
              }

              const queryScore = queryScoreMap.get(query) ?? 0;
              if (queryScore < EVIDENCE_RECOVERY_PRIORITY_SCORE_MIN
                && evidenceStatus.meetsAuthoritative
                && evidenceStatus.meetsAuthorityScore) {
                logOperator(
                  'PHASE 3C: EVIDENCE RECOVERY',
                  'priority stopping rule triggered',
                  'skip low-priority recovery queries',
                  'authoritative thresholds already satisfied',
                  'info'
                );
                break;
              }

              usedQueries.add(query);
              evidenceRecoveryMetrics.executedQueries += 1;
              executedRecoveryQueries.push(query);

              const agentId = generateId();
              const agentName = buildAgentNameForQuery('Evidence Recovery', query, index);
              const agent: Agent = {
                id: agentId,
                name: agentName,
                type: AgentType.RESEARCHER,
                status: AgentStatus.SEARCHING,
                task: 'Evidence recovery',
                reasoning: [`Recovery query: ${query}`],
                findings: [],
                parentId: overseerId
              };
              addAgent(agent);
              addLog(agentId, agentName, `Evidence recovery query: ${query}`, 'info');

              const cacheKey = buildEvidenceRecoveryCacheKey(provider, topic, query);
              const cached = allowEvidenceRecoveryCache ? evidenceRecoveryCache[cacheKey] : undefined;
              const cacheFresh = cached ? Date.now() - cached.timestamp <= EVIDENCE_RECOVERY_CACHE_TTL_MS : false;

              if (allowEvidenceRecoveryCache && cached && cacheFresh && cached.sources.length > 0) {
                const cachedFinding: Finding = {
                  source: agentName,
                  content: cached.text || 'Cached evidence recovery result.',
                  confidence: 0.85,
                  url: cached.sources.map(s => s.uri).join(', ')
                };
                updateAgent(agentId, {
                  status: AgentStatus.COMPLETE,
                  findings: [cachedFinding],
                  reasoning: ['cache hit', `sources ${cached.sources.length}`]
                });
                addLog(agentId, agentName, `Cache hit. Sources: ${cached.sources.length}`, 'success');
                pushFinding({ ...cachedFinding, ...{ rawSources: cached.sources } } as any);
                recoverySources.push(...cached.sources.map(s => s.uri));
                evidenceRecoveryMetrics.sourcesRecovered += cached.sources.length;
                evidenceStatus = evaluateEvidence(collectSources());
                if (evidenceStatus.meetsAll) {
                  break;
                }
                continue;
              }

              let attempt = 0;
              let result: DeepResearchResult | null = null;
              while (attempt < EVIDENCE_RECOVERY_MAX_ATTEMPTS) {
                ensureActive();
                attempt += 1;
                try {
                  result = await runDeepResearchWithGuards(
                    agentId,
                    agentName,
                    'PHASE 3C: EVIDENCE RECOVERY',
                    'Evidence recovery',
                    query,
                    (msg) => addLog(agentId, agentName, msg, 'info'),
                    { modelOverrides, l1Role: 'deep_research_l1', l2Role: 'deep_research_l2', signal }
                  );
                  if (result?.skipped) {
                    const skipReason = result.skipReason || 'guardrail';
                    logOperator(
                      'PHASE 3C: EVIDENCE RECOVERY',
                      'recovery skipped',
                      'performance guardrail hit',
                      skipReason,
                      'warning'
                    );
                    break;
                  }
                } catch (err: any) {
                  if (err?.name === 'AbortError') throw err;
                  result = null;
                }

                if (result && result.sources.length > 0) break;
                if (attempt < EVIDENCE_RECOVERY_MAX_ATTEMPTS) {
                  const delay = EVIDENCE_RECOVERY_BASE_DELAY_MS * Math.pow(2, attempt - 1) + Math.random() * 250;
                  await wait(delay, signal);
                }
              }

              if (result?.skipped) {
                break;
              }

              if (!result || result.sources.length === 0) {
                updateAgent(agentId, { status: AgentStatus.FAILED });
                logOperator(
                  'PHASE 3C: EVIDENCE RECOVERY',
                  EVIDENCE_RECOVERY_ERROR_TAXONOMY.recovery_failed.summary,
                  'query failed',
                  query,
                  'warning'
                );
                continue;
              }

              const resultText = result.text || '';
              // Full text (no 12,000-character cut).
              const trimmedText = resultText;
              if (allowEvidenceRecoveryCache) {
                evidenceRecoveryCache[cacheKey] = {
                  text: trimmedText,
                  sources: result.sources,
                  timestamp: Date.now()
                };
                evidenceRecoveryCache = pruneEvidenceRecoveryCache(evidenceRecoveryCache);
                saveEvidenceRecoveryCache(evidenceRecoveryCache);
              }

              const recoveryFinding: Finding = {
                source: agentName,
                content: trimmedText,
                confidence: 0.85,
                url: result.sources.map(s => s.uri).join(', ')
              };
              updateAgent(agentId, {
                status: AgentStatus.COMPLETE,
                findings: [recoveryFinding],
                reasoning: [`Indexed ${result.sources.length} ${plural(result.sources.length, 'source')}`, 'evidence recovery complete']
              });
              addLog(agentId, agentName, `Evidence recovery complete. Sources: ${result.sources.length}`, 'success');
              pushFinding({ ...recoveryFinding, ...{ rawSources: result.sources, claims: result.claims, level1Text: result.level1Text } } as any);
              recoverySources.push(...result.sources.map(s => s.uri));
              evidenceRecoveryMetrics.sourcesRecovered += result.sources.length;

              evidenceStatus = evaluateEvidence(collectSources());
              if (evidenceStatus.meetsAll) {
                break;
              }
            }

            if (recoverySources.length > 0) {
              recordExhaustionRound(
                exhaustionTracker,
                'evidence_recovery',
                executedRecoveryQueries,
                recoverySources
              );
            }
          }

          evidenceStatus = evaluateEvidence(collectSources());
          if (!evidenceStatus.meetsAll) {
            evidenceRecoveryMetrics.exhausted = true;
            logOperator(
              'PHASE 3C: EVIDENCE RECOVERY',
              EVIDENCE_RECOVERY_ERROR_TAXONOMY.recovery_exhausted.summary,
              'thresholds still unmet',
              `sources total ${evidenceStatus.totalSources}, authoritative ${evidenceStatus.authoritativeSources}, maxAuthorityScore ${evidenceStatus.maxAuthorityScore}`,
              'warning'
            );
          } else {
            logOperator(
              'PHASE 3C: EVIDENCE RECOVERY',
              'thresholds met after recovery',
              'resume synthesis',
              `sources total ${evidenceStatus.totalSources}, authoritative ${evidenceStatus.authoritativeSources}, maxAuthorityScore ${evidenceStatus.maxAuthorityScore}`,
              'success'
            );
          }
          evidenceRecoveryMetrics.success = evidenceStatus.meetsAll;
        }
        const preSynthesisReasons = evidenceStatus.meetsAll ? [] : buildEvidenceGateReasons(evidenceStatus);
        recordEvidenceGate('pre_synthesis', {
          passed: evidenceStatus.meetsAll,
          status: evidenceStatus.meetsAll ? 'clear' : 'soft_fail',
          reasons: preSynthesisReasons,
          metrics: {
            totalSources: evidenceStatus.totalSources,
            authoritativeSources: evidenceStatus.authoritativeSources,
            maxAuthorityScore: evidenceStatus.maxAuthorityScore,
            minTotalSources: MIN_EVIDENCE_TOTAL_SOURCES,
            minAuthoritativeSources: MIN_EVIDENCE_AUTHORITATIVE_SOURCES,
            minAuthorityScore: MIN_EVIDENCE_AUTHORITY_SCORE
          }
        });
        preSynthesisGatePassed = evidenceStatus.meetsAll;
        evidenceRecoveryMetrics.latencyMs = Date.now() - evidenceRecoveryStart;
        runMetrics.evidenceRecovery = evidenceRecoveryMetrics;
      } else if (addressLike && enforceUsOnlyPolicy) {
        logOperator(
          'PHASE 3C: EVIDENCE RECOVERY',
          'skip recovery for non-US address',
          'US-only policy active',
          addressScope?.country ? `country ${addressScope.country}` : undefined,
          'warning'
        );
        runMetrics.evidenceRecovery = {
          needed: false,
          attempted: false,
          success: true
        };
      }

      // Evidence-recovery agents pool their unconfirmed facts too: same two gates before any search.
      if (!stopState.stop) {
        await runVerificationCheckpoint(maxRounds + 1, 'evidence recovery');
      }

      if (selectedVerticalIds.includes('individual')) {
        const individualCoverage = computeIndividualSourceCoverage(
          collectRawSourcesFromFindings(findingsRef.current as Array<{ rawSources?: any[] }>),
          INDIVIDUAL_SOURCE_CLASS_MINIMUMS
        );
        if (!individualCoverage.meetsAll) {
          const reasons = [
            `missing source classes: ${individualCoverage.missing.join(', ')}`,
            `official ${individualCoverage.counts.official}/${INDIVIDUAL_SOURCE_CLASS_MINIMUMS.official}`,
            `news ${individualCoverage.counts.news}/${INDIVIDUAL_SOURCE_CLASS_MINIMUMS.news}`,
            `social ${individualCoverage.counts.social}/${INDIVIDUAL_SOURCE_CLASS_MINIMUMS.social}`
          ];
          logOperator(
            'PHASE 3C: SOURCE COVERAGE',
            'individual class coverage unmet',
            'continue with constrained synthesis',
            reasons.join(' | '),
            'warning'
          );
          preSynthesisGatePassed = false;
          recordEvidenceGate('pre_synthesis', {
            passed: false,
            status: 'soft_fail',
            reasons
          });
        } else if (!addressLike) {
          preSynthesisGatePassed = true;
          recordEvidenceGate('pre_synthesis', {
            passed: true,
            status: 'clear',
            reasons: []
          });
        }
      }

      // --- PHASE 4: GRAND SYNTHESIS ---
      applyCheckpointTuning("phase4");
      updateAgent(overseerId, { status: AgentStatus.THINKING });
      logOperator(
        'PHASE 4: GRAND SYNTHESIS',
        'compile report',
        'synthesize findings with citations',
        undefined,
        'info'
      );

      const allRawSources = findingsRef.current.flatMap((f: any) => f.rawSources || []);
      let complianceResult = enforceCompliance(allRawSources);
      complianceResult = {
        ...complianceResult,
        summary: {
          ...complianceResult.summary,
          signoffRequired: false,
          signoffProvided: true,
          gateStatus: 'clear',
          reviewRequired: false,
          reviewItems: []
        }
      };
      if (complianceResult.allowedSources.length === 0) {
        const fallbackSources = buildFallbackAllowedSources({
          topic,
          findings: findingsRef.current as Finding[],
          dataGaps: [...openDataPortalDataGaps, ...cityProfileDataGaps],
          jurisdiction,
          addressLike
        });
        if (fallbackSources.length > 0) {
          const fallbackCompliance = enforceCompliance(fallbackSources);
          if (fallbackCompliance.allowedSources.length > 0) {
            complianceResult = fallbackCompliance;
            logOperator(
              'PHASE 4: EVIDENCE',
              'recovered fallback allowed sources',
              `recovered ${fallbackCompliance.allowedSources.length} ${plural(fallbackCompliance.allowedSources.length, 'source')}`,
              fallbackCompliance.allowedSources.slice(0, 3).map((source) => source.uri).join(' | '),
              'warning'
            );
          }
        }
      }
      if (complianceResult.blockedSources.length > 0) {
        logOperator(
          'PHASE 4: COMPLIANCE',
          'blocked disallowed sources',
          `blocked ${complianceResult.blockedSources.length} ${plural(complianceResult.blockedSources.length, 'source')}`,
          complianceResult.blockedSources.slice(0, 3).map((entry) => entry.domain).join(', '),
          'warning'
        );
      }
      const rankedSources = rankSourcesByAuthorityAndRecency(complianceResult.allowedSources);
      const reportBackedSources = rankedSources.map((entry) => entry.source.uri);
      const preferredSources = rankedSources
        .filter((entry) => {
          const domain = entry.source.domain || normalizeDomain(entry.source.uri);
          const policyPreferred = getPolicyWeightForDomain(operatorTuningRef.current.sourcePolicy.preferred, domain) > 0;
          const historical = (sourceLearningByDomain.get(domain)?.runsValidated || 0) > 0;
          return policyPreferred || historical;
        })
        .map((entry) => entry.source.uri);
      const preferredHitRate = rankedSources.length > 0 ? preferredSources.length / rankedSources.length : 0;
      const authoritativeRatio = rankedSources.length > 0
        ? rankedSources.filter((entry) => entry.authorityScore >= operatorTuningRef.current.authorityFloor).length / rankedSources.length
        : 0;
      updateSnapshot({
        phase: 'PHASE 4: GRAND SYNTHESIS',
        authoritativeRatio,
        preferredHitRate,
        blockedSources: complianceResult.blockedSources.length
      });
      if (reportBackedSources.length === 0) {
        const totalFindings = findingsRef.current.length;
        const totalRawSources = allRawSources.length;
        const blockedCount = complianceResult.blockedSources.length;
        const guardrailFlags: string[] = [];
        if (performanceState.latencyBudgetExceeded) guardrailFlags.push('latency_budget');
        if (performanceState.externalCallBudgetExceeded) guardrailFlags.push('external_call_budget');

        let reason = 'unknown';
        if (totalFindings === 0) {
          reason = 'no findings recorded';
        } else if (totalRawSources === 0) {
          reason = 'findings produced without sources';
        } else if (blockedCount > 0) {
          reason = 'all sources blocked by compliance';
        } else if (guardrailFlags.length > 0) {
          reason = 'performance guardrails hit';
        }

        const detailParts = [
          `findings ${totalFindings}`,
          `rawSources ${totalRawSources}`,
          blockedCount ? `blocked ${blockedCount}` : null,
          guardrailFlags.length > 0 ? `guardrails ${guardrailFlags.join('+')}` : null
        ].filter(Boolean);
        logOperator(
          'PHASE 4: EVIDENCE',
          'no report-backed public sources',
          reason,
          detailParts.join(' | '),
          'warning'
        );
      }
      failureContext = 'PHASE 4 synthesis request';
      const ledgerSummary = claimLedger.summaryForReport();
      logOperator(
        'PHASE 4: CLAIM LEDGER',
        'claims checked against their cited pages',
        `${claimLedger.all().length} ${plural(claimLedger.all().length, 'claim')}: ${claimLedger.stats.confirmed} confirmed on the page (${claimLedger.stats.confirmedBySentence} by the quoted source sentence), ${claimLedger.stats.unconfirmed} not confirmed, ${claimLedger.disputed().length} disputed ${plural(claimLedger.disputed().length, 'group')}; ${claimLedger.stats.attributedViews} attributed ${plural(claimLedger.stats.attributedViews, 'view')} (${claimLedger.stats.viewsShownOnPage} shown on the cited page; views get no search)`,
        `pages read ${claimLedger.stats.pagesFetched}, unreadable ${claimLedger.stats.pagesFailed}; PDFs: ${claimLedger.stats.pdfsRead} read in full, ${claimLedger.stats.pdfsPartlyRead} partly read, ${claimLedger.stats.pdfsUnreadable} unreadable, ${claimLedger.stats.pdfPagesRead} PDF ${plural(claimLedger.stats.pdfPagesRead, 'page')} read, ${claimLedger.stats.confirmedFromPdf} ${plural(claimLedger.stats.confirmedFromPdf, 'claim')} confirmed from PDF text; ${claimLedger.stats.confirmedOnRunPage} ${plural(claimLedger.stats.confirmedOnRunPage, 'fact')} confirmed on another page already fetched this run (no search); neutral searches ${claimLedger.stats.neutralSearches} (shared ${claimLedger.stats.neutralSearchesReused} times; ${claimLedger.stats.neutralSubjectsMerged} ${plural(claimLedger.stats.neutralSubjectsMerged, 'subject')} merged into a shorter subject's search)`,
        claimLedger.disputed().length > 0 ? 'warning' : 'info'
      );
      claimLedger.pdfReports().filter((pdf) => pdf.status !== 'read').forEach((pdf) => {
        logOperator(
          'PHASE 4: CLAIM LEDGER',
          pdf.status === 'partial' ? 'PDF partly read' : 'PDF could not be read',
          pdf.note,
          pdf.url,
          'warning'
        );
      });
      const synthesisFindings = ledgerSummary
        ? [{ source: 'Claim Ledger (run-wide claim check)', content: ledgerSummary, confidence: 1 }, ...findingsRef.current]
        : findingsRef.current;
      let synthesisInfo: SynthesisInfo | null = null;
      const finalReportData = await runSafely((synthesizeGrandReport as typeof synthesizeGrandReportOpenAI)(
        topic,
        synthesisFindings,
        preferredSources,
        operatorTuningRef.current.authorityFloor,
        modelOverrides,
        requestOptions,
        {
          questionType: understanding.questionType,
          subject: searchSubject,
          alternatives: understanding.alternatives,
          timeSensitive: understanding.timeSensitive,
          ambiguityNote: understanding.ambiguityNote,
          addressLike
        },
        {
          // Evidence longer than the writer's input limit is condensed in parts, never truncated.
          log: (message, level) => logOperator('PHASE 4: SYNTHESIS', 'fit all evidence into the writer', message, undefined, level === 'error' ? 'error' : level === 'warning' ? 'warning' : 'info'),
          onInfo: (info) => { synthesisInfo = info; }
        }
      ));
      const rawText = (finalReportData as any)?.__rawText;
      if (rawText) {
        const providerLabel = provider === 'openai' ? 'openai' : 'gemini';
        logOperator(
          'PHASE 4: SYNTHESIS',
          'non-JSON output',
          'persist raw output in memory',
          `keys overseer_synthesis_raw_${providerLabel}_initial/_retry (memory only)`,
          'warning'
        );
      }
      
      // Calculate total unique sources across all agents
      const uniqueSourceCount = reportBackedSources.length;

      const baseReport = finalReportData && typeof finalReportData === 'object' && !(finalReportData as any).__rawText
        ? coerceReportData(finalReportData, topic)
        : null;

      let reportFromRaw: FinalReport | null = null;
      if (rawText) {
        const parsed = buildReportFromRawText(rawText, topic);
        if (parsed.report) {
          reportFromRaw = parsed.report;
        } else if (!looksLikeJsonText(rawText)) {
          const rawClean = dedupeParagraphs(rawText);
          const rawForReport = rawClean;
          reportFromRaw = {
            title: baseReport?.title || `Deep Dive: ${topic}`,
            summary: "Synthesis returned unstructured output. See report sections.",
            sections: [{
              title: "Synthesis Output",
              content: rawForReport,
              sources: []
            }],
            provenance: {
              totalSources: 0,
              methodAudit: baseReport?.provenance?.methodAudit || DEFAULT_METHOD_AUDIT
            }
          };
        } else {
          reportFromRaw = {
            title: baseReport?.title || `Deep Dive: ${topic}`,
            summary: "Synthesis returned malformed JSON. The raw output is stored in memory for debugging.",
            sections: [{
              title: "Synthesis Output Unavailable",
              content: "The synthesis model returned malformed JSON. Please re-run the report or try a smaller topic. Raw output is stored in memory for debugging.",
              sources: []
            }],
            provenance: {
              totalSources: 0,
              methodAudit: baseReport?.provenance?.methodAudit || DEFAULT_METHOD_AUDIT
            }
          };
        }
      }

      const normalizedReport = reportFromRaw || baseReport || {
        title: `Deep Dive: ${topic}`,
        summary: "Synthesis output unavailable. Please re-run the report.",
        sections: [{
          title: "Synthesis Incomplete",
          content: "The model did not return a structured report. Try a smaller topic, or re-run with more sources.",
          sources: []
        }],
        provenance: {
          totalSources: 0,
          methodAudit: DEFAULT_METHOD_AUDIT
        }
      };

      const parsedSections = Array.isArray(normalizedReport.sections) ? normalizedReport.sections : [];
      const allowedLookup = buildAllowedSourceLookup(reportBackedSources);
      let filteredOutCount = 0;
      let canonicalMatchedCount = 0;
      let sections = parsedSections.map((section: any) => {
        const originalSources = Array.isArray(section?.sources) ? section.sources : [];
        const inlineSources = extractUrlTokens(`${section?.content || ''}\n${section?.title || ''}`);
        const sourceCandidates = uniqueList([...originalSources, ...inlineSources]);
        const resolvedSources = sourceCandidates
          .map((s: string) => {
            const matched = resolveAllowedSourceUri(s, allowedLookup);
            if (matched && matched !== s) canonicalMatchedCount += 1;
            return matched;
          })
          .filter((s: string | null): s is string => typeof s === 'string' && s.length > 0);
        const sources = uniqueList(resolvedSources);
        const removed = sourceCandidates.length - sources.length;
        filteredOutCount += Math.max(0, removed);
        return { ...section, sources };
      });
      const parsedVisualizations = Array.isArray((normalizedReport as any)?.visualizations)
        ? (normalizedReport as any).visualizations
        : [];
      const visualizations = parsedVisualizations.map((viz: any) => {
        const originalSources = Array.isArray(viz?.sources) ? viz.sources : [];
        const inlineSources = extractUrlTokens(JSON.stringify(viz || {}));
        const sourceCandidates = uniqueList([...originalSources, ...inlineSources]);
        const resolvedSources = sourceCandidates
          .map((s: string) => {
            const matched = resolveAllowedSourceUri(s, allowedLookup);
            if (matched && matched !== s) canonicalMatchedCount += 1;
            return matched;
          })
          .filter((s: string | null): s is string => typeof s === 'string' && s.length > 0);
        const sources = uniqueList(resolvedSources);
        const removed = sourceCandidates.length - sources.length;
        filteredOutCount += Math.max(0, removed);
        return { ...viz, sources };
      });
      if (filteredOutCount > 0) {
        logOperator(
          'PHASE 4: SOURCE FILTER',
          'remove non-grounded links',
          `filtered ${filteredOutCount} ${plural(filteredOutCount, 'source')}`,
          'bibliography pruned',
          'warning'
        );
      }
      if (canonicalMatchedCount > 0) {
        logOperator(
          'PHASE 4: SOURCE FILTER',
          'canonical source matches applied',
          `remapped ${canonicalMatchedCount} source ${plural(canonicalMatchedCount, 'link')}`,
          undefined,
          'info'
        );
      }
      let summary = typeof normalizedReport.summary === 'string' && normalizedReport.summary.trim().length > 0
        ? normalizedReport.summary
        : "Summary generation failed.";

      if (sections.length === 0) {
        logOperator(
          'PHASE 4: SYNTHESIS',
          'missing structured sections',
          'inject fallback section',
          undefined,
          'warning'
        );
        sections = [{
          title: "Synthesis Incomplete",
          content: "The model did not return a structured report. Try a smaller topic, or re-run with more sources.",
          sources: []
        }];
      }

      const reportTitle = typeof normalizedReport.title === 'string' && normalizedReport.title.trim().length > 0
        ? normalizedReport.title
        : `Deep Dive: ${topic}`;
      let reportCandidate: FinalReport = {
        title: reportTitle,
        summary,
        sections,
        visualizations,
        provenance: {
          totalSources: uniqueSourceCount,
          methodAudit: normalizedReport.provenance?.methodAudit || DEFAULT_METHOD_AUDIT
        },
        schemaVersion: typeof (normalizedReport as any)?.schemaVersion === 'number' ? (normalizedReport as any).schemaVersion : 1
      };

      failureContext = 'PHASE 4 validation request';
      const validation = await runSafely(validateReport(
        topic,
        reportCandidate,
        preferredSources,
        operatorTuningRef.current.validationStrictness,
        modelOverrides,
        requestOptions
      ));
      const isValid = validation?.isValid === true;
      const validationIssues = Array.isArray(validation?.issues) ? validation.issues : [];
      const missingCitationCount = validationIssues.filter((issue: any) => {
        if (!issue || typeof issue !== 'object') return false;
        const problem = issue.problem || issue.type || issue.issueType;
        return problem === 'missing_citation' || problem === 'missing_citations';
      }).length;
      const postSynthesisPassed = isValid && validationIssues.length === 0;
      if (addressLike && !enforceUsOnlyPolicy) {
        const reasons: string[] = [];
        if (!isValid) reasons.push('validation_failed');
        if (missingCitationCount > 0) reasons.push(`missing_citations:${missingCitationCount}`);
        if (validationIssues.length > 0 && reasons.length === 0) {
          reasons.push(`validation_issues:${validationIssues.length}`);
        }
        recordEvidenceGate('post_synthesis', {
          passed: postSynthesisPassed,
          status: postSynthesisPassed ? 'clear' : 'soft_fail',
          reasons,
          metrics: {
            validationIssues: validationIssues.length,
            missingCitations: missingCitationCount
          }
        });
        postSynthesisGatePassed = postSynthesisPassed;
      }
      if (!isValid) {
        const issues = validationIssues.length > 0
          ? validationIssues.map((issue: any) => formatValidationIssue(issue))
          : [];
        logOperator(
          'PHASE 4: VALIDATION',
          'report failed validation',
          'append issues to report',
          issues.slice(0, 3).join(' | ') || 'Unspecified issues',
          'warning'
        );
        sections = [
          ...sections,
          {
            title: "Validation Issues",
            content: issues.length > 0 ? issues.join('\n') : "Validation failed. Claims may be unsupported.",
            sources: []
          }
        ];
        reportCandidate = {
          ...reportCandidate,
          sections
        };
      }

      // Always in the report, never left to the writer: what each verification checkpoint decided and
      // why (Overseer's reason, the user's decision or the timeout, costs, facts left unverified),
      // and how the evidence reached the writer when it did not fit in one request.
      const processSections: ReportSection[] = [];
      if (checkpointRecords.length > 0) processSections.push(checkpointReportSection(checkpointRecords));
      const usedSynthesisInfo = synthesisInfo as SynthesisInfo | null;
      if (critiquePartsInfos.length > 0) processSections.push(partsReadReportSection(critiquePartsInfos));
      if (usedSynthesisInfo && (usedSynthesisInfo.chunked || usedSynthesisInfo.lostParts.length > 0)) processSections.push(synthesisReportSection(usedSynthesisInfo));
      if (processSections.length > 0) {
        sections = [...sections, ...processSections];
        reportCandidate = { ...reportCandidate, sections };
      }

      const sourceMap = new Map((allRawSources as NormalizedSource[]).map(source => [source.uri, source]));
      let reportSources = uniqueList(sections.flatMap((s: any) => Array.isArray(s?.sources) ? s.sources : []));
      let reportSourceDetails: NormalizedSource[] = reportSources.map((uri) => {
        const mapped = sourceMap.get(uri);
        if (mapped) return mapped;
        return {
          uri,
          title: '',
          domain: normalizeDomain(uri),
          provider: 'unknown',
          kind: 'unknown'
        };
      });
      // re-use derived jurisdiction from earlier slot parsing
      const primaryRecordCoverage = addressLike && !enforceUsOnlyPolicy
        ? evaluatePrimaryRecordCoverage(reportSourceDetails, jurisdiction)
        : undefined;
      const addressEvidencePolicy = addressLike && !enforceUsOnlyPolicy
        ? enforceAddressEvidencePolicy({
            sections: reportCandidate.sections,
            sources: reportSourceDetails,
            jurisdiction,
            primaryRecordCoverage
          })
        : { sections: reportCandidate.sections, dataGaps: [], scaleCompatibility: [] };
      if (addressEvidencePolicy.sections !== reportCandidate.sections) {
        sections = addressEvidencePolicy.sections;
        reportCandidate = {
          ...reportCandidate,
          sections
        };
        reportSources = uniqueList(sections.flatMap((s: any) => Array.isArray(s?.sources) ? s.sources : []));
        reportSourceDetails = reportSources.map((uri) => {
          const mapped = sourceMap.get(uri);
          if (mapped) return mapped;
          return {
            uri,
            title: '',
            domain: normalizeDomain(uri),
            provider: 'unknown',
            kind: 'unknown'
          };
        });
      }
      const postCompliance = enforceCompliance(reportSourceDetails);
      const datasetCompliance = postCompliance.datasetCompliance;
      if (datasetCompliance.length > 0) {
        reportCandidate = {
          ...reportCandidate,
          provenance: {
            ...reportCandidate.provenance,
            datasetCompliance
          }
        };
      }
      if (complianceResult.summary) {
        reportCandidate = {
          ...reportCandidate,
          provenance: {
            ...reportCandidate.provenance,
            compliance: complianceResult.summary
          }
        };
      }
      if (primaryRecordCoverage) {
        reportCandidate = {
          ...reportCandidate,
          provenance: {
            ...reportCandidate.provenance,
            primaryRecordCoverage
          }
        };
        if (!primaryRecordCoverage.complete) {
          logOperator(
            'PHASE 4: PRIMARY RECORDS',
            'primary records checklist incomplete',
            'suppress complete badge',
            `missing ${primaryRecordCoverage.missing.join(', ') || 'none'}`,
            'warning'
          );
        }
      }
      const parcelResolutionMetrics = deriveParcelResolutionMetrics(primaryRecordCoverage, addressLike && !enforceUsOnlyPolicy);
      if (parcelResolutionMetrics) {
        runMetrics.parcelResolution = parcelResolutionMetrics;
      }
      if (isValid) {
        const newDomains = uniqueList(reportSources.map((s: string) => normalizeDomain(s)));
        const validatedMethods = Array.from(methodQuerySources.entries())
          .filter(([_, sources]) => sources.some(src => reportSources.includes(src)))
          .map(([query]) => query);
        const mergedDomains = uniqueList([...(knowledgeBase.domains || []), ...newDomains]).slice(-300);
        const mergedMethods = uniqueList([...(knowledgeBase.methods || []), ...validatedMethods]).slice(-300);
        saveKnowledgeBase({
          domains: mergedDomains,
          methods: mergedMethods,
          lastUpdated: Date.now()
        });
      } else {
        logOperator(
          'PHASE 4: KNOWLEDGE BASE',
          'skip update',
          'validation failed',
          undefined,
          'warning'
        );
      }

      const citationRegistry = buildCitationRegistry(reportSourceDetails);
      const policyDataGaps = [
        ...(unsupportedJurisdictionGap ? [unsupportedJurisdictionGap] : []),
        ...addressEvidencePolicy.dataGaps,
        ...openDataPortalDataGaps,
        ...cityProfileDataGaps
      ];
      const propertyDossier = addressLike
        ? buildPropertyDossier({
            topic,
            addressLike,
            jurisdiction,
            sections: reportCandidate.sections,
            registry: citationRegistry,
            primaryRecordCoverage,
            dataGaps: policyDataGaps
          })
        : undefined;
      const reportWithConfidence = {
        ...reportCandidate,
        sections: applyScaleCompatibility(
          applySectionConfidences(reportCandidate.sections, citationRegistry, propertyDossier?.dataGaps || []),
          addressEvidencePolicy.scaleCompatibility
        )
      };
      if (addressLike && !enforceUsOnlyPolicy) {
        const preRenderPassed = (preSynthesisGatePassed ?? true) && (postSynthesisGatePassed ?? true);
        const reasons: string[] = [];
        if (preSynthesisGatePassed === false) reasons.push('pre_synthesis_soft_fail');
        if (postSynthesisGatePassed === false) reasons.push('post_synthesis_soft_fail');
        recordEvidenceGate('pre_render', {
          passed: preRenderPassed,
          status: preRenderPassed ? 'clear' : 'soft_fail',
          reasons,
          metrics: {
            primaryRecordsMissing: primaryRecordCoverage?.missing?.length ?? 0
          }
        });
      }
      if (evidenceGateDecisions.length > 0) {
        runMetrics.evidenceGates = evidenceGateDecisions;
      }
      runMetrics.confidenceQuality = computeConfidenceQualityProxy(
        reportWithConfidence.sections,
        primaryRecordCoverage,
        addressEvidencePolicy.scaleCompatibility
      );
      runMetrics.runLatencyMs = Date.now() - runStartedAt;
      runMetrics.performance = {
        maxExternalCalls: performanceBudget.maxExternalCalls,
        externalCallsUsed: performanceState.externalCallsUsed,
        latencyBudgetMs: performanceBudget.latencyBudgetMs,
        latencyBudgetExceeded: performanceState.latencyBudgetExceeded,
        externalCallBudgetExceeded: performanceState.externalCallBudgetExceeded
      };
      if (performanceState.latencyBudgetExceeded || performanceState.externalCallBudgetExceeded) {
        const reasons = [
          performanceState.latencyBudgetExceeded ? 'latency budget hit' : null,
          performanceState.externalCallBudgetExceeded ? 'external call cap hit' : null
        ].filter(Boolean).join(' | ');
        logOperator(
          'PHASE 4: PERF GUARDRAIL',
          'performance guardrail triggered',
          'report finalized with capped search',
          reasons || undefined,
          'warning'
        );
      }
      const portalErrors = getPortalErrorMetrics();
      if (portalErrors) {
        runMetrics.portalErrors = portalErrors;
        const topCodes = Object.entries(portalErrors.byCode || {})
          .sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))
          .slice(0, 2)
          .map(([code, count]) => `${code}:${count}`)
          .join(' | ');
        logOperator(
          'PHASE 4: PORTAL ERRORS',
          'portal errors observed',
          `total ${portalErrors.total}`,
          topCodes || undefined,
          'warning'
        );
      }
      const sloGate = evaluateSloGate(runMetrics);
      if (sloGate.gateStatus === 'blocked') {
        logOperator(
          'PHASE 4: SLO GATE',
          'release gate blocked',
          'SLOs below baseline',
          sloGate.gateReasons?.slice(0, 2).join(' | '),
          'warning'
        );
      }
      const reportWithMetrics = {
        ...reportWithConfidence,
        provenance: {
          ...reportWithConfidence.provenance,
          runMetrics,
          sloGate
        }
      };
      const diagnosticsSection = buildDiagnosticsSection({
        rawSourceCount: allRawSources.length,
        allowedSourceCount: reportBackedSources.length,
        filteredOutCount,
        canonicalMatchedCount,
        blockedSourceCount: complianceResult.blockedSources.length,
        datasetComplianceCount: datasetCompliance.length,
        openDataGapCount: openDataPortalDataGaps.length + cityProfileDataGaps.length,
        primaryRecordCoverage
      });
      const hasDiagnosticsSection = reportWithMetrics.sections.some((section: any) =>
        String(section?.title || '').trim().toLowerCase() === 'diagnostics'
      );
      const reportWithDiagnostics = hasDiagnosticsSection
        ? reportWithMetrics
        : {
            ...reportWithMetrics,
            sections: [...reportWithMetrics.sections, diagnosticsSection]
          };
      const runDomains = uniqueList(reportBackedSources.map((uri) => normalizeDomain(uri)).filter(Boolean));
      const reportDomains = uniqueList(reportSourceDetails.map((source) => source.domain || normalizeDomain(source.uri)).filter(Boolean));
      const citationSurvivalRate = runDomains.length > 0
        ? reportDomains.filter((domain) => runDomains.includes(domain)).length / runDomains.length
        : 0;
      updateSnapshot({
        phase: 'PHASE 4: COMPLETE',
        citationSurvivalRate,
        preferredHitRate,
        authoritativeRatio,
        blockedSources: complianceResult.blockedSources.length
      });
      const nextLearningMap = new Map<string, SourceLearningStats>(sourceLearningByDomain);
      const sourceScoresByDomain = new Map<string, { authoritySum: number; recencySum: number; count: number }>();
      rankedSources.forEach((entry) => {
        const domain = entry.source.domain || normalizeDomain(entry.source.uri);
        if (!domain) return;
        const prev = sourceScoresByDomain.get(domain) || { authoritySum: 0, recencySum: 0, count: 0 };
        prev.authoritySum += entry.authorityScore;
        prev.recencySum += entry.recencyScore;
        prev.count += 1;
        sourceScoresByDomain.set(domain, prev);
      });
      sourceScoresByDomain.forEach((score, domain) => {
        const prev = nextLearningMap.get(domain);
        const seen = (prev?.runsSeen || 0) + 1;
        const validated = (prev?.runsValidated || 0) + (postSynthesisPassed ? 1 : 0);
        const authorityAvg = ((prev?.authorityAvg || 0) * (seen - 1) + (score.authoritySum / Math.max(1, score.count))) / seen;
        const recencyAvg = ((prev?.recencyAvg || 0) * (seen - 1) + (score.recencySum / Math.max(1, score.count))) / seen;
        const survival = ((prev?.citationSurvivalRate || 0) * (seen - 1) + citationSurvivalRate) / seen;
        nextLearningMap.set(domain, {
          domain,
          runsSeen: seen,
          runsValidated: validated,
          citationSurvivalRate: clamp01(survival),
          authorityAvg: clamp(authorityAvg, 0, 100),
          recencyAvg: clamp01(recencyAvg),
          lastSeenAt: Date.now()
        });
      });
      setSourceLearningUpdate(Array.from(nextLearningMap.values()).sort((a, b) => b.lastSeenAt - a.lastSeenAt).slice(0, 300));

      const finalUsage = getUsageSnapshot();
      setReportSafe({
        ...reportWithDiagnostics,
        propertyDossier: propertyDossier ?? undefined,
        runCost: finalUsage,
        attachments: openDataAttachments.length > 0 ? openDataAttachments : undefined,
        query: topic,
        completedAt: Date.now()
      });
      const usageFailures = summarizeFailures(finalUsage);
      if (usageFailures && isActive()) {
        setRunError({
          message: `${usageFailures.count} AI/search ${plural(usageFailures.count, 'call')} failed during this run; the report was built from the calls that succeeded. Last error: ${usageFailures.message}`,
          kind: usageFailures.kind,
          stage: 'during research',
          topic,
          at: Date.now(),
          fatal: false
        });
      }
      
      updateAgent(overseerId, { status: AgentStatus.COMPLETE });
      logOperator(
        'PHASE 4: COMPLETE',
        'final report ready',
        'deliver report to UI',
        undefined,
        'success'
      );
      setIsRunningSafe(false);

    } catch (e: any) {
      if (signal.aborted || runVersionRef.current !== runVersion || e?.name === 'AbortError') {
        return;
      }
      const safeErrorMessage = redactSensitiveTextWithPatterns(
        typeof e?.message === 'string' ? e.message : String(e),
        addressRedactionPatterns
      );
      const safeErrorDetail = failureContext
        ? `${failureContext}: ${safeErrorMessage}`
        : safeErrorMessage;
      console.error(safeErrorDetail);
      logOperator(
        'PHASE 4: FAILURE',
        'system error',
        'abort run',
        safeErrorDetail,
        'error'
      );
      updateAgent(overseerId, { status: AgentStatus.FAILED });
      const usageFailures = summarizeFailures(getUsageSnapshot());
      setOperatorPhaseCards((prev) => prev.map((card) => (
        card.status === 'running' ? { ...card, status: 'stopped', reason: `run failed: ${safeErrorMessage}` } : card
      )));
      if (isActive()) {
        setRunError({
          message: safeErrorMessage,
          kind: usageFailures?.kind || 'other',
          stage: failureContext || 'run',
          topic,
          at: Date.now(),
          fatal: true
        });
      }
      // Always leave the running state so the user can retry; the agents and logs stay visible.
      setIsRunningSafe(false);
    }
  }, [skills, queueExplainability, setPhaseCardState]);

  return {
    agents,
    logs,
    report,
    isRunning,
    startResearch,
    resetRun,
    showSavedReport,
    replaceReport,
    runError,
    skills,
    operatorSnapshot,
    operatorPhaseCards,
    operatorExplainability,
    operatorTuning,
    updateOperatorTuningLive,
    sourceLearningUpdate,
    checkpoint,
    resolveCheckpoint
  };
};
