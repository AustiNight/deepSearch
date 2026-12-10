import React, { useState, useEffect, useMemo } from 'react';
import { Activity, Brain, Settings, Search, Terminal, RotateCcw, Zap, Database, Trash2, Save, AlertTriangle, History } from 'lucide-react';
import { useOverseer } from './hooks/useOverseer';
import { AgentGraph } from './components/AgentGraph';
import { LogTerminal } from './components/LogTerminal';
import { ReportView } from './components/ReportView';
import { TransparencyPanel } from './components/TransparencyPanel';
import { OperatorConsole } from './components/OperatorConsole';
import { AgentStatus, LLMProvider, ModelOverrides, ModelRole, OpenDataAuthConfig, OperatorTuning, RunConfig, SourceLearningStats, UniversalSettingsPayload } from './types';
import { getOpenAIModelDefaults, loadModelOverrides, saveModelOverrides } from './services/modelOverrides';
import { resolveProxyBaseUrl } from './services/proxyBaseUrl';
import { deleteSavedReport, listSavedReports, loadSavedReport, saveReportToHistory, type SavedReportSummary } from './services/reportHistory';
import { formatUsd } from './services/usageLedger';
import { fetchAllowlist, updateAllowlist, type AllowlistUpdateResult } from './services/accessAllowlistService';
import {
  fetchUniversalSettings,
  updateUniversalSettings,
  type UniversalSettingsFetchResult,
  type UniversalSettingsUpdateResult
} from './services/universalSettingsService';
import { buildUniversalSettingsPayload, normalizeUniversalSettingsPayload } from './services/universalSettingsPayload';
import { isSystemTestTopic } from './data/verticalLogic';
import { fetchSocrataRagChunksById, querySocrataRag } from './services/socrataRagClient';
import { getRagUsageLog } from './services/ragTelemetry';
import type { RagChunk } from './services/ragIndex';
import {
  clearOpenDataPersistentConfig,
  getOpenDataConfig,
  getOpenDataPersistencePreference,
  setOpenDataPersistencePreference,
  updateOpenDataConfig
} from './services/openDataConfig';
import { dispatchTransparencyMapInvalidate } from './services/transparencyMapEvents';
import { initTransparencyMapStore } from './services/transparencyMapStore';
import {
  hasLocalSettingsSnapshot,
  readAllowlist,
  readAllowlistUpdatedAt,
  readProvider,
  readProviderKey,
  readRunConfig,
  readSettingsMetadata,
  readSettingsMigrationComplete,
  readUiPreferences,
  readUnlocked,
  consumeOptionalKeysPersistenceInvalidation,
  isOptionalKeysPersistenceSupported,
  updateSettingsMetadata,
  writeAllowlist,
  writeAllowlistUpdatedAt,
  writeProvider,
  writeProviderKey,
  writeRunConfig,
  writeSettingsMigrationComplete,
  writeUiPreferences,
  writeUnlocked
} from './services/storagePolicy';
import {
  SETTINGS_UPDATED_EVENT,
  MIN_AGENT_COUNT,
  MAX_AGENT_COUNT,
  MAX_METHOD_AGENTS,
  MIN_SEARCH_ROUNDS,
  MAX_SEARCH_ROUNDS,
  EARLY_STOP_DIMINISHING_SCORE,
  EARLY_STOP_NOVELTY_RATIO,
  EARLY_STOP_NEW_DOMAINS,
  EARLY_STOP_NEW_SOURCES,
  DEFAULT_ESTIMATED_CALL_LATENCY_MS,
  DEFAULT_PRIORITY_WEIGHTS
} from './constants';

const ENV_GEMINI_KEY = (process.env.GEMINI_API_KEY || '').trim();
const ENV_OPENAI_KEY = (process.env.OPENAI_API_KEY || '').trim();
const ENV_PROVIDER_RAW = (process.env.LLM_PROVIDER || '').trim().toLowerCase();
const ENV_SOCRATA_APP_TOKEN = (process.env.SOCRATA_APP_TOKEN || '').trim();
const ENV_ARCGIS_API_KEY = (process.env.ARCGIS_API_KEY || '').trim();
const ENV_GEOCODING_CONTACT_EMAIL = (process.env.GEOCODING_CONTACT_EMAIL || '').trim();
const ENV_PROVIDER = (ENV_PROVIDER_RAW === 'google' || ENV_PROVIDER_RAW === 'openai') ? ENV_PROVIDER_RAW : '';
const ENV_ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || '').trim();
const REQUIRES_PASSWORD = ENV_ADMIN_PASSWORD.length > 0;
// Same resolution the AI services use: an explicit PROXY_BASE_URL, else this page's own origin.
// In the browser the services always call the Worker at /api/*, which holds the provider keys,
// so no key is needed in the browser.
const PROXY_BASE_URL = resolveProxyBaseUrl();
const USE_PROXY = PROXY_BASE_URL.length > 0;
// The Worker holds an OpenAI key (no Gemini key is configured there), so proxy mode defaults to OpenAI.
const DEFAULT_PROVIDER: LLMProvider = (ENV_PROVIDER as LLMProvider)
  || (USE_PROXY ? 'openai' : (ENV_OPENAI_KEY && !ENV_GEMINI_KEY ? 'openai' : 'google'));
const parseEnvNumber = (value: string | undefined, fallback: number) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
};
const parseEnvFloat = (value: string | undefined, fallback: number, min = 0, max = 1) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
};
const ENV_MIN_AGENTS = parseEnvNumber(process.env.MIN_AGENT_COUNT, MIN_AGENT_COUNT);
const ENV_MAX_AGENTS = parseEnvNumber(process.env.MAX_AGENT_COUNT, MAX_AGENT_COUNT);
const ENV_MAX_METHOD_AGENTS = parseEnvNumber(process.env.MAX_METHOD_AGENTS, MAX_METHOD_AGENTS);
const ENV_MIN_ROUNDS = parseEnvNumber(process.env.MIN_SEARCH_ROUNDS, MIN_SEARCH_ROUNDS);
const ENV_MAX_ROUNDS = parseEnvNumber(process.env.MAX_SEARCH_ROUNDS, MAX_SEARCH_ROUNDS);
const ENV_EARLY_STOP_DIMINISHING = parseEnvFloat(process.env.EARLY_STOP_DIMINISHING_SCORE, EARLY_STOP_DIMINISHING_SCORE);
const ENV_EARLY_STOP_NOVELTY = parseEnvFloat(process.env.EARLY_STOP_NOVELTY_RATIO, EARLY_STOP_NOVELTY_RATIO);
const ENV_EARLY_STOP_NEW_DOMAINS = parseEnvNumber(process.env.EARLY_STOP_NEW_DOMAINS, EARLY_STOP_NEW_DOMAINS);
const ENV_EARLY_STOP_NEW_SOURCES = parseEnvNumber(process.env.EARLY_STOP_NEW_SOURCES, EARLY_STOP_NEW_SOURCES);
const ENV_ESTIMATED_CALL_LATENCY_MS = parseEnvNumber(process.env.ESTIMATED_CALL_LATENCY_MS, DEFAULT_ESTIMATED_CALL_LATENCY_MS);

const clonePriorityWeights = (input = DEFAULT_PRIORITY_WEIGHTS) => ({
  method: { ...input.method },
  sector: { ...input.sector }
});

const normalizePriorityWeights = (raw?: RunConfig['priorityWeights']) => {
  const defaults = DEFAULT_PRIORITY_WEIGHTS;
  const methodRaw = raw?.method || {};
  const sectorRaw = raw?.sector || {};
  const clampWeight = (value: unknown, fallback: number) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(0, Math.min(1, n));
  };
  return {
    method: {
      llm_method_discovery: clampWeight(methodRaw.llm_method_discovery, defaults.method.llm_method_discovery),
      address_direct: clampWeight(methodRaw.address_direct, defaults.method.address_direct),
      knowledge_base_method: clampWeight(methodRaw.knowledge_base_method, defaults.method.knowledge_base_method),
      knowledge_base_domain: clampWeight(methodRaw.knowledge_base_domain, defaults.method.knowledge_base_domain),
      method_template_fallback: clampWeight(methodRaw.method_template_fallback, defaults.method.method_template_fallback)
    },
    sector: {
      subtopicBoost: clampWeight(sectorRaw.subtopicBoost, defaults.sector.subtopicBoost),
      verticalSeedBase: clampWeight(sectorRaw.verticalSeedBase, defaults.sector.verticalSeedBase),
      rawSectorBase: clampWeight(sectorRaw.rawSectorBase, defaults.sector.rawSectorBase),
      fallback: clampWeight(sectorRaw.fallback, defaults.sector.fallback)
    }
  };
};

const DEFAULT_OPERATOR_TUNING: OperatorTuning = {
  explorationRatio: 0.35,
  preferredDomainWeight: 0.7,
  noveltyFloor: 0.2,
  authorityFloor: 70,
  validationStrictness: 'balanced',
  phaseBudgets: { phase05: 6, phase2b: 8, phase3b: 8 },
  sourcePolicy: { preferred: {}, suppressed: {}, blocked: [] }
};

const normalizeOperatorTuning = (raw?: OperatorTuning | null): OperatorTuning => {
  const sourcePolicy = raw?.sourcePolicy || DEFAULT_OPERATOR_TUNING.sourcePolicy;
  return {
    explorationRatio: Math.max(0, Math.min(1, Number(raw?.explorationRatio ?? DEFAULT_OPERATOR_TUNING.explorationRatio))),
    preferredDomainWeight: Math.max(0, Math.min(1, Number(raw?.preferredDomainWeight ?? DEFAULT_OPERATOR_TUNING.preferredDomainWeight))),
    noveltyFloor: Math.max(0, Math.min(1, Number(raw?.noveltyFloor ?? DEFAULT_OPERATOR_TUNING.noveltyFloor))),
    authorityFloor: Math.max(0, Math.min(100, Number(raw?.authorityFloor ?? DEFAULT_OPERATOR_TUNING.authorityFloor))),
    validationStrictness: raw?.validationStrictness === 'strict' || raw?.validationStrictness === 'permissive'
      ? raw.validationStrictness
      : 'balanced',
    phaseBudgets: {
      phase05: Math.max(1, Math.floor(Number(raw?.phaseBudgets?.phase05 ?? DEFAULT_OPERATOR_TUNING.phaseBudgets.phase05))),
      phase2b: Math.max(1, Math.floor(Number(raw?.phaseBudgets?.phase2b ?? DEFAULT_OPERATOR_TUNING.phaseBudgets.phase2b))),
      phase3b: Math.max(1, Math.floor(Number(raw?.phaseBudgets?.phase3b ?? DEFAULT_OPERATOR_TUNING.phaseBudgets.phase3b)))
    },
    sourcePolicy: {
      preferred: { ...(sourcePolicy.preferred || {}) },
      suppressed: { ...(sourcePolicy.suppressed || {}) },
      blocked: Array.isArray(sourcePolicy.blocked) ? Array.from(new Set(sourcePolicy.blocked.map((d) => String(d).toLowerCase()))) : []
    }
  };
};

const DEFAULT_RUN_CONFIG: RunConfig = {
  minAgents: ENV_MIN_AGENTS,
  maxAgents: ENV_MAX_AGENTS,
  maxMethodAgents: ENV_MAX_METHOD_AGENTS,
  forceExhaustion: false,
  minRounds: ENV_MIN_ROUNDS,
  maxRounds: ENV_MAX_ROUNDS,
  earlyStopDiminishingScore: ENV_EARLY_STOP_DIMINISHING,
  earlyStopNoveltyRatio: ENV_EARLY_STOP_NOVELTY,
  earlyStopNewDomains: ENV_EARLY_STOP_NEW_DOMAINS,
  earlyStopNewSources: ENV_EARLY_STOP_NEW_SOURCES,
  estimatedCallLatencyMs: ENV_ESTIMATED_CALL_LATENCY_MS,
  priorityWeights: clonePriorityWeights()
};

const MODEL_NAME_PATTERN = /^[A-Za-z0-9._:-]+$/;
const isModelNameValid = (value: string) => MODEL_NAME_PATTERN.test(value.trim());
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const OPENAI_MODEL_SUGGESTIONS = [
  'gpt-6.2-sol',
  'gpt-6.1-terra',
  'gpt-6-luna',
  'gpt-5.5',
  'gpt-5.4-mini'
];

const MODEL_ROLE_CONFIG: Array<{ role: ModelRole; label: string; help: string }> = [
  { role: 'overseer_planning', label: 'Overseer Planning', help: 'Plans the run; fast model usually fine.' },
  { role: 'method_discovery', label: 'Method Discovery', help: 'Builds search tactics; fast model is cost-friendly.' },
  { role: 'sector_analysis', label: 'Sector Analysis', help: 'Maps angles; reasoning model boosts coverage.' },
  { role: 'deep_research_l1', label: 'Deep Research L1', help: 'First-pass research; fast model controls cost.' },
  { role: 'deep_research_l2', label: 'Deep Research L2', help: 'Follow-up dives; stronger model improves recall.' },
  { role: 'method_audit', label: 'Method Audit', help: 'Audits method quality; fast model is usually enough.' },
  { role: 'gap_hunter', label: 'Gap Hunter', help: 'Finds missing leads; reasoning model recommended.' },
  { role: 'exhaustion_scout', label: 'Exhaustion Scout', help: 'Tests saturation; fast model is fine.' },
  { role: 'critique', label: 'Critique', help: 'Critiques findings; reasoning model recommended.' },
  { role: 'synthesis', label: 'Synthesis', help: 'Writes the report; larger model recommended.' },
  { role: 'validation', label: 'Validation', help: 'Validates results; reasoning model recommended.' }
];

const sanitizeModelOverrideDraft = (overrides: ModelOverrides): ModelOverrides => {
  const sanitized: ModelOverrides = {};
  for (const { role } of MODEL_ROLE_CONFIG) {
    const value = (overrides[role] || '').trim();
    if (value && isModelNameValid(value)) {
      sanitized[role] = value;
    }
  }
  return sanitized;
};

const parseAllowlistText = (text: string) => {
  const entries: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  const chunks = text.split(/[\n,]+/);
  for (const chunk of chunks) {
    const value = chunk.trim().toLowerCase();
    if (!value) continue;
    if (!EMAIL_PATTERN.test(value)) {
      invalid.push(value);
      continue;
    }
    if (seen.has(value)) continue;
    seen.add(value);
    entries.push(value);
  }
  return { entries, invalid };
};

const isUniversalSettingsFetchFailure = (
  result: UniversalSettingsFetchResult
): result is Extract<UniversalSettingsFetchResult, { ok: false }> => result.ok === false;

const isUniversalSettingsUpdateFailure = (
  result: UniversalSettingsUpdateResult
): result is Extract<UniversalSettingsUpdateResult, { ok: false }> => result.ok === false;

const isAllowlistUpdateFailure = (
  result: AllowlistUpdateResult
): result is Extract<AllowlistUpdateResult, { ok: false }> => result.ok === false;

const sanitizeOpenDataAuth = (input: OpenDataAuthConfig): OpenDataAuthConfig => {
  const normalize = (value?: string) => {
    const trimmed = (value || '').trim();
    return trimmed ? trimmed : undefined;
  };
  return {
    socrataAppToken: normalize(input.socrataAppToken),
    arcgisApiKey: normalize(input.arcgisApiKey),
    geocodingEmail: normalize(input.geocodingEmail)
  };
};

const applyEnvOpenDataAuthFallback = (input: OpenDataAuthConfig): OpenDataAuthConfig => ({
  socrataAppToken: input.socrataAppToken || ENV_SOCRATA_APP_TOKEN || undefined,
  arcgisApiKey: input.arcgisApiKey || ENV_ARCGIS_API_KEY || undefined,
  geocodingEmail: input.geocodingEmail || ENV_GEOCODING_CONTACT_EMAIL || undefined
});

type GraphVisualizationPrefs = {
  motion: boolean;
  links: boolean;
  focus: boolean;
  compact: boolean;
};

const normalizeGraphVisualizationPrefs = (raw?: Partial<GraphVisualizationPrefs>): GraphVisualizationPrefs => ({
  motion: raw?.motion !== false,
  links: raw?.links !== false,
  focus: raw?.focus !== false,
  compact: raw?.compact === true
});

const App: React.FC = () => {
  const [topic, setTopic] = useState('');
  const [provider, setProvider] = useState<LLMProvider>(DEFAULT_PROVIDER);
  const [keyOverrides, setKeyOverrides] = useState<{ google: string; openai: string }>({ google: '', openai: '' });
  const [runConfig, setRunConfig] = useState<RunConfig>({ ...DEFAULT_RUN_CONFIG });
  const [operatorTuningSettings, setOperatorTuningSettings] = useState<OperatorTuning>(DEFAULT_OPERATOR_TUNING);
  const [sourceLearning, setSourceLearning] = useState<SourceLearningStats[]>([]);
  const [modelOverrides, setModelOverrides] = useState<ModelOverrides>({});
  const [draftProvider, setDraftProvider] = useState<LLMProvider>(DEFAULT_PROVIDER);
  const [draftKeys, setDraftKeys] = useState<{ google: string; openai: string }>({ google: '', openai: '' });
  const [draftRunConfig, setDraftRunConfig] = useState<RunConfig>({ ...DEFAULT_RUN_CONFIG });
  const [draftOperatorTuning, setDraftOperatorTuning] = useState<OperatorTuning>(DEFAULT_OPERATOR_TUNING);
  const [draftModelOverrides, setDraftModelOverrides] = useState<ModelOverrides>({});
  const [draftOpenDataAuth, setDraftOpenDataAuth] = useState<OpenDataAuthConfig>(() => (
    { ...applyEnvOpenDataAuthFallback(getOpenDataConfig().auth) }
  ));
  const [openDataPersist, setOpenDataPersist] = useState<boolean>(() => getOpenDataPersistencePreference());
  const [optionalKeysPolicyReady] = useState<boolean>(() => isOptionalKeysPersistenceSupported());
  const [openDataPersistNeedsReconsent, setOpenDataPersistNeedsReconsent] = useState<boolean>(false);
  const [ragQuery, setRagQuery] = useState('catalog/v1 search_context q limit offset');
  const [ragHits, setRagHits] = useState<RagChunk[]>([]);
  const [ragStatus, setRagStatus] = useState<'idle' | 'loading' | 'error'>('idle');
  const [ragError, setRagError] = useState('');
  const [ragContextMeta, setRagContextMeta] = useState<{ context: string; query: string; usedAt: number } | null>(null);
  const [bulkModelValue, setBulkModelValue] = useState('');
  const [accessAllowlist, setAccessAllowlist] = useState<string[]>([]);
  const [draftAllowlistText, setDraftAllowlistText] = useState('');
  const [allowlistInput, setAllowlistInput] = useState('');
  const [allowlistInputError, setAllowlistInputError] = useState('');
  const [allowlistCopyStatus, setAllowlistCopyStatus] = useState('');
  const [allowlistUpdatedAt, setAllowlistUpdatedAt] = useState<string | null>(null);
  const [allowlistSyncStatus, setAllowlistSyncStatus] = useState<{ tone: 'success' | 'error' | 'warning' | 'info'; message: string } | null>(null);
  const [allowlistSyncing, setAllowlistSyncing] = useState(false);
  const [settingsSyncStatus, setSettingsSyncStatus] = useState<{ tone: 'success' | 'error' | 'warning' | 'info'; message: string } | null>(null);
  const [settingsSyncing, setSettingsSyncing] = useState(false);
  const [settingsUpdatedAt, setSettingsUpdatedAt] = useState<string | null>(null);
  const [settingsUpdatedBy, setSettingsUpdatedBy] = useState<string | null>(null);
  const [settingsVersion, setSettingsVersion] = useState<number | null>(null);
  const [settingsConflict, setSettingsConflict] = useState<UniversalSettingsPayload | null>(null);
  const [settingsConflictMeta, setSettingsConflictMeta] = useState<{ updatedAt: string | null; updatedBy: string | null; version: number | null } | null>(null);
  const [settingsCloudStatus, setSettingsCloudStatus] = useState<'unknown' | 'available' | 'unavailable' | 'unauthorized'>('unknown');
  const [showSettings, setShowSettings] = useState(false);
  const [showSkills, setShowSkills] = useState(false);
  const [showTransparency, setShowTransparency] = useState(false);
  const [showGuardrailDebug, setShowGuardrailDebug] = useState<boolean>(() => readUiPreferences().showGuardrailDebug === true);
  const [showOperatorConsole, setShowOperatorConsole] = useState<boolean>(true);
  const [graphVisualization, setGraphVisualization] = useState<GraphVisualizationPrefs>(() => (
    normalizeGraphVisualizationPrefs(readUiPreferences().graphVisualization)
  ));
  const [isUnlocked, setIsUnlocked] = useState(!REQUIRES_PASSWORD);
  const [showAuth, setShowAuth] = useState(false);
  const [authInput, setAuthInput] = useState('');
  const [authError, setAuthError] = useState('');
  const [pendingAction, setPendingAction] = useState<'settings' | 'start' | null>(null);

  useEffect(() => {
    initTransparencyMapStore();
  }, []);

  const dispatchSettingsUpdate = (detail?: Record<string, unknown>) => {
    if (typeof window === 'undefined') return;
    try {
      window.dispatchEvent(new CustomEvent(SETTINGS_UPDATED_EVENT, { detail }));
      dispatchTransparencyMapInvalidate({
        source: 'settings-save',
        reason: 'settings update dispatched',
        changes: ['settings']
      });
    } catch (_) {
      // ignore
    }
  };

  const persistGuardrailDebug = (value: boolean) => {
    setShowGuardrailDebug(value);
    const current = readUiPreferences();
    writeUiPreferences({ ...current, showGuardrailDebug: value });
  };

  const updateGraphVisualization = (key: keyof GraphVisualizationPrefs, value: boolean) => {
    setGraphVisualization(prev => {
      const next = { ...prev, [key]: value };
      const current = readUiPreferences();
      writeUiPreferences({ ...current, graphVisualization: next });
      return next;
    });
  };

  const resolvedPriorityWeights = normalizePriorityWeights(draftRunConfig.priorityWeights);
  const updatePriorityWeight = (
    section: 'method' | 'sector',
    key: string,
    value: number
  ) => {
    const current = normalizePriorityWeights(draftRunConfig.priorityWeights);
    const next = {
      ...current,
      [section]: {
        ...current[section],
        [key]: value
      }
    };
    setDraftRunConfig(prev => ({ ...prev, priorityWeights: next }));
  };

  const findLatestRagContext = () => {
    const log = getRagUsageLog();
    if (log.length === 0) return null;
    for (let i = log.length - 1; i >= 0; i -= 1) {
      const entry = log[i];
      if (entry.context && !entry.context.startsWith('developer_reference')) {
        return entry;
      }
    }
    return log[log.length - 1];
  };

  const handleRagLookup = async () => {
    const query = ragQuery.trim();
    if (!query) {
      setRagError('Enter a query to search the RAG bundle.');
      return;
    }
    setRagStatus('loading');
    setRagError('');
    setRagContextMeta(null);
    try {
      const hits = await querySocrataRag(query, { topK: 4, context: 'developer_reference_manual' });
      setRagHits(hits);
      if (hits.length === 0) {
        setRagError('No snippets matched.');
      }
      setRagContextMeta({ context: 'manual_query', query, usedAt: Date.now() });
      setRagStatus('idle');
    } catch (_) {
      setRagStatus('error');
      setRagError('RAG lookup failed.');
    }
  };

  const handleRagContextLookup = async () => {
    setRagStatus('loading');
    setRagError('');
    const latest = findLatestRagContext();
    if (!latest) {
      setRagStatus('idle');
      setRagError('No recent RAG context available. Run discovery planning first.');
      return;
    }
    try {
      if (latest.query) {
        setRagQuery(latest.query);
      }
      const chunks = await fetchSocrataRagChunksById(latest.chunkIds, { limit: 6 });
      setRagHits(chunks);
      setRagContextMeta({
        context: latest.context || 'unknown_context',
        query: latest.query || 'unknown_query',
        usedAt: latest.usedAt
      });
      if (chunks.length === 0) {
        setRagError('No snippets found for the latest context.');
      }
      setRagStatus('idle');
    } catch (_) {
      setRagStatus('error');
      setRagError('RAG lookup failed.');
    }
  };

  const persistSettingsMetadata = (meta: { updatedAt?: string | null; updatedBy?: string | null; version?: number | null }) => {
    const updatedAt = meta.updatedAt ?? null;
    const updatedBy = meta.updatedBy ?? null;
    const version = typeof meta.version === 'number' ? meta.version : null;
    setSettingsUpdatedAt(updatedAt);
    setSettingsUpdatedBy(updatedBy);
    setSettingsVersion(version);
    updateSettingsMetadata({ updatedAt, updatedBy, version });
    dispatchSettingsUpdate({ updatedAt, updatedBy, version, source: 'cloud' });
  };

  const applySettingsPayload = (payload: UniversalSettingsPayload, options?: { updateDraft?: boolean }) => {
    setProvider(payload.provider);
    setRunConfig(payload.runConfig);
    const resolvedTuning = normalizeOperatorTuning(payload.operatorTuning || DEFAULT_OPERATOR_TUNING);
    setOperatorTuningSettings(resolvedTuning);
    setSourceLearning(Array.isArray(payload.sourceLearning) ? payload.sourceLearning : []);
    setModelOverrides(payload.modelOverrides);
    writeProvider(payload.provider);
    writeRunConfig(payload.runConfig);
    saveModelOverrides(payload.modelOverrides);
    if (payload.keyOverrides) {
      const googleKey = (payload.keyOverrides.google || '').trim();
      const openaiKey = (payload.keyOverrides.openai || '').trim();
      const nextKeys = { google: googleKey, openai: openaiKey };
      setKeyOverrides(nextKeys);
      writeProviderKey('google', googleKey);
      writeProviderKey('openai', openaiKey);
    }
    if (payload.openDataConfig) {
      updateOpenDataConfig(payload.openDataConfig, { persist: getOpenDataPersistencePreference() });
    }
    if (Array.isArray(payload.accessAllowlist)) {
      setAccessAllowlist(payload.accessAllowlist);
      writeAllowlist(JSON.stringify(payload.accessAllowlist));
    }
    if (options?.updateDraft) {
      setDraftProvider(payload.provider);
      setDraftRunConfig(payload.runConfig);
      setDraftOperatorTuning(normalizeOperatorTuning(payload.operatorTuning || DEFAULT_OPERATOR_TUNING));
      setDraftModelOverrides(payload.modelOverrides);
      if (payload.keyOverrides) {
        setDraftKeys({
          google: payload.keyOverrides.google || '',
          openai: payload.keyOverrides.openai || ''
        });
      }
      if (payload.openDataConfig?.auth) {
        setDraftOpenDataAuth(payload.openDataConfig.auth);
      }
      if (Array.isArray(payload.accessAllowlist)) {
        setDraftAllowlistText(payload.accessAllowlist.join('\n'));
      }
    }
  };

  const recordLocalSettingsUpdate = () => {
    const stamp = new Date().toISOString();
    updateSettingsMetadata({ localUpdatedAt: stamp });
    dispatchSettingsUpdate({ localUpdatedAt: stamp, source: 'local' });
  };

  const areAllowlistsEqual = (left: string[], right: string[]) => {
    if (left.length !== right.length) return false;
    const setLeft = new Set(left);
    for (const entry of right) {
      if (!setLeft.has(entry)) return false;
    }
    return true;
  };

  const refreshAllowlistFromWorker = async (showStatus: boolean, updateDraft = false) => {
    setAllowlistSyncing(true);
    if (showStatus) {
      setAllowlistSyncStatus({ tone: 'info', message: 'SYNCING ACCESS ALLOWLIST…' });
    }
    try {
      const data = await fetchAllowlist();
      const entries = Array.isArray(data?.entries) ? data.entries : [];
      setAccessAllowlist(entries);
      writeAllowlist(JSON.stringify(entries));
      if (data?.updatedAt) {
        setAllowlistUpdatedAt(data.updatedAt);
        writeAllowlistUpdatedAt(data.updatedAt);
      } else {
        setAllowlistUpdatedAt(null);
        writeAllowlistUpdatedAt(null);
      }
      if (updateDraft) {
        setDraftAllowlistText(entries.join('\n'));
      }
      if (showStatus) {
        const stamp = data?.updatedAt ? ` (updated ${new Date(data.updatedAt).toLocaleString()})` : '';
        setAllowlistSyncStatus({ tone: 'success', message: `ALLOWLIST SYNCED${stamp}` });
      }
    } catch (err) {
      if (showStatus) {
        const message = err instanceof Error ? err.message : 'Allowlist sync failed.';
        setAllowlistSyncStatus({ tone: 'error', message: `SYNC FAILED: ${message}` });
      }
    } finally {
      setAllowlistSyncing(false);
    }
  };

  const syncUniversalSettingsFromCloud = async (localSnapshot: UniversalSettingsPayload, hasLocalSettings: boolean) => {
    setSettingsSyncing(true);
    try {
      const result = await fetchUniversalSettings();
      if (isUniversalSettingsFetchFailure(result)) {
        const unauthorized = result.status === 401 || result.status === 403;
        setSettingsCloudStatus(unauthorized ? 'unauthorized' : 'unavailable');
        setSettingsSyncStatus({
          tone: unauthorized ? 'warning' : 'info',
          message: unauthorized
            ? 'Cloud settings unavailable (Access auth missing). Using local settings.'
            : 'Cloud settings unavailable. Using local settings.'
        });
        return;
      }

      setSettingsCloudStatus('available');
      const data = result.data;
      if (data.settings) {
        const normalized = normalizeUniversalSettingsPayload(data.settings, {
          provider: DEFAULT_PROVIDER,
          runConfig: DEFAULT_RUN_CONFIG
        });
        if (normalized) {
          applySettingsPayload(normalized);
          persistSettingsMetadata({
            updatedAt: data.updatedAt ?? null,
            updatedBy: data.updatedBy ?? null,
            version: data.version ?? null
          });
        }
        return;
      }

      const migrationComplete = readSettingsMigrationComplete();
      if (!migrationComplete && hasLocalSettings) {
        const migrationResult = await updateUniversalSettings(localSnapshot, null, null);
        if (!isUniversalSettingsUpdateFailure(migrationResult)) {
          persistSettingsMetadata({
            updatedAt: migrationResult.data.updatedAt ?? null,
            updatedBy: migrationResult.data.updatedBy ?? null,
            version: migrationResult.data.version ?? null
          });
          writeSettingsMigrationComplete(true);
          setSettingsSyncStatus({ tone: 'success', message: 'Migrated local settings to cloud.' });
        } else {
          setSettingsSyncStatus({
            tone: 'warning',
            message: `Settings migration failed: ${migrationResult.error}`
          });
        }
      }
    } catch (err) {
      setSettingsCloudStatus('unavailable');
      const message = err instanceof Error ? err.message : 'Cloud settings unavailable.';
      setSettingsSyncStatus({ tone: 'info', message });
    } finally {
      setSettingsSyncing(false);
    }
  };

  // Initialize from local storage if available
  useEffect(() => {
    const storedProvider = readProvider();
    const resolvedProvider = storedProvider === 'google' || storedProvider === 'openai' ? storedProvider : DEFAULT_PROVIDER;
    setProvider(resolvedProvider);

    const storedGoogle = readProviderKey('google') || '';
    const storedOpenAI = readProviderKey('openai') || '';
    setKeyOverrides({ google: storedGoogle, openai: storedOpenAI });

    let resolvedRunConfig: RunConfig = { ...DEFAULT_RUN_CONFIG };
    try {
      const parsed = readRunConfig() as Partial<RunConfig> | null;
      if (parsed && typeof parsed === 'object') {
        const minAgents = parseEnvNumber(parsed?.minAgents?.toString(), ENV_MIN_AGENTS);
        const maxAgents = parseEnvNumber(parsed?.maxAgents?.toString(), ENV_MAX_AGENTS);
        const maxMethodAgents = parseEnvNumber(parsed?.maxMethodAgents?.toString(), ENV_MAX_METHOD_AGENTS);
        const forceExhaustion = parsed?.forceExhaustion === true;
        const minRounds = parseEnvNumber(parsed?.minRounds?.toString(), ENV_MIN_ROUNDS);
        const maxRounds = parseEnvNumber(parsed?.maxRounds?.toString(), ENV_MAX_ROUNDS);
        const earlyStopDiminishingScore = parseEnvFloat(parsed?.earlyStopDiminishingScore?.toString(), ENV_EARLY_STOP_DIMINISHING);
        const earlyStopNoveltyRatio = parseEnvFloat(parsed?.earlyStopNoveltyRatio?.toString(), ENV_EARLY_STOP_NOVELTY);
        const earlyStopNewDomains = parseEnvNumber(parsed?.earlyStopNewDomains?.toString(), ENV_EARLY_STOP_NEW_DOMAINS);
        const earlyStopNewSources = parseEnvNumber(parsed?.earlyStopNewSources?.toString(), ENV_EARLY_STOP_NEW_SOURCES);
        const estimatedCallLatencyMs = parseEnvNumber(parsed?.estimatedCallLatencyMs?.toString(), ENV_ESTIMATED_CALL_LATENCY_MS);
        const priorityWeights = normalizePriorityWeights(parsed?.priorityWeights);
        resolvedRunConfig = {
          minAgents,
          maxAgents: Math.max(minAgents, maxAgents),
          maxMethodAgents,
          forceExhaustion,
          minRounds,
          maxRounds: Math.max(minRounds, maxRounds),
          earlyStopDiminishingScore,
          earlyStopNoveltyRatio,
          earlyStopNewDomains,
          earlyStopNewSources,
          estimatedCallLatencyMs,
          priorityWeights
        };
      }
    } catch (_) {
      // ignore
    }
    setRunConfig(resolvedRunConfig);

    const storedOverrides = sanitizeModelOverrideDraft(loadModelOverrides());
    setModelOverrides(storedOverrides);

    let resolvedAllowlist: string[] = [];
    try {
      const storedAllowlist = readAllowlist();
      if (storedAllowlist) {
        try {
          const parsed = JSON.parse(storedAllowlist);
          if (Array.isArray(parsed)) {
            resolvedAllowlist = parseAllowlistText(parsed.join('\n')).entries;
          } else if (typeof parsed === 'string') {
            resolvedAllowlist = parseAllowlistText(parsed).entries;
          }
        } catch (_) {
          resolvedAllowlist = parseAllowlistText(storedAllowlist).entries;
        }
      }
    } catch (_) {
      // ignore
    }
    setAccessAllowlist(resolvedAllowlist);

    try {
      const storedUpdatedAt = readAllowlistUpdatedAt();
      if (storedUpdatedAt) setAllowlistUpdatedAt(storedUpdatedAt);
    } catch (_) {
      // ignore
    }

    try {
      const meta = readSettingsMetadata();
      if (meta.updatedAt) setSettingsUpdatedAt(meta.updatedAt);
      if (meta.updatedBy) setSettingsUpdatedBy(meta.updatedBy);
      if (typeof meta.version === 'number') setSettingsVersion(meta.version);
    } catch (_) {
      // ignore
    }

    if (REQUIRES_PASSWORD) {
      try {
        if (readUnlocked()) setIsUnlocked(true);
      } catch (_) {
        // ignore
      }
    }

    const seededOpenDataConfig = (() => {
      const current = getOpenDataConfig();
      const seededAuth = applyEnvOpenDataAuthFallback(current.auth || {});
      const next = {
        ...current,
        auth: seededAuth
      };
      updateOpenDataConfig(next, { persist: getOpenDataPersistencePreference() });
      return next;
    })();
    const hasLocalSettings = hasLocalSettingsSnapshot();
    const localSnapshot = buildUniversalSettingsPayload({
      provider: resolvedProvider,
      runConfig: resolvedRunConfig,
      modelOverrides: storedOverrides,
      keyOverrides: { google: storedGoogle, openai: storedOpenAI },
      openDataConfig: seededOpenDataConfig,
      operatorTuning: operatorTuningSettings,
      sourceLearning,
      defaults: { runConfig: DEFAULT_RUN_CONFIG }
    });

    const init = async () => {
      await syncUniversalSettingsFromCloud(localSnapshot, hasLocalSettings);
      await refreshAllowlistFromWorker(false);
    };

    void init();
  }, []);

  const handleSaveKey = async () => {
    setSettingsSyncStatus(null);
    setSettingsConflict(null);
    setSettingsConflictMeta(null);
    const nextKeys = {
      google: draftKeys.google.trim(),
      openai: draftKeys.openai.trim()
    };
    const minAgents = Math.max(1, Math.floor(Number(draftRunConfig.minAgents) || ENV_MIN_AGENTS));
    const maxAgents = Math.max(minAgents, Math.floor(Number(draftRunConfig.maxAgents) || ENV_MAX_AGENTS));
    const maxMethodAgents = Math.max(1, Math.floor(Number(draftRunConfig.maxMethodAgents) || ENV_MAX_METHOD_AGENTS));
    const minRounds = Math.max(1, Math.floor(Number(draftRunConfig.minRounds) || ENV_MIN_ROUNDS));
    const maxRounds = Math.max(minRounds, Math.floor(Number(draftRunConfig.maxRounds) || ENV_MAX_ROUNDS));
    const rawDiminishing = Number(draftRunConfig.earlyStopDiminishingScore);
    const rawNovelty = Number(draftRunConfig.earlyStopNoveltyRatio);
    const rawNewDomains = Number(draftRunConfig.earlyStopNewDomains);
    const rawNewSources = Number(draftRunConfig.earlyStopNewSources);
    const rawEstimatedLatency = Number(draftRunConfig.estimatedCallLatencyMs);
    const earlyStopDiminishingScore = Math.max(0, Math.min(1, Number.isFinite(rawDiminishing) ? rawDiminishing : ENV_EARLY_STOP_DIMINISHING));
    const earlyStopNoveltyRatio = Math.max(0, Math.min(1, Number.isFinite(rawNovelty) ? rawNovelty : ENV_EARLY_STOP_NOVELTY));
    const earlyStopNewDomains = Math.max(0, Math.floor(Number.isFinite(rawNewDomains) ? rawNewDomains : ENV_EARLY_STOP_NEW_DOMAINS));
    const earlyStopNewSources = Math.max(0, Math.floor(Number.isFinite(rawNewSources) ? rawNewSources : ENV_EARLY_STOP_NEW_SOURCES));
    const estimatedCallLatencyMs = Math.max(500, Math.floor(Number.isFinite(rawEstimatedLatency) ? rawEstimatedLatency : ENV_ESTIMATED_CALL_LATENCY_MS));
    const priorityWeights = normalizePriorityWeights(draftRunConfig.priorityWeights);
    const nextRunConfig = {
      minAgents,
      maxAgents,
      maxMethodAgents,
      forceExhaustion: draftRunConfig.forceExhaustion,
      minRounds,
      maxRounds,
      earlyStopDiminishingScore,
      earlyStopNoveltyRatio,
      earlyStopNewDomains,
      earlyStopNewSources,
      estimatedCallLatencyMs,
      priorityWeights
    };

    setProvider(draftProvider);
    setKeyOverrides(nextKeys);
    setRunConfig(nextRunConfig);
    setOperatorTuningSettings(normalizeOperatorTuning(draftOperatorTuning));
    writeProvider(draftProvider);
    writeRunConfig(nextRunConfig);
    recordLocalSettingsUpdate();

    if (nextKeys.google) {
      writeProviderKey('google', nextKeys.google);
    } else {
      writeProviderKey('google', '');
    }
    if (nextKeys.openai) {
      writeProviderKey('openai', nextKeys.openai);
    } else {
      writeProviderKey('openai', '');
    }

    const nextOpenDataAuth = sanitizeOpenDataAuth(draftOpenDataAuth);
    updateOpenDataConfig({ auth: nextOpenDataAuth }, { persist: openDataPersist });
    if (openDataPersist) {
      setOpenDataPersistencePreference(true);
    } else {
      setOpenDataPersistencePreference(false);
      clearOpenDataPersistentConfig();
    }

    const sanitizedOverrides = sanitizeModelOverrideDraft(draftModelOverrides);
    setModelOverrides(sanitizedOverrides);
    saveModelOverrides(sanitizedOverrides);

    const sanitizedAllowlist = parseAllowlistText(draftAllowlistText).entries;
    const allowlistChanged = !areAllowlistsEqual(sanitizedAllowlist, accessAllowlist);
    let allowlistOk = true;
    if (allowlistChanged) {
      setAllowlistSyncStatus({ tone: 'info', message: 'SYNCING ACCESS ALLOWLIST…' });
      setAllowlistSyncing(true);
      try {
        const allowlistResult = await updateAllowlist(sanitizedAllowlist, allowlistUpdatedAt);
        if (!isAllowlistUpdateFailure(allowlistResult)) {
          const { entries, updatedAt } = allowlistResult.data;
          const resolvedEntries = Array.isArray(entries) ? entries : sanitizedAllowlist;
          setAccessAllowlist(resolvedEntries);
          writeAllowlist(JSON.stringify(resolvedEntries));
          if (updatedAt) {
            setAllowlistUpdatedAt(updatedAt);
            writeAllowlistUpdatedAt(updatedAt);
          }
          setDraftAllowlistText(resolvedEntries.join('\n'));
          setAllowlistSyncStatus({
            tone: 'success',
            message: `SYNCED TO CLOUDFLARE ACCESS (${resolvedEntries.length} ENTRIES).`
          });
        } else if (allowlistResult.status === 409 || allowlistResult.status === 428) {
          allowlistOk = false;
          setAllowlistSyncStatus({
            tone: 'warning',
            message: 'ALLOWLIST CHANGED ON SERVER. REFRESH BEFORE RESUBMITTING.'
          });
        } else {
          allowlistOk = false;
          setAllowlistSyncStatus({
            tone: 'error',
            message: `SYNC FAILED: ${allowlistResult.error}`
          });
        }
      } catch (err) {
        allowlistOk = false;
        const message = err instanceof Error ? err.message : 'Allowlist sync failed.';
        setAllowlistSyncStatus({
          tone: 'error',
          message: `SYNC FAILED: ${message}`
        });
      } finally {
        setAllowlistSyncing(false);
      }
    }

    const settingsPayload = buildUniversalSettingsPayload({
      provider: draftProvider,
      runConfig: nextRunConfig,
      modelOverrides: sanitizedOverrides,
      keyOverrides: nextKeys,
      openDataConfig: {
        ...getOpenDataConfig(),
        auth: nextOpenDataAuth
      },
      operatorTuning: draftOperatorTuning,
      sourceLearning,
      defaults: { runConfig: DEFAULT_RUN_CONFIG }
    });

    let settingsOk = true;
    setSettingsSyncing(true);
    try {
      const settingsResult = await updateUniversalSettings(settingsPayload, settingsUpdatedAt, settingsVersion);
      if (!isUniversalSettingsUpdateFailure(settingsResult)) {
        setSettingsCloudStatus('available');
        persistSettingsMetadata({
          updatedAt: settingsResult.data.updatedAt ?? null,
          updatedBy: settingsResult.data.updatedBy ?? null,
          version: settingsResult.data.version ?? null
        });
        setSettingsSyncStatus({ tone: 'success', message: 'Settings synced to cloud.' });
      } else if (settingsResult.status === 409 || settingsResult.status === 428) {
        settingsOk = false;
        const conflictPayload = normalizeUniversalSettingsPayload(settingsResult.data?.settings, {
          provider: DEFAULT_PROVIDER,
          runConfig: DEFAULT_RUN_CONFIG
        });
        if (conflictPayload) {
          setSettingsConflict(conflictPayload);
          setSettingsConflictMeta({
            updatedAt: settingsResult.data?.updatedAt ?? null,
            updatedBy: settingsResult.data?.updatedBy ?? null,
            version: settingsResult.data?.version ?? null
          });
        }
        setSettingsSyncStatus({
          tone: 'warning',
          message: 'Cloud settings changed. Load latest settings before saving.'
        });
      } else if (settingsResult.status === 404) {
        settingsOk = true;
        setSettingsCloudStatus('unavailable');
        setSettingsSyncStatus({
          tone: 'info',
          message: 'Cloud settings endpoint unavailable (404). Saved locally only.'
        });
      } else {
        settingsOk = false;
        const unauthorized = settingsResult.status === 401 || settingsResult.status === 403;
        setSettingsCloudStatus(unauthorized ? 'unauthorized' : 'unavailable');
        setSettingsSyncStatus({
          tone: unauthorized ? 'warning' : 'error',
          message: `Cloud sync failed: ${settingsResult.error}`
        });
      }
    } catch (err) {
      settingsOk = false;
      const message = err instanceof Error ? err.message : 'Cloud sync failed.';
      setSettingsCloudStatus('unavailable');
      setSettingsSyncStatus({ tone: 'error', message: `Cloud sync failed: ${message}` });
    } finally {
      setSettingsSyncing(false);
    }

    if (allowlistOk && settingsOk) {
      setShowSettings(false);
    }
  };

  const handleClearKey = () => {
    setDraftKeys(prev => ({ ...prev, [draftProvider]: '' }));
  };

    const doOpenSettings = () => {
    setDraftProvider(provider);
    setDraftKeys(keyOverrides);
    setDraftRunConfig(runConfig);
    setDraftOperatorTuning(operatorTuningSettings);
    setDraftModelOverrides(modelOverrides);
    setDraftOpenDataAuth({ ...applyEnvOpenDataAuthFallback(getOpenDataConfig().auth) });
    setOpenDataPersist(getOpenDataPersistencePreference());
    setOpenDataPersistNeedsReconsent(consumeOptionalKeysPersistenceInvalidation());
    setBulkModelValue('');
    setDraftAllowlistText(accessAllowlist.join('\n'));
    setAllowlistInput('');
    setAllowlistInputError('');
    setAllowlistCopyStatus('');
    setAllowlistSyncStatus(null);
    setShowSettings(true);
  };

  const handleLoadCloudSettings = () => {
    if (!settingsConflict) return;
    applySettingsPayload(settingsConflict, { updateDraft: true });
    if (settingsConflictMeta) {
      persistSettingsMetadata({
        updatedAt: settingsConflictMeta.updatedAt,
        updatedBy: settingsConflictMeta.updatedBy,
        version: settingsConflictMeta.version
      });
    }
    setSettingsConflict(null);
    setSettingsConflictMeta(null);
    setSettingsSyncStatus({ tone: 'info', message: 'Loaded cloud settings.' });
  };

  const openaiModelDefaults = getOpenAIModelDefaults();

  const handleApplyModelToAll = () => {
    const value = bulkModelValue.trim();
    if (!value || !isModelNameValid(value)) return;
    const nextOverrides: ModelOverrides = {};
    for (const { role } of MODEL_ROLE_CONFIG) {
      nextOverrides[role] = value;
    }
    setDraftModelOverrides(nextOverrides);
  };

  const handleResetModelOverrides = () => {
    setDraftModelOverrides({});
    setBulkModelValue('');
  };

  const handleOpenDataPersistToggle = (next: boolean) => {
    if (!optionalKeysPolicyReady) return;
    if (next) {
      const confirmed = window.confirm(
        'Persist optional open-data keys in localStorage across browser restarts? This is optional, stores keys only on this device, and should be enabled only on a trusted machine.'
      );
      if (!confirmed) return;
    }
    setOpenDataPersist(next);
    if (next) {
      setOpenDataPersistNeedsReconsent(false);
    }
  };

    const socrataToken = (draftOpenDataAuth.socrataAppToken || '').trim();
    const arcgisApiKey = (draftOpenDataAuth.arcgisApiKey || '').trim();
    const geocodingEmail = (draftOpenDataAuth.geocodingEmail || '').trim();

  const { entries: draftAllowlistEntries, invalid: draftAllowlistInvalid } = parseAllowlistText(draftAllowlistText);

  const handleAddAllowlistEntry = () => {
    const value = allowlistInput.trim().toLowerCase();
    if (!value) return;
    if (!EMAIL_PATTERN.test(value)) {
      setAllowlistInputError('Invalid email format.');
      return;
    }
    setAllowlistInputError('');
    const nextEntries = draftAllowlistEntries.includes(value)
      ? draftAllowlistEntries
      : [...draftAllowlistEntries, value];
    setDraftAllowlistText(nextEntries.join('\n'));
    setAllowlistInput('');
  };

  const handleRemoveAllowlistEntry = () => {
    const value = allowlistInput.trim().toLowerCase();
    if (!value) return;
    setAllowlistInputError('');
    const nextEntries = draftAllowlistEntries.filter(entry => entry !== value);
    setDraftAllowlistText(nextEntries.join('\n'));
    setAllowlistInput('');
  };

  const handleCopyAllowlist = async () => {
    const payload = draftAllowlistEntries.join('\n');
    if (!payload) return;
    try {
      await navigator.clipboard.writeText(payload);
      setAllowlistCopyStatus('COPIED');
    } catch (_) {
      setAllowlistCopyStatus('COPY FAILED');
    }
    window.setTimeout(() => setAllowlistCopyStatus(''), 2000);
  };

  const {
    agents,
    logs,
    report,
    isRunning,
    startResearch,
    resetRun,
    showSavedReport,
    runError,
    skills,
    operatorSnapshot,
    operatorPhaseCards,
    operatorExplainability,
    operatorTuning,
    updateOperatorTuningLive,
    sourceLearningUpdate
  } = useOverseer();
  const visibleAgents = showGuardrailDebug
    ? agents
    : agents.filter(agent => agent.status !== AgentStatus.SKIPPED);
  const skippedAgents = agents.filter(agent => agent.status === AgentStatus.SKIPPED);
  const graphAggregate = useMemo(() => {
    const activeStates = new Set<AgentStatus>([
      AgentStatus.THINKING,
      AgentStatus.SEARCHING,
      AgentStatus.ANALYZING
    ]);
    let active = 0;
    let complete = 0;
    let failed = 0;
    let skipped = 0;
    for (const agent of agents) {
      if (activeStates.has(agent.status)) active += 1;
      if (agent.status === AgentStatus.COMPLETE) complete += 1;
      if (agent.status === AgentStatus.FAILED) failed += 1;
      if (agent.status === AgentStatus.SKIPPED) skipped += 1;
    }
    return {
      total: agents.length,
      active,
      complete,
      failed,
      skipped
    };
  }, [agents]);
  const graphStatusChips = [
    { key: 'total', label: 'Total', value: graphAggregate.total, className: 'text-gray-200 border-gray-700 bg-gray-900/60' },
    { key: 'active', label: 'Active', value: graphAggregate.active, className: 'text-cyber-blue border-cyber-blue/40 bg-cyber-blue/10' },
    { key: 'complete', label: 'Done', value: graphAggregate.complete, className: 'text-cyber-green border-cyber-green/40 bg-cyber-green/10' },
    { key: 'failed', label: 'Failed', value: graphAggregate.failed, className: 'text-red-400 border-red-500/40 bg-red-500/10' },
    { key: 'skipped', label: 'Skipped', value: graphAggregate.skipped, className: 'text-gray-400 border-gray-700 bg-gray-900/60' }
  ];

  const effectiveKeys = {
    google: keyOverrides.google || ENV_GEMINI_KEY,
    openai: keyOverrides.openai || ENV_OPENAI_KEY
  };
  const effectiveKey = provider === 'google' ? effectiveKeys.google : effectiveKeys.openai;
  const hasKey = !!effectiveKey || USE_PROXY;
  const draftEffectiveKeys = {
    google: draftKeys.google || ENV_GEMINI_KEY,
    openai: draftKeys.openai || ENV_OPENAI_KEY
  };
  const draftEffectiveKey = draftProvider === 'google' ? draftEffectiveKeys.google : draftEffectiveKeys.openai;
  const draftHasKey = !!draftEffectiveKey;
  const draftUsingEnvKey = draftProvider === 'google' ? (!draftKeys.google && !!ENV_GEMINI_KEY) : (!draftKeys.openai && !!ENV_OPENAI_KEY);

  useEffect(() => {
    if (!Array.isArray(sourceLearningUpdate)) return;
    setSourceLearning(sourceLearningUpdate);
  }, [sourceLearningUpdate]);

  useEffect(() => {
    if (isRunning) return;
    updateOperatorTuningLive(operatorTuningSettings);
  }, [operatorTuningSettings, isRunning, updateOperatorTuningLive]);

  const requireAuth = (action: 'settings' | 'start') => {
    if (action === 'start' && isSystemTestTopic(topic)) return true;
    if (!REQUIRES_PASSWORD || isUnlocked) return true;
    setPendingAction(action);
    setAuthInput('');
    setAuthError('');
    setShowAuth(true);
    return false;
  };

  const doStart = (topicOverride?: string) => {
    const runTopic = (typeof topicOverride === 'string' ? topicOverride : topic).trim();
    if (!runTopic) {
      setInputHint('Type a question or topic first.');
      return;
    }
    setInputHint('');
    if (!effectiveKey && !USE_PROXY && !isSystemTestTopic(runTopic)) {
        openSettings();
        return;
    }
    startResearch(runTopic, provider, effectiveKey, {
      ...runConfig,
      modelOverrides,
      operatorTuning: operatorTuningSettings,
      sourceLearning
    });
  };

  const openSettings = () => {
    if (!requireAuth('settings')) return;
    doOpenSettings();
  };

  const handleStart = () => {
    if (!requireAuth('start')) return;
    doStart();
  };

  const handleAuthSubmit = () => {
    if (authInput !== ENV_ADMIN_PASSWORD) {
      setAuthError('Invalid password.');
      return;
    }
    setIsUnlocked(true);
    try {
      writeUnlocked(true);
    } catch (_) {
      // ignore
    }
    setShowAuth(false);
    const action = pendingAction;
    setPendingAction(null);
    if (action === 'settings') doOpenSettings();
    if (action === 'start') doStart();
  };

  const handleAuthCancel = () => {
    setShowAuth(false);
    setPendingAction(null);
    setAuthInput('');
    setAuthError('');
  };

  const handleNewSearch = () => {
    resetRun('user_reset');
    setTopic('');
    setInputHint('');
  };

  const handleRetry = () => {
    if (!runError) return;
    setTopic(runError.topic);
    doStart(runError.topic);
  };

  // --- Report history (this browser, IndexedDB; no count cap) ---
  const [savedReports, setSavedReports] = useState<SavedReportSummary[]>([]);
  const [historyError, setHistoryError] = useState('');
  const [inputHint, setInputHint] = useState('');
  const refreshHistory = async () => {
    try {
      setSavedReports(await listSavedReports());
    } catch (error) {
      setHistoryError(error instanceof Error ? error.message : String(error));
    }
  };
  useEffect(() => { refreshHistory(); }, []);
  const savedCompletedAtRef = React.useRef<number | null>(null);
  useEffect(() => {
    if (!report || report.savedId || !report.completedAt) return;
    if (savedCompletedAtRef.current === report.completedAt) return;
    savedCompletedAtRef.current = report.completedAt;
    let cancelled = false;
    saveReportToHistory(report)
      .then(() => { if (!cancelled) { setHistoryError(''); refreshHistory(); } })
      .catch((error) => { if (!cancelled) setHistoryError(error instanceof Error ? error.message : String(error)); });
    return () => { cancelled = true; };
  }, [report]);
  const openSavedReport = async (id: string) => {
    try {
      const saved = await loadSavedReport(id);
      if (!saved) {
        setHistoryError('That saved report could not be found. It may have been deleted in another tab.');
        refreshHistory();
        return;
      }
      setHistoryError('');
      showSavedReport(saved);
    } catch (error) {
      setHistoryError(error instanceof Error ? error.message : String(error));
    }
  };
  const removeSavedReport = async (id: string) => {
    try {
      await deleteSavedReport(id);
      refreshHistory();
    } catch (error) {
      setHistoryError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleOperatorTuningChange = (next: Partial<OperatorTuning>, options?: { disruptive?: boolean }) => {
    updateOperatorTuningLive(next, options);
    const merged = normalizeOperatorTuning({ ...operatorTuningSettings, ...next });
    setOperatorTuningSettings(merged);
    setDraftOperatorTuning(merged);
  };

  return (
    <div className="min-h-screen bg-black text-white font-sans selection:bg-cyber-green selection:text-black flex flex-col">
      {/* Header */}
      <header className="min-h-16 border-b border-gray-800 flex items-center justify-between px-3 sm:px-6 py-2 sm:py-0 bg-black/50 backdrop-blur-md sticky top-0 z-50">
        <div className="flex items-center gap-2 sm:gap-3 min-w-0">
          <Brain className="w-6 h-6 sm:w-8 sm:h-8 text-cyber-green shrink-0" />
          <div>
            <h1 className="font-bold text-base sm:text-lg tracking-wider leading-tight whitespace-nowrap">
              DEEPSEARCH<span className="hidden sm:inline"> OVERSEER</span>
            </h1>
            <div className="hidden sm:block text-[10px] text-gray-500 font-mono tracking-widest">AUTONOMOUS RESEARCH PROTOCOL</div>
          </div>
        </div>
        <div className="flex items-center gap-1.5 sm:gap-4 shrink-0">
           {skills.length > 0 && (
             <button
               onClick={() => setShowSkills(!showSkills)}
               className="flex items-center gap-1.5 sm:gap-2 px-2 sm:px-3 py-1.5 rounded-full bg-gray-900 border border-gray-700 hover:border-cyber-blue transition-colors text-xs font-mono text-cyber-blue"
             >
               <Zap className="w-3 h-3" />
               <span className="hidden sm:inline">SKILLS: </span>{skills.length}
             </button>
           )}
           <button
             onClick={handleNewSearch}
             data-testid="new-search"
             className="flex items-center gap-1.5 sm:gap-2 px-2 sm:px-3 py-1.5 rounded-full bg-gray-900 border border-gray-700 hover:border-cyber-green transition-colors text-xs font-mono text-cyber-green"
             title="New search"
           >
             <RotateCcw className="w-3 h-3" />
             <span className="hidden sm:inline">NEW SEARCH</span>
           </button>
           <button
             onClick={openSettings}
             className={`p-2 rounded-full hover:bg-gray-800 transition-colors ${!hasKey ? 'animate-pulse text-yellow-500' : 'text-gray-400'}`}
             title="Configure API Key"
           >
             <Settings className="w-5 h-5" />
           </button>
           <button
             onClick={() => setShowTransparency(true)}
             className="p-2 rounded-full hover:bg-gray-800 transition-colors text-gray-400"
             title="Open Transparency Panel"
           >
             <Terminal className="w-5 h-5" />
           </button>
        </div>
      </header>

      {/* Auth Modal */}
      {showAuth && REQUIRES_PASSWORD && (
        <div className="fixed inset-0 bg-black/80 z-[110] flex items-center justify-center p-4">
          <div className="bg-cyber-gray border border-gray-700 p-6 rounded-lg max-w-sm w-full shadow-2xl relative overflow-hidden">
            <div className="absolute top-0 left-0 w-full h-1 bg-cyber-blue"></div>
            <h2 className="text-xl font-bold mb-4 flex items-center gap-2 font-mono">
              ACCESS_CONTROL
            </h2>
            <div className="space-y-3">
              <p className="text-xs text-gray-400 font-mono">
                Enter password to {pendingAction === 'settings' ? 'access settings' : 'run search'}.
              </p>
              <input
                type="password"
                value={authInput}
                onChange={(e) => setAuthInput(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && handleAuthSubmit()}
                placeholder="Password"
                className="w-full bg-black border border-gray-700 rounded p-2 text-sm focus:border-cyber-blue outline-none transition-colors font-mono text-cyber-blue"
                autoFocus
              />
              {authError && (
                <p className="text-[10px] text-red-500 font-mono">{authError}</p>
              )}
              <div className="flex justify-between pt-2">
                <button
                  onClick={handleAuthCancel}
                  className="px-3 py-2 text-gray-400 hover:text-white rounded text-xs font-mono transition-colors"
                >
                  CANCEL
                </button>
                <button
                  onClick={handleAuthSubmit}
                  className="px-4 py-2 bg-gray-900 border border-gray-700 hover:border-cyber-blue text-white font-mono text-xs uppercase tracking-widest transition-all"
                >
                  UNLOCK
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Settings Modal */}
      {showSettings && (
        <div className="fixed inset-0 bg-black/80 z-[100] flex items-center justify-center p-4">
          <div className="bg-cyber-gray border border-gray-700 p-6 rounded-lg max-w-md w-full shadow-2xl relative overflow-hidden flex flex-col max-h-[85vh]">
             <div className="absolute top-0 left-0 w-full h-1 bg-cyber-green"></div>
            <h2 className="text-xl font-bold mb-4 flex items-center gap-2 font-mono">
              <Settings className="w-5 h-5" /> SYSTEM_CONFIG
            </h2>
            <div className="space-y-4 overflow-y-scroll pr-2 flex-1 min-h-0">
              <div>
                <label className="block text-xs font-mono text-gray-400 mb-2">LLM PROVIDER</label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    onClick={() => setDraftProvider('google')}
                    className={`px-3 py-2 rounded border text-xs font-mono transition-colors ${draftProvider === 'google' ? 'border-cyber-green text-cyber-green bg-black' : 'border-gray-700 text-gray-400 hover:border-gray-500'}`}
                  >
                    GOOGLE
                  </button>
                  <button
                    onClick={() => setDraftProvider('openai')}
                    className={`px-3 py-2 rounded border text-xs font-mono transition-colors ${draftProvider === 'openai' ? 'border-cyber-green text-cyber-green bg-black' : 'border-gray-700 text-gray-400 hover:border-gray-500'}`}
                  >
                    OPENAI
                  </button>
                </div>
                <p className="text-[10px] text-gray-500 mt-1">
                  Example: choose OPENAI to use per-role model overrides; choose GOOGLE to run on Gemini with your Google key.
                </p>
              </div>
              <div>
                <label className="block text-xs font-mono text-gray-400 mb-1">GEMINI_API_KEY</label>
                <input
                  type="password"
                  value={draftKeys.google}
                  onChange={(e) => setDraftKeys(prev => ({ ...prev, google: e.target.value }))}
                  disabled={USE_PROXY}
                  placeholder={ENV_GEMINI_KEY ? 'Using .env.local' : 'AIza...'}
                  className={`w-full bg-black border border-gray-700 rounded p-2 text-sm outline-none transition-colors font-mono text-cyber-green ${USE_PROXY ? 'opacity-60 cursor-not-allowed' : 'focus:border-cyber-green'}`}
                />
                <p className="text-[10px] text-gray-500 mt-1">
                  {USE_PROXY
                    ? <>Not needed here: AI calls go through the DeepSearch server, which holds the keys. (The server currently has an OpenAI key; Gemini runs need `GEMINI_API_KEY` set on the Worker.)</>
                    : <>Leave blank to use `.env.local`. Get a free key at <a href="https://aistudio.google.com/" target="_blank" className="underline hover:text-cyber-green">Google AI Studio</a>.</>}
                </p>
              </div>

              <div>
                <label className="block text-xs font-mono text-gray-400 mb-1">OPENAI_API_KEY</label>
                <input
                  type="password"
                  value={draftKeys.openai}
                  onChange={(e) => setDraftKeys(prev => ({ ...prev, openai: e.target.value }))}
                  disabled={USE_PROXY}
                  placeholder={ENV_OPENAI_KEY ? 'Using .env.local' : 'sk-...'}
                  className={`w-full bg-black border border-gray-700 rounded p-2 text-sm outline-none transition-colors font-mono text-cyber-green ${USE_PROXY ? 'opacity-60 cursor-not-allowed' : 'focus:border-cyber-green'}`}
                />
                <p className="text-[10px] text-gray-500 mt-1">
                  {USE_PROXY
                    ? <>Not needed here: AI calls go through the DeepSearch server, which holds the OpenAI key.</>
                    : <>Leave blank to use `.env.local`. Ensure your OpenAI key has access to the selected model.</>}
                </p>
              </div>

              {draftProvider === 'openai' && (
                <div className="border border-gray-800 rounded p-3 bg-black/30 space-y-3">
                  <div className="flex items-center justify-between">
                    <label className="block text-xs font-mono text-gray-400">OPENAI MODEL PER AGENT ROLE</label>
                    <button
                      onClick={handleResetModelOverrides}
                      className="text-[10px] font-mono text-gray-400 hover:text-white transition-colors"
                    >
                      RESET TO DEFAULTS
                    </button>
                  </div>
                  <div>
                    <label className="block text-[10px] font-mono text-gray-500 mb-1">APPLY TO ALL ROLES</label>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={bulkModelValue}
                        onChange={(e) => setBulkModelValue(e.target.value)}
                        list="openai-model-suggestions"
                        placeholder="gpt-6.2-sol"
                        className="flex-1 bg-black border border-gray-700 rounded p-2 text-xs focus:border-cyber-green outline-none transition-colors font-mono text-cyber-green"
                      />
                      <button
                        onClick={handleApplyModelToAll}
                        className="px-3 py-2 text-xs font-mono border border-gray-700 rounded text-gray-400 hover:text-white hover:border-gray-500 transition-colors"
                      >
                        APPLY
                      </button>
                    </div>
                    <p className="text-[10px] text-gray-500 mt-1">
                      Leave fields blank to use defaults from `OPENAI_MODEL_FAST/REASONING`.
                    </p>
                    <p className="text-[10px] text-gray-500 mt-1">
                      Example: set `gpt-6-luna` for all roles to reduce cost on quick scans.
                    </p>
                  </div>
                  <datalist id="openai-model-suggestions">
                    {OPENAI_MODEL_SUGGESTIONS.map((model) => (
                      <option key={model} value={model} />
                    ))}
                  </datalist>
                  <div className="space-y-3">
                    {MODEL_ROLE_CONFIG.map(({ role, label, help }) => {
                      const value = draftModelOverrides[role] || '';
                      const trimmed = value.trim();
                      const invalid = trimmed.length > 0 && !isModelNameValid(trimmed);
                      const defaultModel = openaiModelDefaults[role];
                      return (
                        <div key={role}>
                          <div className="flex items-center justify-between mb-1">
                            <span className="text-[11px] font-mono text-gray-300">{label}</span>
                            <span className="text-[10px] font-mono text-gray-600">DEFAULT: {defaultModel}</span>
                          </div>
                          <input
                            type="text"
                            value={value}
                            onChange={(e) => setDraftModelOverrides(prev => ({ ...prev, [role]: e.target.value }))}
                            list="openai-model-suggestions"
                            placeholder={defaultModel}
                            className={`w-full bg-black border rounded p-2 text-xs focus:border-cyber-green outline-none transition-colors font-mono ${invalid ? 'border-red-600 text-red-400' : 'border-gray-700 text-cyber-green'}`}
                          />
                          <p className={`text-[10px] mt-1 ${invalid ? 'text-red-500' : 'text-gray-500'}`}>
                            {invalid ? 'Invalid model name; will fall back to default.' : help}
                          </p>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="border border-gray-800 rounded p-3 bg-black/30 space-y-3">
                <label className="block text-xs font-mono text-gray-400">OPEN DATA KEYS (NOT REQUIRED)</label>
                <p className="text-[10px] text-gray-500">
                  Not required. Zero-cost mode uses anonymous public endpoints by default. Adding keys only improves rate limits, reliability, and throughput; core functionality stays the same.
                </p>
                <p className="text-[10px] text-gray-500">
                  Validation: leaving any field blank is OK. Any warning below only reflects potential rate limiting.
                </p>
                <p className="text-[10px] text-gray-500">
                  Household sync enabled: on Save, keys are included in cloud settings so every Cloudflare Access-approved user gets the same configuration.
                </p>
                <p className="text-[10px] text-gray-500">
                  Keys are never written to telemetry logs. They are sent only to the same-origin Worker `/api/settings` endpoint and stored in the shared settings record.
                </p>
                <p className="text-[10px] text-gray-500">
                  Optional local persistence still controls whether a browser keeps a local copy across restarts.
                </p>
                {optionalKeysPolicyReady ? (
                  <>
                    {openDataPersistNeedsReconsent && (
                      <p className="text-[10px] text-yellow-500 font-mono">
                        Persistence consent was reset after a storage policy update. Re-enable to persist keys again.
                      </p>
                    )}
                    <p className="text-[10px] text-gray-500">
                      Default storage is sessionStorage (clears on tab close). Enable persistence to keep keys across browser restarts.
                    </p>
                    <label className="flex items-center gap-2 text-[10px] font-mono text-gray-400">
                      <input
                        type="checkbox"
                        checked={openDataPersist}
                        onChange={(e) => handleOpenDataPersistToggle(e.target.checked)}
                      />
                      PERSIST OPTIONAL KEYS (LOCALSTORAGE, OFF BY DEFAULT)
                    </label>
                    <p className="text-[10px] text-gray-500">
                      Requires explicit consent. Turn off to keep keys session-only and clear any persistent copy.
                    </p>
                    <p className="text-[10px] text-gray-500">
                      If storage policy schema changes, persistence resets and requires re-consent.
                    </p>
                  </>
                ) : (
                  <p className="text-[10px] text-gray-500">
                    Persistence controls are unavailable in this environment. Optional keys will remain session-only.
                  </p>
                )}
                <p className="text-[10px] text-gray-500">
                  US-only address policy is disabled by default. Toggle via
                  <span className="font-mono"> featureFlags.usOnlyAddressPolicy</span>.
                </p>
                <div>
                  <label className="block text-[10px] font-mono text-gray-500 mb-1">SOCRATA_APP_TOKEN</label>
                  <input
                    type="password"
                    value={draftOpenDataAuth.socrataAppToken || ''}
                    onChange={(e) => setDraftOpenDataAuth(prev => ({ ...prev, socrataAppToken: e.target.value }))}
                    placeholder="X-App-Token"
                    className="w-full bg-black border border-gray-700 rounded p-2 text-xs focus:border-cyber-green outline-none transition-colors font-mono text-cyber-green"
                  />
                  <p className="text-[10px] text-gray-500 mt-1">
                    Field format: App Token (`X-App-Token`) value as a raw token string (no prefix). Create it in the Socrata developer portal. <a href="https://dev.socrata.com/docs/app-tokens.html" target="_blank" className="underline hover:text-cyber-green">Socrata setup</a>.
                  </p>
                  {socrataToken ? (
                    <p className="text-[10px] text-cyber-green font-mono">Token configured. Higher rate limits enabled.</p>
                  ) : (
                    <p className="text-[10px] text-yellow-500 font-mono">OK: missing token. Anonymous mode stays enabled; requests may be rate limited.</p>
                  )}
                </div>
                <div>
                  <label className="block text-[10px] font-mono text-gray-500 mb-1">ARCGIS_API_KEY</label>
                  <input
                    type="password"
                    value={draftOpenDataAuth.arcgisApiKey || ''}
                    onChange={(e) => setDraftOpenDataAuth(prev => ({ ...prev, arcgisApiKey: e.target.value }))}
                    placeholder="AAPK..."
                    className="w-full bg-black border border-gray-700 rounded p-2 text-xs focus:border-cyber-green outline-none transition-colors font-mono text-cyber-green"
                  />
                  <p className="text-[10px] text-gray-500 mt-1">
                    Field format: API key token string (often starts with `AAPK`). Paste the full token with no `token=` prefix. <a href="https://developers.arcgis.com/documentation/security-and-authentication/api-keys/" target="_blank" className="underline hover:text-cyber-green">ArcGIS API keys</a>.
                  </p>
                  {arcgisApiKey ? (
                    <p className="text-[10px] text-cyber-green font-mono">Key configured. Higher throughput enabled.</p>
                  ) : (
                    <p className="text-[10px] text-yellow-500 font-mono">OK: missing key. Anonymous mode stays enabled; requests may be rate limited.</p>
                  )}
                </div>
                <div>
                  <label className="block text-[10px] font-mono text-gray-500 mb-1">GEOCODING_CONTACT_EMAIL</label>
                  <input
                    type="email"
                    value={draftOpenDataAuth.geocodingEmail || ''}
                    onChange={(e) => setDraftOpenDataAuth(prev => ({ ...prev, geocodingEmail: e.target.value }))}
                    placeholder="you@example.com"
                    className="w-full bg-black border border-gray-700 rounded p-2 text-xs focus:border-cyber-green outline-none transition-colors font-mono text-cyber-green"
                  />
                  <p className="text-[10px] text-gray-500 mt-1">
                    Field format: contact email address for Nominatim usage compliance (format: you@example.com). <a href="https://operations.osmfoundation.org/policies/nominatim/" target="_blank" className="underline hover:text-cyber-green">Nominatim policy</a>.
                  </p>
                  {geocodingEmail ? (
                    <p className="text-[10px] text-cyber-green font-mono">Contact email configured.</p>
                  ) : (
                    <p className="text-[10px] text-yellow-500 font-mono">OK: no contact email set. Nominatim still works but may be rate limited.</p>
                  )}
                </div>
              </div>

              <div className="border border-gray-800 rounded p-3 bg-black/30 space-y-2">
                <label className="block text-xs font-mono text-gray-400">PERF GUARDRAILS DEBUG</label>
                <p className="text-[10px] text-gray-500">
                  When enabled, show agents skipped due to latency or external-call guardrails in a hidden debug panel.
                </p>
                <label className="flex items-center gap-2 text-[10px] font-mono text-gray-400">
                  <input
                    type="checkbox"
                    checked={showGuardrailDebug}
                    onChange={(e) => persistGuardrailDebug(e.target.checked)}
                  />
                  SHOW SKIPPED AGENTS (HIDDEN BY DEFAULT)
                </label>
              </div>

              <div className="border border-gray-800 rounded p-3 bg-black/30 space-y-2">
                <label className="block text-xs font-mono text-gray-400">DEVELOPER REFERENCE (SOCRATA RAG)</label>
                <p className="text-[10px] text-gray-500">
                  Read-only snippets from the local Socrata RAG bundle. No secrets, no external calls.
                </p>
                <div className="flex flex-wrap gap-2">
                  <input
                    type="text"
                    value={ragQuery}
                    onChange={(e) => setRagQuery(e.target.value)}
                    placeholder="catalog/v1 search_context q limit offset"
                    className="flex-1 min-w-[220px] bg-black border border-gray-700 rounded p-2 text-xs focus:border-cyber-green outline-none transition-colors font-mono text-cyber-green"
                  />
                  <button
                    onClick={handleRagLookup}
                    disabled={ragStatus === 'loading'}
                    className="px-3 py-2 text-xs font-mono border border-gray-700 rounded text-gray-400 hover:text-white hover:border-gray-500 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {ragStatus === 'loading' ? 'LOOKING…' : 'LOOKUP'}
                  </button>
                  <button
                    onClick={handleRagContextLookup}
                    disabled={ragStatus === 'loading'}
                    className="px-3 py-2 text-xs font-mono border border-gray-700 rounded text-gray-400 hover:text-white hover:border-gray-500 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    LATEST CONTEXT
                  </button>
                </div>
                {ragContextMeta && (
                  <div className="text-[10px] text-gray-500 font-mono">
                    Context: {ragContextMeta.context} · {ragContextMeta.query.length > 80 ? `${ragContextMeta.query.slice(0, 80)}…` : ragContextMeta.query} · {new Date(ragContextMeta.usedAt).toLocaleString()}
                  </div>
                )}
                {ragError && (
                  <p className="text-[10px] text-yellow-500 font-mono">{ragError}</p>
                )}
                <div className="max-h-48 overflow-y-auto border border-gray-800 rounded p-2 text-[10px] font-mono text-gray-300 space-y-2 bg-black/40">
                  {ragHits.length === 0 ? (
                    <span className="text-gray-600">No RAG snippets loaded.</span>
                  ) : (
                    ragHits.map((hit) => (
                      <div key={hit.id} className="space-y-1">
                        <div className="text-[10px] text-gray-500">
                          {hit.id} {hit.doc_id ? `· ${hit.doc_id}` : ''}
                        </div>
                        <div className="whitespace-pre-wrap">{hit.text}</div>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div className="border border-gray-800 rounded p-3 bg-black/30 space-y-2">
                <div className="flex items-center justify-between">
                  <label className="block text-xs font-mono text-gray-400">CLOUDFLARE ACCESS ALLOWLIST</label>
                  <div className="flex items-center gap-2">
                    {allowlistCopyStatus && (
                      <span className="text-[10px] font-mono text-gray-500">{allowlistCopyStatus}</span>
                    )}
                    <button
                      onClick={() => refreshAllowlistFromWorker(true, true)}
                      disabled={allowlistSyncing}
                      className="text-[10px] font-mono text-gray-400 hover:text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {allowlistSyncing ? 'SYNCING…' : 'REFRESH'}
                    </button>
                    <button
                      onClick={handleCopyAllowlist}
                      className="text-[10px] font-mono text-gray-400 hover:text-white transition-colors"
                    >
                      COPY ALLOWLIST
                    </button>
                  </div>
                </div>
                <textarea
                  rows={4}
                  value={draftAllowlistText}
                  onChange={(e) => setDraftAllowlistText(e.target.value)}
                  placeholder="user@example.com&#10;teammate@company.com"
                  className="w-full bg-black border border-gray-700 rounded p-2 text-xs focus:border-cyber-green outline-none transition-colors font-mono text-cyber-green"
                />
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={allowlistInput}
                    onChange={(e) => {
                      setAllowlistInput(e.target.value);
                      if (allowlistInputError) setAllowlistInputError('');
                    }}
                    onKeyDown={(e) => e.key === 'Enter' && handleAddAllowlistEntry()}
                    placeholder="person@domain.com"
                    className="flex-1 bg-black border border-gray-700 rounded p-2 text-xs focus:border-cyber-green outline-none transition-colors font-mono text-cyber-green"
                  />
                  <button
                    onClick={handleAddAllowlistEntry}
                    className="px-3 py-2 text-xs font-mono border border-gray-700 rounded text-gray-400 hover:text-white hover:border-gray-500 transition-colors"
                  >
                    ADD
                  </button>
                  <button
                    onClick={handleRemoveAllowlistEntry}
                    className="px-3 py-2 text-xs font-mono border border-gray-700 rounded text-gray-400 hover:text-white hover:border-gray-500 transition-colors"
                  >
                    REMOVE
                  </button>
                </div>
                {allowlistInputError && (
                  <p className="text-[10px] text-red-500 font-mono">{allowlistInputError}</p>
                )}
                {draftAllowlistInvalid.length > 0 && (
                  <p className="text-[10px] text-yellow-500 font-mono">
                    Invalid entries ignored: {draftAllowlistInvalid.slice(0, 3).join(', ')}
                    {draftAllowlistInvalid.length > 3 ? '…' : ''}
                  </p>
                )}
                {allowlistSyncStatus && (
                  <p
                    className={`text-[10px] font-mono ${
                      allowlistSyncStatus.tone === 'success'
                        ? 'text-cyber-green'
                        : allowlistSyncStatus.tone === 'warning'
                          ? 'text-yellow-500'
                          : allowlistSyncStatus.tone === 'error'
                            ? 'text-red-500'
                            : 'text-gray-500'
                    }`}
                  >
                    {allowlistSyncStatus.message}
                  </p>
                )}
                {allowlistUpdatedAt && (
                  <p className="text-[10px] text-gray-500 font-mono">
                    Last synced: {new Date(allowlistUpdatedAt).toLocaleString()}
                  </p>
                )}
                <p className="text-[10px] text-gray-500">
                  Synced to Cloudflare Access on Save. This helper only prepares an Access policy allowlist; it does not secure the client app.
                </p>
                <p className="text-[10px] text-gray-500">
                  Example: copy the list below into Cloudflare Access → Include → Emails in when syncing is unavailable.
                </p>
                <pre className="text-[10px] text-gray-500 bg-black/60 border border-gray-800 rounded p-2 whitespace-pre-wrap font-mono">
{`Include
  Emails in
    user@example.com
    teammate@company.com`}
                </pre>
              </div>

              <div>
                <label className="block text-xs font-mono text-gray-400 mb-2">SEARCH LIMITS</label>
                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <label className="block text-[10px] font-mono text-gray-500 mb-1">MIN_AGENTS</label>
                    <input
                      type="number"
                      min={1}
                      value={draftRunConfig.minAgents}
                      onChange={(e) => setDraftRunConfig(prev => ({ ...prev, minAgents: Number(e.target.value) }))}
                      className="w-full bg-black border border-gray-700 rounded p-2 text-xs focus:border-cyber-green outline-none transition-colors font-mono text-cyber-green"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-mono text-gray-500 mb-1">MAX_AGENTS</label>
                    <input
                      type="number"
                      min={1}
                      value={draftRunConfig.maxAgents}
                      onChange={(e) => setDraftRunConfig(prev => ({ ...prev, maxAgents: Number(e.target.value) }))}
                      className="w-full bg-black border border-gray-700 rounded p-2 text-xs focus:border-cyber-green outline-none transition-colors font-mono text-cyber-green"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-mono text-gray-500 mb-1">MAX_METHOD</label>
                    <input
                      type="number"
                      min={1}
                      value={draftRunConfig.maxMethodAgents}
                      onChange={(e) => setDraftRunConfig(prev => ({ ...prev, maxMethodAgents: Number(e.target.value) }))}
                      className="w-full bg-black border border-gray-700 rounded p-2 text-xs focus:border-cyber-green outline-none transition-colors font-mono text-cyber-green"
                    />
                  </div>
                </div>
                <p className="text-[10px] text-gray-500 mt-1">
                  Example: MAX_AGENTS 20 widens coverage but can slow the UI; MAX_METHOD 3 keeps method discovery focused.
                </p>
                <label className="mt-3 flex items-center gap-2 text-xs font-mono text-gray-400">
                  <input
                    type="checkbox"
                    checked={draftRunConfig.forceExhaustion}
                    onChange={(e) => setDraftRunConfig(prev => ({ ...prev, forceExhaustion: e.target.checked }))}
                  />
                  FORCE EXHAUSTION
                </label>
                <p className="text-[10px] text-gray-500 mt-1">
                  When enabled, the Overseer always runs the exhaustion test and spawns extra scouts up to the max cap.
                </p>
                <p className="text-[10px] text-gray-500 mt-1">
                  Example: enable for regulated topics where you want extra passes even if critique says "complete."
                </p>
                <label className="block text-xs font-mono text-gray-400 mt-4 mb-2">ROUND CONTROL</label>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block text-[10px] font-mono text-gray-500 mb-1">MIN_ROUNDS</label>
                    <input
                      type="number"
                      min={1}
                      value={draftRunConfig.minRounds}
                      onChange={(e) => setDraftRunConfig(prev => ({ ...prev, minRounds: Number(e.target.value) }))}
                      className="w-full bg-black border border-gray-700 rounded p-2 text-xs focus:border-cyber-green outline-none transition-colors font-mono text-cyber-green"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-mono text-gray-500 mb-1">MAX_ROUNDS</label>
                    <input
                      type="number"
                      min={1}
                      value={draftRunConfig.maxRounds}
                      onChange={(e) => setDraftRunConfig(prev => ({ ...prev, maxRounds: Number(e.target.value) }))}
                      className="w-full bg-black border border-gray-700 rounded p-2 text-xs focus:border-cyber-green outline-none transition-colors font-mono text-cyber-green"
                    />
                  </div>
                </div>
                <p className="text-[10px] text-gray-500 mt-1">
                  Example: MIN_ROUNDS 2 / MAX_ROUNDS 6 ensures a second pass while still capping long runs.
                </p>
                <label className="block text-xs font-mono text-gray-400 mt-4 mb-2">EARLY STOP THRESHOLDS</label>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block text-[10px] font-mono text-gray-500 mb-1">DIMINISHING</label>
                    <input
                      type="number"
                      min={0}
                      max={1}
                      step={0.05}
                      value={draftRunConfig.earlyStopDiminishingScore}
                      onChange={(e) => setDraftRunConfig(prev => ({ ...prev, earlyStopDiminishingScore: Number(e.target.value) }))}
                      className="w-full bg-black border border-gray-700 rounded p-2 text-xs focus:border-cyber-green outline-none transition-colors font-mono text-cyber-green"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-mono text-gray-500 mb-1">NOVELTY</label>
                    <input
                      type="number"
                      min={0}
                      max={1}
                      step={0.05}
                      value={draftRunConfig.earlyStopNoveltyRatio}
                      onChange={(e) => setDraftRunConfig(prev => ({ ...prev, earlyStopNoveltyRatio: Number(e.target.value) }))}
                      className="w-full bg-black border border-gray-700 rounded p-2 text-xs focus:border-cyber-green outline-none transition-colors font-mono text-cyber-green"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-mono text-gray-500 mb-1">NEW DOMAINS</label>
                    <input
                      type="number"
                      min={0}
                      value={draftRunConfig.earlyStopNewDomains}
                      onChange={(e) => setDraftRunConfig(prev => ({ ...prev, earlyStopNewDomains: Number(e.target.value) }))}
                      className="w-full bg-black border border-gray-700 rounded p-2 text-xs focus:border-cyber-green outline-none transition-colors font-mono text-cyber-green"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-mono text-gray-500 mb-1">NEW SOURCES</label>
                    <input
                      type="number"
                      min={0}
                      value={draftRunConfig.earlyStopNewSources}
                      onChange={(e) => setDraftRunConfig(prev => ({ ...prev, earlyStopNewSources: Number(e.target.value) }))}
                      className="w-full bg-black border border-gray-700 rounded p-2 text-xs focus:border-cyber-green outline-none transition-colors font-mono text-cyber-green"
                    />
                  </div>
                </div>
                <p className="text-[10px] text-gray-500 mt-1">
                  Early stop triggers when diminishing returns are high and novelty or new-source counts fall below thresholds.
                </p>
                <p className="text-[10px] text-gray-500 mt-1">
                  Example: set NOVELTY 0.2 and NEW SOURCES 1 to stop sooner on well-trodden topics.
                </p>
                <label className="block text-xs font-mono text-gray-400 mt-4 mb-2">SCHEDULER</label>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block text-[10px] font-mono text-gray-500 mb-1">EST. CALL LATENCY (MS)</label>
                    <input
                      type="number"
                      min={500}
                      value={draftRunConfig.estimatedCallLatencyMs ?? ENV_ESTIMATED_CALL_LATENCY_MS}
                      onChange={(e) => setDraftRunConfig(prev => ({
                        ...prev,
                        estimatedCallLatencyMs: Number(e.target.value)
                      }))}
                      className="w-full bg-black border border-gray-700 rounded p-2 text-xs focus:border-cyber-green outline-none transition-colors font-mono text-cyber-green"
                    />
                  </div>
                </div>
                <p className="text-[10px] text-gray-500 mt-1">
                  Used when recent call latency history is unavailable; runtime will override with median of recent calls.
                </p>
                <div className="mt-3 border border-gray-800 rounded p-2">
                  <p className="text-[10px] font-mono text-gray-400 mb-2">PRIORITY WEIGHTS</p>
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <p className="text-[10px] font-mono text-gray-500 mb-2">METHOD QUERIES</p>
                      <div className="grid grid-cols-2 gap-2">
                        <label className="text-[10px] text-gray-500 font-mono">LLM DISCOVERY</label>
                        <input
                          type="number"
                          min={0}
                          max={1}
                          step={0.05}
                          value={resolvedPriorityWeights.method.llm_method_discovery}
                          onChange={(e) => updatePriorityWeight('method', 'llm_method_discovery', Number(e.target.value))}
                          className="w-full bg-black border border-gray-700 rounded p-1 text-[10px] focus:border-cyber-green outline-none transition-colors font-mono text-cyber-green"
                        />
                        <label className="text-[10px] text-gray-500 font-mono">ADDRESS DIRECT</label>
                        <input
                          type="number"
                          min={0}
                          max={1}
                          step={0.05}
                          value={resolvedPriorityWeights.method.address_direct}
                          onChange={(e) => updatePriorityWeight('method', 'address_direct', Number(e.target.value))}
                          className="w-full bg-black border border-gray-700 rounded p-1 text-[10px] focus:border-cyber-green outline-none transition-colors font-mono text-cyber-green"
                        />
                        <label className="text-[10px] text-gray-500 font-mono">KB METHOD</label>
                        <input
                          type="number"
                          min={0}
                          max={1}
                          step={0.05}
                          value={resolvedPriorityWeights.method.knowledge_base_method}
                          onChange={(e) => updatePriorityWeight('method', 'knowledge_base_method', Number(e.target.value))}
                          className="w-full bg-black border border-gray-700 rounded p-1 text-[10px] focus:border-cyber-green outline-none transition-colors font-mono text-cyber-green"
                        />
                        <label className="text-[10px] text-gray-500 font-mono">KB DOMAIN</label>
                        <input
                          type="number"
                          min={0}
                          max={1}
                          step={0.05}
                          value={resolvedPriorityWeights.method.knowledge_base_domain}
                          onChange={(e) => updatePriorityWeight('method', 'knowledge_base_domain', Number(e.target.value))}
                          className="w-full bg-black border border-gray-700 rounded p-1 text-[10px] focus:border-cyber-green outline-none transition-colors font-mono text-cyber-green"
                        />
                        <label className="text-[10px] text-gray-500 font-mono">TEMPLATE BASE</label>
                        <input
                          type="number"
                          min={0}
                          max={1}
                          step={0.05}
                          value={resolvedPriorityWeights.method.method_template_fallback}
                          onChange={(e) => updatePriorityWeight('method', 'method_template_fallback', Number(e.target.value))}
                          className="w-full bg-black border border-gray-700 rounded p-1 text-[10px] focus:border-cyber-green outline-none transition-colors font-mono text-cyber-green"
                        />
                      </div>
                    </div>
                    <div>
                      <p className="text-[10px] font-mono text-gray-500 mb-2">SECTOR SOURCES</p>
                      <div className="grid grid-cols-2 gap-2">
                        <label className="text-[10px] text-gray-500 font-mono">SUBTOPIC BOOST</label>
                        <input
                          type="number"
                          min={0}
                          max={1}
                          step={0.05}
                          value={resolvedPriorityWeights.sector.subtopicBoost}
                          onChange={(e) => updatePriorityWeight('sector', 'subtopicBoost', Number(e.target.value))}
                          className="w-full bg-black border border-gray-700 rounded p-1 text-[10px] focus:border-cyber-green outline-none transition-colors font-mono text-cyber-green"
                        />
                        <label className="text-[10px] text-gray-500 font-mono">VERTICAL SEED</label>
                        <input
                          type="number"
                          min={0}
                          max={1}
                          step={0.05}
                          value={resolvedPriorityWeights.sector.verticalSeedBase}
                          onChange={(e) => updatePriorityWeight('sector', 'verticalSeedBase', Number(e.target.value))}
                          className="w-full bg-black border border-gray-700 rounded p-1 text-[10px] focus:border-cyber-green outline-none transition-colors font-mono text-cyber-green"
                        />
                        <label className="text-[10px] text-gray-500 font-mono">RAW SECTOR BASE</label>
                        <input
                          type="number"
                          min={0}
                          max={1}
                          step={0.05}
                          value={resolvedPriorityWeights.sector.rawSectorBase}
                          onChange={(e) => updatePriorityWeight('sector', 'rawSectorBase', Number(e.target.value))}
                          className="w-full bg-black border border-gray-700 rounded p-1 text-[10px] focus:border-cyber-green outline-none transition-colors font-mono text-cyber-green"
                        />
                        <label className="text-[10px] text-gray-500 font-mono">FALLBACK</label>
                        <input
                          type="number"
                          min={0}
                          max={1}
                          step={0.05}
                          value={resolvedPriorityWeights.sector.fallback}
                          onChange={(e) => updatePriorityWeight('sector', 'fallback', Number(e.target.value))}
                          className="w-full bg-black border border-gray-700 rounded p-1 text-[10px] focus:border-cyber-green outline-none transition-colors font-mono text-cyber-green"
                        />
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {settingsSyncStatus && (
                <p
                  className={`text-[10px] font-mono ${
                    settingsSyncStatus.tone === 'success'
                      ? 'text-cyber-green'
                      : settingsSyncStatus.tone === 'warning'
                        ? 'text-yellow-500'
                        : settingsSyncStatus.tone === 'error'
                          ? 'text-red-500'
                          : 'text-gray-500'
                  }`}
                >
                  {settingsSyncStatus.message}
                </p>
              )}
              {settingsConflict && (
                <button
                  onClick={handleLoadCloudSettings}
                  className="px-3 py-2 text-xs font-mono border border-yellow-500 text-yellow-400 hover:text-yellow-200 hover:border-yellow-300 rounded transition-colors"
                >
                  LOAD CLOUD SETTINGS
                </button>
              )}
              {settingsUpdatedAt && (
                <p className="text-[10px] text-gray-500 font-mono">
                  Cloud settings: {new Date(settingsUpdatedAt).toLocaleString()}
                  {settingsUpdatedBy ? ` · ${settingsUpdatedBy}` : ''}
                  {typeof settingsVersion === 'number' ? ` · v${settingsVersion}` : ''}
                </p>
              )}

              <div className="flex justify-between pt-2">
                 <button
                  onClick={handleClearKey}
                  className="flex items-center gap-2 px-3 py-2 text-red-500 hover:bg-red-900/20 rounded text-xs font-mono transition-colors"
                  title="Clear override for selected provider"
                >
                  <Trash2 className="w-4 h-4" /> CLEAR OVERRIDE
                </button>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => setShowSettings(false)}
                    className="px-3 py-2 text-gray-400 hover:text-white rounded text-xs font-mono transition-colors"
                  >
                    CLOSE
                  </button>
                  <button
                    onClick={handleSaveKey}
                    disabled={allowlistSyncing || settingsSyncing}
                    className="flex items-center gap-2 px-4 py-2 bg-cyber-gray border border-gray-600 hover:border-cyber-green hover:bg-gray-800 text-white font-mono text-xs uppercase tracking-widest transition-all disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <Save className="w-4 h-4" /> Save Configuration
                  </button>
                </div>
              </div>
              {!draftHasKey && !USE_PROXY && (
                <p className="text-[10px] text-yellow-500 font-mono">
                  No API key detected for provider: {draftProvider.toUpperCase()}.
                </p>
              )}
              {draftHasKey && draftUsingEnvKey && !USE_PROXY && (
                <p className="text-[10px] text-gray-500 font-mono">
                  Using `.env.local` for {draftProvider.toUpperCase()}.
                </p>
              )}
              {USE_PROXY && (
                <p className="text-[10px] text-gray-500 font-mono">
                  No API key needed: this app sends AI calls through the DeepSearch server, which holds the provider keys.
                </p>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Skills Modal */}
      {showSkills && (
        <div className="fixed inset-0 bg-black/80 z-[100] flex items-center justify-center p-4">
          <div className="bg-cyber-gray border border-gray-700 p-6 rounded-lg max-w-2xl w-full shadow-2xl relative overflow-hidden flex flex-col max-h-[80vh]">
             <div className="absolute top-0 left-0 w-full h-1 bg-cyber-blue"></div>
             <div className="flex justify-between items-center mb-6">
                <h2 className="text-xl font-bold flex items-center gap-2 font-mono text-cyber-blue">
                  <Database className="w-5 h-5" /> NEURAL_SKILL_MATRIX
                </h2>
                <button onClick={() => setShowSkills(false)} className="text-gray-500 hover:text-white">✕</button>
             </div>
             
             <div className="overflow-y-auto pr-2 space-y-3">
               {skills.map(skill => (
                 <div key={skill.id} className="p-4 bg-black/40 border border-gray-800 rounded hover:border-cyber-blue/50 transition-colors">
                    <div className="flex justify-between items-start mb-1">
                       <span className="font-bold text-white text-sm">{skill.name}</span>
                       <span className="text-[10px] text-gray-500 font-mono">{new Date(skill.acquiredAt).toLocaleDateString()}</span>
                    </div>
                    <p className="text-xs text-gray-400 mb-2">{skill.description}</p>
                    <div className="text-[10px] font-mono text-gray-600 bg-black p-2 rounded truncate">
                      QUERY_TEMPLATE: {skill.queryTemplate}
                    </div>
                 </div>
               ))}
             </div>
          </div>
        </div>
      )}

      <TransparencyPanel open={showTransparency} onClose={() => setShowTransparency(false)} />

      {/* Main Content */}
      <main className="flex-1 p-3 sm:p-6 max-w-7xl mx-auto w-full flex flex-col gap-4 sm:gap-6 relative">
        {runError && (
          <div
            role="alert"
            data-testid="run-error-banner"
            className={`rounded-lg border p-3 sm:p-4 flex flex-col sm:flex-row sm:items-start gap-3 ${runError.fatal ? 'border-red-500/60 bg-red-500/10 text-red-100' : 'border-yellow-500/60 bg-yellow-500/10 text-yellow-100'}`}
          >
            <AlertTriangle className={`w-5 h-5 shrink-0 ${runError.fatal ? 'text-red-400' : 'text-yellow-400'}`} />
            <div className="flex-1 min-w-0 text-sm">
              <div className="font-semibold">
                {runError.fatal ? `Research stopped: ${runError.stage}` : 'Some AI/search calls failed'}
                {runError.kind === 'network' && ' (network error)'}
                {runError.kind === 'auth' && ' (sign-in / authorization error)'}
                {runError.kind === 'rate_limit' && ' (provider rate limit or quota)'}
                {runError.kind === 'config' && ' (server configuration)'}
                {runError.kind === 'server' && ' (server error)'}
              </div>
              <div className="mt-1 break-words font-mono text-xs opacity-90">{runError.message}</div>
            </div>
            <button
              type="button"
              onClick={handleRetry}
              data-testid="retry-run"
              disabled={isRunning}
              className="shrink-0 px-4 py-2 rounded border border-current font-mono text-xs uppercase tracking-widest hover:bg-white/10 disabled:opacity-50"
            >
              Retry
            </button>
          </div>
        )}
        
        {/* Input Phase */}
        {!isRunning && !report && (
          <div className="flex-1 flex flex-col items-center justify-center text-center animate-in fade-in slide-in-from-bottom-4 duration-700">
            <div className="max-w-2xl w-full space-y-8">
              <div>
                <h2 className="text-3xl sm:text-4xl font-bold mb-4 bg-gradient-to-r from-white to-gray-500 bg-clip-text text-transparent">
                  What do you want to research?
                </h2>
                <p className="text-gray-400">
                  Ask a question or name a topic, person, product, company or address. A team of AI research agents searches the web, cross-checks sources and writes a cited report. A run takes a few minutes; its cost is shown live.
                </p>
              </div>

              <div className="relative group">
                <div className="absolute -inset-0.5 bg-gradient-to-r from-cyber-green to-cyber-blue rounded-lg blur opacity-20 group-hover:opacity-40 transition duration-1000"></div>
                <div className="relative flex bg-black rounded-lg p-2 border border-gray-800 items-center min-w-0">
                  <Search className="ml-1 sm:ml-3 text-gray-500 w-5 h-5 shrink-0" />
                  <input
                    type="text"
                    value={topic}
                    onChange={(e) => { setTopic(e.target.value); if (inputHint) setInputHint(''); }}
                    onKeyDown={(e) => e.key === 'Enter' && handleStart()}
                    placeholder="e.g. How do solid-state batteries work?"
                    data-testid="search-input"
                    className="flex-1 min-w-0 bg-transparent border-none outline-none text-white px-2 sm:px-4 py-3 placeholder-gray-700 font-mono"
                    autoFocus
                  />
                  <button 
                    onClick={handleStart}
                    data-testid="start-search"
                    className="shrink-0 bg-gray-900 hover:bg-cyber-green hover:text-black text-white px-3 sm:px-6 py-2 rounded-md transition-all font-mono text-sm border border-gray-700 hover:border-cyber-green"
                  >
                    RESEARCH
                  </button>
                </div>
              </div>
              {inputHint && (
                <p className="text-sm text-yellow-400 font-mono -mt-4" role="alert" data-testid="input-hint">{inputHint}</p>
              )}

              <div className="flex flex-wrap gap-x-4 gap-y-1 justify-center text-xs text-gray-600 font-mono">
                 <span className="flex items-center gap-1"><Activity className="w-3 h-3" /> LIVE WEB SEARCH</span>
                 <span className="flex items-center gap-1"><Brain className="w-3 h-3" /> CITED SOURCES</span>
                 <span className="flex items-center gap-1"><Terminal className="w-3 h-3" /> FULL TRANSPARENCY</span>
              </div>

              <div className="text-left border border-gray-800 rounded-lg bg-black/40 p-3" data-testid="report-history">
                <div className="flex items-center gap-2 text-xs font-mono text-gray-400 mb-2">
                  <History className="w-4 h-4" /> RECENT REPORTS (saved in this browser)
                </div>
                {historyError && (
                  <p className="text-xs text-red-400 font-mono mb-2" role="alert">{historyError}</p>
                )}
                {savedReports.length === 0 ? (
                  <p className="text-xs text-gray-600 font-mono">No saved reports yet. Finished reports are kept here automatically.</p>
                ) : (
                  <ul className="space-y-1 max-h-72 overflow-y-auto pr-1">
                    {savedReports.map((entry) => (
                      <li key={entry.id} className="flex items-center gap-2 border border-gray-800 rounded px-2 py-1.5 hover:border-gray-600">
                        <button
                          type="button"
                          onClick={() => openSavedReport(entry.id)}
                          className="flex-1 min-w-0 text-left"
                          title="Open this report"
                        >
                          <div className="text-sm text-gray-200 truncate">{entry.title}</div>
                          <div className="text-[10px] font-mono text-gray-500 truncate">
                            {new Date(entry.completedAt).toLocaleString()}
                            {entry.costUsd !== null ? ` · ${formatUsd(entry.costUsd)}` : ''}
                            {entry.query && entry.query !== entry.title ? ` · ${entry.query}` : ''}
                          </div>
                        </button>
                        <button
                          type="button"
                          onClick={() => removeSavedReport(entry.id)}
                          className="shrink-0 p-1 text-gray-600 hover:text-red-400"
                          title="Delete this saved report"
                          aria-label={`Delete saved report ${entry.title}`}
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Processing Phase */}
        {(isRunning || (agents.length > 0 && !report)) && (
          <div className="flex flex-col gap-3 min-h-[calc(100vh-150px)] sm:min-h-[calc(100vh-140px)]">
            <div
              className={`lg:min-h-[22rem] lg:overflow-hidden ${
                showOperatorConsole
                  ? 'lg:h-[48vh]'
                  : 'lg:h-[40rem] lg:max-h-[40rem]'
              }`}
            >
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 sm:gap-6 lg:h-full min-h-0">
                {/* Left: Agent Graph (own height on phones so it never collapses) */}
                <div className="lg:col-span-2 h-[30rem] lg:h-auto bg-black/50 border border-gray-800 rounded-lg overflow-hidden flex flex-col min-h-0">
                  <div className="px-3 sm:px-4 pt-3 sm:pt-4 pb-2 border-b border-gray-900 flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
                    <h3 className="text-xs sm:text-sm font-mono text-gray-400 flex items-center gap-2">
                      <Activity className="w-4 h-4 text-cyber-blue" />
                      AGENT ORCHESTRATION GRAPH
                    </h3>
                    <div className="flex flex-wrap gap-1.5 sm:gap-2">
                      {([
                        { key: 'motion', label: 'Motion' },
                        { key: 'links', label: 'Links' },
                        { key: 'focus', label: 'Focus' },
                        { key: 'compact', label: 'Compact' }
                      ] as const).map(toggle => {
                        const enabled = graphVisualization[toggle.key];
                        return (
                          <button
                            key={toggle.key}
                            type="button"
                            role="switch"
                            aria-checked={enabled}
                            aria-label={`${toggle.label} toggle`}
                            onClick={() => updateGraphVisualization(toggle.key, !enabled)}
                            className={`px-2 py-1 rounded border text-[10px] font-mono uppercase tracking-wider transition-colors ${
                              enabled
                                ? 'text-cyber-green border-cyber-green/40 bg-cyber-green/10'
                                : 'text-gray-500 border-gray-700 bg-black/40'
                            }`}
                          >
                            {toggle.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  <div className="flex-1 min-h-0 flex flex-col lg:flex-row">
                    <div className="px-3 sm:px-4 py-2 sm:py-3 border-b border-gray-900 lg:border-b-0 lg:border-r flex flex-nowrap lg:flex-col gap-1.5 lg:gap-2 lg:w-40 shrink-0">
                      {graphStatusChips.map(chip => (
                        <div
                          key={chip.key}
                          className={`flex-1 min-w-0 lg:w-full lg:flex-none px-1.5 lg:px-2 py-1 lg:py-1.5 rounded border text-[9px] lg:text-[10px] font-mono uppercase tracking-wide ${chip.className}`}
                        >
                          <div className="opacity-75">{chip.label}</div>
                          <div className="text-sm leading-tight font-bold">{chip.value}</div>
                        </div>
                      ))}
                    </div>
                    <div className="flex-1 min-h-0">
                      <AgentGraph
                        agents={visibleAgents}
                        motionEnabled={graphVisualization.motion}
                        linksEnabled={graphVisualization.links}
                        focusEnabled={graphVisualization.focus}
                        compact={graphVisualization.compact}
                      />
                    </div>
                  </div>
                </div>

                {/* Right: Logs + Guardrail Debug */}
                <div className="lg:col-span-1 h-[22rem] lg:h-full min-h-0 flex flex-col gap-3 overflow-hidden">
                  <div className="flex-1 min-h-0 overflow-hidden">
                    <LogTerminal logs={logs} />
                  </div>
                  {showGuardrailDebug && (
                    <div className="border border-gray-800 rounded-lg bg-black/40 p-3 text-xs font-mono text-gray-300 max-h-56 overflow-hidden">
                      <div className="flex items-center justify-between mb-2">
                        <span className="text-[11px] text-gray-400">PERF GUARDRAILS (SKIPPED)</span>
                        <span className="text-[10px] text-gray-600">{skippedAgents.length} skipped</span>
                      </div>
                      {skippedAgents.length === 0 ? (
                        <p className="text-[10px] text-gray-500">No agents skipped due to guardrails.</p>
                      ) : (
                        <div className="space-y-2 max-h-40 overflow-y-auto pr-1">
                          {skippedAgents.map(agent => (
                            <div key={agent.id} className="border border-gray-800 rounded p-2 bg-black/30">
                              <div className="text-[11px] text-gray-200">{agent.name}</div>
                              <div className="text-[10px] text-gray-500">{agent.task}</div>
                              {agent.reasoning?.length > 0 && (
                                <div className="text-[10px] text-gray-600 mt-1">
                                  {agent.reasoning.slice(0, 2).join(' | ')}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>

            <div className="border border-gray-800 rounded-lg bg-black/40 px-3 py-2 flex items-center justify-between">
              <span className="text-[11px] font-mono text-gray-400">OPERATOR CONSOLE</span>
              <button
                type="button"
                onClick={() => setShowOperatorConsole((prev) => !prev)}
                className="px-2 py-1 rounded border border-gray-700 text-[10px] font-mono uppercase tracking-wider text-gray-300 hover:text-white hover:border-gray-500 transition-colors"
              >
                {showOperatorConsole ? 'Hide Console' : 'Show Console'}
              </button>
            </div>

            {showOperatorConsole && (
              <div className="min-h-[65vh] lg:min-h-[85vh] border border-gray-800 rounded-lg bg-black/50 p-2 overflow-hidden">
                <OperatorConsole
                  snapshot={operatorSnapshot}
                  phaseCards={operatorPhaseCards}
                  tuning={operatorTuning}
                  explainability={operatorExplainability}
                  sourceLearning={sourceLearning}
                  onTuningChange={handleOperatorTuningChange}
                />
              </div>
            )}
          </div>
        )}

        {/* Report Phase */}
        {report && (
           <div className="animate-in fade-in duration-500">
              <div className="mb-6 flex justify-between items-center">
                 <button 
                   onClick={handleNewSearch}
                   className="text-gray-500 hover:text-white flex items-center gap-2 text-sm bg-gray-900 px-3 py-2 rounded border border-gray-800"
                 >
                    <RotateCcw className="w-4 h-4" /> New Search
                 </button>
              </div>
              <ReportView report={report} />
           </div>
        )}

      </main>
    </div>
  );
};

export default App;
