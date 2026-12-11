// Verification checkpoint (owner design, 2026-12-11).
//
// H: agents no longer launch their own verification searches. After each research round every
//    agent's unconfirmed facts are pooled, looked for on the pages this run already fetched (E),
//    and grouped once by subject words (F) into one set of check requests.
// Gate 1: the Overseer model judges whether paying for those checks is a good investment and
//    returns an optimised list of searches.
// Gate 2: if it says yes, the user sees the reasoning and a cost estimate and decides; no answer
//    before the countdown ends means stop and write the report.
//
// This file holds the parts with no UI and no network: pooling, the Overseer prompt, reading its
// answer, the cost estimate and the text that goes into the log and the report.

import { plural } from "./plural";
import type { CheckRequest, Claim, ClaimLedger } from "./claimLedger";
import type { UsageSnapshot } from "./usageLedger";
import type { CheckpointDecision, VerificationCheckpointPrompt } from "../types";

export const DEFAULT_CHECKPOINT_COUNTDOWN_SECONDS = 120;

/** The countdown setting as a whole number of seconds (at least 1); anything unusable gives the default. */
export const resolveCountdownSeconds = (value: unknown) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : DEFAULT_CHECKPOINT_COUNTDOWN_SECONDS;
};

export type CheckPool = {
  /** facts that answer the question and that no page of this run confirms */
  toSearch: Claim[];
  requests: CheckRequest[];
  /** facts an earlier search of this run already covers (no new search needed) */
  alreadyCovered: Array<{ claim: Claim; query: string }>;
  /** facts confirmed just now on another page already fetched this run (E) */
  confirmedOnRunPages: Claim[];
  pagesChecked: number;
  background: Claim[];
  views: Claim[];
};

/**
 * H: pool the round. `claims` are the claims not yet through a checkpoint. E runs once over the
 * whole pool (every page of the run is in by now), then F groups what is left across all agents.
 */
export const buildCheckPool = async (ledger: ClaimLedger, claims: Claim[]): Promise<CheckPool> => {
  const { toSearch: planned, background, views } = ledger.planNeutralChecks(claims);
  const runPages = await ledger.confirmFromRunPages([...planned, ...background]);
  const toSearch = planned.filter((c) => c.status !== "confirmed");
  const { requests, alreadyCovered } = ledger.poolCheckRequests(toSearch);
  return {
    toSearch,
    requests,
    alreadyCovered,
    confirmedOnRunPages: runPages.confirmed,
    pagesChecked: runPages.pagesChecked,
    background: background.filter((c) => c.status !== "confirmed"),
    views
  };
};

export type LedgerCounts = {
  claims: number;
  facts: number;
  confirmedFacts: number;
  unconfirmedFacts: number;
  views: number;
  disputedGroups: number;
};

export const ledgerCounts = (ledger: ClaimLedger): LedgerCounts => {
  const all = ledger.all();
  const facts = all.filter((c) => c.kind !== "view");
  const confirmedFacts = facts.filter((c) => c.status === "confirmed").length;
  return {
    claims: all.length,
    facts: facts.length,
    confirmedFacts,
    unconfirmedFacts: facts.length - confirmedFacts,
    views: all.length - facts.length,
    disputedGroups: ledger.disputed().length
  };
};

export type CostEstimate = {
  queryCount: number;
  /** null when this run has no priced search request to measure from */
  perSearchUsd: number | null;
  estimateUsd: number | null;
  basis: string;
};

const usd = (value: number) => (value > 0 && value < 0.01 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`);

/**
 * Rough cost of the next round: optimised query count x the measured cost per search request in
 * this run. Verification searches already run this run are the closer measure; before the first
 * verification round the research searches are the only measure there is.
 */
export const estimateRoundCost = (queryCount: number, usage: Pick<UsageSnapshot, "searchRequests" | "searchRequestCostUsd" | "checkRequests" | "checkRequestCostUsd">): CostEstimate => {
  if (usage.checkRequests > 0 && usage.checkRequestCostUsd > 0) {
    const per = usage.checkRequestCostUsd / usage.checkRequests;
    return { queryCount, perSearchUsd: per, estimateUsd: per * queryCount, basis: `${queryCount} ${plural(queryCount, 'search')} x ${usd(per)} (average of the ${usage.checkRequests} verification ${plural(usage.checkRequests, 'search')} already run in this run)` };
  }
  if (usage.searchRequests > 0 && usage.searchRequestCostUsd > 0) {
    const per = usage.searchRequestCostUsd / usage.searchRequests;
    return { queryCount, perSearchUsd: per, estimateUsd: per * queryCount, basis: `${queryCount} ${plural(queryCount, 'search')} x ${usd(per)} (average of the ${usage.searchRequests} research ${plural(usage.searchRequests, 'search')} run so far in this run; a verification search that names several facts can cost more)` };
  }
  return { queryCount, perSearchUsd: null, estimateUsd: null, basis: `${queryCount} ${plural(queryCount, 'search')}; no priced search has completed in this run yet, so there is no measured cost per search to multiply by` };
};

const claimLine = (c: Claim) => `${c.entity} | ${c.attribute} | ${c.value}${c.sourceUrl ? ` | ${c.sourceUrl}` : ""}`;

/** Gate 1 prompt: the whole pooled set, with everything already confirmed. Nothing is cut. */
export const buildOverseerPrompt = (input: {
  question: string;
  round: number;
  pool: CheckPool;
  ledger: ClaimLedger;
  costSoFarUsd: number;
  estimate: CostEstimate;
  /** "Always ask me" is on: the user sees the dialog even on a "no", so the searches are wanted either way */
  alwaysAsk?: boolean;
}) => {
  const all = input.ledger.all();
  const confirmed = all.filter((c) => c.kind !== "view" && c.status === "confirmed");
  const counts = ledgerCounts(input.ledger);
  return `
You are the Overseer of a research run. You decide whether another paid round of verification searches is a good investment for the user.

Research question: "${input.question}"
Research round ${input.round} has finished. Run cost so far: ${usd(input.costSoFarUsd)}.
Claims so far: ${counts.claims} (${counts.facts} facts, ${counts.views} attributed views). Facts confirmed on a page: ${counts.confirmedFacts}. Facts not confirmed: ${counts.unconfirmedFacts}. Disputed groups: ${counts.disputedGroups}.

ALREADY CONFIRMED on a source page (entity | attribute | value | source):
${confirmed.map((c) => `- ${claimLine(c)}`).join("\n") || "- none"}

CHECK REQUESTS (${input.pool.requests.length}). Each is a subject with facts that a source stated but that no page fetched in this run confirms (${input.pool.toSearch.length} facts in all). Running a request means one paid web search. Unoptimised, the round would cost about: ${input.estimate.estimateUsd === null ? "unknown" : usd(input.estimate.estimateUsd)} (${input.estimate.basis}).
${input.pool.requests.map((r) => `[${r.id}] subject: ${r.subject} | proposed search: "${r.query}"\n${r.claims.map((c) => `    - ${claimLine(c)}`).join("\n")}`).join("\n")}

Decide, for the person who pays for the searches:
1. worthAnotherRound: true if running verification searches is a good investment for answering the research question; false if what is already confirmed answers it and the unchecked facts are minor, repeat confirmed facts, or are unlikely to be settled by a web search.
2. reasoning: 2 to 4 plain sentences explaining the decision.
3. verifiedSummary: 1 to 3 plain sentences, very high level: what is verified so far.
4. lackingSummary: 1 to 3 plain sentences, very high level: what is still not verified.
5. queries: the optimised list of web searches for the round ${input.alwaysAsk ? "(The user has chosen to be asked either way: give the list even if worthAnotherRound is false, exactly as you would for true)" : "(empty if worthAnotherRound is false)"}. Merge requests that one search can settle, split a request that is too broad for one search, and word each search precisely. Every search must be neutral: name the subject and the facts wanted, NEVER the value being checked. For each search give the ids of the requests it covers.
6. skip: requests that do not deserve a search, each with the reason.
Every request id must appear in "queries[].covers" or in "skip[].ids".

Return JSON only, with this shape:
{ "worthAnotherRound": boolean, "reasoning": string, "verifiedSummary": string, "lackingSummary": string, "queries": [ { "query": string, "covers": [string] } ], "skip": [ { "ids": [string], "reason": string } ] }
`;
};

export type CheckQuery = {
  query: string;
  /** requests this search covers */
  requests: CheckRequest[];
  /** true when the Overseer did not place the request and its own query is used */
  original?: boolean;
};

export type OverseerVerdict = {
  worthIt: boolean;
  reasoning: string;
  verifiedSummary: string;
  lackingSummary: string;
  queries: CheckQuery[];
  skipped: Array<{ request: CheckRequest; reason: string }>;
  /** requests the Overseer neither covered nor skipped: kept, with their own query */
  keptOriginal: CheckRequest[];
  /** set when the Overseer call failed or returned nothing usable; the user then decides on the unoptimised set */
  error?: string;
};

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

const originalQueries = (requests: CheckRequest[]): CheckQuery[] => requests.map((r) => ({ query: r.query, requests: [r], original: true }));

/** The verdict used when the Overseer call fails: nothing optimised, nothing skipped, the user decides. */
export const verdictFromFailure = (requests: CheckRequest[], error: string): OverseerVerdict => ({
  worthIt: true,
  reasoning: "",
  verifiedSummary: "",
  lackingSummary: "",
  queries: originalQueries(requests),
  skipped: [],
  keptOriginal: requests.slice(),
  error
});

/**
 * Read the Overseer's answer. No request is lost: one it neither covers nor skips keeps its own
 * query. A request both covered and skipped is searched.
 */
export const parseOverseerVerdict = (raw: any, requests: CheckRequest[], options?: { alwaysAsk?: boolean }): OverseerVerdict => {
  if (!raw || typeof raw !== "object" || typeof raw.worthAnotherRound !== "boolean") {
    return verdictFromFailure(requests, "the Overseer's answer did not say whether another round is worth it");
  }
  const byId = new Map(requests.map((r) => [r.id.toLowerCase(), r]));
  const ids = (value: unknown): CheckRequest[] => (Array.isArray(value) ? value : [])
    .map((id) => byId.get(String(id).trim().toLowerCase().replace(/^\[|\]$/g, "")))
    .filter((r): r is CheckRequest => Boolean(r));
  const covered = new Set<string>();
  const queries: CheckQuery[] = [];
  for (const entry of Array.isArray(raw.queries) ? raw.queries : []) {
    const query = text(entry?.query);
    const reqs = Array.from(new Set(ids(entry?.covers)));
    if (!query || reqs.length === 0) continue;
    reqs.forEach((r) => covered.add(r.id));
    queries.push({ query, requests: reqs });
  }
  const skipped: OverseerVerdict["skipped"] = [];
  for (const entry of Array.isArray(raw.skip) ? raw.skip : []) {
    const reason = text(entry?.reason) || "no reason given";
    for (const request of ids(entry?.ids)) {
      if (covered.has(request.id) || skipped.some((s) => s.request.id === request.id)) continue;
      skipped.push({ request, reason });
    }
  }
  const worthIt = raw.worthAnotherRound === true;
  const placed = new Set([...covered, ...skipped.map((s) => s.request.id)]);
  // Only a "yes" needs every request placed; on a "no" nothing is searched at all, unless
  // "Always ask me" is on: then the user decides, so the searches are kept as for a "yes".
  const keep = worthIt || options?.alwaysAsk === true;
  const keptOriginal = keep ? requests.filter((r) => !placed.has(r.id)) : [];
  return {
    worthIt,
    reasoning: text(raw.reasoning),
    verifiedSummary: text(raw.verifiedSummary),
    lackingSummary: text(raw.lackingSummary),
    queries: keep ? [...queries, ...originalQueries(keptOriginal)] : [],
    skipped: keep ? skipped : [],
    keptOriginal
  };
};

/** Counts-only summaries, used when the Overseer gave none (its call failed). */
export const fallbackSummaries = (counts: LedgerCounts, pool: CheckPool) => ({
  verified: `${counts.confirmedFacts} of ${counts.facts} ${plural(counts.facts, 'fact')} ${plural(counts.facts, 'is', 'are')} confirmed on a source page; ${counts.views} ${plural(counts.views, 'opinion or criticism is recorded with who said it', 'opinions and criticisms are recorded with who said them')}.`,
  lacking: `${pool.toSearch.length} ${plural(pool.toSearch.length, 'fact')} that ${plural(pool.toSearch.length, 'answers', 'answer')} the question ${plural(pool.toSearch.length, 'is', 'are')} not confirmed on any page read in this run${counts.disputedGroups > 0 ? `; ${counts.disputedGroups} ${plural(counts.disputedGroups, 'fact')} ${plural(counts.disputedGroups, 'has', 'have')} sources that disagree` : ""}.`
});

/** Everything the gate 2 dialog shows. */
export const buildCheckpointPrompt = (input: {
  id: string;
  round: number;
  question: string;
  verdict: OverseerVerdict;
  pool: CheckPool;
  counts: LedgerCounts;
  costSoFarUsd: number;
  estimate: CostEstimate;
  countdownSeconds: number;
  now: number;
}): VerificationCheckpointPrompt => {
  const fallback = fallbackSummaries(input.counts, input.pool);
  return {
    id: input.id,
    round: input.round,
    question: input.question,
    verifiedSummary: input.verdict.verifiedSummary || fallback.verified,
    lackingSummary: input.verdict.lackingSummary || fallback.lacking,
    reasoning: input.verdict.reasoning,
    overseerError: input.verdict.error,
    overseerSaysNo: !input.verdict.error && !input.verdict.worthIt,
    counts: { ...input.counts, pooledFacts: input.pool.toSearch.length, requests: input.pool.requests.length },
    queries: input.verdict.queries.map((q) => q.query),
    skipped: input.verdict.skipped.map((s) => ({ what: `${s.request.subject}: ${s.request.labels.join(", ")}`, reason: s.reason })),
    costSoFarUsd: input.costSoFarUsd,
    estimateUsd: input.estimate.estimateUsd,
    estimateBasis: input.estimate.basis,
    countdownSeconds: input.countdownSeconds,
    deadlineAt: input.now + input.countdownSeconds * 1000
  };
};

export type CheckpointRecord = {
  round: number;
  label: string;
  pooledFacts: number;
  requests: number;
  confirmedOnRunPages: number;
  overseer: "yes" | "no" | "failed";
  overseerReasoning: string;
  overseerError?: string;
  verifiedSummary: string;
  lackingSummary: string;
  /** undefined when the Overseer said no and the user was not asked ("Always ask me" off) */
  userDecision?: CheckpointDecision;
  /** the Overseer said no and the user was asked anyway ("Always ask me" on) */
  askedAnyway?: boolean;
  countdownSeconds?: number;
  costSoFarUsd: number;
  estimateUsd?: number | null;
  estimateBasis?: string;
  /** what the approved round actually cost */
  actualUsd?: number;
  queriesRun: string[];
  queriesFailed: string[];
  skippedByOverseer: Array<{ what: string; reason: string }>;
  /** facts whose verification search did not run, with the reason */
  notSearched: Array<{ claim: string; reason: string }>;
};

export const STOP_REASON_TEXT: Record<"overseer_no" | "stop" | "timeout", string> = {
  overseer_no: "the Overseer judged another verification round not worth its cost",
  stop: "the user chose \"Stop — write report\" at the verification checkpoint",
  timeout: "nobody answered the verification checkpoint before its countdown ended"
};

/** One checkpoint as plain text (progress log, synthesis input and the report section). */
export const describeCheckpoint = (r: CheckpointRecord): string => {
  const lines: string[] = [];
  lines.push(`${r.label}: ${r.pooledFacts} ${plural(r.pooledFacts, 'fact')} that ${plural(r.pooledFacts, 'answers', 'answer')} the question ${plural(r.pooledFacts, 'was', 'were')} not confirmed on any page read in this run; grouped into ${r.requests} check ${plural(r.requests, 'request')} (${r.confirmedOnRunPages} more ${plural(r.confirmedOnRunPages, 'fact')} ${plural(r.confirmedOnRunPages, 'was', 'were')} confirmed on pages already fetched, at no cost).`);
  if (r.overseer === "failed") lines.push(`The Overseer's judgement call failed (${r.overseerError || "unknown error"}), so the unoptimised checks were put to the user.`);
  else lines.push(`Overseer's judgement: ${r.overseer === "yes" ? "another round of verification searches may be worth it" : "another round of verification searches is NOT worth its cost"}. Its reasoning: ${r.overseerReasoning || "(none given)"}`);
  if (r.verifiedSummary) lines.push(`Verified so far: ${r.verifiedSummary}`);
  if (r.lackingSummary) lines.push(`Still lacking: ${r.lackingSummary}`);
  if (r.userDecision) {
    const estimate = r.estimateUsd === null || r.estimateUsd === undefined ? "no estimate (no measured search cost)" : `about ${usd(r.estimateUsd)}`;
    const decision = r.userDecision === "approve" ? "the user approved the round"
      : r.userDecision === "stop" ? "the user chose \"Stop — write report\""
        : `nobody answered within ${r.countdownSeconds} ${plural(r.countdownSeconds, 'second')}, so the run stopped and wrote the report`;
    lines.push(`Cost so far ${usd(r.costSoFarUsd)}; estimated cost of the round ${estimate}${r.estimateBasis ? ` (${r.estimateBasis})` : ""}.${r.askedAnyway ? ' The user was asked anyway, because the "Always ask me" setting is on.' : ""} Decision: ${decision}.`);
  } else {
    lines.push(`Cost so far ${usd(r.costSoFarUsd)}. The user was not asked, because the Overseer said no.`);
  }
  if (r.queriesRun.length > 0) lines.push(`Verification searches run (${r.queriesRun.length})${typeof r.actualUsd === "number" ? `, actual cost ${usd(r.actualUsd)}` : ""}: ${r.queriesRun.map((q) => `"${q}"`).join("; ")}`);
  if (r.queriesFailed.length > 0) lines.push(`Verification searches that FAILED (${r.queriesFailed.length}): ${r.queriesFailed.map((q) => `"${q}"`).join("; ")}`);
  if (r.skippedByOverseer.length > 0) lines.push(`Left out of the round by the Overseer (${r.skippedByOverseer.length}): ${r.skippedByOverseer.map((s) => `${s.what} (${s.reason})`).join("; ")}`);
  if (r.notSearched.length > 0) {
    lines.push(`NOT VERIFIED BY SEARCH (${r.notSearched.length} ${plural(r.notSearched.length, 'fact')}; treat each as not confirmed):`);
    r.notSearched.forEach((n) => lines.push(`- ${n.claim} (${n.reason})`));
  }
  return lines.join("\n");
};

/** The report section that states, in every report with a checkpoint, what was decided and why. */
export const checkpointReportSection = (records: CheckpointRecord[]) => ({
  title: "Verification Checkpoints",
  // Markdown: each statement its own paragraph, the unverified facts as a list.
  content: records.map((r) => describeCheckpoint(r).split("\n").map((line) => (line.startsWith("- ") ? line : `\n${line}\n`)).join("\n").trim()).join("\n\n"),
  sources: [] as string[]
});

export const claimLabel = (c: Claim) => `${c.entity}: ${c.attribute} = "${c.value}"${c.sourceUrl ? ` (stated by ${c.sourceUrl})` : ""}`;
