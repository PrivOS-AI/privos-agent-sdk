/** Tests for compaction module (Phase 5). */

import { describe, expect, it } from "bun:test";
import { Agent } from "./agent.js";
import { InMemorySessionStore } from "../sessions/memory.js";
import { MockProvider } from "./_test-mock-provider.js";
import { getSessionInternals } from "./session.js";
import { getAgentInternals } from "./agent.js";
import {
  lastNTurnBoundaries,
  defaultCompaction,
  keepFirstMessageCompaction,
  maybeCompact,
  runForcedCompaction,
  stripResponseChaining,
  withSummaryRequest,
} from "./compaction.js";
import type { Message } from "./types.js";
import type { CompactionStrategy, CompactionContext } from "./compaction.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeMsg(role: "user" | "assistant", text = "x"): Message {
  return { role, content: [{ type: "text", text }] };
}

/** Build a message sequence with N assistant turns (each preceded by a user msg). */
function buildHistory(assistantCount: number): Message[] {
  const msgs: Message[] = [];
  for (let i = 0; i < assistantCount; i++) {
    msgs.push(makeMsg("user", `user ${i}`));
    msgs.push(makeMsg("assistant", `asst ${i}`));
  }
  return msgs;
}

function makeAgent(provider: MockProvider, opts?: {
  maxOutputTokens?: number;
  compaction?: CompactionStrategy;
  hooks?: import("./hooks.js").Hooks;
}) {
  const store = new InMemorySessionStore();
  const agent = new Agent({
    provider,
    model: "test-model",
    sessionStore: store,
    maxOutputTokens: opts?.maxOutputTokens ?? 8192,
    compaction: opts?.compaction,
    hooks: opts?.hooks,
  });
  return { agent, store };
}

function endTurnScript(text = "ok", inputTokens = 10) {
  return {
    events: [
      { type: "message_start" as const, model: "test-model" as const },
      { type: "text_delta" as const, text },
      {
        type: "message_end" as const,
        stop_reason: "end_turn" as const,
        usage: { input_tokens: inputTokens, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 },
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// lastNTurnBoundaries
// ---------------------------------------------------------------------------

describe("lastNTurnBoundaries", () => {
  it("returns all messages when fewer than n assistant messages exist", () => {
    const msgs = buildHistory(5); // 5 assistant messages
    const result = lastNTurnBoundaries(msgs, 10);
    expect(result).toBe(msgs); // same reference — no copy
    expect(result.length).toBe(10);
  });

  it("returns slice from first assistant when exactly n assistant messages exist", () => {
    // buildHistory(10) = [u0,a0, u1,a1, ..., u9,a9] — 10 assistant messages
    // Walking backwards: a9(idx19)=1, a8(idx17)=2, ..., a0(idx1)=10
    // boundaryIndex = 1 (a0), slice(1) = 19 messages (a0 through a9 with interleaved users)
    const msgs = buildHistory(10);
    const result = lastNTurnBoundaries(msgs, 10);
    expect(result.length).toBe(19);
    expect(result[0]!.role).toBe("assistant");
    expect((result[0]!.content[0] as { text: string }).text).toBe("asst 0");
  });

  it("returns slice starting from the n-th-from-last assistant when more than n exist", () => {
    const msgs = buildHistory(15); // 15 assistant msgs, 30 total
    const result = lastNTurnBoundaries(msgs, 10);
    // Should keep last 10 assistant messages, i.e. start from pair #5 (0-indexed)
    // pair 5 = msgs[10] (user) and msgs[11] (assistant)
    // The 10th assistant from the end is at index 10 in a 30-msg array? Let me think:
    // msgs: [u0,a0, u1,a1, ..., u14,a14]
    // Walking backwards: a14 (idx 29) = 1, a13 (idx 27) = 2, ..., a5 (idx 11) = 10
    // So boundaryIndex = 11 (the 10th assistant from the end is a5 at index 11? No)
    // pairs: [u0,a0](0,1), [u1,a1](2,3), ..., [u14,a14](28,29)
    // Walk backwards on assistants: a14=idx29 (1), a13=idx27 (2), ..., a5=idx11 (10)
    // boundaryIndex = 11 → slice from 11 to end = 30-11 = 19 messages
    expect(result.length).toBe(19);
    // First message should be assistant a5
    expect(result[0]!.role).toBe("assistant");
    expect((result[0]!.content[0] as { text: string }).text).toBe("asst 5");
  });

  it("keeps trailing non-assistant messages with their assistant boundary", () => {
    const msgs = buildHistory(12);
    // Add a trailing user message (e.g. tool result after last assistant)
    msgs.push(makeMsg("user", "tool result"));
    // msgs length = 25; assistants at even positions 1,3,5,...,23
    const result = lastNTurnBoundaries(msgs, 10);
    // The 10th-from-last assistant is a2 (index 5 in pairs = index 5 in 0-based asst count)
    // pairs [u0,a0](0,1),[u1,a1](2,3),...,[u11,a11](22,23),[user-tool](24)
    // Assistants: indices 1,3,5,7,9,11,13,15,17,19,21,23 — 12 total
    // 10th from end = a2 at index 5 (pair 2: u2=idx4, a2=idx5)
    // → boundaryIndex = 5, slice from 5 to 25 = 20 messages
    expect(result.length).toBe(20);
    // Last message should be the trailing user message
    expect(result[result.length - 1]!.role).toBe("user");
    expect((result[result.length - 1]!.content[0] as { text: string }).text).toBe("tool result");
  });

  it("returns empty array unchanged", () => {
    const result = lastNTurnBoundaries([], 10);
    expect(result.length).toBe(0);
  });

  it("handles messages with no assistant at all", () => {
    const msgs = [makeMsg("user", "a"), makeMsg("user", "b")];
    const result = lastNTurnBoundaries(msgs, 1);
    expect(result).toBe(msgs);
  });
});

// ---------------------------------------------------------------------------
// defaultCompaction.compact
// ---------------------------------------------------------------------------

describe("defaultCompaction.compact", () => {
  it("returns messages unchanged when older slice is empty (≤10 assistant turns)", async () => {
    const provider = new MockProvider();
    const msgs = buildHistory(8); // 8 assistant messages → all kept as "recent"
    const result = await defaultCompaction.compact({
      messages: msgs,
      provider,
      model: "test-model",
      signal: new AbortController().signal,
    });
    expect(result).toBe(msgs);
  });

  it("returns messages unchanged when fewer than 10 assistant turns (7)", async () => {
    const provider = new MockProvider();
    const msgs = buildHistory(7); // 7 < 10 → older is empty → no-op
    const result = await defaultCompaction.compact({
      messages: msgs,
      provider,
      model: "test-model",
      signal: new AbortController().signal,
    });
    expect(result).toBe(msgs);
  });

  it("summarizes older messages into a synthetic user message when >10 turns", async () => {
    const provider = new MockProvider();
    // Script the summary provider response
    provider.enqueue({
      events: [
        { type: "message_start", model: "test-model" },
        { type: "text_delta", text: "Summary " },
        { type: "text_delta", text: "content here." },
        {
          type: "message_end",
          stop_reason: "end_turn",
          usage: { input_tokens: 100, output_tokens: 10 },
        },
      ],
    });

    const msgs = buildHistory(15); // 15 assistant turns, 30 messages total
    const result = await defaultCompaction.compact({
      messages: msgs,
      provider,
      model: "test-model",
      signal: new AbortController().signal,
    });

    // Should start with synthetic summary user message
    expect(result[0]!.role).toBe("user");
    const firstBlock = result[0]!.content[0] as { type: string; text: string };
    expect(firstBlock.type).toBe("text");
    expect(firstBlock.text).toContain("<summary of earlier conversation>");
    expect(firstBlock.text).toContain("Summary content here.");

    // Tail should be the recent slice (last 10 turns = 19 messages starting from asst 5)
    const recent = lastNTurnBoundaries(msgs, 10);
    expect(result.length).toBe(1 + recent.length);
    // The last message in result should be the last message in msgs
    expect(result[result.length - 1]).toBe(msgs[msgs.length - 1]);
  });
});

describe("keepFirstMessageCompaction.compact", () => {
  const summaryScript = (text: string) => ({
    events: [
      { type: "message_start" as const, model: "test-model" as const },
      { type: "text_delta" as const, text },
      { type: "message_end" as const, stop_reason: "end_turn" as const, usage: { input_tokens: 100, output_tokens: 10 } },
    ],
  });
  /** Messages of every request the provider received. */
  const record = (provider: MockProvider) => {
    const seen: Message[][] = [];
    const stream = provider.stream.bind(provider);
    provider.stream = (req) => { seen.push(req.messages); return stream(req); };
    return seen;
  };
  const run = (provider: MockProvider, messages: Message[], contextWindow?: number) =>
    keepFirstMessageCompaction.compact({
      messages,
      provider,
      model: "test-model",
      ...(contextWindow !== undefined && { contextWindow }),
      signal: new AbortController().signal,
    });

  it("keeps the first user message word for word and adds the summary to it", async () => {
    const provider = new MockProvider();
    provider.enqueue(summaryScript("First summary."));
    const seen = record(provider);
    const msgs = buildHistory(15);
    msgs[0] = makeMsg("user", "ROLE: you are the reviewer. TASK: review the lease.");
    const result = await run(provider, msgs);

    const recent = lastNTurnBoundaries(msgs, 10);
    expect(result.length).toBe(1 + recent.length);
    expect(result[0]!.role).toBe("user");
    expect(result[0]!.content[0]).toEqual(msgs[0]!.content[0]!);
    const summary = result[0]!.content[1] as { type: string; text: string };
    expect(summary.text).toBe("<summary of earlier conversation>\n\nFirst summary.");
    expect(result[1]!.role).toBe("assistant");
    // The summarizer read the first message too.
    expect(seen[0]![0]).toBe(msgs[0]!);
  });

  it("the summary request ends on the instruction to summarize, after the last tool result", async () => {
    const provider = new MockProvider();
    provider.enqueue(summaryScript("Summary."));
    const seen = record(provider);
    const msgs = buildHistory(15);
    msgs[0] = makeMsg("user", "ROLE + TASK");
    const before = JSON.stringify(msgs);
    await run(provider, msgs);

    const sent = seen[0]!;
    const older = msgs.slice(0, msgs.length - lastNTurnBoundaries(msgs, 10).length);
    expect(sent.length).toBe(older.length);
    const last = sent.at(-1)!;
    expect(last.role).toBe("user");
    expect(last.content.slice(0, -1)).toEqual(older.at(-1)!.content);
    const ask = last.content.at(-1) as { type: string; text: string };
    expect(ask.type).toBe("text");
    expect(ask.text.startsWith("Summarize the conversation so far.")).toBe(true);
    expect(JSON.stringify(msgs)).toBe(before); // the session's messages are not changed
  });

  it("after an assistant message the instruction is a user message of its own", () => {
    const older = [makeMsg("user", "task"), makeMsg("assistant", "working")];
    const out = withSummaryRequest(older);
    expect(out.length).toBe(3);
    expect(out[2]!.role).toBe("user");
    expect((out[2]!.content[0] as { text: string }).text.startsWith("Summarize the conversation so far.")).toBe(true);
    expect(older.length).toBe(2);
  });

  it("a second compaction keeps the original first message and replaces the old summary", async () => {
    const provider = new MockProvider();
    provider.enqueue(summaryScript("First summary."));
    provider.enqueue(summaryScript("Second summary."));
    const msgs = buildHistory(15);
    msgs[0] = makeMsg("user", "ROLE + TASK");
    const once = await run(provider, msgs);
    const twice = await run(provider, [...once, ...buildHistory(12).slice(1)]);

    expect(twice[0]!.content.length).toBe(2);
    expect(twice[0]!.content[0]).toEqual(msgs[0]!.content[0]!);
    expect((twice[0]!.content[1] as { text: string }).text).toBe("<summary of earlier conversation>\n\nSecond summary.");
  });

  it("a first message over a quarter of the window compacts as the default does", async () => {
    const provider = new MockProvider();
    provider.enqueue(summaryScript("Everything."));
    const msgs = buildHistory(15);
    msgs[0] = makeMsg("user", "r".repeat(8_100)); // ~2,025 tokens > 8,000 / 4
    const result = await run(provider, msgs, 8_000);
    expect(result[0]!.content.length).toBe(1);
    expect((result[0]!.content[0] as { text: string }).text).toBe("<summary of earlier conversation>\n\nEverything.");
  });

  it("returns messages unchanged when only the first message is older than the kept turns", async () => {
    const provider = new MockProvider();
    const seen = record(provider);
    const msgs = [makeMsg("user", "task"), ...buildHistory(10).slice(1)];
    expect(await run(provider, msgs)).toBe(msgs);
    expect(seen.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// stripResponseChaining
// ---------------------------------------------------------------------------

describe("stripResponseChaining", () => {
  function chainedMsg(text: string, responseId: string): Message {
    return {
      role: "assistant",
      content: [{ type: "text", text }],
      provider_metadata: { openai_responses: { response_id: responseId } },
    };
  }

  it("removes response_id from every message without mutating the originals", () => {
    const original = chainedMsg("a", "resp_1");
    const plain = makeMsg("user", "b");
    const result = stripResponseChaining([original, plain]);

    expect(result[0]!.provider_metadata?.openai_responses?.response_id).toBeUndefined();
    // Originals untouched — they are shared with fullHistory and the store
    expect(original.provider_metadata!.openai_responses!.response_id).toBe("resp_1");
    // Messages without a response_id pass through by reference
    expect(result[1]).toBe(plain);
  });

  it("preserves other provider metadata while stripping the id", () => {
    const msg: Message = {
      role: "assistant",
      content: [{ type: "text", text: "a" }],
      provider_metadata: {
        openai_responses: { response_id: "resp_1", output_items: [{ type: "message" }] },
      },
    };
    const [result] = stripResponseChaining([msg]);
    expect(result!.provider_metadata?.openai_responses?.response_id).toBeUndefined();
    expect(result!.provider_metadata?.openai_responses?.output_items).toEqual([{ type: "message" }]);
  });

  it("drops provider_metadata entirely when nothing else remains", () => {
    const [result] = stripResponseChaining([chainedMsg("a", "resp_1")]);
    expect(result!.provider_metadata).toBeUndefined();
  });

  it("defaultCompaction returns a view with no response_id on any message", async () => {
    const provider = new MockProvider();
    provider.enqueue({
      events: [
        { type: "message_start", model: "test-model" },
        { type: "text_delta", text: "summary" },
        { type: "message_end", stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 } },
      ],
    });

    const msgs = buildHistory(15);
    // Mark every assistant message as a chained Responses turn
    for (const m of msgs) {
      if (m.role === "assistant") {
        m.provider_metadata = { openai_responses: { response_id: `resp_${msgs.indexOf(m)}` } };
      }
    }

    const result = await defaultCompaction.compact({
      messages: msgs,
      provider,
      model: "test-model",
      signal: new AbortController().signal,
    });

    for (const m of result) {
      expect(m.provider_metadata?.openai_responses?.response_id).toBeUndefined();
    }
  });

  it("post-compaction Responses payload replays statelessly, then chaining resumes", async () => {
    const { buildPayload } = await import("../providers/openai-responses.js");
    const provider = new MockProvider();
    provider.enqueue({
      events: [
        { type: "message_start", model: "test-model" },
        { type: "text_delta", text: "the summary" },
        { type: "message_end", stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 } },
      ],
    });

    const msgs = buildHistory(15);
    for (const m of msgs) {
      if (m.role === "assistant") {
        m.provider_metadata = { openai_responses: { response_id: `resp_${msgs.indexOf(m)}` } };
      }
    }

    const compacted = await defaultCompaction.compact({
      messages: msgs,
      provider,
      model: "test-model",
      signal: new AbortController().signal,
    });

    // The next request sends the whole compacted view (summary first) with no chaining
    const payload = buildPayload({
      model: "gpt-test",
      system: [],
      tools: [],
      messages: compacted,
      signal: new AbortController().signal,
    });
    expect(payload.previous_response_id).toBeUndefined();
    const first = payload.input[0] as { type: string; role?: string; content?: Array<{ text?: string }> };
    expect(first.role).toBe("user");
    expect(first.content?.[0]?.text).toContain("the summary");
    // All kept turns are present as input items (summary + 19 kept messages)
    expect(payload.input.length).toBeGreaterThanOrEqual(compacted.length);

    // A new chained assistant response after the stateless replay resumes chaining
    const afterReplay: Message[] = [
      ...compacted,
      {
        role: "assistant",
        content: [{ type: "text", text: "fresh" }],
        provider_metadata: { openai_responses: { response_id: "resp_new" } },
      },
      makeMsg("user", "next prompt"),
    ];
    const chainedPayload = buildPayload({
      model: "gpt-test",
      system: [],
      tools: [],
      messages: afterReplay,
      signal: new AbortController().signal,
    });
    expect(chainedPayload.previous_response_id).toBe("resp_new");
  });
});

// ---------------------------------------------------------------------------
// maybeCompact
// ---------------------------------------------------------------------------

describe("maybeCompact", () => {
  it("returns false when lastUsage is undefined (first turn)", async () => {
    const provider = new MockProvider();
    const { agent } = makeAgent(provider);
    const session = await agent.session();

    const si = getSessionInternals(session);
    const ai = getAgentInternals(agent);
    // lastUsage starts undefined
    expect(si.lastUsage).toBeUndefined();

    const result = await maybeCompact(si, ai, new AbortController().signal);
    expect(result).toBe(false);

    await agent.close();
  });

  it("returns false when input is below both the 80% and output-fit thresholds", async () => {
    const provider = new MockProvider();
    // contextWindow = 200_000 (default MockProvider), maxOutputTokens = 8192
    // 0.8 * 200_000 = 160_000
    // Output fits in the existing 40_000 headroom, so input threshold stays 160_000.
    const { agent } = makeAgent(provider);
    const session = await agent.session();

    const si = getSessionInternals(session);
    const ai = getAgentInternals(agent);

    // Set usage below threshold
    si.lastUsage = { input_tokens: 100_000, output_tokens: 500, cache_read_tokens: 0, cache_creation_tokens: 0 };

    const result = await maybeCompact(si, ai, new AbortController().signal);
    expect(result).toBe(false);

    await agent.close();
  });

  it("returns true and compacts when threshold is crossed", async () => {
    const provider = new MockProvider();
    // contextWindow = 200_000, threshold at 0.8 = 160_000
    // Input 161_000 crosses the 160_000 input threshold; the 8192 output budget already fits in its headroom.
    // defaultCompaction will try to call provider.stream for summarization;
    // we need to script a summary response first (>10 assistant turns needed in providerView)
    provider.enqueue({
      events: [
        { type: "message_start", model: "test-model" },
        { type: "text_delta", text: "summary" },
        {
          type: "message_end",
          stop_reason: "end_turn",
          usage: { input_tokens: 100, output_tokens: 5 },
        },
      ],
    });

    const { agent } = makeAgent(provider, { maxOutputTokens: 8192 });
    const session = await agent.session();

    const si = getSessionInternals(session);
    const ai = getAgentInternals(agent);

    // Set up providerView with >10 assistant turns
    const history = buildHistory(15);
    si.providerView.length = 0;
    for (const m of history) si.providerView.push(m);
    // Also set fullHistory length for comparison
    si.fullHistory.length = 0;
    for (const m of history) si.fullHistory.push(m);

    si.lastUsage = { input_tokens: 161_000, output_tokens: 500, cache_read_tokens: 0, cache_creation_tokens: 0 };

    const fullHistoryLengthBefore = si.fullHistory.length;

    const result = await maybeCompact(si, ai, new AbortController().signal);
    expect(result).toBe(true);

    // providerView should have shrunk
    expect(si.providerView.length).toBeLessThan(history.length);

    // fullHistory unchanged
    expect(si.fullHistory.length).toBe(fullHistoryLengthBefore);

    // lastCompactionInfo populated
    expect(si.lastCompactionInfo).toBeDefined();
    expect(si.lastCompactionInfo!.type).toBe("compaction");
    expect(si.lastCompactionInfo!.messages_before).toBe(history.length);
    expect(si.lastCompactionInfo!.strategy).toBe("default-keep-recent-10");
    expect(si.lastCompactionInfo!.tokens_before).toBe(161_000);
    expect(si.lastCompactionInfo!.tokens_after).toBe(0); // unknown until next response
    // The summarization call's usage is surfaced for cost accounting.
    expect(si.lastCompactionInfo!.summary_usage).toEqual({ input_tokens: 100, output_tokens: 5 });

    await agent.close();
  });

  it("triggers on cache-heavy usage where input_tokens is the cache-inclusive total", async () => {
    // Steady-state cached session: almost all of the prompt is cache reads.
    // Providers normalize input_tokens to the cache-inclusive total, so the
    // 80% trigger must fire on input_tokens alone.
    const provider = new MockProvider();
    provider.enqueue({
      events: [
        { type: "message_start", model: "test-model" },
        { type: "text_delta", text: "summary" },
        {
          type: "message_end",
          stop_reason: "end_turn",
          usage: { input_tokens: 100, output_tokens: 5 },
        },
      ],
    });

    const { agent } = makeAgent(provider, { maxOutputTokens: 8192 });
    const session = await agent.session();

    const si = getSessionInternals(session);
    const ai = getAgentInternals(agent);

    const history = buildHistory(15);
    si.providerView.length = 0;
    for (const m of history) si.providerView.push(m);

    // 161_000 total prompt, 159_000 of it cached reads; input alone exceeds 160_000.
    si.lastUsage = { input_tokens: 161_000, output_tokens: 500, cache_read_tokens: 159_000, cache_creation_tokens: 0 };

    const result = await maybeCompact(si, ai, new AbortController().signal);
    expect(result).toBe(true);
    expect(si.providerView.length).toBeLessThan(history.length);

    await agent.close();
  });

  it("returns false and emits no event when above threshold but defaultCompaction is a no-op (≤10 turns)", async () => {
    // defaultCompaction is a no-op when there are ≤10 assistant turns (nothing to compact).
    // Even though usage is above 80%, maybeCompact must return false so the loop emits no CompactionEvent.
    const provider = new MockProvider();
    // maxOutputTokens = 8192; contextWindow = 200_000; threshold = 160_000
    // Input 161_000 exceeds the 160_000 threshold.
    const { agent } = makeAgent(provider, { maxOutputTokens: 8192 });
    const session = await agent.session();

    const si = getSessionInternals(session);
    const ai = getAgentInternals(agent);

    // Only 5 assistant turns — defaultCompaction returns messages unchanged
    const history = buildHistory(5);
    si.providerView.length = 0;
    for (const m of history) si.providerView.push(m);

    si.lastUsage = { input_tokens: 161_000, output_tokens: 500, cache_read_tokens: 0, cache_creation_tokens: 0 };

    const result = await maybeCompact(si, ai, new AbortController().signal);
    expect(result).toBe(false);
    // No compaction info should be stashed
    expect(si.lastCompactionInfo).toBeUndefined();
    // providerView unchanged
    expect(si.providerView.length).toBe(history.length);

    await agent.close();
  });
});

// ---------------------------------------------------------------------------
// runForcedCompaction
// ---------------------------------------------------------------------------

describe("runForcedCompaction", () => {
  it("runs compaction unconditionally even when threshold is not crossed", async () => {
    const provider = new MockProvider();
    // Script the summary response (needs >10 assistant turns)
    provider.enqueue({
      events: [
        { type: "message_start", model: "test-model" },
        { type: "text_delta", text: "forced summary" },
        {
          type: "message_end",
          stop_reason: "end_turn",
          usage: { input_tokens: 50, output_tokens: 5 },
        },
      ],
    });

    const { agent } = makeAgent(provider);
    const session = await agent.session();

    const si = getSessionInternals(session);
    const ai = getAgentInternals(agent);

    // Well below threshold
    si.lastUsage = { input_tokens: 1000, output_tokens: 50, cache_read_tokens: 0, cache_creation_tokens: 0 };

    const history = buildHistory(15);
    si.providerView.length = 0;
    for (const m of history) si.providerView.push(m);
    si.fullHistory.length = 0;
    for (const m of history) si.fullHistory.push(m);

    const fullHistoryLengthBefore = si.fullHistory.length;

    await runForcedCompaction(si, ai, new AbortController().signal);

    // providerView shrank
    expect(si.providerView.length).toBeLessThan(history.length);
    // fullHistory unchanged
    expect(si.fullHistory.length).toBe(fullHistoryLengthBefore);
    // lastCompactionInfo set
    expect(si.lastCompactionInfo).toBeDefined();
    expect(si.lastCompactionInfo!.messages_before).toBe(history.length);

    await agent.close();
  });

  it("runs with no prior usage (lastUsage undefined)", async () => {
    const provider = new MockProvider();
    provider.enqueue({
      events: [
        { type: "message_start", model: "test-model" },
        { type: "text_delta", text: "summary" },
        {
          type: "message_end",
          stop_reason: "end_turn",
          usage: { input_tokens: 50, output_tokens: 5 },
        },
      ],
    });

    const { agent } = makeAgent(provider);
    const session = await agent.session();

    const si = getSessionInternals(session);
    const ai = getAgentInternals(agent);

    // lastUsage undefined — forced should still run
    expect(si.lastUsage).toBeUndefined();

    const history = buildHistory(15);
    si.providerView.length = 0;
    for (const m of history) si.providerView.push(m);

    await runForcedCompaction(si, ai, new AbortController().signal);

    expect(si.providerView.length).toBeLessThan(history.length);
    expect(si.lastCompactionInfo!.tokens_before).toBe(0); // 0 when no prior usage

    await agent.close();
  });
});

// ---------------------------------------------------------------------------
// PreCompact hook
// ---------------------------------------------------------------------------

describe("PreCompact hook", () => {
  it("fires with 'threshold' trigger from maybeCompact and stashes hook errors", async () => {
    const provider = new MockProvider();
    provider.enqueue({
      events: [
        { type: "message_start", model: "test-model" },
        { type: "text_delta", text: "summary" },
        { type: "message_end", stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 5 } },
      ],
    });
    const seen: Array<{ trigger: string; messages_before: number; tokens_before: number }> = [];
    const { agent } = makeAgent(provider, {
      maxOutputTokens: 8192,
      hooks: { preCompact: [
        { hook: (input) => { seen.push(input); } },
        { hook: () => { throw new Error("pc boom"); } },
      ] },
    });
    const session = await agent.session();
    const si = getSessionInternals(session);
    const ai = getAgentInternals(agent);

    const history = buildHistory(15);
    si.providerView.length = 0;
    for (const m of history) si.providerView.push(m);
    si.lastUsage = { input_tokens: 161_000, output_tokens: 500, cache_read_tokens: 0, cache_creation_tokens: 0 };

    const result = await maybeCompact(si, ai, new AbortController().signal);
    expect(result).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.trigger).toBe("threshold");
    expect(seen[0]!.messages_before).toBe(history.length);
    expect(seen[0]!.tokens_before).toBe(161_000);
    expect(si.lastCompactionHookErrors![0]!.hook_event).toBe("PreCompact");
    expect(si.lastCompactionHookErrors![0]!.message).toBe("pc boom");

    await agent.close();
  });

  it("fires with 'forced' trigger from runForcedCompaction", async () => {
    const provider = new MockProvider();
    provider.enqueue({
      events: [
        { type: "message_start", model: "test-model" },
        { type: "text_delta", text: "forced summary" },
        { type: "message_end", stop_reason: "end_turn", usage: { input_tokens: 50, output_tokens: 5 } },
      ],
    });
    const seen: Array<{ trigger: string }> = [];
    const { agent } = makeAgent(provider, {
      hooks: { preCompact: [{ hook: (input) => { seen.push(input); } }] },
    });
    const session = await agent.session();
    const si = getSessionInternals(session);
    const ai = getAgentInternals(agent);
    si.lastUsage = { input_tokens: 1000, output_tokens: 50, cache_read_tokens: 0, cache_creation_tokens: 0 };
    const history = buildHistory(15);
    si.providerView.length = 0;
    for (const m of history) si.providerView.push(m);

    await runForcedCompaction(si, ai, new AbortController().signal);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.trigger).toBe("forced");
    expect(si.lastCompactionHookErrors).toEqual([]); // no hook errors

    await agent.close();
  });

  it("does not fire when the threshold is not crossed", async () => {
    const provider = new MockProvider();
    let fired = false;
    const { agent } = makeAgent(provider, {
      maxOutputTokens: 8192,
      hooks: { preCompact: [{ hook: () => { fired = true; } }] },
    });
    const session = await agent.session();
    const si = getSessionInternals(session);
    const ai = getAgentInternals(agent);
    si.lastUsage = { input_tokens: 1000, output_tokens: 50, cache_read_tokens: 0, cache_creation_tokens: 0 };

    const result = await maybeCompact(si, ai, new AbortController().signal);
    expect(result).toBe(false);
    expect(fired).toBe(false);

    await agent.close();
  });
});

// ---------------------------------------------------------------------------
// Override strategy
// ---------------------------------------------------------------------------

describe("compaction strategy override", () => {
  it("uses override strategy instead of defaultCompaction", async () => {
    const provider = new MockProvider();
    const singleMsg = makeMsg("user", "the only message");
    const overrideStrategy: CompactionStrategy = {
      id: "test-override",
      async compact(_ctx: CompactionContext): Promise<Message[]> {
        return [singleMsg];
      },
    };

    const { agent } = makeAgent(provider, { compaction: overrideStrategy });
    const session = await agent.session();

    const si = getSessionInternals(session);
    const ai = getAgentInternals(agent);

    si.lastUsage = { input_tokens: 1000, output_tokens: 50, cache_read_tokens: 0, cache_creation_tokens: 0 };
    const history = buildHistory(5);
    si.providerView.length = 0;
    for (const m of history) si.providerView.push(m);

    await runForcedCompaction(si, ai, new AbortController().signal);

    expect(si.providerView.length).toBe(1);
    expect(si.providerView[0]).toBe(singleMsg);
    expect(si.lastCompactionInfo!.strategy).toBe("test-override");
    expect(si.lastCompactionInfo!.messages_before).toBe(history.length);
    expect(si.lastCompactionInfo!.messages_after).toBe(1);

    await agent.close();
  });
});

// ---------------------------------------------------------------------------
// Integration: maybeCompact triggered via runLoop
// ---------------------------------------------------------------------------

describe("runLoop — compaction trigger via high token usage", () => {
  it("emits CompactionEvent before turn 2 when usage crosses threshold after turn 1", async () => {
    // contextWindow = 200_000 (MockProvider default), threshold = 160_000
    // maxOutputTokens = 8192 fits inside the 20% headroom, so input threshold is 160_000.
    // We'll report input_tokens = 161_000 on turn 1.
    // For compaction to run, providerView needs >10 assistant messages.
    // But we only have the turn 1 assistant message in providerView when maybeCompact runs on turn 2.
    // So defaultCompaction won't actually compact (≤10 turns → returns unchanged).
    // We need an override strategy that runs unconditionally.

    const provider = new MockProvider();

    // Turn 1: end_turn with high usage
    provider.enqueue({
      events: [
        { type: "message_start", model: "test-model" },
        { type: "text_delta", text: "turn1" },
        {
          type: "message_end",
          stop_reason: "end_turn",
          usage: { input_tokens: 161_000, output_tokens: 500, cache_read_tokens: 0, cache_creation_tokens: 0 },
        },
      ],
    });

    // Turn 2 (after compaction): end_turn
    provider.enqueue({
      events: [
        { type: "message_start", model: "test-model" },
        { type: "text_delta", text: "turn2" },
        {
          type: "message_end",
          stop_reason: "end_turn",
          usage: { input_tokens: 5, output_tokens: 3, cache_read_tokens: 0, cache_creation_tokens: 0 },
        },
      ],
    });

    // Use an override strategy that always compacts (no provider call needed)
    const noop: CompactionStrategy = {
      id: "noop-test",
      async compact({ messages }) { return messages.slice(-1); }, // just keep last msg
    };

    const store = new InMemorySessionStore();
    const agent = new Agent({
      provider,
      model: "test-model",
      sessionStore: store,
      maxOutputTokens: 8192,
      compaction: noop,
      // Simulate a second prompt by using maxTurns = 1 to stop after turn 1
      // Actually we need 2 turns: turn 1 emits high usage, turn 2 sees compaction
      // We use a different approach: session.run fires turn 1, then session.run again
    });

    const session = await agent.session();

    // First run: high usage response
    const events1: import("./events.js").Event[] = [];
    for await (const ev of session.run("hello")) {
      events1.push(ev);
    }
    expect(events1.find(e => e.type === "result" && (e as import("./events.js").ResultEvent).subtype === "success")).toBeDefined();

    // Second run: threshold should trip at top of turn 1 in the second run
    const events2: import("./events.js").Event[] = [];
    for await (const ev of session.run("go again")) {
      events2.push(ev);
    }

    const compactionEvents = events2.filter(e => e.type === "compaction");
    expect(compactionEvents.length).toBe(1);

    const ce = compactionEvents[0] as import("./events.js").CompactionEvent;
    expect(ce.strategy).toBe("noop-test");

    // Compaction should appear before the assistant event in run 2
    const compIdx = events2.findIndex(e => e.type === "compaction");
    const asstIdx = events2.findIndex(e => e.type === "assistant");
    expect(compIdx).toBeGreaterThanOrEqual(0);
    expect(compIdx).toBeLessThan(asstIdx);

    await agent.close();
  });
});

// ---------------------------------------------------------------------------
// Integration: ContextLengthError recovery emits CompactionEvent
// ---------------------------------------------------------------------------

describe("runLoop — ContextLengthError recovery emits CompactionEvent", () => {
  it("emits CompactionEvent after ContextLengthError before retry assistant message", async () => {
    const { ContextLengthError } = await import("./errors.js");
    const provider = new MockProvider();

    // Turn 1: throws ContextLengthError immediately
    provider.enqueue({
      events: [],
      throwBefore: new ContextLengthError("context too long"),
    });

    // Turn 1 retry (after compaction): end_turn success
    provider.enqueue({
      events: [
        { type: "message_start", model: "test-model" },
        { type: "text_delta", text: "recovered" },
        {
          type: "message_end",
          stop_reason: "end_turn",
          usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 },
        },
      ],
    });

    // Use an override strategy that always compacts without calling provider.
    // It must actually change the view — an unchanged view is treated as a
    // no-op and the ContextLengthError is rethrown instead of retried.
    const noop: CompactionStrategy = {
      id: "noop-recovery",
      async compact() {
        return [makeMsg("user", "condensed")];
      },
    };

    const store = new InMemorySessionStore();
    const agent = new Agent({
      provider,
      model: "test-model",
      sessionStore: store,
      compaction: noop,
    });
    const session = await agent.session();

    const events: import("./events.js").Event[] = [];
    for await (const ev of session.run("hi")) {
      events.push(ev);
    }

    const types = events.map(e => e.type);

    // Should contain a compaction event
    expect(types).toContain("compaction");

    // CompactionEvent should precede AssistantEvent
    const compIdx = types.indexOf("compaction");
    const asstIdx = types.indexOf("assistant");
    expect(compIdx).toBeGreaterThanOrEqual(0);
    expect(compIdx).toBeLessThan(asstIdx);

    // Result should be success (recovered)
    const resultEvent = events.find(e => e.type === "result") as import("./events.js").ResultEvent | undefined;
    expect(resultEvent).toBeDefined();
    expect(resultEvent!.subtype).toBe("success");

    // The assistant message should have the recovered text
    const asstEvent = events.find(e => e.type === "assistant") as import("./events.js").AssistantEvent | undefined;
    expect(asstEvent).toBeDefined();
    const textBlock = asstEvent!.message.content.find(b => b.type === "text");
    expect((textBlock as { text: string } | undefined)?.text).toBe("recovered");

    await agent.close();
  });

  it("re-injects skill listing and invoked skill bodies into the retry request", async () => {
    const { ContextLengthError } = await import("./errors.js");
    const provider = new MockProvider();

    // Turn 1: context overflow
    provider.enqueue({
      events: [],
      throwBefore: new ContextLengthError("context too long"),
    });

    // Retry: only matches when the re-injected skill context is in the request.
    // Without re-injection the run falls back to an empty cursor queue and errors.
    provider.enqueueFor(
      (req) =>
        req.messages.some(m =>
          m.content.some(b => b.type === "text" && b.text.includes("skill_listing")),
        ) &&
        req.messages.some(m =>
          m.content.some(b => b.type === "text" && b.text.includes("FOO SKILL BODY")),
        ),
      {
        events: [
          { type: "message_start", model: "test-model" },
          { type: "text_delta", text: "recovered with skills" },
          {
            type: "message_end",
            stop_reason: "end_turn",
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        ],
      },
    );

    const changing: CompactionStrategy = {
      id: "shrink",
      async compact() {
        return [makeMsg("user", "condensed")];
      },
    };

    const store = new InMemorySessionStore();
    const agent = new Agent({ provider, model: "test-model", sessionStore: store, compaction: changing });
    const session = await agent.session();

    const si = getSessionInternals(session);
    const ai = getAgentInternals(agent);
    ai.skillListingText = "foo: does foo things";
    si.invokedSkills.push({ name: "foo", substitutedBody: "FOO SKILL BODY", invokedAt: 0 });

    const events: import("./events.js").Event[] = [];
    for await (const ev of session.run("hi")) {
      events.push(ev);
    }

    const resultEvent = events.find(e => e.type === "result") as import("./events.js").ResultEvent | undefined;
    expect(resultEvent?.subtype).toBe("success");
    expect(events.some(e => e.type === "compaction")).toBe(true);

    await agent.close();
  });

  it("rethrows ContextLengthError without re-sending when forced compaction is a no-op", async () => {
    const { ContextLengthError } = await import("./errors.js");
    const provider = new MockProvider();

    // Exactly one script: the overflow. defaultCompaction on a 1-message view
    // (fewer than 10 assistant turns) returns it unchanged, so the loop must
    // NOT make a second provider call — a re-send would hit the empty queue
    // and surface "no script enqueued" instead of ContextLengthError.
    provider.enqueue({
      events: [],
      throwBefore: new ContextLengthError("context too long"),
    });

    const store = new InMemorySessionStore();
    const agent = new Agent({ provider, model: "test-model", sessionStore: store });
    const session = await agent.session();

    const events: import("./events.js").Event[] = [];
    for await (const ev of session.run("hi")) {
      events.push(ev);
    }

    // No CompactionEvent for the no-op
    expect(events.some(e => e.type === "compaction")).toBe(false);

    // The original ContextLengthError surfaces
    const errorEvent = events.find(e => e.type === "error") as import("./events.js").ErrorEvent | undefined;
    expect(errorEvent).toBeDefined();
    expect(errorEvent!.error.name).toBe("ContextLengthError");

    const resultEvent = events.find(e => e.type === "result") as import("./events.js").ResultEvent | undefined;
    expect(resultEvent?.subtype).toBe("error");

    await agent.close();
  });
});

// ---------------------------------------------------------------------------
// Context overflow recovery
// ---------------------------------------------------------------------------

describe("context overflow recovery", () => {
  it("drops the older part when it is too large to summarize", async () => {
    const { ContextLengthError } = await import("./errors.js");
    const provider = new MockProvider();
    provider.enqueue({ events: [], throwBefore: new ContextLengthError("too long") });
    const msgs = buildHistory(15);
    const result = await defaultCompaction.compact({
      messages: msgs,
      provider,
      model: "test-model",
      signal: new AbortController().signal,
    });
    const recent = lastNTurnBoundaries(msgs, 10);
    expect(result.length).toBe(1 + recent.length);
    const head = result[0]!.content[0] as { text: string };
    expect(head.text).toContain("earlier messages were dropped");
  });

  it("still fails on a summary error that is not an overflow", async () => {
    const { ProviderError } = await import("./errors.js");
    const provider = new MockProvider();
    provider.enqueue({ events: [], throwBefore: new ProviderError("boom", { retryable: false }) });
    await expect(defaultCompaction.compact({
      messages: buildHistory(15),
      provider,
      model: "test-model",
      signal: new AbortController().signal,
    })).rejects.toThrow("boom");
  });

  it("does not persist an empty assistant message", async () => {
    const provider = new MockProvider();
    provider.enqueue({
      events: [
        { type: "message_start", model: "test-model" },
        { type: "message_end", stop_reason: "error", usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 } },
      ],
    });
    const { agent } = makeAgent(provider);
    const sess = await agent.session();
    for await (const _ of sess.run("hi")) { /* drain */ }
    const si = getSessionInternals(sess);
    expect(si.fullHistory.map((m) => m.role)).toEqual(["user"]);
    expect(si.providerView.some((m) => m.role === "assistant")).toBe(false);
    await agent.close();
  });
});
