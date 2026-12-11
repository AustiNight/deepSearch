// PHASE 4 synthesis when the evidence is longer than the model's input limit: it is condensed in
// parts and the report is written from all of them. Nothing is truncated. Mocked proxy, no network.
import assert from "node:assert/strict";

process.env.PROXY_BASE_URL = "https://app.local";

const { splitText, packBlocks, plannedInputChars, maxInputTokensFor, isContextLengthError, writeFromAllEvidence, synthesisReportSection, CHARS_PER_TOKEN_ESTIMATE } = await import("../services/synthesisChunks.ts");
const { synthesizeGrandReport } = await import("../services/openaiService.ts");
const { resetUsageLedger } = await import("../services/usageLedger.ts");

// --- limits ---
assert.equal(maxInputTokensFor("gpt-6.2-sol"), 922_000);
assert.equal(maxInputTokensFor("gpt-6.2-sol-2026-11-01"), 922_000);
assert.equal(maxInputTokensFor("some-new-model"), null, "an unlisted model has no assumed limit");
assert.equal(plannedInputChars("some-new-model"), null);
assert.equal(plannedInputChars("gpt-6.2-sol"), Math.floor(922_000 * 0.9 * CHARS_PER_TOKEN_ESTIMATE));
assert.ok(isContextLengthError(new Error('OpenAI proxy error 400: { "error": { "message": "Your input exceeds the context window of this model.", "code": "context_length_exceeded" } }')));
assert.ok(!isContextLengthError(new Error("OpenAI proxy error 500: upstream")));

// --- splitting keeps every character ---
{
  const text = Array.from({ length: 200 }, (_, i) => `line ${i} ${"x".repeat(i % 37)}`).join("\n");
  const pieces = splitText(text, 500);
  assert.ok(pieces.length > 1 && pieces.every((p) => p.length <= 500));
  assert.equal(pieces.join(""), text);
  const oneLine = "word ".repeat(1000);
  const cut = splitText(oneLine, 300);
  assert.ok(cut.every((p) => p.length <= 300));
  assert.equal(cut.join(""), oneLine);
  const noSpaces = "z".repeat(1000);
  assert.equal(splitText(noSpaces, 300).join(""), noSpaces);
}
{
  const blocks = [{ label: "a", text: "A".repeat(400) }, { label: "b", text: "B".repeat(400) }, { label: "c", text: Array.from({ length: 60 }, (_, i) => `c${i} ${"C".repeat(40)}`).join("\n") }];
  const parts = packBlocks(blocks, 1000);
  assert.ok(parts.every((p) => p.text.length <= 1000));
  const joined = parts.map((p) => p.text).join("");
  assert.equal((joined.match(/A/g) || []).length, 400);
  assert.equal((joined.match(/B/g) || []).length, 400);
  for (let i = 0; i < 60; i += 1) assert.ok(joined.includes(`c${i} `), "every line of a block longer than a part is kept");
  assert.deepEqual(parts[0].labels, ["a", "b"]);
}

// --- the mocked provider: refuses any input over its limit exactly as OpenAI did for the owner ---
const makeProvider = (limitChars) => {
  const state = { calls: [], refused: 0 };
  globalThis.fetch = async (input, init) => {
    const body = JSON.parse(init.body);
    const text = body.input;
    state.calls.push({ text, json: Boolean(body.text?.format) });
    if (text.length > limitChars) {
      state.refused += 1;
      return new Response(JSON.stringify({ error: { message: "Your input exceeds the context window of this model. Please adjust your input and try again.", type: "invalid_request_error", code: "context_length_exceeded" } }), { status: 400 });
    }
    const ok = (out) => new Response(JSON.stringify({ model: body.model, output_text: out, usage: { input_tokens: Math.ceil(text.length / 4), output_tokens: 50 } }), { status: 200, headers: { "Content-Type": "application/json" } });
    if (body.text?.format) {
      // the writer: its report lists every evidence marker it was given
      const markers = Array.from(new Set(text.match(/FACT-\d+/g) || []));
      return ok(JSON.stringify({ schemaVersion: 1, title: "Report", summary: `markers ${markers.length}`, sections: [{ title: "Findings", content: markers.join(" "), sources: [] }], visualizations: [], provenance: { totalSources: 0, methodAudit: "" } }));
    }
    // the note-taker: keeps every marker of its part, drops the filler
    const part = text.slice(text.indexOf("PART "));
    return ok(`notes: ${(part.match(/FACT-\d+/g) || []).join(" ")}`);
  };
  return state;
};

const findings = (count, fillerChars) => Array.from({ length: count }, (_, i) => ({
  source: `Agent ${i + 1}`,
  focus: "focus",
  query: `query ${i + 1}`,
  content: `FACT-${i + 1} https://src.example/${i + 1}\n${`filler sentence number ${i + 1}. `.repeat(Math.ceil(fillerChars / 28))}`
}));
const markersOf = (report) => new Set(report.sections[0].content.split(" ").filter(Boolean));
const quiet = async (fn) => { const w = console.warn, e = console.error; console.warn = () => {}; console.error = () => {}; try { return await fn(); } finally { console.warn = w; console.error = e; } };

// 1. fits: one request, as before (no part, no note in the report)
{
  resetUsageLedger("s1");
  const provider = makeProvider(1_000_000);
  const log = [];
  let info = null;
  const report = await synthesizeGrandReport("topic", findings(5, 2000), [], 70, undefined, undefined, undefined, { log: (m) => log.push(m), onInfo: (i) => { info = i; } });
  assert.equal(provider.calls.length, 1);
  assert.equal(markersOf(report).size, 5);
  assert.equal(info.chunked, false);
  assert.equal(info.maxInputTokens, 922_000);
  assert.equal(log.length, 1);
  assert.match(log[0], /^SYNTHESIS: writer input is [\d,]+ characters of evidence \(about [\d,]+ tokens by estimate\), sent to gpt-6\.2-sol in one request\.$/);
}

// 2. planned: the evidence is over the model's known input limit -> split BEFORE any request is refused
{
  resetUsageLedger("s2");
  const maxInputTokens = 20_000; // test-sized limit: 63,000 planned characters per request
  const provider = makeProvider(20_000 * 4);
  const all = findings(40, 6000); // about 240,000 characters
  const log = [];
  let info = null;
  const report = await synthesizeGrandReport("topic", all, [], 70, undefined, undefined, undefined, { log: (m, level) => log.push(`${level}: ${m}`), onInfo: (i) => { info = i; }, maxInputTokens });
  assert.equal(provider.refused, 0, "no request was sent over the limit");
  assert.equal(markersOf(report).size, 40, "every finding's evidence reached the report");
  assert.equal(info.chunked, true);
  assert.equal(info.lostParts.length, 0);
  assert.ok(info.parts >= 4);
  const digests = provider.calls.filter((c) => !c.json);
  assert.equal(digests.length, info.parts);
  // every character of every finding went to the model in some part
  const sent = digests.map((c) => c.text).join("\n");
  for (const f of all) assert.ok(sent.includes(f.content.trim()), `${f.source} was sent in full`);
  assert.match(log[0], /^warning: SYNTHESIS IN PARTS \(pass 1\): [\d,]+ characters of evidence \(about [\d,]+ tokens\) is more than one request to gpt-6\.2-sol can carry \(maximum input 20,000 tokens\)\. Split into \d+ parts; every part is read in full and condensed into evidence notes, then the report is written from all the notes\. Nothing is truncated\.$/);
  const final = provider.calls[provider.calls.length - 1];
  assert.ok(final.json);
  assert.match(final.text, /NOTE: the evidence gathered was too long for one request, so the INPUT DATA below is evidence notes condensed from ALL of it/);
  const section = synthesisReportSection(info);
  assert.equal(section.title, "How This Report Was Written");
  assert.match(section.content, /Nothing was truncated: the evidence was split into \d+ parts over 1 pass, each part was read in full/);
}

// 3. reactive: the model's limit is unknown or smaller than planned, and the provider answers
//    exactly as it did for the owner (400 context_length_exceeded). The run does not stop: the
//    input is split and sent again until it fits.
{
  resetUsageLedger("s3");
  const provider = makeProvider(30_000);
  const all = findings(30, 5000); // about 150,000 characters; planned limit says it fits
  const log = [];
  let info = null;
  const report = await quiet(() => synthesizeGrandReport("topic", all, [], 70, undefined, undefined, undefined, { log: (m, level) => log.push(`${level}: ${m}`), onInfo: (i) => { info = i; } }));
  assert.ok(provider.refused >= 1, "the first request was refused as too long");
  assert.equal(markersOf(report).size, 30, "all evidence still reached the report");
  assert.equal(info.chunked, true);
  assert.ok(info.contextRefusals >= 1);
  assert.equal(info.lostParts.length, 0);
  assert.match(log[0], /^info: SYNTHESIS: writer input is /);
  assert.match(log[1], /^warning: SYNTHESIS: the provider refused the writer's input \([\d,]+ characters, about [\d,]+ tokens by estimate\) as too long for gpt-6\.2-sol\. Nothing is cut:/);
  assert.ok(log.some((m) => /the provider refused part \d+ of \d+ .* splitting it into 2 and sending each again\. No evidence is dropped\./.test(m)), "a refused part is split, not dropped");
  const sent = provider.calls.filter((c) => !c.json && c.text.length <= 30_000).map((c) => c.text).join("\n");
  for (const f of all) assert.ok(sent.includes(`FACT-${all.indexOf(f) + 1} `), `${f.source} was read`);
  assert.match(synthesisReportSection(info).content, /The provider refused \d+ requests? as too long; each was split and sent again\./);
  const { getUsageSnapshot } = await import("../services/usageLedger.ts");
  assert.equal(getUsageSnapshot().failedCalls, 0, "a refusal that was split and sent again is not a failed call");
}

// 4. one finding alone is longer than a whole request (a huge record set): it is split, all of it is read
{
  resetUsageLedger("s4");
  const provider = makeProvider(12_000 * 4);
  const rows = Array.from({ length: 3000 }, (_, i) => `FACT-${i + 1} row ${i + 1} | value ${i * 7} | https://data.example/r/${i + 1}`).join("\n"); // ~150,000 chars
  let info = null;
  const report = await synthesizeGrandReport("topic", [{ source: "Open data: big set", content: rows }], [], 70, undefined, undefined, undefined, { onInfo: (i) => { info = i; }, maxInputTokens: 12_000 });
  assert.equal(markersOf(report).size, 3000, "every row of the over-long finding reached the report");
  assert.equal(provider.refused, 0);
  assert.ok(info.parts >= 4);
}

// 5. a part that cannot be read (server error) is LOUD: logged as an error, named to the writer and in the report
{
  resetUsageLedger("s5");
  const all = findings(12, 6000);
  let n = 0;
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.input);
    const ok = (out) => new Response(JSON.stringify({ model: body.model, output_text: out, usage: { input_tokens: 10, output_tokens: 5 } }), { status: 200, headers: { "Content-Type": "application/json" } });
    if (body.text?.format) return ok(JSON.stringify({ schemaVersion: 1, title: "Report", summary: "s", sections: [{ title: "Findings", content: "text", sources: [] }], visualizations: [], provenance: { totalSources: 0, methodAudit: "" } }));
    n += 1;
    if (n === 2) return new Response(JSON.stringify({ error: { message: "upstream exploded" } }), { status: 500 });
    return ok("notes");
  };
  const log = [];
  let info = null;
  await quiet(() => synthesizeGrandReport("topic", all, [], 70, undefined, undefined, undefined, { log: (m, level) => log.push(`${level}: ${m}`), onInfo: (i) => { info = i; }, maxInputTokens: 8_000 }));
  assert.equal(info.lostParts.length, 1);
  assert.ok(log.some((m) => /^error: SYNTHESIS EVIDENCE NOT READ: part \d+ of \d+ .*could not be condensed: .*500.*Its evidence is NOT in the report; the report says so\./.test(m)));
  assert.match(calls[calls.length - 1], /\[EVIDENCE NOT READ: [\d,]+ characters from Agent .* could not be processed/);
  const section = synthesisReportSection(info);
  assert.equal(section.title, "How This Report Was Written (evidence missing)");
  assert.match(section.content, /EVIDENCE MISSING FROM THIS REPORT: 1 part could not be read/);
}

// 6. other errors are not swallowed, and a cancelled run stays cancelled
{
  await assert.rejects(writeFromAllEvidence({ model: "m", blocks: [{ label: "a", text: "x".repeat(100) }], budgetChars: null, finalOverheadChars: 0, maxInputTokens: null, writeFinal: async () => { throw new Error("OpenAI proxy error 401: bad key"); }, digest: async () => "n" }), /401/);
  const abort = Object.assign(new Error("Run aborted"), { name: "AbortError" });
  await assert.rejects(writeFromAllEvidence({ model: "m", blocks: [{ label: "a", text: "x".repeat(9000) }, { label: "b", text: "y".repeat(9000) }], budgetChars: 10_000, finalOverheadChars: 0, maxInputTokens: null, writeFinal: async () => "r", digest: async () => { throw abort; } }), (e) => e.name === "AbortError");
  // notes that are not shorter than the evidence: fail loudly instead of looping or cutting
  await assert.rejects(writeFromAllEvidence({ model: "m", blocks: [{ label: "a", text: "x".repeat(9000) }, { label: "b", text: "y".repeat(9000) }], budgetChars: 10_000, finalOverheadChars: 0, maxInputTokens: null, writeFinal: async () => "r", digest: async (part) => part.text + part.text }), /condensing the evidence did not make it shorter[\s\S]*Nothing was truncated/);
}

console.log("synthesis-chunks tests passed");
