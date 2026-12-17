/** Auto-compaction: default strategy and loop hooks. See docs/05-agent-loop.html#compaction. */

import type { Message, ModelId, Usage } from "./types.js";
import type { BaseProvider, ProviderRequest } from "../providers/base.js";
import type { SessionInternal } from "./session.js";
import type { AgentInternal } from "./agent.js";
import type { CompactionEvent } from "./events.js";
import { resolveOutputTokenBudget, resolveTurnModel, type TurnModel } from "./model-config.js";
import { ContextLengthError } from "./errors.js";
import { estimateTokens } from "./compaction-checkpoint.js";

export interface CompactionContext {
  messages: Message[];
  provider: BaseProvider;
  model: ModelId;
  /** Configured model output capability; summary requests retain their own smaller budget. */
  maxOutputTokens?: number;
  /** Reliable host-configured context, absent when the SDK has only a provider fallback. */
  contextWindow?: number;
  signal: AbortSignal;
  /**
   * Optional sink a strategy populates with the usage of any summarization call
   * it makes, so the cost surfaces on CompactionEvent.summary_usage.
   */
  usageReport?: { usage?: Usage };
}

export interface CompactionStrategy {
  /** Stable identifier surfaced in CompactionEvent.strategy. */
  readonly id: string;
  /**
   * Produce a new message array that replaces the input.
   * Should preserve the most recent N turns intact and condense the rest.
   *
   * Hard requirement: the returned view must not carry
   * `provider_metadata.openai_responses.response_id` on any message (use
   * {@link stripResponseChaining}). A surviving response_id makes the
   * Responses provider chain onto the server's stored, uncompacted history —
   * the compacted view (summary included) would never be sent, defeating
   * compaction entirely.
   */
  compact(ctx: CompactionContext): Promise<Message[]>;
}

/**
 * Remove `provider_metadata.openai_responses.response_id` from every message,
 * returning copies where a strip was needed (input messages are not mutated —
 * they are shared with fullHistory and the session store). Compaction
 * strategies must run their output through this so the next request replays
 * the compacted history statelessly once; chaining resumes naturally on the
 * response after that.
 */
export function stripResponseChaining(messages: Message[]): Message[] {
  return messages.map((m) => {
    const responses = m.provider_metadata?.openai_responses;
    if (responses?.response_id === undefined) return m;

    const { response_id: _stripped, ...restResponses } = responses;
    const { openai_responses: _omitted, ...restMeta } = m.provider_metadata!;

    // Keep openai_responses only if it still has fields; keep provider_metadata
    // only if it still has keys.
    const nextMeta: NonNullable<Message["provider_metadata"]> = { ...restMeta };
    if (Object.keys(restResponses).length > 0) nextMeta.openai_responses = restResponses;

    const next: Message = { ...m };
    if (Object.keys(nextMeta).length > 0) next.provider_metadata = nextMeta;
    else delete next.provider_metadata;
    return next;
  });
}

// ---------------------------------------------------------------------------
// lastNTurnBoundaries: returns the slice starting from the n-th-from-last
// assistant message boundary. Walk backwards; count each assistant message
// as one boundary. Return the slice from that index to the end.
// ---------------------------------------------------------------------------

export function lastNTurnBoundaries(messages: Message[], n: number): Message[] {
  let assistantsFound = 0;
  let boundaryIndex = -1;

  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "assistant") {
      assistantsFound++;
      if (assistantsFound === n) {
        boundaryIndex = i;
        break;
      }
    }
  }

  // Fewer than n assistant messages — return everything (compact is a no-op)
  if (assistantsFound < n) {
    return messages;
  }

  return messages.slice(boundaryIndex);
}

// ---------------------------------------------------------------------------
// summarizeWithProvider: call provider with a summarization prompt; consume
// the stream non-streamingly and return the concatenated text.
// ---------------------------------------------------------------------------

const SUMMARY_PROMPT = `Summarize the conversation so far. Capture:
- Decisions made
- Files read, written, or edited (with paths)
- Tool calls made and their outcomes
- Open questions and current task state
Keep it factual and dense. Omit greetings, restated goals, and meta commentary.`;

/**
 * The conversation to summarize, ending on the request to summarize it. Without that last turn a model answers the
 * conversation's own last turn (a tool result, as a rule) and goes on with the task instead of summarizing: the
 * system text alone did not hold on either lawdev route (12.12.2026). The instruction joins the last user message
 * as one more text block, so no two user messages follow each other; after an assistant message it is a user
 * message of its own. Input messages are not mutated.
 */
export function withSummaryRequest(older: Message[]): Message[] {
  const ask = { type: "text" as const, text: SUMMARY_PROMPT };
  const last = older.at(-1);
  if (last?.role === "user") return [...older.slice(0, -1), { ...last, content: [...last.content, ask] }];
  return [...older, { role: "user", content: [ask] }];
}

export async function summarizeWithProvider(
  provider: BaseProvider,
  model: ModelId,
  older: Message[],
  signal: AbortSignal,
  maxOutputTokens = 4096,
): Promise<{ text: string; usage?: Usage }> {
  const req: ProviderRequest = {
    model,
    system: [{ type: "text", text: SUMMARY_PROMPT, cacheable: false }],
    tools: [],
    messages: withSummaryRequest(older),
    max_output_tokens: maxOutputTokens,
    signal,
    cache_prompt: false,
  };

  let text = "";
  let usage: Usage | undefined;
  for await (const ev of provider.stream(req)) {
    if (ev.type === "text_delta") text += ev.text;
    if (ev.type === "message_end") {
      usage = ev.usage;
      break;
    }
  }
  return { text: text.trim(), usage };
}

// ---------------------------------------------------------------------------
// defaultCompaction: keeps last 10 turn boundaries; older messages summarized
// into a single synthetic user message at the head of the returned array.
// ---------------------------------------------------------------------------

const SUMMARY_HEAD = "<summary of earlier conversation>";

/** Window assumed when the host configured none. */
const FALLBACK_WINDOW_TOKENS = 200_000;

/**
 * The newest part of `older` that one summary request can carry: at most 80% of the window, cut where a turn begins
 * (a user message without tool results) so a tool call is never split from its result. A session resumed from before
 * compaction was saved can hold a near-window older part; sending it whole made one huge request that timed out
 * instead of overflowing, and a timeout is not a ContextLengthError, so the turn failed on every later message.
 * Returns the part and how many leading messages it leaves out.
 */
export function summarizableTail(older: Message[], contextWindow: number | undefined): { part: Message[]; dropped: number } {
  const budget = 0.8 * (contextWindow ?? FALLBACK_WINDOW_TOKENS);
  const sizes = older.map((m) => estimateTokens([m]));
  let rest = sizes.reduce((a, b) => a + b, 0);
  if (rest <= budget) return { part: older, dropped: 0 };
  for (let i = 1; i < older.length; i++) {
    rest -= sizes[i - 1]!;
    const m = older[i]!;
    const turnStart = m.role === "user" && !m.content.some((b) => b.type === "tool_result");
    if (turnStart && rest <= budget) return { part: older.slice(i), dropped: i };
  }
  return { part: [], dropped: older.length };
}

/** Summarize what fits; say what did not. A part that still overflows is dropped with a note, as before. */
async function summarizeOlder(
  older: Message[],
  ctx: CompactionContext,
): Promise<string> {
  const { provider, model, maxOutputTokens, contextWindow, signal, usageReport } = ctx;
  const { part, dropped } = summarizableTail(older, contextWindow);
  const droppedNote = (n: number) =>
    `${n} earlier messages were dropped: they exceeded the model's context window and could not be summarized.`;
  if (part.length === 0) return droppedNote(dropped);
  const budget = resolveOutputTokenBudget(4096, maxOutputTokens, contextWindow)!;
  try {
    const summary = await summarizeWithProvider(provider, model, part, signal, budget);
    if (usageReport) usageReport.usage = summary.usage;
    return dropped > 0 ? `${droppedNote(dropped)}\n\n${summary.text}` : summary.text;
  } catch (err) {
    // The part alone no longer fits the window, so it cannot be summarized either. Drop it rather than fail every
    // later run.
    if (!(err instanceof ContextLengthError)) throw err;
    return droppedNote(older.length);
  }
}

export const defaultCompaction: CompactionStrategy = {
  id: "default-keep-recent-10",

  async compact(ctx: CompactionContext): Promise<Message[]> {
    const { messages } = ctx;
    const recent = lastNTurnBoundaries(messages, 10);
    const older = messages.slice(0, messages.length - recent.length);

    // No older content — nothing to compact
    if (older.length === 0) return messages;

    const summaryText = await summarizeOlder(older, ctx);

    const summaryMessage: Message = {
      role: "user",
      content: [{ type: "text", text: `${SUMMARY_HEAD}\n\n${summaryText}` }],
    };

    return stripResponseChaining([summaryMessage, ...recent]);
  },
};

// ---------------------------------------------------------------------------
// keepFirstMessageCompaction: like the default, but the session's first user
// message (a host's role instruction, room context and task) survives word for
// word. The summary rides as one more text block on that message, so the view
// never holds two user messages in a row. A first message larger than a quarter
// of the window compacts as the default does.
// ---------------------------------------------------------------------------

function isSummaryBlock(block: Message["content"][number] | undefined): boolean {
  return block?.type === "text" && block.text.startsWith(SUMMARY_HEAD);
}

export const keepFirstMessageCompaction: CompactionStrategy = {
  id: "keep-first-message-recent-10",

  async compact(ctx: CompactionContext): Promise<Message[]> {
    const { messages, contextWindow } = ctx;
    const head = messages[0];
    if (head?.role !== "user") return defaultCompaction.compact(ctx);
    // The first message as the host sent it, without a summary an earlier compaction added.
    const original = isSummaryBlock(head.content.at(-1)) ? head.content.slice(0, -1) : head.content;
    // ponytail: 4 characters per token; a tokenizer if a bound case lands close to the line.
    const headTokens = JSON.stringify(original).length / 4;
    if (original.length === 0 || headTokens > (contextWindow ?? FALLBACK_WINDOW_TOKENS) / 4) {
      return defaultCompaction.compact(ctx);
    }

    const recent = lastNTurnBoundaries(messages, 10);
    const older = messages.slice(0, messages.length - recent.length);
    // Only the first message is older than the kept turns — nothing to condense.
    if (older.length <= 1) return messages;

    const summaryText = await summarizeOlder(older, ctx);

    const kept: Message = {
      ...head,
      content: [...original, { type: "text", text: `${SUMMARY_HEAD}\n\n${summaryText}` }],
    };
    return stripResponseChaining([kept, ...recent]);
  },
};

// ---------------------------------------------------------------------------
// runCompactionImpl: shared logic for both maybeCompact and runForcedCompaction.
// Rewrites providerView in place; fullHistory is NOT touched.
// Returns false when the strategy did not reduce the view (same message count
// and same head reference) — lastCompactionInfo is cleared so no CompactionEvent
// is emitted for a no-op.
// ---------------------------------------------------------------------------

async function runCompactionImpl(
  si: SessionInternal,
  ai: AgentInternal,
  signal: AbortSignal,
  strategy: CompactionStrategy,
  trigger: "threshold" | "forced",
  selected: TurnModel,
): Promise<boolean> {
  const provider = ai.provider;
  const model = selected.model;
  const before = {
    messages: si.providerView.length,
    tokens: si.lastUsage?.input_tokens ?? 0,
  };
  const headBefore = si.providerView[0];

  // PreCompact — observational, fires immediately before the strategy runs, in
  // both trigger paths and in any session (parent or subagent child). Fail-open:
  // errors are stashed for the loop to surface; compaction proceeds regardless.
  if (ai.hookRunner.hasPreCompact) {
    const pre = await ai.hookRunner.runPreCompact({
      trigger,
      messagesBefore: before.messages,
      tokensBefore: before.tokens,
      ctx: { session_id: si.id, run_id: si.activeRunId ?? "unknown", cwd: ai.cwd, signal },
    });
    si.lastCompactionHookErrors = pre.errors;
  } else {
    si.lastCompactionHookErrors = undefined;
  }

  // Pass a snapshot so a misbehaving custom strategy cannot mutate the live array.
  const usageReport: { usage?: Usage } = {};
  const compacted = await strategy.compact({
    messages: si.providerView.slice(),
    provider,
    model,
    ...(selected.configuredContextWindow !== undefined && { contextWindow: selected.configuredContextWindow }),
    ...(selected.maxOutputCapacity !== undefined && { maxOutputTokens: selected.maxOutputCapacity }),
    signal,
    usageReport,
  });

  // Replace providerView in place — fullHistory is NOT touched
  si.providerView.length = 0;
  for (const m of compacted) {
    si.providerView.push(m);
  }

  // If the strategy returned the messages unchanged (same length + same head
  // reference, i.e. no summary inserted), the view was not reduced.
  if (si.providerView.length === before.messages && si.providerView[0] === headBefore) {
    si.lastCompactionInfo = undefined;
    return false;
  }

  // tokens_after is unknown until the next provider response (local tokenizer deferred per spec)
  si.lastCompactionInfo = {
    type: "compaction",
    messages_before: before.messages,
    messages_after: si.providerView.length,
    tokens_before: before.tokens,
    tokens_after: 0,
    strategy: strategy.id,
    ...(usageReport.usage ? { summary_usage: usageReport.usage } : {}),
  };
  return true;
}

// ---------------------------------------------------------------------------
// maybeCompact: checks the 80% threshold and runs compaction if needed.
// Called at the top of every turn with SessionInternal and AgentInternal.
// Returns true iff compaction ran.
// ---------------------------------------------------------------------------

export async function maybeCompact(
  si: SessionInternal,
  ai: AgentInternal,
  signal: AbortSignal,
  selected: TurnModel = resolveTurnModel(ai),
): Promise<boolean> {
  if (si.lastUsage === undefined) return false;

  const strategy = ai.compaction ?? defaultCompaction;
  const limit = selected.contextWindow;
  // Compact at the usual input threshold, or sooner when the actual requested
  // output needs more than the remaining headroom. Capacity alone is no budget.
  const threshold = Math.min(0.8 * limit, limit - (selected.maxOutputTokens ?? 0));
  if (si.lastUsage.input_tokens < threshold) return false;

  return runCompactionImpl(si, ai, signal, strategy, "threshold", selected);
}

// ---------------------------------------------------------------------------
// runForcedCompaction: runs compaction unconditionally (used on ContextLengthError).
// tokens_after will be 0 — the real count appears after the next UsageEvent.
// Called by streamTurnWithContextRetry on one-shot ContextLengthError recovery.
// Returns false when the strategy could not reduce the view — the caller must
// then rethrow the original ContextLengthError instead of re-sending the same
// oversized request.
// ---------------------------------------------------------------------------

export async function runForcedCompaction(
  si: SessionInternal,
  ai: AgentInternal,
  signal: AbortSignal,
  selected: TurnModel = resolveTurnModel(ai),
): Promise<boolean> {
  const strategy = ai.compaction ?? defaultCompaction;
  return runCompactionImpl(si, ai, signal, strategy, "forced", selected);
}

// Re-export the CompactionEvent type so the loop can read lastCompactionInfo
export type { CompactionEvent };
