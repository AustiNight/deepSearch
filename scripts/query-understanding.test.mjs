import assert from "node:assert/strict";

import { extractQueryList, heuristicSubject, parseQueryUnderstanding } from "../services/queryUnderstanding.ts";
import { SearchDedupe } from "../services/searchDedupe.ts";
import {
  getUsageSnapshot,
  recordAiFailure,
  recordOpenAIResponse,
  resetUsageLedger
} from "../services/usageLedger.ts";

// --- follow-up query extraction: the shapes gpt-6-luna actually returned in QA ---
assert.deepEqual(extractQueryList({ queries: ["a b c", "d e f"] }), ["a b c", "d e f"]);
assert.deepEqual(
  extractQueryList({ follow_up_queries: [{ unclear_point: "x", query: "NASA JWST cost" }, { claim: "y", google_query: "JWST L2 halo orbit" }] }),
  ["NASA JWST cost", "JWST L2 halo orbit"]
);
assert.deepEqual(
  extractQueryList({ follow_ups: [{ point: "p", query: "q1" }], other: "ignored" }),
  ["q1"]
);
assert.deepEqual(extractQueryList({}), []);

// --- understanding parse ---
const jwstQuestion = "When did the James Webb Space Telescope launch, where is it positioned, and what was its total development cost?";
const parsed = parseQueryUnderstanding({
  subject: "James Webb Space Telescope",
  questionType: "fact",
  entities: { product: "", event: "James Webb Space Telescope launch", city: "" },
  searchQueries: ["James Webb Space Telescope launch date Ariane 5", { query: "JWST L2 orbit distance" }],
  relevantSubtopics: ["event:timeline", "event: primary_sources"],
  timeSensitive: false
}, jwstQuestion);
assert.equal(parsed.subject, "James Webb Space Telescope");
assert.equal(parsed.entities.event, "James Webb Space Telescope launch");
assert.equal(parsed.entities.product, undefined);
assert.deepEqual(parsed.searchQueries, ["James Webb Space Telescope launch date Ariane 5", "JWST L2 orbit distance"]);
assert.deepEqual(parsed.relevantSubtopics, ["event:timeline", "event:primary_sources"]);
// A "subject" that is the whole question is rejected.
assert.equal(parseQueryUnderstanding({ subject: jwstQuestion }, jwstQuestion).subject, "");
assert.equal(heuristicSubject("What is the boiling point of water?"), "the boiling point of water");
assert.ok(!heuristicSubject("When did Apollo 11 land?").includes("?"));

// --- search de-duplication ---
const dedupe = new SearchDedupe();
const p1 = Promise.resolve({ text: "t", sources: [] });
dedupe.remember('"James Webb" launch date', p1);
assert.equal(dedupe.find('james webb LAUNCH date')?.exact, true); // quoting/case ignored
assert.equal(dedupe.find('launch date james webb')?.exact, false); // same words, other order
assert.equal(dedupe.find('"James Webb" launch date')?.exact, true);
assert.equal(dedupe.find("site:nasa.gov james webb launch date"), null); // different site operator
assert.equal(dedupe.find("James Webb mirror segments"), null);
dedupe.remember("NASA JWST $8.8 billion development cost $9.66 billion lifecycle cost what is included", p1);
const ed = new SearchDedupe();
ed.remember("Mustang Service Center Dallas TX phone number hours", p1);
assert.ok(ed.find("Mustang Service Center Dallas hours"));
assert.ok(ed.find("Mustang Service Center Dallas TX phone"));
assert.equal(ed.find("Mustang Service Center Dallas TX reviews"), null); // new fact
assert.equal(ed.find("TLC Auto Dallas TX phone"), null); // different entity
assert.equal(ed.find("site:yelp.com Mustang Service Center Dallas phone"), null);
assert.ok(dedupe.find("NASA JWST $8.8 billion development cost $9.66 billion lifecycle cost what costs included"));
dedupe.reset();
assert.equal(dedupe.find('"James Webb" launch date'), null);

// --- usage ledger pricing (OpenAI list prices) ---
resetUsageLedger("test-run");
recordOpenAIResponse("gpt-6-luna", {
  model: "gpt-6-luna-2026-10-01",
  usage: { input_tokens: 1_000_000, input_tokens_details: { cached_tokens: 200_000 }, output_tokens: 100_000 },
  output: [{ type: "web_search_call" }, { type: "web_search_call" }, { type: "message" }]
});
recordOpenAIResponse("gpt-6.2-sol", { model: "gpt-6.2-sol", usage: { input_tokens: 10_000, output_tokens: 1_000 }, output: [] });
recordOpenAIResponse("mystery-model", { usage: { input_tokens: 5, output_tokens: 5 }, output: [] });
recordAiFailure("openai", new Error("Failed to fetch API endpoint /api/openai/responses: Failed to fetch"));
recordAiFailure("openai", Object.assign(new Error("aborted"), { name: "AbortError" }));
const snap = getUsageSnapshot();
// luna: 800k*0.10 + 200k*0.01 + 100k*0.50 = 0.08 + 0.002 + 0.05 = 0.132 ; 2 searches * $0.01 = 0.02
// sol: 10k*2 + 1k*10 = 0.02 + 0.01 = 0.03
assert.equal(snap.webSearchCalls, 2);
// the luna call has 1M input tokens (over 272k), so it is billed at long-context rates:
// 2x input and cached input, 1.5x output = 0.16 + 0.004 + 0.075 = 0.239 (0.107 more than 0.132)
assert.ok(Math.abs(snap.tokenCostUsd - 0.269) < 1e-9, `token cost ${snap.tokenCostUsd}`);
assert.equal(snap.longContextCalls, 1);
assert.ok(Math.abs(snap.longContextExtraUsd - 0.107) < 1e-9, `long-context extra ${snap.longContextExtraUsd}`);
assert.ok(Math.abs(snap.webSearchCostUsd - 0.02) < 1e-9);
assert.equal(snap.calls, 3);
assert.deepEqual(snap.unpricedModels, ["openai:mystery-model"]);
assert.equal(snap.failedCalls, 1);
assert.equal(snap.failures[0].kind, "network");

console.log("query-understanding tests passed");

// --- batch 2026-12-10: gap-driven rounds, answer layout, Dallas geocoder parameters ---
{
  const { normalizeCritiqueGaps } = await import("../services/critiqueGaps.ts");
  const gaps = normalizeCritiqueGaps({
    gaps: [
      { name: "Cost", task: "final cost", query: "JWST total lifecycle cost GAO" },
      { name: "dup", task: "x", query: "jwst total lifecycle cost gao" },
      { name: "empty", task: "x", query: "" }
    ],
    newMethod: { name: "Orbit", task: "orbit", query: "JWST L2 halo orbit distance" }
  });
  assert.deepEqual(gaps.map((g) => g.query), ["JWST total lifecycle cost GAO", "JWST L2 halo orbit distance"]);
  assert.deepEqual(normalizeCritiqueGaps({ gaps: [] }), []);
  assert.deepEqual(normalizeCritiqueGaps(null), []);

  const { buildAnswerLayout } = await import("../services/answerLayout.ts");
  const fact = buildAnswerLayout({ questionType: "fact", subject: "JWST" });
  assert.ok(/Direct Answer/.test(fact) && !/Comparison Table/.test(fact), "fact questions get direct answers, not a comparison table");
  const local = buildAnswerLayout({ questionType: "local_business" });
  assert.ok(/Name \| Address \| Phone \| Hours/.test(local), "local business gets a business table");
  const cmp = buildAnswerLayout({ questionType: "comparison", alternatives: ["A", "B"] });
  assert.ok(/Comparison Table/.test(cmp) && /A, B/.test(cmp));
  const events = buildAnswerLayout({ questionType: "current_events", timeSensitive: true });
  assert.ok(/What Is Disputed/.test(events) && /TIME-SENSITIVE/.test(events));
  assert.ok(/QUESTION TYPE: topic_overview/.test(buildAnswerLayout({ questionType: "weird" })));
  assert.ok(/Disputed or Not Confirmed/.test(fact));

  const { buildDallasGeocoderUrl, splitUsAddress } = await import("../services/openDataGeocoding.ts");
  const url = new URL(buildDallasGeocoderUrl("1500 Marilla St, Dallas, TX 75201"));
  assert.equal(url.searchParams.get("Street"), "1500 MARILLA ST");
  assert.equal(url.searchParams.get("City"), "Dallas");
  assert.equal(url.searchParams.get("ZIP"), "75201");
  assert.equal(url.searchParams.get("SingleLine"), null, "SingleLine is not the locator's field name");
  assert.deepEqual(splitUsAddress("1500 Marilla St Dallas TX 75201"), { street: "1500 Marilla St", city: "Dallas", zip: "75201" });
  console.log("batch 2026-12-10 tests passed");
}
