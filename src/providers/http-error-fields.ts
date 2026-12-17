/**
 * Shared HTTP error-field extractors used by the Anthropic and OpenAI error
 * mappers. Both SDKs expose `status`/`statusCode` and a `retry-after` header in
 * the same shape, so these readers are identical across providers.
 */

/**
 * Read a structured error code (e.g. OpenAI's `context_length_exceeded`).
 * Both the SDK error and its nested `error` body may carry `code`.
 */
export function readErrorCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const e = err as { code?: unknown; error?: { code?: unknown } };
  if (typeof e.code === "string") return e.code;
  if (typeof e.error?.code === "string") return e.error.code;
  return undefined;
}

export function readStatus(err: unknown): number | undefined {
  if (typeof err === "object" && err !== null) {
    const e = err as { status?: unknown; statusCode?: unknown };
    if (typeof e.status === "number") return e.status;
    if (typeof e.statusCode === "number") return e.statusCode;
  }
  return undefined;
}

export function readRetryAfter(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const e = err as { headers?: Record<string, string> | Headers };
  const h = e.headers;
  if (!h) return undefined;
  const raw =
    typeof (h as Headers).get === "function"
      ? (h as Headers).get("retry-after")
      : (h as Record<string, string>)["retry-after"];
  if (!raw) return undefined;
  const n = Number(raw);
  if (Number.isFinite(n)) return n;
  // Retry-After may be an HTTP-date instead of a delta-seconds integer.
  const dateMs = Date.parse(raw);
  if (!Number.isNaN(dateMs)) {
    const deltaSeconds = (dateMs - Date.now()) / 1000;
    return deltaSeconds > 0 ? deltaSeconds : 0;
  }
  return undefined;
}

/**
 * Messages that say the prompt does not fit the model's context window, as providers word them directly or through a
 * LiteLLM proxy (MiniMax: "context window exceeds limit (2013)"). Compaction fixes these, so they map to
 * ContextLengthError. Never matched: an output cap ("maximum allowed number of output tokens", `budget_tokens >=
 * max_tokens`), a quota or rate limit (429, gated out by status), or MiniMax's other 2013 error ("tool call result does
 * not follow tool call"): compacting cannot fix any of them.
 */
const CONTEXT_OVERFLOW_RE =
  /prompt is too long|maximum context length|context window exceeds|exceeds the context window|context_length_exceeded|ContextWindowExceededError|input length and max_tokens exceed context limit|prompt exceeds max length|exceeded model token limit|input token count .{0,40}exceeds the maximum|range of input length should be|input is too long|request too large|request_too_large/i;

/** A 400 or 413 whose message says the prompt did not fit the context window. */
export function isContextOverflow(status: number | undefined, message: string): boolean {
  return (status === 400 || status === 413) && CONTEXT_OVERFLOW_RE.test(message);
}
