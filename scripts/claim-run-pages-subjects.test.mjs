// E: before any neutral search, unconfirmed facts are looked for on the other pages this run has
//    already fetched (no new fetch or search); a hit is confirmed with that page as evidence.
// F: neutral checks are grouped by subject words ("COP31 location" and "COP31 summit" share the
//    "COP31" search), across agents too; merges are counted.
// Also: a New Search cancellation (abort with a reason string) is a cancellation, not a failed call.
import assert from "node:assert/strict";

import { ClaimLedger, groupBySubject, htmlToText, subjectLabel, subjectTokens } from "../services/claimLedger.ts";

const html = (body) => ({ ok: true, text: htmlToText(`<p>${body} ${"Other coverage of the talks went on. ".repeat(8)}</p>`) });
const cited = "https://news.example/cited";
const other = "https://wire.example/other";
const pdfUrl = "https://unfccc.example/decision.pdf";

// --- E: other pages fetched this run ---
{
  let release;
  const slow = new Promise((resolve) => { release = resolve; });
  const pages = {
    [cited]: html("The summit in Antalya ran into a second weekend."),
    [other]: html("Developed countries agreed to mobilise $250 billion a year for climate finance by 2035."),
    "https://slow.example/x": slow,
    "https://down.example/x": { ok: false, text: "", note: "HTTP 503" },
    [pdfUrl]: {
      ok: true, text: "",
      pdf: { status: "read", pageCount: 3, pagesRead: 3, note: "", lines: [
        { page: 1, text: "Decision -/CMA.8" },
        { page: 3, text: "Decides that the Adaptation Fund shall receive a 5 per cent share of proceeds" },
        { page: 3, text: "from Article 6.4 activities." }
      ] }
    }
  };
  const ledger = new ClaimLedger(async (url) => pages[url]);
  const fact = (raw) => { const c = ledger.add(raw); c.answersQuestion = true; return c; };
  // facts whose cited page does not state them
  const finance = fact({ entity: "Climate finance goal", attribute: "annual amount by 2035", value: "$250 billion a year", sourceUrl: cited, sentence: "x" });
  const wrong = fact({ entity: "Climate finance goal", attribute: "share for adaptation", value: "$400 billion", sourceUrl: cited, sentence: "x" });
  const share = fact({ entity: "Adaptation Fund", attribute: "share of Article 6.4 proceeds", value: "5%", sourceUrl: cited, sentence: "x" });
  const late = fact({ entity: "COP31 closing", attribute: "hours over time", value: "37 hours", sourceUrl: cited, sentence: "x" });
  const view = ledger.add({ kind: "view", speaker: "Climate Action Network", entity: "Climate finance goal", attribute: "criticism", value: "agreed to mobilise", sourceUrl: cited, sentence: "x" });
  // other agents' claims, whose pages are fetched this run
  const onOther = fact({ entity: "Climate finance goal", attribute: "year", value: "2035", sourceUrl: other, sentence: "x" });
  const onPdf = ledger.add({ entity: "Decision CMA.8", attribute: "number", value: "-/CMA.8", sourceUrl: pdfUrl, sentence: "x" });
  const onSlow = ledger.add({ entity: "Talks", attribute: "length", value: "two weeks", sourceUrl: "https://slow.example/x", sentence: "x" });
  const onDown = ledger.add({ entity: "Talks", attribute: "venue", value: "Antalya Expo", sourceUrl: "https://down.example/x", sentence: "x" });

  // the slow page's fetch is still under way when the check starts: it is waited for
  const verifying = Promise.all([finance, wrong, share, late, view, onOther, onPdf, onSlow, onDown].map((c) => ledger.verify(c)));
  await Promise.all([finance, wrong, share, late, view].map((c) => ledger.verify(c)));
  const checking = ledger.confirmFromRunPages([finance, wrong, share, late, view]);
  setTimeout(() => release(html("After 37 hours of overtime the closing plenary adopted the package.")), 20);
  const { confirmed, pagesChecked } = await checking;
  await verifying;

  assert.equal(pagesChecked, 4, "every readable page of the run (cited, other, PDF, slow), the failed one skipped");
  assert.deepEqual(confirmed.map((c) => c.id).sort(), [finance.id, late.id, share.id].sort());
  assert.equal(finance.status, "confirmed");
  assert.equal(finance.confirmedOn, other);
  assert.match(finance.evidence, /mobilise \$250 billion a year for climate finance by 2035/);
  assert.match(finance.checkNote, /^the cited page does not state this value; confirmed instead on https:\/\/wire\.example\/other, a page already fetched this run \(no new search\)$/);
  assert.equal(late.confirmedOn, "https://slow.example/x", "a page still being fetched when the check began is waited for");
  assert.equal(share.confirmedOn, pdfUrl);
  assert.equal(share.confirmedFromPdf, true);
  assert.match(share.evidence, /\(PDF page 3 of 3\)$/);
  assert.equal(wrong.status, "unconfirmed", "a different figure is not confirmed by another page");
  assert.equal(view.status, "unconfirmed", "views are not looked for on other pages");
  assert.equal(ledger.stats.confirmedOnRunPage, 3);
  assert.equal(ledger.stats.unconfirmed, ledger.all().filter((x) => x.status === "unconfirmed").length, "moved from not confirmed to confirmed");
  assert.equal(ledger.stats.confirmed, ledger.all().filter((x) => x.status === "confirmed" && !x.confirmedOn).length, "confirmed stays: confirmed by the cited page");

  const plan = ledger.planNeutralChecks([finance, wrong, share, late, view]);
  assert.deepEqual(plan.toSearch.map((c) => c.id), [wrong.id], "only what no fetched page states goes to a search");

  const summary = ledger.summaryForReport();
  assert.match(summary, /3 confirmed on another page fetched this run/);
  assert.match(summary, /CONFIRMED ON ANOTHER PAGE FETCHED THIS RUN \(the cited page did not state it; cite the confirming page\):\n- Climate finance goal \| annual amount by 2035 \| \$250 billion a year \| cited https:\/\/news\.example\/cited \(did not state it\) \| confirmed on https:\/\/wire\.example\/other: "/);
  const confirmedPart = summary.slice(summary.indexOf("CONFIRMED (the cited page"), summary.indexOf("CONFIRMED ON ANOTHER PAGE"));
  assert.ok(!/annual amount by 2035/.test(confirmedPart), "not listed as confirmed by its cited page");
}

// --- F: subject words ---
{
  assert.deepEqual(subjectTokens("The COP31 summits"), ["cop31", "summit"]);
  assert.deepEqual(subjectTokens("Loss and Damage Fund"), ["damage", "fund", "loss"]);
  assert.deepEqual(subjectTokens("Belém Adaptation Indicators"), ["adaptation", "belem", "indicator"]);

  const ledger = new ClaimLedger(async () => ({ ok: false, text: "", note: "x" }));
  const c = (entity, attribute) => ledger.add({ entity, attribute, value: `v-${entity}-${attribute}`, sourceUrl: "https://x.example/" + encodeURIComponent(entity + attribute) });
  const claims = [
    c("COP31", "dates"),
    c("COP31 location", "city"),
    c("COP31 summit", "host country"),
    c("The COP31 summits", "closing date"),
    c("Antalya Pact", "adoption status"),
    c("COP31 Antalya Pact", "drafted by"),
    c("Loss and Damage Fund", "new pledges"),
    c("The", "x")
  ];
  const groups = groupBySubject(claims);
  const byKey = Object.fromEntries(groups.map((g) => [g.key, g]));
  assert.deepEqual(Object.keys(byKey).sort(), ["=the", "antalya pact", "cop31", "damage fund loss"]);
  assert.deepEqual(byKey["cop31"].entities, ["COP31", "COP31 location", "COP31 summit", "The COP31 summits"], "COP31, COP31 location and COP31 summit share one search");
  assert.equal(byKey["cop31"].subject, "COP31");
  assert.deepEqual(byKey["antalya pact"].entities, ["Antalya Pact", "COP31 Antalya Pact"], "joins its most specific subject; no chaining into COP31");
  assert.equal(subjectLabel(byKey["cop31"], claims[1]), "location city");
  assert.equal(subjectLabel(byKey["cop31"], claims[3]), "summits closing date");

  // the search names the subject and each claim's remaining words and attribute; never a value
  const queries = [];
  const planned = ledger.groupForNeutralSearch(claims);
  assert.equal(ledger.stats.neutralSubjectsMerged, 4, "COP31 location, COP31 summit, The COP31 summits, COP31 Antalya Pact merged");
  for (const group of planned) ledger.shareSubjectSearch(group, async (q) => { queries.push(q); return q; });
  assert.deepEqual(queries.sort(), [
    "Antalya Pact adoption status, COP31 drafted by",
    "COP31 dates, location city, summit host country, summits closing date",
    "Loss and Damage Fund new pledges",
    "The x"
  ]);
  assert.ok(queries.every((q) => !/v-/.test(q)));
  assert.equal(ledger.stats.neutralSearches, 4);

  // another agent later: "COP31 venue" has no shorter subject of its own, but this run already
  // searched "COP31", so it joins that subject; a covered attribute reuses the earlier search
  const later = [c("COP31 venue", "city"), c("COP31", "dates")];
  const laterGroups = ledger.groupForNeutralSearch(later);
  assert.equal(laterGroups.length, 1);
  assert.equal(laterGroups[0].subject, "COP31");
  const shared = ledger.shareSubjectSearch(laterGroups[0], async (q) => { queries.push(q); return q; });
  assert.deepEqual(shared.map((s) => [s.query, s.reused]), [
    ["COP31 dates, location city, summit host country, summits closing date", true],
    ["COP31 venue city", false]
  ]);
  assert.equal(ledger.stats.neutralSearchesReused, 1);
}

// --- end to end through one agent's research: E then F, with their log lines ---
{
  process.env.PROXY_BASE_URL = "https://app.local";
  const searches = [];
  const claimsJson = { claims: [
    { entity: "COP31", attribute: "dates", value: "9-20 November 2026", sourceUrl: cited, sentence: "x", answersQuestion: true, kind: "fact" },
    { entity: "COP31 location", attribute: "city", value: "Antalya", sourceUrl: cited, sentence: "x", answersQuestion: true, kind: "fact" },
    { entity: "COP31 summit", attribute: "host country", value: "Turkey", sourceUrl: cited, sentence: "x", answersQuestion: true, kind: "fact" },
    { entity: "Climate finance goal", attribute: "annual amount", value: "$250 billion", sourceUrl: cited, sentence: "x", answersQuestion: true, kind: "fact" },
    { entity: "COP31 outcome", attribute: "assessment", value: "a missed opportunity", sourceUrl: cited, sentence: "x", answersQuestion: true, kind: "view", speaker: "Simon Stiell" }
  ] };
  globalThis.fetch = async (input, init) => {
    const body = JSON.parse(init.body);
    const ok = (text) => new Response(JSON.stringify({ model: body.model, output_text: text, usage: { input_tokens: 10, output_tokens: 5 } }), { status: 200, headers: { "Content-Type": "application/json" } });
    if (body.text?.format?.type === "json_object") return ok(JSON.stringify(claimsJson));
    searches.push(typeof body.input === "string" ? body.input : JSON.stringify(body.input));
    return ok("COP31 was held in Antalya. Search result text.");
  };
  const { performDeepResearch } = await import("../services/openaiService.ts");
  const pages = {
    [cited]: html("The summit ran late."),
    // another agent's page, already fetched this run
    [other]: html("Developed countries agreed to mobilise $250 billion a year for climate finance by 2035.")
  };
  const ledger = new ClaimLedger(async (url) => pages[url]);
  await ledger.verify(ledger.add({ entity: "Finance", attribute: "year", value: "2035", sourceUrl: other, sentence: "x" }, "other agent"));
  const log = [];
  const out = await performDeepResearch("Agent A", "outcome", "COP31 outcome", (m) => log.push(m), { researchQuestion: "What was agreed at COP31?", claimLedger: ledger });
  const line = (re) => log.find((m) => re.test(m)) || "";
  assert.match(line(/^Claim check:/), /^Claim check: 1 of 5 claims confirmed \(1 on another page already fetched this run,/);
  assert.match(line(/^RUN PAGES:/), /^RUN PAGES: 1 of 4 unconfirmed facts confirmed on other pages already fetched this run \(2 pages checked; no new search\): Climate finance goal annual amount on https:\/\/wire\.example\/other$/);
  assert.equal(line(/^NEUTRAL CHECK GROUPS:/), 'NEUTRAL CHECK GROUPS: 3 facts, 3 distinct subjects, grouped by subject words into 1 searches. Merged: "COP31" <- "COP31 location", "COP31 summit"');
  assert.equal(searches.length, 2, "the L1 search and one neutral search for the three COP31 facts");
  assert.match(searches[1], /COP31 dates, location city, summit host country/);
  assert.ok(!/Antalya|Turkey|November/.test(searches[1].split("Find these facts")[0]), "the neutral query names no value");
  assert.match(out.text, /\[CONFIRMED ON https:\/\/wire\.example\/other\] Climate finance goal/);
  assert.equal(out.totalSearches, 2);
}

// --- New Search: an abort with a reason string is a cancellation, not a failed call ---
{
  process.env.PROXY_BASE_URL = "https://app.local";
  let calls = 0;
  globalThis.fetch = (input, init) => new Promise((resolve, reject) => {
    calls += 1;
    // browsers reject an aborted fetch with signal.reason as-is (here a string, not an AbortError)
    init.signal.addEventListener("abort", () => reject(init.signal.reason));
  });
  const { apiFetch } = await import("../services/apiClient.ts");
  const controller = new AbortController();
  const pending = apiFetch("/api/openai/responses", { method: "POST", signal: controller.signal });
  controller.abort("user_reset");
  await assert.rejects(pending, (e) => e.name === "AbortError" && /user_reset/.test(e.message));

  const { critiqueAndFindGaps } = await import("../services/openaiService.ts");
  const { getUsageSnapshot, resetUsageLedger } = await import("../services/usageLedger.ts");
  resetUsageLedger("t");
  const run = new AbortController();
  const critique = critiqueAndFindGaps("topic", "findings", undefined, undefined, { signal: run.signal }).catch((e) => e);
  setTimeout(() => run.abort("user_reset"), 10);
  await critique;
  assert.equal(getUsageSnapshot().failedCalls, 0, "a cancelled call is not counted as failed");
  assert.equal(calls, 2);
}

console.log("claim-run-pages-subjects tests passed");
