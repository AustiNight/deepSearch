// OpenAI per-minute rate limits (HTTP 429 "Rate limit reached ... tokens per minute (TPM)" or
// "requests per minute (RPM)") clear within seconds, so a refused call is waited out and sent again
// instead of dropping the search. Every retry is reported (run log, usage ledger, console).
// A 429 that will not clear by waiting (quota or billing exhausted, a per-day limit) is not retried:
// it fails as before, with the reason.
//
// There is no retry count: a per-minute limit always clears. The run's own abort signal (New Search)
// ends the wait.

export type RateLimitDecision = {
  retryable: boolean;
  /** how long to wait before sending the call again */
  waitMs: number;
  /** where waitMs came from */
  waitSource: "retry-after-ms" | "retry-after" | "message" | "reset-header" | "backoff" | "none";
  /** plain words: "tokens per minute", "requests per minute", "quota exhausted", ... */
  reason: string;
};

type HeaderLike = { get: (name: string) => string | null } | null | undefined;

/** "1.2s", "6m0s", "500ms", "1h2m3.5s" -> milliseconds */
export const parseDurationMs = (value: string | null | undefined): number | null => {
  if (!value) return null;
  const text = value.trim();
  if (/^\d+(\.\d+)?$/.test(text)) return Math.round(Number(text) * 1000);
  const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;
  let total = 0;
  let matched = false;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    matched = true;
    const n = Number(match[1]);
    total += match[2] === "ms" ? n : match[2] === "s" ? n * 1000 : match[2] === "m" ? n * 60_000 : n * 3_600_000;
  }
  return matched ? Math.round(total) : null;
};

const backoffMs = (attempt: number) => Math.min(60_000, 1000 * Math.pow(2, Math.max(0, attempt)));

/**
 * Decide what to do with a refused call. `attempt` is 0 for the first refusal of this call.
 * Returns null when the status is not 429.
 */
export const decideRateLimit = (status: number, headers: HeaderLike, bodyText: string, attempt = 0, now = Date.now()): RateLimitDecision | null => {
  if (status !== 429) return null;
  let message = bodyText || "";
  let code = "";
  try {
    const parsed = JSON.parse(bodyText);
    message = String(parsed?.error?.message || message);
    code = String(parsed?.error?.code || parsed?.error?.type || "");
  } catch {
    // not JSON; use the raw text
  }
  const lower = `${code} ${message}`.toLowerCase();
  if (/insufficient_quota|exceeded your current quota|billing/.test(lower)) {
    return { retryable: false, waitMs: 0, waitSource: "none", reason: "OpenAI quota or billing limit reached (insufficient_quota); waiting will not clear it" };
  }
  if (/per day|\(rpd\)|\(tpd\)/.test(lower)) {
    return { retryable: false, waitMs: 0, waitSource: "none", reason: "OpenAI per-day limit reached; waiting minutes will not clear it" };
  }
  const reason = /tokens per min|\(tpm\)/.test(lower)
    ? "tokens per minute"
    : /requests per min|\(rpm\)/.test(lower)
      ? "requests per minute"
      : "rate limit";

  const ms = headers?.get("retry-after-ms");
  if (ms && Number.isFinite(Number(ms))) return { retryable: true, waitMs: Math.max(0, Math.round(Number(ms))), waitSource: "retry-after-ms", reason };
  const after = headers?.get("retry-after");
  if (after) {
    if (/^\d+(\.\d+)?$/.test(after.trim())) return { retryable: true, waitMs: Math.round(Number(after) * 1000), waitSource: "retry-after", reason };
    const date = Date.parse(after);
    if (!Number.isNaN(date)) return { retryable: true, waitMs: Math.max(0, date - now), waitSource: "retry-after", reason };
  }
  const inMessage = /try again in\s+(\d+(?:\.\d+)?)\s*(ms|s|m)\b/i.exec(message);
  if (inMessage) {
    const n = Number(inMessage[1]);
    const unit = inMessage[2].toLowerCase();
    return { retryable: true, waitMs: Math.round(unit === "ms" ? n : unit === "s" ? n * 1000 : n * 60_000), waitSource: "message", reason };
  }
  const reset = reason === "requests per minute" ? headers?.get("x-ratelimit-reset-requests") : headers?.get("x-ratelimit-reset-tokens");
  const resetMs = parseDurationMs(reset);
  if (resetMs !== null) return { retryable: true, waitMs: resetMs, waitSource: "reset-header", reason };
  return { retryable: true, waitMs: backoffMs(attempt), waitSource: "backoff", reason };
};

/**
 * Many calls are refused at the same moment when a run hits the limit; spreading their retries
 * keeps them from all arriving again in the same second. Adds 0-25% (at least up to 1 s).
 */
export const withJitter = (waitMs: number, random = Math.random) => Math.round(waitMs + Math.max(1000, waitMs * 0.25) * random());

export const abortableSleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) {
    reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
    return;
  }
  const timer = setTimeout(() => {
    signal?.removeEventListener("abort", onAbort);
    resolve();
  }, ms);
  const onAbort = () => {
    clearTimeout(timer);
    reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
  };
  signal?.addEventListener("abort", onAbort, { once: true });
});

export type RetryEvent = { attempt: number; waitMs: number; decision: RateLimitDecision };

/**
 * Send a request; while it is refused for a per-minute rate limit, wait and send it again.
 * Returns the final response (ok, or an error that is not a retryable 429). When a 429 is not
 * retried, the body text is returned with it (the response body was already read).
 */
export const sendWithRateLimitRetry = async (
  send: () => Promise<Response>,
  opts: { signal?: AbortSignal; onRetry?: (event: RetryEvent) => void; sleep?: (ms: number, signal?: AbortSignal) => Promise<void>; random?: () => number } = {}
): Promise<{ res: Response; bodyText?: string; decision?: RateLimitDecision }> => {
  const sleep = opts.sleep || abortableSleep;
  for (let attempt = 0; ; attempt += 1) {
    const res = await send();
    if (res.status !== 429) return { res };
    const bodyText = await res.text();
    const decision = decideRateLimit(res.status, res.headers, bodyText, attempt)!;
    if (!decision.retryable) return { res, bodyText, decision };
    const waitMs = withJitter(decision.waitMs, opts.random);
    opts.onRetry?.({ attempt: attempt + 1, waitMs, decision });
    await sleep(waitMs, opts.signal);
  }
};
