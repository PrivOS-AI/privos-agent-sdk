import { describe, expect, it } from "bun:test";
import {
  AbortError,
  AuthError,
  ContextLengthError,
  ProviderError,
  RateLimitError,
} from "../core/errors.js";
import { mapOpenAIError } from "./openai-errors.js";

describe("mapOpenAIError", () => {
  it("401 → AuthError", () => {
    expect(mapOpenAIError({ status: 401, message: "no" })).toBeInstanceOf(
      AuthError,
    );
  });

  it("429 with retry-after header → RateLimitError", () => {
    const e = mapOpenAIError({
      status: 429,
      message: "slow down",
      headers: { "retry-after": "8" },
    });
    expect(e).toBeInstanceOf(RateLimitError);
    expect((e as RateLimitError).retry_after_seconds).toBe(8);
  });

  it("429 with HTTP-date retry-after → parsed to delta seconds (D9)", () => {
    const future = new Date(Date.now() + 5000).toUTCString();
    const e = mapOpenAIError({
      status: 429,
      message: "slow down",
      headers: { "retry-after": future },
    });
    expect(e).toBeInstanceOf(RateLimitError);
    const secs = (e as RateLimitError).retry_after_seconds;
    expect(secs).toBeGreaterThan(3);
    expect(secs).toBeLessThanOrEqual(6);
  });

  it("400 with context_length_exceeded code → ContextLengthError", () => {
    expect(
      mapOpenAIError({
        status: 400,
        error: { code: "context_length_exceeded", message: "too long" },
      }),
    ).toBeInstanceOf(ContextLengthError);
  });

  // Incident 2026-12-17: MiniMax through LiteLLM, verbatim. It must trigger compaction, not end the thread.
  const MINIMAX_OVERFLOW = `400 {"type":"error","error":{"type":"invalid_request_error","message":"litellm.BadRequestError: AnthropicException - {\\"type\\":\\"error\\",\\"error\\":{\\"type\\":\\"invalid_request_error\\",\\"message\\":\\"invalid params, context window exceeds limit (2013)\\"},\\"request_id\\":\\"[REDACTED]\\"}\\n\\nLiteLLM: model group 'minimax-granic' failed with the error above and no fallback model group was found for it, so the request was not retried on another model."}}`;
  it.each([
    MINIMAX_OVERFLOW,
    "input length and max_tokens exceed context limit: 190000 + 64000 > 200000, decrease input length or max_tokens",
    "litellm.ContextWindowExceededError: litellm.BadRequestError: prompt too large",
    "Prompt exceeds max length",
    "Invalid request: Your request exceeded model token limit: 262144",
    "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).",
    "Range of input length should be [1, 98304]",
  ])("400 context overflow %# → ContextLengthError", (message) => {
    expect(mapOpenAIError({ status: 400, message })).toBeInstanceOf(ContextLengthError);
  });
  it.each([
    [400, 'invalid params, tool call result does not follow tool call (2013)'],
    [400, "max_tokens: 64000 > 32000, which is the maximum allowed number of output tokens for this model"],
    [400, "thinking.budget_tokens: must be less than max_tokens"],
    [429, "AccountQuotaExceeded: You have exceeded the weekly usage quota"],
  ])("%i %s → not ContextLengthError", (status, message) => {
    expect(mapOpenAIError({ status, message })).not.toBeInstanceOf(ContextLengthError);
  });
  it("LiteLLM fills code with \"400\": the message still decides", () => {
    expect(mapOpenAIError({ status: 400, error: { code: "400", message: "context window exceeds limit (2013)" } })).toBeInstanceOf(ContextLengthError);
  });
  it("400 'maximum context length' message (no code) → ContextLengthError", () => {
    expect(
      mapOpenAIError({
        status: 400,
        error: { message: "This model's maximum context length is 8192 tokens" },
      }),
    ).toBeInstanceOf(ContextLengthError);
  });

  it("400 mentioning max_tokens (no code) → non-retryable ProviderError", () => {
    // A parameter-name 400 (e.g. "max_tokens is too large") must not be
    // misclassified as context overflow.
    const e = mapOpenAIError({
      status: 400,
      error: { message: "max_tokens is too large: supports at most 16384" },
    });
    expect(e).toBeInstanceOf(ProviderError);
    expect((e as ProviderError).retryable).toBe(false);
  });

  it("400 other → non-retryable ProviderError", () => {
    const e = mapOpenAIError({ status: 400, message: "bad request" });
    expect(e).toBeInstanceOf(ProviderError);
    expect((e as ProviderError).retryable).toBe(false);
  });

  it("503 → retryable ProviderError", () => {
    const e = mapOpenAIError({ status: 503, message: "down" });
    expect(e).toBeInstanceOf(ProviderError);
    expect((e as ProviderError).retryable).toBe(true);
  });

  it("AbortError name preserved", () => {
    const raw = new Error("aborted");
    raw.name = "AbortError";
    expect(mapOpenAIError(raw)).toBeInstanceOf(AbortError);
  });

  it("no status → retryable provider error (network class)", () => {
    const e = mapOpenAIError({ message: "ECONNRESET" });
    expect(e).toBeInstanceOf(ProviderError);
    expect((e as ProviderError).retryable).toBe(true);
  });

  it("reads message from nested error.message field", () => {
    const e = mapOpenAIError({
      status: 400,
      error: { message: "maximum context length is 8192" },
    });
    expect(e).toBeInstanceOf(ContextLengthError);
    expect(e.message).toContain("maximum context length");
  });
});
