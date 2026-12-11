// BLS (US Bureau of Labor Statistics) with and without the Worker secret BLS_API_KEY.
// Without a key: the request is what it always was (keyless GET), and the progress log says BLS
// may refuse it. With a key: the Worker sends the documented v2 request (POST, JSON body with
// "registrationkey") and the series is fetched in full, 20 years per request.
// Request shape: https://www.bls.gov/developers/api_signature_v2.htm (checked 2026-12-11).
// Mocked network only: no request reaches BLS and no key exists.
import assert from "node:assert/strict";

process.env.PROXY_BASE_URL = "https://app.local";

const { buildBlsUpstream, BLS_KEY_HEADER, BLS_YEARS_PER_REQUEST } = await import("../services/blsRequest.ts");
const { OPEN_DATA_SOURCES, blsKeyedRetry } = await import("../services/openDataSources.ts");
assert.deepEqual(blsKeyedRetry, { retries: 6, minDelayMs: 1000 }, "keyed requests are retried for about a minute (1+2+4+8+16+32 s)");
blsKeyedRetry.minDelayMs = 1; // tests do not wait
const worker = (await import("../workers/worker.ts")).default;

const FAKE_KEY = "0123456789abcdef0123456789abcdef"; // not a real key
const SERIES = "CUUR0000SA0";
const blsUrl = (query = "") => `https://api.bls.gov/publicAPI/v2/timeseries/data/${SERIES}${query}`;
const quiet = async (fn) => { const w = console.warn, e = console.error; console.warn = () => {}; console.error = () => {}; try { return await fn(); } finally { console.warn = w; console.error = e; } };

// ---------- 1. the upstream request the Worker builds ----------
{
  assert.equal(BLS_YEARS_PER_REQUEST, 20);
  assert.equal(buildBlsUpstream(new URL("https://api.census.gov/data/2023/acs/acs5?get=NAME"), FAKE_KEY), null, "other hosts are untouched");
  assert.equal(buildBlsUpstream(new URL("https://api.bls.gov/publicAPI/v2/surveys"), FAKE_KEY), null, "only time-series data requests are rewritten");

  // no key: exactly today's request (keyless GET of the series URL, no parameters)
  for (const key of [undefined, "", "   "]) {
    const plain = buildBlsUpstream(new URL(blsUrl("?startyear=2007&endyear=2026")), key);
    assert.equal(plain.keyUsed, false);
    assert.equal(plain.url, blsUrl());
    assert.equal(plain.method, "GET");
    assert.equal(plain.body, undefined);
  }

  // key: v2 POST with the documented JSON payload
  const keyed = buildBlsUpstream(new URL(blsUrl("?startyear=2007&endyear=2026")), ` ${FAKE_KEY} `);
  assert.equal(keyed.keyUsed, true);
  assert.equal(keyed.method, "POST");
  assert.equal(keyed.url, "https://api.bls.gov/publicAPI/v2/timeseries/data/");
  assert.equal(keyed.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(keyed.body), { seriesid: [SERIES], startyear: "2007", endyear: "2026", registrationkey: FAKE_KEY });
  assert.ok(!keyed.url.includes(FAKE_KEY), "the key is never put in a URL");
  // without years the payload has none (BLS then returns its default three years)
  assert.deepEqual(JSON.parse(buildBlsUpstream(new URL(blsUrl()), FAKE_KEY).body), { seriesid: [SERIES], registrationkey: FAKE_KEY });
  // a v1 URL is sent to v2 when there is a key
  assert.equal(buildBlsUpstream(new URL(`https://api.bls.gov/publicAPI/v1/timeseries/data/${SERIES}`), FAKE_KEY).url, "https://api.bls.gov/publicAPI/v2/timeseries/data/");
  // a key a browser tried to pass is never forwarded
  assert.ok(!buildBlsUpstream(new URL(blsUrl("?registrationkey=fromBrowser")), undefined).url.includes("fromBrowser"));
  assert.ok(!buildBlsUpstream(new URL(blsUrl("?registrationkey=fromBrowser")), FAKE_KEY).body.includes("fromBrowser"));
}

// ---------- 2. the Worker's open-data proxy, both paths ----------
const callWorker = async (env, target) => {
  const upstreamCalls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    upstreamCalls.push({ url: String(url), method: init.method || "GET", headers: init.headers || {}, body: init.body });
    return new Response(JSON.stringify({ status: "REQUEST_SUCCEEDED", message: [], Results: { series: [{ seriesID: SERIES, data: [] }] } }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const response = await worker.fetch(new Request("https://app.local/api/open-data/fetch", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://app.local" },
      body: JSON.stringify({ url: target })
    }), { ALLOWED_ORIGINS: "https://app.local", ...env });
    return { response, upstreamCalls };
  } finally {
    globalThis.fetch = realFetch;
  }
};
{
  const { response, upstreamCalls } = await callWorker({}, blsUrl("?startyear=2007&endyear=2026"));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get(BLS_KEY_HEADER), "not-set");
  assert.equal(upstreamCalls.length, 1);
  assert.equal(upstreamCalls[0].method, "GET");
  assert.equal(upstreamCalls[0].url, blsUrl(), "without a key the upstream request is the keyless GET it always was");
  assert.equal(upstreamCalls[0].body, undefined);
}
{
  const { response, upstreamCalls } = await callWorker({ BLS_API_KEY: FAKE_KEY }, blsUrl("?startyear=2007&endyear=2026"));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get(BLS_KEY_HEADER), "used");
  assert.equal(upstreamCalls.length, 1);
  assert.equal(upstreamCalls[0].method, "POST");
  assert.equal(upstreamCalls[0].url, "https://api.bls.gov/publicAPI/v2/timeseries/data/");
  assert.deepEqual(JSON.parse(upstreamCalls[0].body), { seriesid: [SERIES], startyear: "2007", endyear: "2026", registrationkey: FAKE_KEY });
  assert.equal(upstreamCalls[0].headers["Content-Type"], "application/json");
  assert.ok(upstreamCalls[0].headers["User-Agent"], "the identifying User-Agent is still sent");
  const text = await response.text();
  assert.ok(!text.includes(FAKE_KEY) && !JSON.stringify([...response.headers]).includes(FAKE_KEY), "the key never reaches the browser");
}
{
  // the status endpoint tells the settings panel whether the key is set (never the key itself)
  const off = await (await worker.fetch(new Request("https://app.local/api/places/status", { headers: { Origin: "https://app.local" } }), { ALLOWED_ORIGINS: "https://app.local" })).json();
  const on = await worker.fetch(new Request("https://app.local/api/places/status", { headers: { Origin: "https://app.local" } }), { ALLOWED_ORIGINS: "https://app.local", BLS_API_KEY: FAKE_KEY });
  assert.equal(off.bls, false);
  const onText = await on.text();
  assert.equal(JSON.parse(onText).bls, true);
  assert.ok(!onText.includes(FAKE_KEY));
}

// ---------- 3. the BLS source in a run, both paths (the mock plays the Worker) ----------
const bls = OPEN_DATA_SOURCES.find((s) => s.id === "bls");
const YEAR = new Date().getUTCFullYear();
const observations = (from, to) => {
  const rows = [];
  for (let y = to; y >= from; y -= 1) for (let m = 12; m >= 1; m -= 1) rows.push({ year: String(y), period: `M${String(m).padStart(2, "0")}`, periodName: `Month ${m}`, value: (100 + (y - 1990) + m / 100).toFixed(3), footnotes: [{}] });
  return rows;
};
const mockProxy = (handler) => {
  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    assert.ok(String(url).includes("/api/open-data/fetch"), `unexpected URL ${url}`);
    const target = new URL(JSON.parse(options.body).url);
    requests.push(target);
    return handler(target, requests.length);
  };
  return requests;
};
const blsResponse = (rows, { keyHeader, status = 200, message = [], blsStatus = "REQUEST_SUCCEEDED" } = {}) => new Response(
  JSON.stringify({ status: blsStatus, responseTime: 50, message, Results: { series: [{ seriesID: SERIES, data: rows }] } }),
  { status, headers: { "Content-Type": "application/json", ...(keyHeader ? { [BLS_KEY_HEADER]: keyHeader } : {}) } }
);
const runBls = async () => {
  const log = [];
  const result = await bls.run({ seriesId: SERIES }, { questionType: "fact", log: (message, level = "info") => log.push(`${level}: ${message}`) });
  return { result, log };
};
const NO_KEY_LINE = /^warning: BLS: no BLS_API_KEY is set on the Worker, so this request for CUUR0000SA0 went to BLS without a key\. BLS may refuse keyless requests from Cloudflare's shared addresses \(HTTP 429\), and without a key it returns only the latest 3 years\. To fix: register for a free key at https:\/\/data\.bls\.gov\/registrationEngine\/ and set it as the Worker secret BLS_API_KEY\.$/;

// 3a. no key, BLS answers: one request, as today, and a visible line in the progress log
{
  const requests = mockProxy(() => blsResponse(observations(YEAR - 2, YEAR), { keyHeader: "not-set" }));
  const { result, log } = await runBls();
  assert.equal(requests.length, 1, "without a key there is one request, as before");
  assert.equal(requests[0].origin + requests[0].pathname, blsUrl());
  assert.equal(result.attachments[0].rows.length, 36);
  assert.equal(log.filter((l) => NO_KEY_LINE.test(l)).length, 1, log.join("\n"));
  assert.match(result.findingsText, /^BLS series CUUR0000SA0 \(https:\/\/api\.bls\.gov\/publicAPI\/v2\/timeseries\/data\/CUUR0000SA0\): 36 observations \(fetched WITHOUT a key: BLS serves only the latest 3 years; set the Worker secret BLS_API_KEY for the full series\)\./);
  assert.ok(!result.error);
}

// 3b. no key, BLS refuses (429, as it does to Cloudflare's shared addresses): loud in the log and in the error
{
  mockProxy(() => new Response("Too Many Requests", { status: 429, headers: { [BLS_KEY_HEADER]: "not-set" } }));
  const log = [];
  await quiet(() => assert.rejects(
    bls.run({ seriesId: SERIES }, { questionType: "fact", log: (message, level = "info") => log.push(`${level}: ${message}`) }),
    /^Error: BLS: HTTP 429 \(BLS refused the request; no BLS_API_KEY is set on the Worker\)$/
  ));
  assert.equal(log.filter((l) => NO_KEY_LINE.test(l)).length, 1, "the no-key line is in the log even when BLS refuses");
}

// 3c. key set: the whole series, 20 years per request, until a window has no observations
{
  const firstYear = YEAR - 45; // the mocked series starts 45 years ago
  const requests = mockProxy((target) => {
    const start = Number(target.searchParams.get("startyear"));
    const end = Number(target.searchParams.get("endyear"));
    assert.ok(end - start === BLS_YEARS_PER_REQUEST - 1, "each request covers 20 years");
    const from = Math.max(start, firstYear);
    return blsResponse(from <= end ? observations(from, end) : [], { keyHeader: "used", message: from > start ? [`No Data Available for Series ${SERIES} Year: ${start}`] : [] });
  });
  const { result, log } = await runBls();
  assert.deepEqual(requests.map((r) => `${r.searchParams.get("startyear")}-${r.searchParams.get("endyear")}`), [`${YEAR - 19}-${YEAR}`, `${YEAR - 39}-${YEAR - 20}`, `${YEAR - 59}-${YEAR - 40}`, `${YEAR - 79}-${YEAR - 60}`]);
  const rows = result.attachments[0].rows;
  assert.equal(rows.length, 46 * 12, "every observation of the series, none cut");
  assert.equal(rows[0].year, String(YEAR));
  assert.equal(rows[rows.length - 1].year, String(firstYear));
  assert.equal(new Set(rows.map((r) => `${r.year}${r.period}`)).size, rows.length, "no observation twice");
  assert.equal(log.filter((l) => /BLS_API_KEY is set|no BLS_API_KEY/.test(l) && l.startsWith("warning")).length, 0, "no no-key warning when the key is used");
  assert.ok(log.some((l) => new RegExp(`^info: BLS: CUUR0000SA0 fetched with the Worker's BLS_API_KEY \\(v2 API\\): 552 observations, ${firstYear}-${YEAR}, in 4 requests of 20 years each; stopped at ${YEAR - 79}-${YEAR - 60}, the first 20 years with no observations\\.$`).test(l)), log.join("\n"));
  assert.match(result.findingsText, new RegExp(`^BLS series CUUR0000SA0 \\(https://api\\.bls\\.gov/publicAPI/v2/timeseries/data/CUUR0000SA0\\): 552 observations, ${firstYear}-${YEAR} \\(fetched with a BLS key, 20 years per request, back to the first 20 years with no observations\\)\\.`));
  assert.equal(result.attachments[0].fetched, 552);
  assert.ok(!JSON.stringify(result).includes("registrationkey"));
}

// 3d. key set, an older window fails: what was fetched is kept and the gap is stated loudly
{
  mockProxy((target) => (Number(target.searchParams.get("startyear")) === YEAR - 39
    ? new Response("upstream error", { status: 500, headers: { [BLS_KEY_HEADER]: "used" } })
    : blsResponse(observations(Number(target.searchParams.get("startyear")), Number(target.searchParams.get("endyear"))), { keyHeader: "used" })));
  const { result, log } = await quiet(runBls);
  assert.equal(result.attachments[0].rows.length, 240);
  assert.ok(log.some((l) => new RegExp(`^error: BLS: INCOMPLETE SERIES CUUR0000SA0: the request for ${YEAR - 39}-${YEAR - 20} failed \\(HTTP 500\\)\\. Observations before ${YEAR - 19} are missing from this run\\.$`).test(l)), log.join("\n"));
  assert.match(result.findingsText, new RegExp(`INCOMPLETE: the request for ${YEAR - 39}-${YEAR - 20} failed \\(HTTP 500\\); observations before ${YEAR - 19} are missing`));
}

// 3f. key set, BLS answers 429 "Requests Per Second Limit Exceeded" now and then (seen live on 2026-12-11 from
//     Cloudflare's shared addresses even with the key): the request is sent again until it is answered
{
  const refusals = new Map();
  const requests = mockProxy((target) => {
    const start = Number(target.searchParams.get("startyear"));
    const end = Number(target.searchParams.get("endyear"));
    const seen = refusals.get(start) || 0;
    refusals.set(start, seen + 1);
    if (seen < 4) return new Response("BLS API Requests Per Second Limit Exceeded", { status: 429, headers: { [BLS_KEY_HEADER]: "used" } });
    return blsResponse(start >= YEAR - 39 ? observations(start, end) : [], { keyHeader: "used" });
  });
  const { result, log } = await quiet(runBls);
  assert.equal(result.attachments[0].rows.length, 480, "both windows with data arrived in full despite the refusals");
  assert.ok(!/INCOMPLETE/.test(result.findingsText));
  assert.equal(requests.length, 3 * 5, "each of the 3 windows: 4 refusals, then the answer");
  assert.equal(log.filter((l) => /^warning: BLS: BLS refused the first request for CUUR0000SA0 with HTTP 429 even though the Worker sent its BLS_API_KEY \(BLS limits requests per second, and Cloudflare's addresses are shared\)\. Sending it again for up to about a minute\.$/.test(l)).length, 1, log.join("\n"));
}

// 3g. key set and BLS keeps refusing: the error says so plainly
{
  mockProxy(() => new Response("BLS API Requests Per Second Limit Exceeded", { status: 429, headers: { [BLS_KEY_HEADER]: "used" } }));
  await quiet(() => assert.rejects(runBls(), /^Error: BLS: HTTP 429 \(BLS refused every attempt even with the Worker's BLS_API_KEY: its requests-per-second limit, hit from Cloudflare's shared addresses\)$/));
}

// 3e. key set but BLS does not process the request (bad key, daily limit): the reason BLS gave is the error
{
  mockProxy(() => blsResponse([], { keyHeader: "used", blsStatus: "REQUEST_NOT_PROCESSED", message: ["The key provided by the User is invalid."] }));
  await quiet(() => assert.rejects(runBls(), /^Error: BLS: The key provided by the User is invalid\.$/));
}

console.log("bls-key tests passed");
