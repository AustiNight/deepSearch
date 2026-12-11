// H (pool per round), gate 1 (Overseer judgement), the cost estimate and the checkpoint's report text.
// No network: the OpenAI proxy and page fetches are mocked.
import assert from "node:assert/strict";

process.env.PROXY_BASE_URL = "https://app.local";

const { ClaimLedger } = await import("../services/claimLedger.ts");
const {
  buildCheckPool, buildOverseerPrompt, parseOverseerVerdict, verdictFromFailure, estimateRoundCost,
  buildCheckpointPrompt, ledgerCounts, describeCheckpoint, checkpointReportSection, resolveCountdownSeconds,
  DEFAULT_CHECKPOINT_COUNTDOWN_SECONDS, STOP_REASON_TEXT, claimLabel, fallbackSummaries
} = await import("../services/verificationCheckpoint.ts");
const { performDeepResearch, renderPooledResearchText, runVerificationSearch, judgeVerificationRound } = await import("../services/openaiService.ts");
const { getUsageSnapshot, resetUsageLedger, recordOpenAIResponse } = await import("../services/usageLedger.ts");

const html = (body) => ({ ok: true, text: `${"Filler sentence about nothing in particular. ".repeat(8)}${body}` });
const pageA = "https://news.example/a";
const pageB = "https://wire.example/b";
const pageC = "https://gov.example/c";

// --- the countdown setting ---
assert.equal(DEFAULT_CHECKPOINT_COUNTDOWN_SECONDS, 120);
assert.equal(resolveCountdownSeconds(undefined), 120);
assert.equal(resolveCountdownSeconds(0), 120);
assert.equal(resolveCountdownSeconds("abc"), 120);
assert.equal(resolveCountdownSeconds(45.9), 45);
assert.equal(resolveCountdownSeconds("300"), 300);

// --- H: agents launch no verification search; the round pools every agent's facts once ---
const searches = [];
const jsonCalls = [];
const claimsFor = {
  "Agent A": [
    { entity: "COP31", attribute: "dates", value: "9-20 November 2026", sourceUrl: pageA, sentence: "x", answersQuestion: true, kind: "fact" },
    { entity: "COP31 location", attribute: "city", value: "Antalya", sourceUrl: pageA, sentence: "x", answersQuestion: true, kind: "fact" },
    { entity: "Climate finance goal", attribute: "annual amount", value: "$250 billion", sourceUrl: pageA, sentence: "x", answersQuestion: true, kind: "fact" },
    { entity: "COP31 outcome", attribute: "assessment", value: "a missed opportunity", sourceUrl: pageA, sentence: "x", answersQuestion: true, kind: "view", speaker: "Simon Stiell" }
  ],
  "Agent B": [
    // same subject as Agent A's, found by another agent in the same round
    { entity: "COP31 summit", attribute: "host country", value: "Turkey", sourceUrl: pageB, sentence: "x", answersQuestion: true, kind: "fact" },
    { entity: "COP31", attribute: "dates", value: "9-20 November 2026", sourceUrl: pageB, sentence: "x", answersQuestion: true, kind: "fact" },
    { entity: "Antalya Pact", attribute: "adoption status", value: "rejected", sourceUrl: pageB, sentence: "x", answersQuestion: true, kind: "fact" },
    { entity: "Loss and Damage Fund", attribute: "pledges", value: "$1.2 billion", sourceUrl: pageB, sentence: "x", answersQuestion: false, kind: "fact" }
  ],
  "Agent C": [
    { entity: "Proposed Antalya Pact", attribute: "put forward by", value: "the presidency", sourceUrl: pageC, sentence: "x", answersQuestion: true, kind: "fact" }
  ]
};
let overseerAnswer = null;
globalThis.fetch = async (input, init) => {
  const body = JSON.parse(init.body);
  const text = typeof body.input === "string" ? body.input : JSON.stringify(body.input);
  const ok = (out, extra = {}) => new Response(JSON.stringify({ model: body.model, output_text: out, usage: { input_tokens: 1000, output_tokens: 500 }, ...extra }), { status: 200, headers: { "Content-Type": "application/json" } });
  if (body.text?.format?.type === "json_object") {
    jsonCalls.push(text);
    if (/You are the Overseer of a research run/.test(text)) return ok(JSON.stringify(overseerAnswer));
    const agent = /You are (Agent [ABC])\./.exec(text)[1];
    return ok(JSON.stringify({ claims: claimsFor[agent] }));
  }
  searches.push(text);
  return ok("Search result text with a source https://result.example/x .", { output: [{ type: "web_search_call" }, { type: "web_search_call" }] });
};

const pages = {
  [pageA]: html("The summit ran late."),
  // Agent B's page states Agent A's finance figure: E confirms it at pool time, with no search
  [pageB]: html("Developed countries agreed to mobilise $250 billion a year for climate finance by 2035."),
  [pageC]: html("The presidency tabled a text.")
};
resetUsageLedger("t");
const ledger = new ClaimLedger(async (url) => pages[url]);
const logs = { A: [], B: [], C: [] };
const outs = await Promise.all(["A", "B", "C"].map((k) => performDeepResearch(`Agent ${k}`, "outcome", `COP31 outcome ${k}`, (m) => logs[k].push(m), { researchQuestion: "What was agreed at COP31?", claimLedger: ledger, poolNeutralChecks: true })));

assert.equal(searches.length, 3, "only the three L1 research searches ran: no agent launched a verification search");
assert.ok(outs.every((o) => o.totalSearches === 1 && o.failedSearches === 0));
assert.ok(outs.every((o) => typeof o.level1Text === "string" && o.level1Text.length > 0));
for (const k of ["A", "B", "C"]) {
  assert.ok(logs[k].some((m) => /This agent launches no verification search: unconfirmed facts are pooled for the round's verification checkpoint\./.test(m)), `agent ${k} says its checks are pooled`);
  assert.ok(!logs[k].some((m) => /NEUTRAL CHECK GROUPS|RUN PAGES/.test(m)), "no per-agent grouping or run-page pass");
}
assert.match(outs[0].text, /pooled with every other agent's unconfirmed facts and searched once for the whole round/);
assert.equal(ledger.stats.neutralSearches, 0);

// pool once for the round
const pool = await buildCheckPool(ledger, ledger.all());
// E: the finance goal was found on Agent B's page
assert.deepEqual(pool.confirmedOnRunPages.map((c) => c.entity), ["Climate finance goal"]);
assert.equal(pool.confirmedOnRunPages[0].confirmedOn, pageB);
assert.equal(pool.pagesChecked, 3);
// views and background details are never searched
assert.deepEqual(pool.views.map((c) => c.speaker), ["Simon Stiell"]);
assert.deepEqual(pool.background.map((c) => c.entity), ["Loss and Damage Fund"]);
// F across agents: "COP31", "COP31 location" (A) and "COP31 summit" (B) are one request; the same
// claim from two agents with different pages asks one thing; "Proposed Antalya Pact" (C) joins "Antalya Pact" (B)
assert.equal(pool.toSearch.length, 6);
assert.equal(pool.requests.length, 2, "one set of check requests for the round, grouped across agents");
const [cop, pact] = pool.requests;
assert.equal(cop.subject, "COP31");
assert.deepEqual(cop.labels, ["dates", "location city", "summit host country"]);
assert.equal(cop.query, "COP31 dates, location city, summit host country");
assert.equal(cop.claims.length, 4);
assert.equal(pact.subject, "Antalya Pact");
assert.equal(pact.query, "Antalya Pact adoption status, Proposed put forward by");
assert.ok(pool.requests.every((r) => !/Antalya$|Turkey|November|rejected|presidency/.test(r.query.replace(/^Antalya Pact/, ""))), "queries name no value");
assert.deepEqual(pool.requests.map((r) => r.id), ["k1", "k2"]);
assert.equal(searches.length, 3, "pooling searches nothing");

// the agents' findings text is re-rendered with the statuses the pool produced
const refreshed = renderPooledResearchText(outs[0].level1Text, outs[0].claims);
assert.match(refreshed, /\[CONFIRMED ON https:\/\/wire\.example\/b\] Climate finance goal/);

// --- the measured cost per search and the estimate ---
{
  const usage = getUsageSnapshot();
  assert.equal(usage.searchRequests, 3);
  assert.equal(usage.checkRequests, 0);
  // gpt-6-luna: 1000 in x $0.10/M + 500 out x $0.50/M + 2 searches x $0.01
  const per = (1000 * 0.10 + 500 * 0.50) / 1e6 + 0.02;
  assert.ok(Math.abs(usage.searchRequestCostUsd - 3 * per) < 1e-9);
  const estimate = estimateRoundCost(2, usage);
  assert.ok(Math.abs(estimate.estimateUsd - 2 * per) < 1e-9);
  assert.match(estimate.basis, /^2 searches x \$0\.02 \(average of the 3 research searches run so far in this run;/);
  assert.equal(estimateRoundCost(5, { searchRequests: 0, searchRequestCostUsd: 0, checkRequests: 0, checkRequestCostUsd: 0 }).estimateUsd, null, "no measurement, no invented number");
  // singular and plural: "1 search", never "1 searches"
  assert.match(estimateRoundCost(1, usage).basis, /^1 search x \$0\.02 \(average of the 3 research searches run so far/);
  assert.match(estimateRoundCost(1, { searchRequests: 1, searchRequestCostUsd: 0.05, checkRequests: 0, checkRequestCostUsd: 0 }).basis, /^1 search x \$0\.05 \(average of the 1 research search run so far in this run;/);
  assert.match(estimateRoundCost(3, { searchRequests: 9, searchRequestCostUsd: 1, checkRequests: 1, checkRequestCostUsd: 0.06 }).basis, /^3 searches x \$0\.06 \(average of the 1 verification search already run in this run\)$/);
  assert.match(estimateRoundCost(1, { searchRequests: 0, searchRequestCostUsd: 0, checkRequests: 0, checkRequestCostUsd: 0 }).basis, /^1 search; no priced search/);
  assert.match(estimateRoundCost(0, usage).basis, /^0 searches x/);
  {
    const { plural, countOf } = await import("../services/plural.ts");
    assert.equal(countOf(1, "search"), "1 search");
    assert.equal(countOf(2, "search"), "2 searches");
    assert.equal(countOf(0, "fact"), "0 facts");
    assert.equal(plural("?", "call"), "calls");
    const one = fallbackSummaries({ claims: 1, facts: 1, views: 1, confirmedFacts: 1, unconfirmedFacts: 0, disputedGroups: 1 }, { toSearch: [{}] });
    assert.equal(one.verified, "1 of 1 fact is confirmed on a source page; 1 opinion or criticism is recorded with who said it.");
    assert.equal(one.lacking, "1 fact that answers the question is not confirmed on any page read in this run; 1 fact has sources that disagree.");
    const line = describeCheckpoint({ round: 1, label: "After round 1", pooledFacts: 1, requests: 1, confirmedOnRunPages: 1, overseer: "no", overseerReasoning: "r", verifiedSummary: "", lackingSummary: "", costSoFarUsd: 0.5, queriesRun: [], queriesFailed: [], skippedByOverseer: [], notSearched: [{ claim: "c", reason: "r" }] });
    assert.match(line, /^After round 1: 1 fact that answers the question was not confirmed on any page read in this run; grouped into 1 check request \(1 more fact was confirmed on pages already fetched, at no cost\)\./);
    assert.match(line, /NOT VERIFIED BY SEARCH \(1 fact; treat each as not confirmed\):/);
  }
  // once verification searches have run, they are the measure
  const later = estimateRoundCost(10, { searchRequests: 20, searchRequestCostUsd: 1, checkRequests: 4, checkRequestCostUsd: 0.4 });
  assert.ok(Math.abs(later.estimateUsd - 1.0) < 1e-9);
  assert.match(later.basis, /average of the 4 verification searches already run/);
}

// --- gate 1: the prompt carries the whole pool and everything confirmed ---
const estimate = estimateRoundCost(pool.requests.length, getUsageSnapshot());
const prompt = buildOverseerPrompt({ question: "What was agreed at COP31?", round: 1, pool, ledger, costSoFarUsd: 0.06, estimate });
assert.match(prompt, /Research question: "What was agreed at COP31\?"/);
assert.match(prompt, /ALREADY CONFIRMED[^\n]*\n- Climate finance goal \| annual amount \| \$250 billion/);
assert.match(prompt, /\[k1\] subject: COP31 \| proposed search: "COP31 dates, location city, summit host country"/);
assert.match(prompt, /\[k2\] subject: Antalya Pact/);
for (const c of pool.toSearch) assert.ok(prompt.includes(`${c.entity} | ${c.attribute} | ${c.value}`), "every pooled fact is in the prompt");
assert.match(prompt, /Run cost so far: \$0\.06/);

// --- gate 1: reading the answer ---
{
  // yes, merged into one search
  const v = parseOverseerVerdict({ worthAnotherRound: true, reasoning: "Core facts are unverified.", verifiedSummary: "The finance goal.", lackingSummary: "Dates and place.", queries: [{ query: "COP31 dates venue host and Antalya Pact status", covers: ["k1", "K2"] }], skip: [] }, pool.requests);
  assert.equal(v.worthIt, true);
  assert.equal(v.queries.length, 1);
  assert.deepEqual(v.queries[0].requests.map((r) => r.id), ["k1", "k2"]);
  assert.equal(v.keptOriginal.length, 0);
  assert.equal(v.error, undefined);
}
{
  // yes, but one request neither covered nor skipped: it keeps its own query (nothing is lost)
  const v = parseOverseerVerdict({ worthAnotherRound: true, reasoning: "r", queries: [{ query: "COP31 dates and venue", covers: ["k1"] }] }, pool.requests);
  assert.deepEqual(v.queries.map((q) => [q.query, Boolean(q.original)]), [["COP31 dates and venue", false], ["Antalya Pact adoption status, Proposed put forward by", true]]);
  assert.deepEqual(v.keptOriginal.map((r) => r.id), ["k2"]);
}
{
  // yes with a skip: skipped requests are listed with the reason; a request both covered and skipped is searched
  const v = parseOverseerVerdict({ worthAnotherRound: true, reasoning: "r", queries: [{ query: "COP31 dates and venue", covers: ["k1"] }], skip: [{ ids: ["k2", "k1"], reason: "procedural detail" }] }, pool.requests);
  assert.equal(v.queries.length, 1);
  assert.deepEqual(v.skipped.map((s) => [s.request.id, s.reason]), [["k2", "procedural detail"]]);
}
{
  // no: nothing is searched
  const v = parseOverseerVerdict({ worthAnotherRound: false, reasoning: "The confirmed facts already answer the question.", verifiedSummary: "v", lackingSummary: "l", queries: [{ query: "x", covers: ["k1"] }] }, pool.requests);
  assert.equal(v.worthIt, false);
  assert.equal(v.queries.length, 0);
  assert.equal(v.reasoning, "The confirmed facts already answer the question.");
}
{
  // "Always ask me" ON: a "no" still carries the searches, because the user decides
  const raw = { worthAnotherRound: false, reasoning: "The confirmed facts already answer the question.", verifiedSummary: "v", lackingSummary: "l", queries: [{ query: "COP31 dates and venue", covers: ["k1"] }] };
  const v = parseOverseerVerdict(raw, pool.requests, { alwaysAsk: true });
  assert.equal(v.worthIt, false);
  assert.equal(v.reasoning, "The confirmed facts already answer the question.");
  assert.equal(v.queries.length, 2, "its optimised search, plus the request it did not place with its own query");
  assert.equal(v.queries[0].query, "COP31 dates and venue");
  assert.ok(v.queries[1].original);
  // a "no" with no searches at all: every pooled request keeps its own query
  const bare = parseOverseerVerdict({ worthAnotherRound: false, reasoning: "r" }, pool.requests, { alwaysAsk: true });
  assert.equal(bare.queries.length, pool.requests.length);
  assert.ok(bare.queries.every((q) => q.original));
  // requests it skipped with a reason stay skipped
  const skip = parseOverseerVerdict({ worthAnotherRound: false, reasoning: "r", queries: [{ query: "COP31 dates and venue", covers: ["k1"] }], skip: [{ ids: ["k2"], reason: "procedural detail" }] }, pool.requests, { alwaysAsk: true });
  assert.equal(skip.queries.length, 1);
  assert.equal(skip.skipped.length, 1);
  // OFF (the default) is unchanged
  assert.equal(parseOverseerVerdict(raw, pool.requests, { alwaysAsk: false }).queries.length, 0);
  // the prompt asks for the searches either way only when the setting is on
  const base = { question: "q", round: 1, pool, ledger, costSoFarUsd: 0.06, estimate };
  assert.ok(!/asked either way/.test(buildOverseerPrompt(base)));
  assert.equal(buildOverseerPrompt({ ...base, alwaysAsk: false }), buildOverseerPrompt(base));
  assert.match(buildOverseerPrompt({ ...base, alwaysAsk: true }), /The user has chosen to be asked either way/);
  assert.ok(!/\(empty if worthAnotherRound is false\)/.test(buildOverseerPrompt({ ...base, alwaysAsk: true })));
  // the dialog knows the Overseer said no, and the record says the user was asked anyway
  const dialogNo = buildCheckpointPrompt({ id: "n", round: 1, question: "q", verdict: v, pool, counts: ledgerCounts(ledger), costSoFarUsd: 1, estimate: estimateRoundCost(v.queries.length, getUsageSnapshot()), countdownSeconds: 120, now: 0 });
  assert.equal(dialogNo.overseerSaysNo, true);
  assert.equal(dialogNo.queries.length, 2);
  assert.equal(dialogNo.reasoning, "The confirmed facts already answer the question.");
  const rec = { round: 1, label: "After round 1", pooledFacts: 3, requests: 2, confirmedOnRunPages: 0, overseer: "no", overseerReasoning: "Not worth it.", verifiedSummary: "", lackingSummary: "", costSoFarUsd: 0.5, estimateUsd: 0.1, estimateBasis: "2 searches x $0.05", countdownSeconds: 120, queriesRun: [], queriesFailed: [], skippedByOverseer: [], notSearched: [] };
  assert.match(describeCheckpoint({ ...rec, userDecision: "approve", askedAnyway: true }), /Overseer's judgement: another round of verification searches is NOT worth its cost\. Its reasoning: Not worth it\.\n.*The user was asked anyway, because the "Always ask me" setting is on\. Decision: the user approved the round\./);
  assert.match(describeCheckpoint({ ...rec, userDecision: "timeout", askedAnyway: true }), /asked anyway.*Decision: nobody answered within 120 seconds/);
  assert.match(describeCheckpoint({ ...rec }), /The user was not asked, because the Overseer said no\./);
}
{
  // unusable answer or failed call: no silent yes or no; the user gets the unoptimised set and the error
  const v = parseOverseerVerdict({ reasoning: "?" }, pool.requests);
  assert.match(v.error, /did not say whether another round is worth it/);
  assert.equal(v.queries.length, 2);
  assert.ok(v.queries.every((q) => q.original));
  const f = verdictFromFailure(pool.requests, "OpenAI proxy error 500");
  assert.equal(f.error, "OpenAI proxy error 500");
  assert.deepEqual(f.queries.map((q) => q.query), pool.requests.map((r) => r.query));
}

// --- gate 1 through the real request path, then gate 2's dialog content ---
overseerAnswer = { worthAnotherRound: true, reasoning: "The dates and host are the core of the answer and are unverified.", verifiedSummary: "The $250 billion finance goal is confirmed.", lackingSummary: "The summit's dates, place and the pact's fate.", queries: [{ query: "COP31 summit dates, venue and host country", covers: ["k1"] }], skip: [{ ids: ["k2"], reason: "procedural detail, unlikely to be settled by search" }] };
const raw = await judgeVerificationRound(prompt);
const verdict = parseOverseerVerdict(raw, pool.requests);
assert.equal(jsonCalls.filter((t) => /You are the Overseer of a research run/.test(t)).length, 1, "one Overseer call per checkpoint");
const counts = ledgerCounts(ledger);
assert.deepEqual(counts, { claims: 9, facts: 8, confirmedFacts: 1, unconfirmedFacts: 7, views: 1, disputedGroups: 0 });
const usageNow = getUsageSnapshot();
const roundEstimate = estimateRoundCost(verdict.queries.length, usageNow);
const dialog = buildCheckpointPrompt({ id: "x", round: 1, question: "What was agreed at COP31?", verdict, pool, counts, costSoFarUsd: usageNow.costUsd, estimate: roundEstimate, countdownSeconds: 120, now: 1_000_000 });
assert.equal(dialog.verifiedSummary, "The $250 billion finance goal is confirmed.");
assert.equal(dialog.lackingSummary, "The summit's dates, place and the pact's fate.");
assert.match(dialog.reasoning, /core of the answer/);
assert.deepEqual(dialog.queries, ["COP31 summit dates, venue and host country"]);
assert.deepEqual(dialog.skipped, [{ what: "Antalya Pact: adoption status, Proposed put forward by", reason: "procedural detail, unlikely to be settled by search" }]);
assert.equal(dialog.deadlineAt, 1_000_000 + 120_000);
assert.equal(dialog.countdownSeconds, 120);
assert.ok(dialog.costSoFarUsd > 0 && dialog.estimateUsd > 0);
assert.equal(dialog.counts.pooledFacts, 6);
// Overseer failed: the dialog still has summaries (counts only) and carries the error
{
  const failed = buildCheckpointPrompt({ id: "y", round: 1, question: "q", verdict: verdictFromFailure(pool.requests, "boom"), pool, counts, costSoFarUsd: 1, estimate: roundEstimate, countdownSeconds: 30, now: 0 });
  assert.equal(failed.overseerError, "boom");
  assert.match(failed.verifiedSummary, /^1 of 8 facts are confirmed on a source page/);
  assert.match(failed.lackingSummary, /^6 facts that answer the question are not confirmed/);
}

// --- the approved round: searches are measured as verification searches and later rounds reuse them ---
{
  const before = searches.length;
  const promise = runVerificationSearch(verdict.queries[0].query, "COP31", () => {}, { researchQuestion: "What was agreed at COP31?" });
  ledger.recordPooledSearch(verdict.queries[0].requests, verdict.queries[0].query, promise);
  const result = await promise;
  assert.equal(searches.length, before + 1);
  assert.match(searches[before], /Find these facts about COP31, each with its source and date\. Research question: What was agreed at COP31\?/);
  assert.match(result.text, /Search result text/);
  const usage = getUsageSnapshot();
  assert.equal(usage.checkRequests, 1);
  assert.equal(usage.searchRequests, 4);
  assert.equal(ledger.stats.neutralSearches, 1);
  // next round: another agent states a COP31 fact already searched -> covered, no new request; a new fact -> a new request
  const again = ledger.add({ entity: "COP31", attribute: "dates", value: "9-22 November 2026", sourceUrl: pageC, sentence: "x" }, "Agent D");
  const fresh = ledger.add({ entity: "COP31", attribute: "attendance", value: "50,000", sourceUrl: pageC, sentence: "x" }, "Agent D");
  again.answersQuestion = true; fresh.answersQuestion = true;
  await Promise.all([ledger.verify(again), ledger.verify(fresh)]);
  const next = await buildCheckPool(ledger, [again, fresh]);
  assert.deepEqual(next.alreadyCovered.map((a) => [a.claim.attribute, a.query]), [["dates", "COP31 summit dates, venue and host country"]]);
  assert.deepEqual(next.requests.map((r) => r.query), ["COP31 attendance"]);
}

// --- what the log and the report say, for every way a checkpoint can end ---
{
  const base = { round: 1, label: "Verification checkpoint, round 1", pooledFacts: 6, requests: 2, confirmedOnRunPages: 1, overseerReasoning: "Core facts are unverified.", verifiedSummary: "The finance goal.", lackingSummary: "Dates and place.", costSoFarUsd: 0.62, queriesRun: [], queriesFailed: [], skippedByOverseer: [], notSearched: [] };
  const unverified = pool.toSearch.map((c) => ({ claim: claimLabel(c), reason: STOP_REASON_TEXT.overseer_no }));

  const no = describeCheckpoint({ ...base, overseer: "no", overseerReasoning: "The confirmed facts already answer the question.", notSearched: unverified });
  assert.match(no, /Overseer's judgement: another round of verification searches is NOT worth its cost\. Its reasoning: The confirmed facts already answer the question\./);
  assert.match(no, /The user was not asked, because the Overseer said no\./);
  assert.match(no, /NOT VERIFIED BY SEARCH \(6 facts; treat each as not confirmed\):/);
  assert.match(no, /- COP31: dates = "9-20 November 2026" \(stated by https:\/\/news\.example\/a\) \(the Overseer judged another verification round not worth its cost\)/);

  const stop = describeCheckpoint({ ...base, overseer: "yes", userDecision: "stop", countdownSeconds: 120, estimateUsd: 1.5, estimateBasis: "30 searches x $0.05", notSearched: unverified });
  assert.match(stop, /Cost so far \$0\.62; estimated cost of the round about \$1\.50 \(30 searches x \$0\.05\)\. Decision: the user chose "Stop — write report"\./);

  const timeout = describeCheckpoint({ ...base, overseer: "yes", userDecision: "timeout", countdownSeconds: 120, estimateUsd: 1.5 });
  assert.match(timeout, /Decision: nobody answered within 120 seconds, so the run stopped and wrote the report\./);

  const approved = describeCheckpoint({ ...base, overseer: "yes", userDecision: "approve", countdownSeconds: 120, estimateUsd: 0.05, actualUsd: 0.06, queriesRun: ["COP31 summit dates, venue and host country"], queriesFailed: ["Antalya Pact status"], skippedByOverseer: [{ what: "Antalya Pact: adoption status", reason: "procedural" }] });
  assert.match(approved, /Decision: the user approved the round\./);
  assert.match(approved, /Verification searches run \(1\), actual cost \$0\.06: "COP31 summit dates, venue and host country"/);
  assert.match(approved, /Verification searches that FAILED \(1\): "Antalya Pact status"/);
  assert.match(approved, /Left out of the round by the Overseer \(1\): Antalya Pact: adoption status \(procedural\)/);

  const failed = describeCheckpoint({ ...base, overseer: "failed", overseerError: "OpenAI proxy error 500", overseerReasoning: "", userDecision: "stop", countdownSeconds: 120, estimateUsd: null });
  assert.match(failed, /The Overseer's judgement call failed \(OpenAI proxy error 500\), so the unoptimised checks were put to the user\./);
  assert.match(failed, /estimated cost of the round no estimate \(no measured search cost\)/);

  const section = checkpointReportSection([{ ...base, overseer: "no", notSearched: unverified }, { ...base, round: 2, label: "Verification checkpoint, round 2", overseer: "yes", userDecision: "timeout", countdownSeconds: 60 }]);
  assert.equal(section.title, "Verification Checkpoints");
  assert.match(section.content, /Verification checkpoint, round 1:[\s\S]*Verification checkpoint, round 2:/);
}

// --- unverified claims are marked in the claim ledger the report is written from ---
{
  ledger.annotate(pool.requests[1].claims, `verification search NOT run: ${STOP_REASON_TEXT.timeout}`);
  ledger.annotate(pool.requests[1].claims, `verification search NOT run: ${STOP_REASON_TEXT.timeout}`);
  const summary = ledger.summaryForReport();
  const line = summary.split("\n").find((l) => l.startsWith("- Antalya Pact | adoption status"));
  assert.match(line, /the cited page does not state this value; verification search NOT run: nobody answered the verification checkpoint before its countdown ended$/);
  assert.equal(line.split("verification search NOT run").length, 2, "the note is added once");
  assert.ok(summary.indexOf("NOT CONFIRMED") < summary.indexOf(line));
}

// --- long-context pricing is counted (a request over 272K input tokens costs 2x in, 1.5x out) ---
{
  resetUsageLedger("t2");
  recordOpenAIResponse("gpt-6.2-sol", { model: "gpt-6.2-sol", usage: { input_tokens: 500_000, output_tokens: 10_000 } });
  const u = getUsageSnapshot();
  assert.equal(u.longContextCalls, 1);
  assert.ok(Math.abs(u.costUsd - (500_000 * 2 * 2 + 10_000 * 10 * 1.5) / 1e6) < 1e-9);
  recordOpenAIResponse("gpt-6.2-sol", { model: "gpt-6.2-sol", usage: { input_tokens: 272_000, output_tokens: 0 } });
  assert.equal(getUsageSnapshot().longContextCalls, 1, "272K exactly is still short context");
}

console.log("verification-checkpoint tests passed");
