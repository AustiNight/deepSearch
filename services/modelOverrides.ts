import { OPENAI_MODEL_FAST, OPENAI_MODEL_REASONING } from "../constants";
import type { ModelOverrides, ModelRole } from "../types";
import { readModelOverridesRaw, writeModelOverridesRaw } from "./storagePolicy";

const MODEL_ROLES: ModelRole[] = [
  'overseer_planning',
  'method_discovery',
  'sector_analysis',
  'deep_research_l1',
  'deep_research_l2',
  'method_audit',
  'gap_hunter',
  'exhaustion_scout',
  'critique',
  'synthesis',
  'validation'
];

const cleanModel = (value?: string) => (typeof value === "string" ? value.trim() : "");

export const getOpenAIModelDefaults = (): Record<ModelRole, string> => {
  const fast = (process.env.OPENAI_MODEL_FAST || OPENAI_MODEL_FAST).trim();
  const reasoning = (process.env.OPENAI_MODEL_REASONING || OPENAI_MODEL_REASONING).trim();
  return {
    overseer_planning: fast,
    method_discovery: fast,
    sector_analysis: reasoning,
    deep_research_l1: fast,
    deep_research_l2: fast,
    method_audit: fast,
    gap_hunter: fast,
    exhaustion_scout: fast,
    critique: reasoning,
    synthesis: reasoning,
    validation: reasoning
  };
};

// Retired OpenAI model ids that users may still hold in saved settings/overrides.
// Mapped to their successor at read time, and the mapping is logged (never silent).
export const RETIRED_OPENAI_MODEL_SUCCESSORS: Record<string, string> = {
  'gpt-5-codex': 'gpt-6.2-sol',
  'gpt-5-chat-latest': 'gpt-6.2-sol',
  'gpt-5-mini': 'gpt-6.1-terra',
  'gpt-5-mini-2025-08-07': 'gpt-6.1-terra',
  'gpt-5-nano': 'gpt-6-luna',
  'gpt-5-nano-2025-08-07': 'gpt-6-luna',
  'gpt-4.1': 'gpt-6.2-sol',
  'gpt-4.1-2025-04-14': 'gpt-6.2-sol',
  'gpt-4o': 'gpt-6.2-sol',
  'gpt-4o-2024-08-06': 'gpt-6.2-sol',
  'gpt-4o-2024-11-20': 'gpt-6.2-sol',
  'gpt-4.1-mini': 'gpt-6-luna',
  'gpt-4.1-mini-2025-04-14': 'gpt-6-luna',
  'gpt-4o-mini': 'gpt-6-luna',
  'gpt-4o-mini-2024-07-18': 'gpt-6-luna'
};

export const mapRetiredOpenAIModel = (model: string) => {
  const successor = RETIRED_OPENAI_MODEL_SUCCESSORS[model.trim().toLowerCase()];
  if (!successor) return model;
  console.warn(`[OpenAI] Model "${model}" is retired; using "${successor}" instead. Update your model settings.`);
  return successor;
};

export const resolveModelForRole = (
  role: ModelRole,
  overrides: ModelOverrides | undefined,
  defaults: Record<ModelRole, string>
) => {
  const override = cleanModel(overrides?.[role]);
  if (override) return mapRetiredOpenAIModel(override);
  return mapRetiredOpenAIModel(cleanModel(defaults?.[role]));
};

export const sanitizeModelOverrides = (overrides?: Partial<ModelOverrides> | null): ModelOverrides => {
  const sanitized: ModelOverrides = {};
  if (!overrides || typeof overrides !== "object") return sanitized;
  for (const role of MODEL_ROLES) {
    const value = cleanModel(overrides[role]);
    if (value) sanitized[role] = value;
  }
  return sanitized;
};

export const loadModelOverrides = (): ModelOverrides => {
  const raw = readModelOverridesRaw();
  if (!raw || typeof raw !== "object") return {};
  return sanitizeModelOverrides(raw as Partial<ModelOverrides>);
};

export const saveModelOverrides = (overrides: ModelOverrides) => {
  const sanitized = sanitizeModelOverrides(overrides);
  writeModelOverridesRaw(sanitized);
};
