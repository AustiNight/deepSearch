// D: calls OpenAI refuses for a per-minute rate limit (429) are waited out and sent again, honouring
// retry-after; each retry is logged and counted. Quota / per-day 429s are not retried.
import assert from "node:assert/strict";

import { decideRateLimit, parseDurationMs, sendWithRateLimitRetry, withJitter } from "../services/rateLimitRetry.ts";

const tpmBody = JSON.stringify({ error: { message: "Rate limit reached for gpt-6-luna in organization org-x on tokens per min (TPM): Limit 10000000, Used 9990000, Requested 25000. Please try again in 1.364s. Visit https://platform.openai.com/account/rate-limits to learn more.", type: "tokens", code: "rate_limit_exceeded" } });
const rpmBody = JSON.stringify({ error: { message: "Rate limit reached for gpt-6-luna on requests per min (RPM): Limit 10000.", code: "rate_limit_exceeded" } });
const quotaBody = JSON.stringify({ error: { message: "You exceeded your current quota, please check your plan and billing details.", type: "insufficient_quota", code: "insufficient_quota" } });
const dayBody = JSON.stringify({ error: { message: "Rate limit reached for gpt-6-luna on requests per day (RPD): Limit 100000.", code: "rate_limit_exceeded" } });
const headers = (h) => new Headers(h);

// --- durations ---
assert.equal(parseDurationMs("1.2s"), 1200);
assert.equal(parseDurationMs("6m0s"), 360000);
assert.equal(parseDurationMs("500ms"), 500);
assert.equal(parseDurationMs("1h2m3.5s"), 3723500);
assert.equal(parseDurationMs("7"), 7000);
assert.equal(parseDurationMs(""), null);

// --- decisions ---
assert.equal(decideRateLimit(500, headers({}), tpmBody), null, "only 429 is a rate limit");
{
  const d = decideRateLimit(429, headers({ "retry-after": "3" }), tpmBody);
  assert.deepEqual([d.retryable, d.waitMs, d.waitSource, d.reason], [true, 3000, "retry-after", "tokens per minute"], "retry-after header wins over the message");
}
{
  const d = decideRateLimit(429, headers({ "retry-after-ms": "750", "retry-after": "3" }), tpmBody);
  assert.deepEqual([d.waitMs, d.waitSource], [750, "retry-after-ms"]);
}
{
  const now = Date.parse("2026-12-11T10:00:00Z");
  const d = decideRateLimit(429, headers({ "retry-after": "Fri, 11 Dec 2026 10:00:05 GMT" }), tpmBody, 0, now);
  assert.deepEqual([d.waitMs, d.waitSource], [5000, "retry-after"], "HTTP-date retry-after");
}
{
  const d = decideRateLimit(429, headers({}), tpmBody);
  assert.deepEqual([d.retryable, d.waitMs, d.waitSource], [true, 1364, "message"], "'try again in 1.364s' from the message");
}
{
  const d = decideRateLimit(429, headers({ "x-ratelimit-reset-requests": "2s", "x-ratelimit-reset-tokens": "9s" }), rpmBody);
  assert.deepEqual([d.reason, d.waitMs, d.waitSource], ["requests per minute", 2000, "reset-header"], "RPM uses the requests reset header");
}
{
  const d0 = decideRateLimit(429, headers({}), "rate limited", 0);
  const d3 = decideRateLimit(429, headers({}), "rate limited", 3);
  const d9 = decideRateLimit(429, headers({}), "rate limited", 9);
  assert.deepEqual([d0.waitMs, d3.waitMs, d9.waitMs, d0.waitSource], [1000, 8000, 60000, "backoff"], "no hint: exponential backoff, at most 60 s between tries");
}
{
  const q = decideRateLimit(429, headers({ "retry-after": "1" }), quotaBody);
  assert.equal(q.retryable, false, "quota exhausted is not retried");
  assert.match(q.reason, /insufficient_quota/);
  const day = decideRateLimit(429, headers({}), dayBody);
  assert.equal(day.retryable, false, "per-day limits are not retried");
}
assert.equal(withJitter(2000, () => 0), 2000);
assert.equal(withJitter(2000, () => 1), 3000, "small waits get up to 1 s of spread");
assert.equal(withJitter(20000, () => 1), 25000, "longer waits get up to 25% spread");

// --- the loop: 429, 429, then 200 ---
{
  const responses = [
    new Response(tpmBody, { status: 429, headers: { "retry-after": "2" } }),
    new Response(tpmBody, { status: 429 }),
    new Response(JSON.stringify({ ok: true }), { status: 200 })
  ];
  const slept = [];
  const events = [];
  let sends = 0;
  const { res } = await sendWithRateLimitRetry(async () => { sends += 1; return responses.shift(); }, {
    sleep: async (ms) => { slept.push(ms); },
    onRetry: (e) => events.push(e),
    random: () => 0
  });
  assert.equal(res.status, 200);
  assert.equal(sends, 3, "the refused call is sent again until it goes through");
  assert.deepEqual(slept, [2000, 1364], "retry-after honoured, then the message's wait");
  assert.deepEqual(events.map((e) => [e.attempt, e.decision.reason]), [[1, "tokens per minute"], [2, "tokens per minute"]]);
}
{
  // not retryable: returned at once with the body and the reason
  let sends = 0;
  const out = await sendWithRateLimitRetry(async () => { sends += 1; return new Response(quotaBody, { status: 429 }); }, { sleep: async () => { throw new Error("must not wait"); } });
  assert.equal(sends, 1);
  assert.equal(out.res.status, 429);
  assert.equal(out.decision.retryable, false);
  assert.match(out.bodyText, /insufficient_quota/);
}
{
  // New Search aborts the wait
  const controller = new AbortController();
  const pending = sendWithRateLimitRetry(async () => new Response(tpmBody, { status: 429, headers: { "retry-after": "30" } }), { signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, (e) => e.name === "AbortError");
}

// --- end to end through the OpenAI request path: the call is retried, logged and counted ---
{
  process.env.PROXY_BASE_URL = "https://app.local";
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    calls.push(url);
    if (calls.length === 1) return new Response(JSON.stringify({ error: { message: "Rate limit reached for gpt-6-luna on tokens per min (TPM). Please try again in 10ms." } }), { status: 429, headers: { "retry-after-ms": "10" } });
    return new Response(JSON.stringify({ model: "gpt-6-luna", output_text: JSON.stringify({ gaps: [], conflicts: [] }), usage: { input_tokens: 10, output_tokens: 5 } }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const { critiqueAndFindGaps, setRateLimitLogger } = await import("../services/openaiService.ts");
  const { getUsageSnapshot, resetUsageLedger } = await import("../services/usageLedger.ts");
  resetUsageLedger("t");
  const logged = [];
  setRateLimitLogger((line) => logged.push(line));
  const realWarn = console.warn;
  console.warn = () => {};
  await critiqueAndFindGaps("topic", "findings");
  console.warn = realWarn;
  assert.equal(calls.length, 2, "refused call sent again");
  assert.ok(calls.every((u) => u === "https://app.local/api/openai/responses"));
  assert.equal(logged.length, 1);
  assert.match(logged[0], /^RATE LIMIT: OpenAI refused a .+ call \(429, tokens per minute\)\. Waiting \d+\.\ds \(retry-after-ms\), then retry 1\.$/);
  const usage = getUsageSnapshot();
  assert.equal(usage.rateLimitRetries, 1, "retries are counted in the run cost panel");
  assert.equal(usage.failedCalls, 0, "a retried call that went through is not a failure");
  assert.equal(usage.calls, 1);

  // quota 429: not retried, fails with the reason, counted as a failure
  calls.length = 0;
  globalThis.fetch = async (input) => { calls.push(String(input)); return new Response(quotaBody, { status: 429 }); };
  await critiqueAndFindGaps("topic", "findings").catch(() => {});
  assert.equal(calls.length, 1, "quota 429 is sent once");
  const after = getUsageSnapshot();
  assert.equal(after.failedCalls, 1);
  assert.match(after.failures.map((f) => f.message).join(" "), /429[\s\S]*not retried: OpenAI quota or billing limit/);
  assert.equal(after.rateLimitRetries, 1, "no retry added for the quota refusal");
}

console.log("rate-limit-retry tests passed");
