import React, { useEffect, useState } from "react";
import {
  formatTokens,
  formatUsd,
  OPENAI_WEB_SEARCH_PER_CALL,
  subscribeUsage,
  type UsageSnapshot
} from "../services/usageLedger";

type Props = {
  /** Static snapshot (report view). Omit to show the live ledger of the current run. */
  snapshot?: UsageSnapshot | null;
  compact?: boolean;
};

export const useLiveUsage = () => {
  const [usage, setUsage] = useState<UsageSnapshot | null>(null);
  useEffect(() => subscribeUsage(setUsage), []);
  return usage;
};

/** Run cost at published list prices. Display only: nothing here limits or stops a run. */
export const RunCostPanel: React.FC<Props> = ({ snapshot, compact }) => {
  const live = useLiveUsage();
  const usage = snapshot ?? live;
  if (!usage) return null;
  const hasUnpriced = usage.unpricedModels.length > 0;
  return (
    <div className="border border-gray-800 rounded bg-black/40 p-2 text-[10px] font-mono text-gray-300" data-testid="run-cost">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[11px] text-gray-400">{snapshot ? "RUN COST" : "RUN COST (LIVE)"}</span>
        <span className="text-sm text-cyber-green font-bold" data-testid="run-cost-total">
          {formatUsd(usage.costUsd)}{hasUnpriced ? "+" : ""}
        </span>
      </div>
      <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 mt-1">
        <div>AI calls: {usage.calls}</div>
        <div className={usage.failedCalls > 0 ? "text-red-400" : ""}>Failed calls: {usage.failedCalls}</div>
        <div>Web searches: {usage.webSearchCalls}</div>
        <div>Searches {formatUsd(usage.webSearchCostUsd)}</div>
        <div>Tokens in: {formatTokens(usage.inputTokens)}{usage.cachedInputTokens > 0 ? ` (${formatTokens(usage.cachedInputTokens)} cached)` : ""}</div>
        <div>Tokens out: {formatTokens(usage.outputTokens)}</div>
        <div>Tokens {formatUsd(usage.tokenCostUsd)}</div>
        {(usage.longContextCalls || 0) > 0 && (
          <div className="col-span-2 text-yellow-400" data-testid="long-context-line">Long-context calls (over 272k tokens in, billed 2x in / 1.5x out): {usage.longContextCalls} (+{formatUsd(usage.longContextExtraUsd || 0)}, included)</div>
        )}
        <div>Repeats reused: {usage.duplicateSearchesReused}</div>
        <div className={usage.rateLimitRetries > 0 ? "text-yellow-400" : ""}>Rate-limit retries: {usage.rateLimitRetries || 0}{(usage.rateLimitRetries || 0) > 0 ? ` (waited ${Math.round((usage.rateLimitWaitMs || 0) / 1000)}s)` : ""}</div>
        {(usage.placesTextSearchCalls || 0) + (usage.placesDetailsCalls || 0) > 0 && (
          <>
            <div data-testid="run-cost-places">Google Places: {usage.placesTextSearchCalls || 0} search{(usage.placesDetailsCalls || 0) > 0 ? ` + ${usage.placesDetailsCalls} details` : ""}</div>
            <div title="List price: Text Search Enterprise $35/1,000, Place Details Enterprise $20/1,000, after 1,000 free each per month">Places {formatUsd(usage.placesCostUsd || 0)} (list)</div>
          </>
        )}
      </div>
      {!compact && usage.byModel.length > 0 && (
        <div className="mt-1 border-t border-gray-800 pt-1 space-y-0.5">
          {usage.byModel.map((m) => (
            <div key={`${m.provider}:${m.model}`} className="flex justify-between gap-2">
              <span className="truncate">{m.model} ×{m.calls}</span>
              <span className="shrink-0 text-gray-500">
                {formatTokens(m.inputTokens)} in · {formatTokens(m.outputTokens)} out · {m.webSearchCalls} srch{m.priced ? "" : " · unpriced"}
              </span>
            </div>
          ))}
        </div>
      )}
      {hasUnpriced && (
        <div className="mt-1 text-amber-300">
          No published price on file for {usage.unpricedModels.join(", ")}; those calls are counted but not included in the total.
        </div>
      )}
      <div className="mt-1 text-gray-600">
        Estimate at OpenAI list prices (web search ${(OPENAI_WEB_SEARCH_PER_CALL * 1000).toFixed(0)}/1k calls), checked {usage.pricingCheckedOn}:{" "}
        <a href={usage.pricingSource} target="_blank" rel="noreferrer" className="underline hover:text-gray-400">source</a>. Display only, not a limit.
      </div>
    </div>
  );
};
