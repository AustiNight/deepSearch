import React, { useEffect, useRef, useState } from 'react';
import { countOf } from '../services/plural';
import type { VerificationCheckpointPrompt } from '../types';
import { formatUsd } from '../services/usageLedger';

type Props = {
  prompt: VerificationCheckpointPrompt;
  onApprove: () => void;
  onStop: () => void;
};

const formatRemaining = (ms: number) => {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
};

/**
 * Verification checkpoint, gate 2. The research run is paused while this is open: the Overseer
 * thinks another round of verification searches may be worth it, and the user decides whether to
 * pay for it. No answer before the countdown ends means stop and write the report (the run's own
 * timer does that; this component only shows the time left).
 */
export const CheckpointDialog: React.FC<Props> = ({ prompt, onApprove, onStop }) => {
  const [now, setNow] = useState(() => Date.now());
  const panelRef = useRef<HTMLDivElement | null>(null);
  const remainingMs = Math.max(0, prompt.deadlineAt - now);
  const totalMs = Math.max(1, prompt.countdownSeconds * 1000);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, []);

  // Keyboard: focus moves into the dialog (on the panel, not a button, so a stray Enter decides
  // nothing), Tab stays inside it, and focus returns to where it was when the dialog closes.
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    panelRef.current?.focus();
    return () => {
      if (previous && typeof previous.focus === 'function' && document.contains(previous)) previous.focus();
    };
  }, []);

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return;
    const panel = panelRef.current;
    if (!panel) return;
    const focusable = Array.from(panel.querySelectorAll<HTMLElement>('button, summary, [tabindex="0"]')).filter((el) => !el.hasAttribute('disabled'));
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || active === panel)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const estimateText = prompt.estimateUsd === null ? 'unknown' : `about ${formatUsd(prompt.estimateUsd)}`;

  return (
    <div className="fixed inset-0 bg-black/85 z-[120] flex items-center justify-center p-2 sm:p-4" data-testid="checkpoint-overlay">
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="checkpoint-title"
        aria-describedby="checkpoint-countdown"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        data-testid="checkpoint-dialog"
        className="bg-cyber-gray border border-gray-700 rounded-lg w-full max-w-2xl shadow-2xl relative flex flex-col outline-none"
        style={{ maxHeight: 'calc(100dvh - 1rem)' }}
      >
        <div className="absolute top-0 left-0 w-full h-1 bg-cyber-blue rounded-t-lg" />
        <div className="px-4 pt-5 pb-3 border-b border-gray-800 shrink-0">
          <h2 id="checkpoint-title" className="text-base sm:text-lg font-bold font-mono text-white leading-snug">
            {prompt.overseerSaysNo
              ? "The Overseer thinks another round of sleuth work is NOT worth it — but it's your dime"
              : "The Overseer thinks another round of sleuth work may be worth it — but it's your dime"}
          </h2>
          {prompt.overseerSaysNo && (
            <p className="text-[11px] font-mono text-yellow-300 mt-1" data-testid="checkpoint-always-ask-note">
              You are asked anyway because "Always ask me" is on in Settings.
            </p>
          )}
          <p className="text-[11px] font-mono text-gray-400 mt-1">
            Research is paused after round {prompt.round}. Nothing is being searched or billed while this is open.
          </p>
          <div
            id="checkpoint-countdown"
            role="timer"
            data-testid="checkpoint-countdown"
            className="mt-2 text-xs font-mono text-yellow-300"
          >
            No answer in <span className="font-bold" data-testid="checkpoint-remaining">{formatRemaining(remainingMs)}</span> = stop and write the report
          </div>
          <div className="mt-1 h-1 bg-gray-800 rounded overflow-hidden" aria-hidden="true">
            <div className="h-full bg-yellow-400" style={{ width: `${Math.min(100, (remainingMs / totalMs) * 100)}%` }} />
          </div>
        </div>

        <div className="px-4 py-3 overflow-y-auto min-h-0 flex-1 space-y-3 text-sm text-gray-200" tabIndex={0} data-testid="checkpoint-body" aria-label="Checkpoint details">
          <div className="grid grid-cols-2 gap-2">
            <div className="border border-gray-800 rounded p-2">
              <div className="text-[10px] font-mono text-gray-500">COST SO FAR</div>
              <div className="text-lg font-mono text-cyber-green" data-testid="checkpoint-cost-so-far">{formatUsd(prompt.costSoFarUsd)}</div>
            </div>
            <div className="border border-gray-800 rounded p-2">
              <div className="text-[10px] font-mono text-gray-500">NEXT ROUND (ESTIMATE)</div>
              <div className="text-lg font-mono text-yellow-300" data-testid="checkpoint-estimate">{estimateText}</div>
            </div>
          </div>
          <p className="text-[11px] text-gray-400" data-testid="checkpoint-estimate-basis">
            Rough estimate: {prompt.estimateBasis}. List prices; the real bill can differ.
          </p>

          <section>
            <h3 className="text-[11px] font-mono text-gray-400 mb-1">VERIFIED SO FAR</h3>
            <p data-testid="checkpoint-verified">{prompt.verifiedSummary}</p>
          </section>
          <section>
            <h3 className="text-[11px] font-mono text-gray-400 mb-1">STILL LACKING</h3>
            <p data-testid="checkpoint-lacking">{prompt.lackingSummary}</p>
          </section>
          <section>
            <h3 className="text-[11px] font-mono text-gray-400 mb-1">THE OVERSEER'S REASONING</h3>
            {prompt.overseerError ? (
              <p className="text-red-300" data-testid="checkpoint-overseer-error">
                The Overseer's judgement call failed ({prompt.overseerError}), so there is no recommendation and the searches below are not optimised. The decision is yours.
              </p>
            ) : (
              <p data-testid="checkpoint-reasoning">{prompt.reasoning || 'The Overseer gave no reasoning.'}</p>
            )}
          </section>
          <p className="text-[11px] font-mono text-gray-400" data-testid="checkpoint-counts">
            {prompt.counts.confirmedFacts} of {countOf(prompt.counts.facts, 'fact')} confirmed on a source page · {countOf(prompt.counts.pooledFacts, 'fact')} would be checked by {countOf(prompt.queries.length, 'search')} · {countOf(prompt.counts.views, 'attributed view')} · {prompt.counts.disputedGroups} disputed
          </p>
          <details className="border border-gray-800 rounded">
            <summary className="cursor-pointer px-2 py-1.5 text-[11px] font-mono text-gray-300 focus:outline-none focus:ring-1 focus:ring-cyber-blue rounded">
              Searches the round would run ({prompt.queries.length})
            </summary>
            <ol className="list-decimal pl-7 pr-2 pb-2 text-xs text-gray-300 space-y-1 break-words" data-testid="checkpoint-queries">
              {prompt.queries.map((query, index) => <li key={`${index}-${query}`}>{query}</li>)}
            </ol>
          </details>
          {prompt.skipped.length > 0 && (
            <details className="border border-gray-800 rounded">
              <summary className="cursor-pointer px-2 py-1.5 text-[11px] font-mono text-gray-300 focus:outline-none focus:ring-1 focus:ring-cyber-blue rounded">
                Left out by the Overseer ({prompt.skipped.length})
              </summary>
              <ul className="list-disc pl-7 pr-2 pb-2 text-xs text-gray-300 space-y-1 break-words" data-testid="checkpoint-skipped">
                {prompt.skipped.map((entry, index) => <li key={`${index}-${entry.what}`}>{entry.what} — {entry.reason}</li>)}
              </ul>
            </details>
          )}
          <p className="text-[11px] text-gray-500">
            Either way the report is written from everything gathered so far; facts that are not verified are marked as not confirmed.
          </p>
        </div>

        <div className="px-4 py-3 border-t border-gray-800 shrink-0 flex flex-col sm:flex-row gap-2 sm:justify-end">
          <button
            type="button"
            onClick={onStop}
            data-testid="checkpoint-stop"
            className="w-full sm:w-auto px-4 py-3 sm:py-2 rounded border border-gray-600 text-gray-100 text-sm font-mono hover:bg-gray-800 focus:outline-none focus:ring-2 focus:ring-cyber-blue"
          >
            Stop — write report
          </button>
          <button
            type="button"
            onClick={onApprove}
            data-testid="checkpoint-approve"
            className="w-full sm:w-auto px-4 py-3 sm:py-2 rounded bg-cyber-green text-black text-sm font-mono font-bold hover:opacity-90 focus:outline-none focus:ring-2 focus:ring-cyber-blue"
          >
            Approve more ({estimateText})
          </button>
        </div>
      </div>
    </div>
  );
};
