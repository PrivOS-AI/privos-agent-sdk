/**
 * Compaction that survives a resume. A compaction rewrites only the in-memory provider view; the store keeps every
 * message. Without this, each resume replayed the whole transcript on its first request, so a long session sent its
 * full history every time until it no longer fit the window. The compacted view is saved in session meta next to the
 * stored message it ends on; a resume sends that view plus the messages stored after it. The transcript itself is
 * never rewritten.
 */

import { createHash } from "node:crypto";
import type { Message, Usage } from "./types.js";
import type { StoredMessage } from "../sessions/store.js";

/** Session meta key of the saved compacted view. */
export const COMPACTION_META_KEY = "privos.compaction";
/** Session meta key of the input tokens of the last request a run made. */
export const LAST_INPUT_TOKENS_META_KEY = "privos.lastInputTokens";

/**
 * Characters per token assumed when a resumed session has no measured size. Deliberately low (a high token count):
 * an overestimate only compacts a little early, an underestimate sends an oversized first request.
 */
const CHARS_PER_TOKEN_ESTIMATE = 2.5;

export interface CompactionCheckpoint {
  v: 1;
  /** Seq of the last stored message the view covers. */
  afterSeq: number;
  /** That message's identity: a rewind deletes it and reuses its seq, which this tells apart. */
  afterFingerprint: string;
  view: Message[];
}

export function messageFingerprint(stored: StoredMessage): string {
  const hash = createHash("sha256").update(JSON.stringify(stored.message)).digest("hex").slice(0, 32);
  return `${stored.appended_at}:${hash}`;
}

export function buildCheckpoint(last: StoredMessage, view: Message[]): CompactionCheckpoint {
  return { v: 1, afterSeq: last.seq, afterFingerprint: messageFingerprint(last), view: view.slice() };
}

/** Token estimate of a message list, high on purpose (see CHARS_PER_TOKEN_ESTIMATE). */
export function estimateTokens(messages: Message[]): number {
  return Math.ceil(JSON.stringify(messages).length / CHARS_PER_TOKEN_ESTIMATE);
}

/**
 * The provider view and starting usage of a resumed session. A checkpoint whose message is gone or changed (rewind,
 * truncation, another writer) is ignored and the transcript replays in full, as before checkpoints existed. The
 * usage lets the first request compact: the measured size of the last request when it still describes this view,
 * otherwise an estimate.
 */
export function restoreSession(
  meta: Record<string, unknown>,
  stored: StoredMessage[],
): { providerView: Message[]; lastUsage: Usage | undefined } {
  const full = stored.map((s) => s.message);
  if (stored.length === 0) return { providerView: full, lastUsage: undefined };

  const raw = meta[COMPACTION_META_KEY];
  const measured = meta[LAST_INPUT_TOKENS_META_KEY];
  let providerView = full;
  let checkpointHolds = raw === undefined;
  if (isCheckpoint(raw)) {
    const i = stored.findIndex((s) => s.seq === raw.afterSeq);
    if (i >= 0 && messageFingerprint(stored[i]!) === raw.afterFingerprint) {
      providerView = [...raw.view, ...full.slice(i + 1)];
      checkpointHolds = true;
    }
  }
  const inputTokens =
    checkpointHolds && typeof measured === "number" && Number.isFinite(measured) && measured > 0
      ? measured
      : estimateTokens(providerView);
  return { providerView, lastUsage: { input_tokens: inputTokens, output_tokens: 0 } };
}

function isCheckpoint(v: unknown): v is CompactionCheckpoint {
  const c = v as Partial<CompactionCheckpoint> | null;
  return (
    typeof c === "object" && c !== null && c.v === 1 && typeof c.afterSeq === "number" &&
    typeof c.afterFingerprint === "string" && Array.isArray(c.view)
  );
}
