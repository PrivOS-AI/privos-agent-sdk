/**
 * Shared OpenAI error mapper. Used by both Chat Completions and Responses providers.
 */

import {
  AbortError,
  AuthError,
  ContextLengthError,
  ProviderError,
  RateLimitError,
  PrivOSAgentError,
} from "../core/errors.js";
import { isContextOverflow, readErrorCode, readRetryAfter, readStatus } from "./http-error-fields.js";

export function mapOpenAIError(err: unknown): PrivOSAgentError {
  if (err instanceof PrivOSAgentError) return err;
  if (err instanceof Error && err.name === "AbortError") {
    return new AbortError(err.message, { cause: err });
  }
  const status = readStatus(err);
  const message = readMessage(err);
  if (status === 401 || status === 403) {
    return new AuthError(message, { cause: err });
  }
  if (status === 429) {
    return new RateLimitError(message, {
      retry_after_seconds: readRetryAfter(err),
      cause: err,
    });
  }
  // The structured code, or the narrow message match: a proxy such as LiteLLM fills `code` with "400", so the
  // message is checked whatever the code.
  if ((status === 400 && readErrorCode(err) === "context_length_exceeded") || isContextOverflow(status, message)) {
    return new ContextLengthError(message, { cause: err });
  }
  if (status === 400) {
    return new ProviderError(message, {
      status,
      retryable: false,
      cause: err,
    });
  }
  if (status !== undefined && status >= 500) {
    return new ProviderError(message, { status, retryable: true, cause: err });
  }
  return new ProviderError(message, {
    status,
    retryable: status === undefined,
    cause: err,
  });
}

function readMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err !== null) {
    const e = err as { message?: unknown; error?: { message?: unknown } };
    if (typeof e.message === "string") return e.message;
    if (typeof e.error?.message === "string") return e.error.message;
  }
  return String(err);
}
