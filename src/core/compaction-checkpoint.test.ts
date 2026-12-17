/**
 * A compaction survives a resume (compaction-checkpoint.ts). Incident 2026-12-17: a room thread compacted in memory on
 * every run, but each new run resumed the full transcript on its first request until it passed the model's 1M window
 * and every later message failed with MiniMax "context window exceeds limit (2013)".
 */

import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Agent } from "./agent.js";
import { MockProvider } from "./_test-mock-provider.js";
import { SqliteSessionStore } from "../sessions/sqlite.js";
import { getSessionInternals } from "./session.js";
import {
  COMPACTION_META_KEY,
  LAST_INPUT_TOKENS_META_KEY,
  buildCheckpoint,
  restoreSession,
} from "./compaction-checkpoint.js";
import { summarizableTail } from "./compaction.js";
import type { CompactionStrategy } from "./compaction.js";
import type { Message } from "./types.js";
import type { ProviderRequest } from "../providers/base.js";
import type { StoredMessage } from "../sessions/store.js";

class RecordingProvider extends MockProvider {
  readonly requests: ProviderRequest[] = [];
  override async *stream(req: ProviderRequest) {
    // The loop passes its live view, which grows after the call; keep what was sent.
    this.requests.push({ ...req, messages: req.messages.slice() });
    yield* super.stream(req);
  }
}

const text = (role: "user" | "assistant", t: string): Message => ({ role, content: [{ type: "text", text: t }] });
/** A run's user message carries an <env> block before the prompt; the prompt is the last block. */
const lastText = (m: Message): string => (m.content.at(-1) as { text: string }).text;

function endTurn(inputTokens: number, reply = "ok") {
  return {
    events: [
      { type: "message_start" as const, model: "test-model" as const },
      { type: "text_delta" as const, text: reply },
      {
        type: "message_end" as const,
        stop_reason: "end_turn" as const,
        usage: { input_tokens: inputTokens, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 },
      },
    ],
  };
}

/** Keeps a summary marker plus the last message: deterministic, no provider call. */
const keepLast: CompactionStrategy = {
  id: "keep-last-test",
  async compact({ messages }) {
    return [text("user", "<summary>"), ...messages.slice(-1)];
  },
};

const dirs: string[] = [];
function sqlitePath(): string {
  const dir = mkdtempSync(join(tmpdir(), "privos-ckpt-"));
  dirs.push(dir);
  return join(dir, "sessions.db");
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function drain(it: AsyncIterable<unknown>) {
  for await (const _ of it) { /* consume */ }
}

function agentOn(path: string, provider: MockProvider, compaction?: CompactionStrategy) {
  return new Agent({
    provider,
    model: "test-model",
    sessionStore: new SqliteSessionStore({ databasePath: path }),
    maxOutputTokens: 8192,
    ...(compaction && { compaction }),
  });
}

describe("compaction checkpoint across a resume", () => {
  it("a new Agent resumes the compacted view plus what was stored after it, not the transcript", async () => {
    const path = sqlitePath();
    const p1 = new RecordingProvider();
    p1.enqueue(endTurn(170_000)); // run 1 ends over the 160k threshold
    p1.enqueue(endTurn(50)); // run 2, after compaction
    const a1 = agentOn(path, p1, keepLast);
    const s1 = await a1.session();
    await drain(s1.run("first"));
    await drain(s1.run("second")); // compacts at the top of its first turn and saves the view
    const id = s1.id;
    await a1.close();

    const p2 = new RecordingProvider();
    p2.enqueue(endTurn(60));
    const a2 = agentOn(path, p2, keepLast);
    const s2 = await a2.session({ id });
    const si = getSessionInternals(s2);
    // Transcript intact (AC5), view compacted (AC1).
    expect(si.fullHistory.map((m) => lastText(m))).toEqual(["first", "ok", "second", "ok"]);
    expect(si.providerView.map((m) => lastText(m))).toEqual(["<summary>", "second", "ok"]);
    await drain(s2.run("third"));
    expect(p2.requests[0]!.messages.length).toBe(4); // summary, second, ok, third
    await a2.close();
  });

  it("ignores a checkpoint after a rewind reused its seq, and replays the transcript", async () => {
    const path = sqlitePath();
    const p1 = new RecordingProvider();
    p1.enqueue(endTurn(170_000));
    p1.enqueue(endTurn(50));
    const a1 = agentOn(path, p1, keepLast);
    const s1 = await a1.session();
    await drain(s1.run("first"));
    await drain(s1.run("second"));
    const id = s1.id;
    await a1.close();

    // Rewind the way the sandbox does it (DELETE ... seq > N), then store new messages that reuse the seqs.
    const db = new Database(path);
    db.run("DELETE FROM messages WHERE session_id = ? AND seq > ?", [id, 2]);
    db.close();
    const store = new SqliteSessionStore({ databasePath: path });
    await store.appendMessages(id, [text("user", "rewritten"), text("assistant", "new answer")]);
    const record = await store.load(id);
    const stored = await store.loadMessages(id);
    await store.close();

    expect(record!.meta[COMPACTION_META_KEY]).toBeDefined();
    const { providerView } = restoreSession(record!.meta, stored);
    expect(providerView.map((m) => lastText(m))).toEqual(["first", "ok", "rewritten", "new answer"]);
  });

  it("compacts before the first request of a resumed session that never measured its size (no-tool thread)", async () => {
    const path = sqlitePath();
    const store = new SqliteSessionStore({ databasePath: path });
    const { id } = await store.create({});
    // 12 plain Q&A turns, ~480k characters: well past the 160k-token threshold by the high estimate.
    const big = "x".repeat(40_000);
    for (let i = 0; i < 12; i++) await store.appendMessages(id, [text("user", `q${i} ${big}`), text("assistant", `a${i}`)]);
    await store.close();

    const p = new RecordingProvider();
    p.enqueue(endTurn(500, "summary of q0..q1")); // defaultCompaction's summary request
    p.enqueue(endTurn(800, "answer"));
    const a = agentOn(path, p);
    const s = await a.session({ id });
    const events: Array<{ type: string }> = [];
    for await (const ev of s.run("new question")) events.push(ev as { type: string });

    expect(events.findIndex((e) => e.type === "compaction")).toBeLessThan(events.findIndex((e) => e.type === "assistant"));
    const main = p.requests[1]!;
    expect(main.messages.length).toBeLessThan(26); // not the 24 stored + prompt replayed whole
    const saved = (await a.session({ id })).meta[COMPACTION_META_KEY];
    expect(saved).toBeDefined();
    await a.close();
  });

  it("saves the measured size of the last request for the next resume", async () => {
    const path = sqlitePath();
    const p = new RecordingProvider();
    p.enqueue(endTurn(1234));
    const a = agentOn(path, p);
    const s = await a.session();
    await drain(s.run("hi"));
    const store = new SqliteSessionStore({ databasePath: path });
    expect((await store.load(s.id))!.meta[LAST_INPUT_TOKENS_META_KEY]).toBe(1234);
    await store.close();
    await a.close();
  });
});

describe("restoreSession", () => {
  const stored = (msgs: Message[]): StoredMessage[] =>
    msgs.map((message, i) => ({ seq: i + 1, appended_at: `2026-12-17T00:00:0${i}.000Z`, message }));
  const transcript = stored([text("user", "a"), text("assistant", "b"), text("user", "c"), text("assistant", "d")]);

  it("replays in full when the checkpoint is malformed, and never throws", () => {
    for (const bad of [{ v: 2 }, { v: 1, afterSeq: "2", afterFingerprint: "x", view: [] }, { v: 1, afterSeq: 2, afterFingerprint: "x", view: "no" }, "junk", null]) {
      expect(restoreSession({ [COMPACTION_META_KEY]: bad }, transcript).providerView).toHaveLength(4);
    }
  });

  it("uses the measured size only while it describes the view; otherwise estimates", () => {
    const checkpoint = buildCheckpoint(transcript[1]!, [text("user", "<summary>")]);
    expect(restoreSession({ [COMPACTION_META_KEY]: checkpoint, [LAST_INPUT_TOKENS_META_KEY]: 777 }, transcript).lastUsage?.input_tokens).toBe(777);
    // A checkpoint that no longer matches: the measured size belonged to the compacted view, so estimate the replay.
    const stale = { ...checkpoint, afterFingerprint: "gone" };
    const restored = restoreSession({ [COMPACTION_META_KEY]: stale, [LAST_INPUT_TOKENS_META_KEY]: 777 }, transcript);
    expect(restored.providerView).toHaveLength(4);
    expect(restored.lastUsage?.input_tokens).not.toBe(777);
    expect(restoreSession({}, []).lastUsage).toBeUndefined();
  });
});

describe("summarizableTail", () => {
  const turn = (i: number, chars: number): Message[] => [
    text("user", `u${i} ${"y".repeat(chars)}`),
    { role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "Read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: "r" }] },
    text("assistant", `a${i}`),
  ];

  it("keeps a part that fits as it is", () => {
    const older = turn(0, 10);
    expect(summarizableTail(older, 200_000)).toEqual({ part: older, dropped: 0 });
  });

  it("cuts an oversized part at a turn start, within 80% of the window, never between a tool call and its result", () => {
    const older = Array.from({ length: 10 }, (_, i) => turn(i, 100_000)).flat(); // ~400k tokens by the estimate
    const { part, dropped } = summarizableTail(older, 200_000);
    expect(dropped).toBeGreaterThan(0);
    expect(part[0]!.role).toBe("user");
    expect(part[0]!.content.some((b) => b.type === "tool_result")).toBe(false);
    expect(JSON.stringify(part).length / 2.5).toBeLessThanOrEqual(160_000);
  });

  it("drops everything when not even the last turn fits", () => {
    const older = turn(0, 1_000_000);
    expect(summarizableTail(older, 200_000)).toEqual({ part: [], dropped: older.length });
  });
});
