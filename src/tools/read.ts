import fs from "node:fs";
import path from "node:path";
import { createReadStream } from "node:fs";
import type { Tool, ToolContext, ToolResult } from "./base.js";
import { ToolExecutionError } from "../core/errors.js";
import { resolvePath, canonicalizePath, formatNumberedLines } from "./_helpers.js";

export interface ReadInput {
  file_path: string;
  offset?: number;
  limit?: number;
}

const SCHEMA = {
  type: "object" as const,
  properties: {
    file_path: { type: "string", description: "Absolute or relative path to the file." },
    offset: { type: "number", description: "1-indexed line to start at. Defaults to 1." },
    limit: { type: "number", description: "Maximum number of lines to read. Defaults to 2000." },
  },
  required: ["file_path"],
};

// Extensions that map to images (returned as image content blocks).
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
// Extensions that are known binary — return error instead of garbled text.
const BINARY_EXTS = new Set([".exe", ".so", ".dylib", ".o", ".a", ".zip", ".tar", ".gz", ".pdf"]);
// Image media types by extension.
const IMAGE_MEDIA: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

// Device paths to block (prefix-based deny list).
const DEVICE_PREFIXES = ["/dev/zero", "/dev/random", "/dev/urandom", "/dev/stdin", "/dev/stdout", "/dev/stderr", "/proc/"];

const LARGE_FILE_THRESHOLD = 1024 * 1024; // 1 MiB
const MAX_IMAGE_SIZE = 5 * 1024 * 1024; // 5 MiB
const BINARY_DETECT_BYTES = 8192;
// Lines are shown whole; cap the whole result so a single Read can't flood the
// model's context. A result that stops early says where to continue.
const MAX_TOTAL_OUTPUT = 400_000;

function isDevicePath(absPath: string): boolean {
  return DEVICE_PREFIXES.some(prefix => absPath.startsWith(prefix));
}

function detectNullBytes(buf: Buffer): boolean {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * Fit numbered output into MAX_TOTAL_OUTPUT and say where the file goes on.
 * `firstLine` is the number of the first line shown, `shownLines` how many lines
 * `formatted` holds, `totalLines` how many the file has, `firstLineChars` how long the
 * first line is in the file (the page text may stop inside it).
 */
function finishOutput(
  formatted: string,
  firstLine: number,
  shownLines: number,
  totalLines: number,
  firstLineChars: number,
): string {
  let out = formatted;
  let lastShown = firstLine + shownLines - 1;
  if (out.length > MAX_TOTAL_OUTPUT) {
    const cut = out.lastIndexOf("\n", MAX_TOTAL_OUTPUT);
    if (cut > 0) {
      out = out.slice(0, cut);
      lastShown = firstLine + (out.match(/\n/g)?.length ?? 0);
    } else {
      // The first line alone is longer than one Read can show.
      const shownChars = MAX_TOTAL_OUTPUT - out.indexOf("\t") - 1;
      const after = totalLines - firstLine;
      return out.slice(0, MAX_TOTAL_OUTPUT) +
        `\n… line ${firstLine} has ${firstLineChars} characters, more than one Read can show (${shownChars} shown); ` +
        `print the rest of it in parts with Bash.` +
        (after > 0 ? ` ${after} more lines after it; continue with offset=${firstLine + 1}` : "");
    }
  }
  const more = totalLines - lastShown;
  return more > 0 ? `${out}\n… ${more} more lines; continue with offset=${lastShown + 1}` : out;
}

interface StreamReadResult {
  content: string;
  /** Lines in the whole file. */
  totalLines: number;
  /** Characters in the first line of the page, counted whole even where `content` stops early. */
  firstLineChars: number;
}

const NL = 0x0a;
// Bytes of page text kept: enough for MAX_TOTAL_OUTPUT characters at 4 bytes each.
const PAGE_BYTE_CAP = MAX_TOTAL_OUTPUT * 4 + 8;

/** Length, as a JS string, of the UTF-8 text in buf[start, end): a 4-byte sequence is 2 units. */
function countUtf8Chars(buf: Buffer, start: number, end: number): number {
  let n = 0;
  for (let i = start; i < end; i++) {
    const b = buf[i]!;
    if ((b & 0xc0) !== 0x80) n += b >= 0xf0 ? 2 : 1;
  }
  return n;
}

/**
 * Read lines [startLine, startLine+limit) from a stream, 1-indexed, and count the file's lines.
 * Works on bytes: lines outside the page are only counted, and page text stops at
 * PAGE_BYTE_CAP, so a long stretch without a newline costs linear time and no memory.
 */
async function readLinesStream(
  absPath: string,
  startLine: number,
  limit: number,
  signal: AbortSignal,
): Promise<StreamReadResult> {
  return new Promise((resolve, reject) => {
    const lines: string[] = [];
    let lineNum = 0; // completed lines
    let open = false; // bytes seen since the last newline
    let cur: Buffer[] = [];
    let stored = 0;
    let firstLineChars = 0;

    const inPage = () => lineNum + 1 >= startLine && lines.length < limit;
    const endLine = () => {
      if (inPage() && (cur.length > 0 || stored < PAGE_BYTE_CAP)) lines.push(Buffer.concat(cur).toString("utf8"));
      cur = [];
      lineNum++;
      open = false;
    };

    const stream = createReadStream(absPath);

    const onAbort = () => {
      stream.destroy();
      reject(new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });

    stream.on("data", (chunk: Buffer) => {
      let pos = 0;
      while (pos < chunk.length) {
        const nl = chunk.indexOf(NL, pos);
        const end = nl === -1 ? chunk.length : nl;
        if (end > pos) open = true;
        if (inPage()) {
          if (lineNum + 1 === startLine) firstLineChars += countUtf8Chars(chunk, pos, end);
          const take = Math.min(end - pos, PAGE_BYTE_CAP - stored);
          if (take > 0) {
            cur.push(Buffer.from(chunk.subarray(pos, pos + take)));
            stored += take;
          }
        }
        if (nl === -1) break;
        endLine();
        pos = nl + 1;
      }
    });

    stream.on("error", (err) => {
      signal.removeEventListener("abort", onAbort);
      reject(err);
    });

    stream.on("close", () => {
      signal.removeEventListener("abort", onAbort);
      // A last line without a trailing newline.
      if (open) endLine();
      resolve({ content: lines.join("\n"), totalLines: lineNum, firstLineChars });
    });
  });
}

export class ReadTool implements Tool<ReadInput> {
  readonly name = "Read";
  readonly description =
    "Reads a file from the local filesystem. Supports text and images (PNG/JPEG/GIF/WebP). " +
    "Use absolute paths or paths relative to the working directory. By default reads up " +
    "to 2000 lines from the start; use 'offset' (1-indexed) and 'limit' for larger files. " +
    "Lines are shown whole. One call shows at most 400,000 characters; a result that stops before " +
    "the end of the file ends with how many lines follow and the offset to continue with. " +
    "Always Read a file before Editing it.";
  readonly input_schema = SCHEMA;
  readonly scope = "read" as const;
  readonly parallelSafe = true;

  validate(raw: Record<string, unknown>): ReadInput {
    if (typeof raw.file_path !== "string" || raw.file_path.trim() === "") {
      throw new ToolExecutionError("file_path must be a non-empty string", { tool_name: this.name });
    }
    const offset = raw.offset !== undefined ? Number(raw.offset) : undefined;
    const limit = raw.limit !== undefined ? Number(raw.limit) : undefined;
    if (offset !== undefined && (!Number.isInteger(offset) || offset < 1)) {
      throw new ToolExecutionError("offset must be a positive integer (1-indexed)", { tool_name: this.name });
    }
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      throw new ToolExecutionError("limit must be a positive integer", { tool_name: this.name });
    }
    return { file_path: raw.file_path, offset, limit };
  }

  summarize(input: ReadInput): string {
    const relPath = input.file_path;
    const offset = input.offset ?? 1;
    const limit = input.limit ?? 2000;
    if (offset === 1 && limit === 2000) return `Read ${relPath}`;
    return `Read ${relPath} (lines ${offset}-${offset + limit - 1})`;
  }

  async execute(input: ReadInput, ctx: ToolContext): Promise<ToolResult> {
    if (ctx.signal.aborted) return error("Read aborted.", input, this);

    const absPath = resolvePath(input.file_path, ctx.cwd);
    const offset = input.offset ?? 1;
    const limit = input.limit ?? 2000;

    // Device-path guard. Canonicalize first so a symlink pointing at a device
    // (e.g. /tmp/x → /dev/stdin) can't bypass the deny list.
    if (isDevicePath(absPath) || isDevicePath(canonicalizePath(absPath))) {
      return {
        content: `Error: ${absPath} is a device path and cannot be read.`,
        summary: this.summarize(input),
        is_error: true,
      };
    }

    // Stat the file.
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(absPath);
    } catch (err: unknown) {
      const e = err as NodeJS.ErrnoException;
      if (e.code === "ENOENT") return error("File not found.", input, this);
      if (e.code === "EACCES") return error("Permission denied.", input, this);
      return error(`Cannot stat file: ${e.message}`, input, this);
    }

    if (stat.isDirectory()) return error("Path is a directory.", input, this);
    // FIFOs/sockets/etc. would otherwise stream forever or read as "<file is empty>".
    if (!stat.isFile()) return error("Path is not a regular file.", input, this);

    const ext = path.extname(absPath).toLowerCase();

    // Image branch.
    if (IMAGE_EXTS.has(ext)) {
      if (stat.size > MAX_IMAGE_SIZE) {
        return error(`Image file too large (${stat.size} bytes; max 5 MiB). Use Bash to inspect.`, input, this);
      }
      let imgBuf: Buffer;
      try {
        imgBuf = await fs.promises.readFile(absPath);
      } catch (err: unknown) {
        const e = err as NodeJS.ErrnoException;
        if (e.code === "EACCES") return error("Permission denied.", input, this);
        return error(`Cannot read file: ${e.message}`, input, this);
      }
      ctx.fileReadTracker.markRead(absPath);
      const data = imgBuf.toString("base64");
      const media_type = IMAGE_MEDIA[ext] ?? "image/png";
      const bytes = imgBuf.length;
      return {
        content: [{ type: "image", source: { type: "base64", media_type, data } }],
        summary: `Read image ${path.relative(ctx.cwd, absPath)} (${bytes}B)`,
      };
    }

    // Known binary extensions.
    if (BINARY_EXTS.has(ext)) {
      return error(`Binary file (${ext}). Use Bash to inspect binary files.`, input, this);
    }

    // Null-byte binary detection on first 8 KiB.
    if (stat.size > 0) {
      let fd: fs.promises.FileHandle;
      try {
        fd = await fs.promises.open(absPath, "r");
      } catch (err: unknown) {
        const e = err as NodeJS.ErrnoException;
        if (e.code === "EACCES") return error("Permission denied.", input, this);
        return error(`Cannot open file: ${e.message}`, input, this);
      }
      try {
        const sniffBuf = Buffer.alloc(Math.min(BINARY_DETECT_BYTES, stat.size));
        const { bytesRead } = await fd.read(sniffBuf, 0, sniffBuf.length, 0);
        // Sniff only the bytes actually read — a short read leaves the buffer
        // tail zero-filled, which would otherwise look like null bytes.
        if (detectNullBytes(sniffBuf.subarray(0, bytesRead))) {
          return error("Binary file (null bytes detected). Use Bash to inspect.", input, this);
        }
      } catch (err: unknown) {
        const e = err as NodeJS.ErrnoException;
        return error(`Cannot read file: ${e.message}`, input, this);
      } finally {
        await fd.close();
      }
    }

    // Empty file.
    if (stat.size === 0) {
      ctx.fileReadTracker.markRead(absPath);
      return {
        content: "<file is empty>",
        summary: this.summarize(input),
      };
    }

    // Read content.
    let rawLines: string;
    let totalLines: number;
    let firstLineChars: number;
    const useStreaming = offset > 1 || stat.size > LARGE_FILE_THRESHOLD;
    if (useStreaming) {
      let result: StreamReadResult;
      try {
        result = await readLinesStream(absPath, offset, limit, ctx.signal);
      } catch (err: unknown) {
        const e = err as NodeJS.ErrnoException;
        if ((e as Error).message === "aborted") return error("Read aborted.", input, this);
        if (e.code === "EACCES") return error("Permission denied.", input, this);
        return error(`Cannot read file: ${(e as Error).message}`, input, this);
      }
      // An offset past the last line yields no content. Report it explicitly
      // (and do NOT mark the file read) so the model doesn't mistake a
      // non-empty file for an empty one and overwrite it.
      if (result.content === "" && offset > result.totalLines) {
        return error(
          `offset ${offset} is beyond end of file (${result.totalLines} lines total).`,
          input,
          this,
        );
      }
      rawLines = result.content;
      totalLines = result.totalLines;
      firstLineChars = result.firstLineChars;
    } else {
      // Fast path: read whole file and slice.
      let text: string;
      try {
        text = await fs.promises.readFile(absPath, "utf8");
      } catch (err: unknown) {
        const e = err as NodeJS.ErrnoException;
        if (e.code === "EACCES") return error("Permission denied.", input, this);
        return error(`Cannot read file: ${e.message}`, input, this);
      }
      const allLines = text.split("\n");
      // Remove phantom trailing empty from trailing newline.
      if (allLines.at(-1) === "") allLines.pop();
      rawLines = allLines.slice(offset - 1, offset - 1 + limit).join("\n");
      totalLines = allLines.length;
      firstLineChars = allLines[offset - 1]?.length ?? 0;
    }

    ctx.fileReadTracker.markRead(absPath);

    if (rawLines === "") {
      return {
        content: "<file is empty>",
        summary: this.summarize(input),
      };
    }

    const shownLines = Math.min(limit, totalLines - offset + 1);
    const content = finishOutput(formatNumberedLines(rawLines, offset), offset, shownLines, totalLines, firstLineChars);

    return {
      content,
      summary: this.summarize(input),
    };
  }
}

function error(msg: string, input: ReadInput, tool: ReadTool): ToolResult {
  return { content: `Error: ${msg}`, summary: tool.summarize(input), is_error: true };
}
