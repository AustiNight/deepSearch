// PHASE 3 red-team critique when the findings are longer than the model's input limit: they are
// read in parts, every part is critiqued, and the part critiques are combined. Nothing is
// truncated. Mocked proxy, no network.
import assert from "node:assert/strict";

process.env.PROXY_BASE_URL = "https://app.local";

const { readAllEvidenceInParts, partsReadReportSection } = await import("../services/synthesisChunks.ts");
const { critiqueAndFindGaps } = await import("../services/openaiService.ts");
const { resetUsageLedger, getUsageSnapshot } = await import("../services/usageLedger.ts");
const { normalizeCritiqueGaps } = await import("../services/critiqueGaps.ts");

const jsonResponse = (body, out) => new Response(JSON.stringify({ model: body.model, output_text: JSON.stringify(out), usage: { input_tokens: Math.ceil(body.input.length / 4), output_tokens: 50 } }), { status: 200, headers: { "Content-Type": "application/json" } });
const refusal = () => new Response(JSON.stringify({ error: { message: "Your input exceeds the context window of this model. Please adjust your input and try again.", type: "invalid_request_error", code: "context_length_exceeded" } }), { status: 400 });
const isCombine = (text) => text.includes("CRITIQUES OF THE PARTS");
const isPart = (text) => /This is PART \d+ OF \d+/.test(text);
const markers = (text) => Array.from(new Set(text.match(/GAP-\d+/g) || []));
const gapFor = (m) => ({ name: m, task: `fill ${m}`, query: `query for ${m}` });

// The mocked provider: refuses any input over its limit exactly as OpenAI does. A critique lists
// one gap per GAP-n marker it was shown; the combine call keeps every gap it was given, except
// the ones in `filledElsewhere` (it reports those as removed).
const makeProvider = (limitChars, opts = {}) => {
  const state = { calls: [], refused: 0 };
  globalThis.fetch = async (input, init) => {
    const body = JSON.parse(init.body);
    const text = body.input;
    const kind = isCombine(text) ? "combine" : isPart(text) ? "part" : "whole";
    state.calls.push({ text, kind });
    if (text.length > limitChars) { state.refused += 1; return refusal(); }
    if (opts.fail?.(kind, state.calls.filter((c) => c.kind === kind).length)) return new Response(JSON.stringify({ error: { message: "upstream exploded" } }), { status: 500 });
    if (kind === "combine") {
      const all = markers(text.slice(text.indexOf("CRITIQUES OF THE PARTS")));
      const removed = all.filter((m) => (opts.filledElsewhere || []).includes(m));
      return jsonResponse(body, { isExhaustive: false, gapAnalysis: "combined analysis", gaps: all.filter((m) => !removed.includes(m)).map(gapFor), removed: removed.map((m) => ({ query: `query for ${m}`, reason: "part 1 established it" })) });
    }
    const found = markers(text.slice(text.indexOf("Current Findings")));
    return jsonResponse(body, { isExhaustive: found.length === 0, gapAnalysis: `analysis of ${found.length} markers`, established: "ESTABLISHED: event date 2026-11-09 https://src.example/1", gaps: found.map(gapFor) });
  };
  return state;
};

const findings = (count, fillerChars) => Array.from({ length: count }, (_, i) => ({
  label: `Agent ${i + 1}`,
  text: `AGENT: Agent ${i + 1}\nGAP-${i + 1} https://src.example/${i + 1}\n${`filler sentence number ${i + 1}. `.repeat(Math.ceil(fillerChars / 28))}`
}));
const queries = (critique) => new Set(normalizeCritiqueGaps(critique).map((g) => g.query));
const quiet = async (fn) => { const w = console.warn, e = console.error; console.warn = () => {}; console.error = () => {}; try { return await fn(); } finally { console.warn = w; console.error = e; } };

// 1. fits: one request, as before; the log states the input size; nothing for the report
{
  resetUsageLedger("c1");
  const provider = makeProvider(1_000_000);
  const log = [];
  const critique = await critiqueAndFindGaps("topic", findings(5, 2000), "context", undefined, undefined, { log: (m, level) => log.push(`${level}: ${m}`) });
  assert.equal(provider.calls.length, 1);
  assert.equal(provider.calls[0].kind, "whole");
  assert.equal(queries(critique).size, 5);
  assert.equal(critique.partsInfo.chunked, false);
  assert.equal(critique.partsInfo.lostParts.length, 0);
  assert.equal(log.length, 1);
  assert.match(log[0], /^info: RED TEAM: input is [\d,]+ characters of findings \(about [\d,]+ tokens by estimate\), sent to \S+ in one request\.$/);
}

// 1b. a plain string still works (the Gemini call shape), one request
{
  resetUsageLedger("c1b");
  const provider = makeProvider(1_000_000);
  const critique = await critiqueAndFindGaps("topic", "AGENT: A\nGAP-1 text\n\nAGENT: B\nGAP-2 text", "context");
  assert.equal(provider.calls.length, 1);
  assert.equal(queries(critique).size, 2);
}

// 2. planned: the findings are over the model's known input limit -> split BEFORE any request is refused
{
  resetUsageLedger("c2");
  const maxInputTokens = 20_000; // test-sized limit: 63,000 planned characters per request
  const provider = makeProvider(20_000 * 4);
  const all = findings(40, 6000); // about 240,000 characters
  const log = [];
  const critique = await critiqueAndFindGaps("topic", all, "context", undefined, undefined, { log: (m, level) => log.push(`${level}: ${m}`), maxInputTokens });
  assert.equal(provider.refused, 0, "no request was sent over the limit");
  const partCalls = provider.calls.filter((c) => c.kind === "part");
  assert.ok(partCalls.length >= 4);
  assert.equal(provider.calls.filter((c) => c.kind === "whole").length, 0);
  assert.equal(provider.calls.filter((c) => c.kind === "combine").length, 1);
  assert.equal(provider.calls[provider.calls.length - 1].kind, "combine", "the part critiques are combined last");
  // every character of every finding went to the model in some part
  const sent = partCalls.map((c) => c.text).join("\n");
  for (const f of all) assert.ok(sent.includes(f.text), `${f.label} was sent in full`);
  assert.equal(queries(critique).size, 40, "every part's gaps are in the combined critique");
  assert.equal(critique.gapAnalysis, "combined analysis");
  assert.equal(critique.partsInfo.chunked, true);
  assert.equal(critique.partsInfo.parts, partCalls.length);
  assert.equal(critique.partsInfo.lostParts.length, 0);
  assert.match(log[0], /^warning: RED TEAM IN PARTS: [\d,]+ characters of findings \(about [\d,]+ tokens\) is more than one request to \S+ can carry \(maximum input 20,000 tokens\)\. Split into \d+ parts at finding and paragraph boundaries; every part is read in full and the results are combined\. Nothing is truncated\.$/);
  assert.ok(log.some((m) => /^info: RED TEAM IN PARTS: \d+ part critiques listed 40 gaps in all; combined into 40\.$/.test(m)), log.join("\n"));
  // the combine request carries every part's established facts, analysis and gaps
  const combine = provider.calls[provider.calls.length - 1].text;
  assert.equal((combine.match(/ESTABLISHED: event date/g) || []).length, partCalls.length);
  for (let i = 1; i <= 40; i += 1) assert.ok(combine.includes(`query for GAP-${i}`));
  const section = partsReadReportSection([{ ...critique.partsInfo, what: "red-team critique after round 1" }]);
  assert.equal(section.title, "How The Red Team Read The Findings");
  assert.match(section.content, /^The red-team critique after round 1 had [\d,]+ characters of findings to read .*Nothing was truncated: the findings were read in \d+ parts, each in full, and the critiques of the parts were combined into one\.$/);
}

// 2b. a gap another part fills is removed by the combine step, and the log names it
{
  resetUsageLedger("c2b");
  makeProvider(20_000 * 4, { filledElsewhere: ["GAP-7"] });
  const log = [];
  const critique = await critiqueAndFindGaps("topic", findings(40, 6000), "context", undefined, undefined, { log: (m, level) => log.push(`${level}: ${m}`), maxInputTokens: 20_000 });
  assert.equal(queries(critique).size, 39);
  assert.ok(log.some((m) => /^info: RED TEAM IN PARTS: \d+ part critiques listed 40 gaps in all; combined into 39\. 1 gap removed because another part fills it: "query for GAP-7" \(part 1 established it\)\.$/.test(m)), log.join("\n"));
}

// 3. reactive: the limit is unknown or smaller than planned and the provider answers 400
//    context_length_exceeded. The round does not lose its critique: split, halve, send again.
{
  resetUsageLedger("c3");
  const provider = makeProvider(30_000);
  const all = findings(30, 5000); // about 150,000 characters; the planned limit says it fits
  const log = [];
  const critique = await quiet(() => critiqueAndFindGaps("topic", all, "context", undefined, undefined, { log: (m, level) => log.push(`${level}: ${m}`) }));
  assert.ok(provider.refused >= 2, "the whole input and at least one part were refused");
  assert.equal(queries(critique).size, 30, "every finding was still critiqued");
  assert.equal(critique.partsInfo.chunked, true);
  assert.ok(critique.partsInfo.contextRefusals >= 2);
  assert.equal(critique.partsInfo.lostParts.length, 0);
  assert.equal(critique.error, undefined);
  assert.match(log[0], /^info: RED TEAM: input is /);
  assert.match(log[1], /^warning: RED TEAM: the provider refused the input \([\d,]+ characters, about [\d,]+ tokens by estimate\) as too long for \S+\. Nothing is cut:/);
  assert.ok(log.some((m) => /RED TEAM: the provider refused part \d+ of \d+ .* splitting it into 2 and sending each again\. No evidence is dropped\./.test(m)), "a refused part is split, not dropped");
  const accepted = provider.calls.filter((c) => c.kind === "part" && c.text.length <= 30_000).map((c) => c.text).join("\n");
  all.forEach((f, i) => assert.ok(accepted.includes(`GAP-${i + 1} https://src.example/${i + 1}\n`), `${f.label} was read`));
  assert.equal(getUsageSnapshot().failedCalls, 0, "a refusal that was split and sent again is not a failed call");
  assert.match(partsReadReportSection([{ ...critique.partsInfo, what: "red-team critique after round 2" }]).content, /The provider refused \d+ requests as too long; each was split and sent again\./);
}

// 4. a part that cannot be read (server error) is LOUD; the other parts' gaps still count
{
  resetUsageLedger("c4");
  const provider = makeProvider(8_000 * 4, { fail: (kind, n) => kind === "part" && n === 2 });
  const log = [];
  const critique = await quiet(() => critiqueAndFindGaps("topic", findings(12, 6000), "context", undefined, undefined, { log: (m, level) => log.push(`${level}: ${m}`), maxInputTokens: 8_000 }));
  assert.equal(critique.partsInfo.lostParts.length, 1);
  assert.ok(queries(critique).size >= 8 && queries(critique).size < 12);
  assert.ok(log.some((m) => /^error: RED TEAM EVIDENCE NOT READ: part \d+ of \d+ \([\d,]+ characters; from Agent .*\) could not be read: .*500.*It is NOT covered by this step; the report says so\.$/.test(m)), log.join("\n"));
  assert.match(provider.calls[provider.calls.length - 1].text, /PART NOT READ: [\d,]+ characters from Agent /);
  const section = partsReadReportSection([{ ...critique.partsInfo, what: "red-team critique after round 1" }]);
  assert.equal(section.title, "How The Red Team Read The Findings (some not read)");
  assert.match(section.content, /FINDINGS THE RED TEAM DID NOT READ \(red-team critique after round 1\): 1 part could not be read/);
}

// 5. the combine call fails: every part's gaps are kept (more searches, never fewer), said loudly
{
  resetUsageLedger("c5");
  makeProvider(20_000 * 4, { fail: (kind) => kind === "combine" });
  const log = [];
  const critique = await quiet(() => critiqueAndFindGaps("topic", findings(40, 6000), "context", undefined, undefined, { log: (m, level) => log.push(`${level}: ${m}`), maxInputTokens: 20_000 }));
  assert.equal(queries(critique).size, 40);
  assert.equal(critique.isExhaustive, false);
  assert.match(critique.gapAnalysis, /analysis of \d+ markers/);
  assert.ok(log.some((m) => /^warning: RED TEAM IN PARTS: combining the \d+ part critiques failed \(.*500.*\)\. All 40 gaps the parts listed are kept as they are \(duplicates and gaps another part fills were not removed\)\.$/.test(m)), log.join("\n"));
}

// 6. every part fails: reported as a failed critique, as a failed single request always was
{
  resetUsageLedger("c6");
  makeProvider(20_000 * 4, { fail: (kind) => kind === "part" });
  const critique = await quiet(() => critiqueAndFindGaps("topic", findings(40, 6000), "context", undefined, undefined, { maxInputTokens: 20_000 }));
  assert.match(critique.error, /none of the \d+ parts of the findings could be read/);
  assert.deepEqual(critique.gaps, []);
}

// 7. other errors keep their old handling; a cancelled run stays cancelled
{
  resetUsageLedger("c7");
  makeProvider(1_000_000, { fail: (kind) => kind === "whole" });
  const critique = await quiet(() => critiqueAndFindGaps("topic", findings(3, 500), "context"));
  assert.match(critique.error, /500/);
  assert.equal(critique.gapAnalysis, "Critique failed (AI call error); gap fill not run.");
  const abort = Object.assign(new Error("Run aborted"), { name: "AbortError" });
  await assert.rejects(readAllEvidenceInParts({ tag: "T", what: "t", model: "m", blocks: [{ label: "a", text: "x".repeat(9000) }, { label: "b", text: "y".repeat(9000) }], budgetChars: 10_000, overheadChars: 0, maxInputTokens: null, whole: async () => "r", part: async () => { throw abort; } }), (e) => e.name === "AbortError");
  await assert.rejects(readAllEvidenceInParts({ tag: "T", what: "t", model: "m", blocks: [{ label: "a", text: "x".repeat(100) }], budgetChars: null, overheadChars: 0, maxInputTokens: null, whole: async () => { throw new Error("OpenAI proxy error 401: bad key"); }, part: async () => "n" }), /401/);
}

// 8. the splitter keeps every character and returns one result per part
{
  const blocks = Array.from({ length: 9 }, (_, i) => ({ label: `b${i}`, text: `${i}`.repeat(4000) }));
  const seen = [];
  const out = await readAllEvidenceInParts({ tag: "T", what: "t", model: "m", blocks, budgetChars: 10_000, overheadChars: 0, maxInputTokens: null, whole: async () => { throw new Error("must not be called"); }, part: async (part) => { seen.push(part.text); return part.text.length; } });
  assert.equal(out.whole, null);
  assert.equal(out.parts.length, seen.length);
  for (let i = 0; i < 9; i += 1) assert.equal((seen.join("").match(new RegExp(`${i}`, "g")) || []).length, 4000);
}

console.log("critique-chunks tests passed");
