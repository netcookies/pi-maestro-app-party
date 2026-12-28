import { createHash, randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { openHistoryFile, verifyHistoryHeader, type HistoryIdentity } from "./pi/pi-session-history.js";

export const MAX_LINE_BYTES = 4 * 1024 * 1024;
const READ_CHUNK = 512 * 1024;
const LF = 0x0a;

interface ByteRange { start: number; end: number }
interface Carry { start: number; bytes?: Buffer } // 无 bytes 表示超长行，丢弃至下一换行符
class SnapshotChanged extends Error {}

async function readExactly(fd: FileHandle, buffer: Buffer, length: number, position: number): Promise<void> {
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await fd.read(buffer, offset, length - offset, position + offset);
    if (bytesRead === 0) throw new SnapshotChanged("JSONL ended before its stat size");
    offset += bytesRead;
  }
}

// 按字节拆行，跨块和追加时保留一条残行，避免切断 UTF-8 字符。
async function scanLines(
  fd: FileHandle,
  start: number,
  end: number,
  visit: (bytes: Buffer, range: ByteRange) => boolean | void,
  previous?: Carry,
): Promise<{ carry?: Carry; skipped: number }> {
  let lineStart = previous?.start ?? start;
  let held = previous?.bytes;
  let length = held?.length ?? 0;
  let dropping = previous !== undefined && held === undefined;
  let skipped = 0;
  const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK, end - start));
  for (let position = start; position < end;) {
    const { bytesRead } = await fd.read(chunk, 0, Math.min(chunk.length, end - position), position);
    if (bytesRead === 0) throw new SnapshotChanged("JSONL ended before its stat size");
    const read = chunk.subarray(0, bytesRead);
    for (let from = 0; from < read.length;) {
      const newline = read.indexOf(LF, from);
      const segment = read.subarray(from, newline === -1 ? read.length : newline);
      const next = newline === -1 ? read.length : newline + 1;
      if (!dropping) {
        const size = length + segment.length;
        if (size > MAX_LINE_BYTES) {
          dropping = true;
          held = undefined;
          skipped++;
        } else if (newline !== -1 && length === 0) {
          if (visit(segment, { start: lineStart, end: position + next }) === false) return { skipped };
        } else {
          if (!held || held.length < size) {
            const nextBuffer = Buffer.allocUnsafe(Math.min(MAX_LINE_BYTES, Math.max(size, 2 * length)));
            held?.copy(nextBuffer, 0, 0, length);
            held = nextBuffer;
          }
          segment.copy(held, length);
          length = size;
          if (newline !== -1 && visit(held.subarray(0, length), { start: lineStart, end: position + next }) === false) return { skipped };
        }
      }
      if (newline !== -1) {
        lineStart = position + next;
        dropping = false;
        held = undefined;
        length = 0;
      }
      from = next;
    }
    position += bytesRead;
  }
  const carry = lineStart < end ? { start: lineStart, bytes: dropping ? undefined : Buffer.from(held!.subarray(0, length)) } : undefined;
  return { carry, skipped };
}

export type HistoryEntry = Record<string, unknown>;
type CountedEntry = HistoryEntry | null; // 与旧游标一致，带消息标记的坏行仍占一个序号

function decodeEntry(bytes: Buffer): CountedEntry | undefined {
  const line = bytes.toString("utf8");
  if (!line.trimStart().startsWith("{") || !/"type"\s*:\s*"(?:message|custom_message)"/.test(line)) return;
  try {
    const entry = JSON.parse(line) as HistoryEntry;
    if (entry.type === "message" || entry.type === "custom_message") return entry;
  } catch {
    if (line.includes('"type":"message"') || line.includes('"type":"custom_message"')) return null;
  }
}

export function toolToken(value: unknown, fallback = ""): string {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : fallback;
}

export function toolResultId(entry: CountedEntry): string {
  const message = entry?.type === "message" ? entry.message as HistoryEntry | undefined : undefined;
  return message?.role === "toolResult" ? toolToken(message.toolCallId) : "";
}

export async function visitHistoryEntries(
  fd: FileHandle, start: number, end: number, visit: (entry: CountedEntry, range: ByteRange) => boolean | void,
): Promise<number> {
  if (end <= start) return 0;
  const onLine = (bytes: Buffer, range: ByteRange) => {
    const entry = decodeEntry(bytes);
    if (entry !== undefined) return visit(entry, range);
  };
  const { carry, skipped } = await scanLines(fd, start, end, onLine);
  if (carry?.bytes) onLine(carry.bytes, { start: carry.start, end });
  return skipped;
}

const MAX_RANGES = 131_072; // 每个文件最多 2 MiB，每个偏移对占 16 字节
const RANGE_BLOCK = 512;
const MAX_TOOL_INDEX_BYTES = 4 * 1024 * 1024;

class MessageRanges {
  private blocks: Float64Array[] = [];
  private count = 0;
  stride = 1;

  private set(slot: number, start: number, end: number): void {
    const block = Math.floor(slot / RANGE_BLOCK);
    const data = (this.blocks[block] ??= new Float64Array(RANGE_BLOCK * 2));
    const offset = (slot % RANGE_BLOCK) * 2;
    data[offset] = start;
    data[offset + 1] = end;
  }

  get(index: number): ByteRange | undefined {
    const slot = index / this.stride;
    if (!Number.isInteger(slot) || slot >= this.count) return;
    const data = this.blocks[Math.floor(slot / RANGE_BLOCK)];
    const offset = (slot % RANGE_BLOCK) * 2;
    return { start: data[offset], end: data[offset + 1] };
  }

  add(index: number, { start, end }: ByteRange): void {
    if (index % this.stride !== 0) return;
    if (this.count === MAX_RANGES) {
      // 超长文件改用等距检查点，保留原消息序号。
      for (let slot = 0; slot < this.count / 2; slot++) {
        const range = this.get(slot * 2 * this.stride)!;
        this.set(slot, range.start, range.end);
      }
      this.count /= 2;
      this.blocks.length = Math.ceil(this.count / RANGE_BLOCK);
      this.stride *= 2;
      if (index % this.stride !== 0) return;
    }
    this.set(this.count++, start, end);
  }
}

export class PagerIndex {
  private ranges = new MessageRanges();
  private firstResults = new Map<string, number>();
  private remainingToolBytes = MAX_TOOL_INDEX_BYTES;
  private toolOverflow = false;
  private committedEntries = 0;
  private carry?: Carry;
  private provisional?: { start: number; toolId: string; valid: boolean };
  size = 0;
  generation = "";
  anchorGeneration = "";

  get totalEntries(): number { return this.committedEntries + Number(this.provisional !== undefined); }
  get unterminatedEntryStart(): number | undefined { return this.provisional?.valid ? this.provisional.start : undefined; }

  async extend(fd: FileHandle, end: number, complete = true): Promise<number> {
    const { carry, skipped } = await scanLines(fd, this.size, end, (bytes, range) => {
      const entry = decodeEntry(bytes);
      if (entry === undefined) return;
      const ordinal = this.committedEntries++;
      this.ranges.add(ordinal, range);
      const id = toolResultId(entry);
      if (id && !this.firstResults.has(id)) {
        const cost = 128 + id.length * 2;
        if (cost <= this.remainingToolBytes) {
          // 复制 ID，避免字符串切片滞留整行 JSON。
          this.firstResults.set(Buffer.from(id, "utf16le").toString("utf16le"), ordinal);
          this.remainingToolBytes -= cost;
        } else {
          this.toolOverflow = true;
        }
      }
    }, this.carry);
    this.carry = carry;
    this.size = end;
    // 分批建索引时，块末尾不是真正的 EOF；半行不能提前获得序号。
    const entry = complete && carry?.bytes ? decodeEntry(carry.bytes) : undefined;
    this.provisional = carry && entry !== undefined ? { start: carry.start, toolId: toolResultId(entry), valid: entry !== null } : undefined;
    return skipped;
  }

  /** 按索引限定本批检索的回读量，至少容纳一个检查点区间。 */
  searchEnd(start: number, maxEntries: number, maxBytes: number): number {
    const limit = Math.min(start + maxEntries, this.totalEntries);
    const stride = this.ranges.stride;
    let end = start, remaining = maxBytes;
    while (end < limit) {
      const first = Math.floor(end / stride) * stride;
      const lower = this.ranges.get(first)?.start ?? this.provisional!.start;
      const upper = stride === 1 ? this.ranges.get(first)?.end ?? this.size
        : this.ranges.get(first + stride)?.start ?? this.size;
      remaining -= upper - lower;
      if (remaining < 0 && end > start) break;
      end = Math.min(first + stride, limit);
    }
    return end;
  }

  firstResult(id: string): number | undefined {
    return this.firstResults.get(id) ?? (!this.toolOverflow && this.provisional?.toolId === id ? this.committedEntries : undefined);
  }

  async resolveUncachedResults(fd: FileHandle, ids: Set<string>): Promise<Map<string, number>> {
    const resolved = new Map<string, number>();
    if (this.toolOverflow && ids.size > 0) {
      // 工具索引超限时只回查本页缺少的 ID。
      let ordinal = 0;
      await visitHistoryEntries(fd, 0, this.size, (entry) => {
        const id = toolResultId(entry);
        if (id && ids.delete(id)) resolved.set(id, ordinal);
        ordinal++;
        return ids.size > 0;
      });
    }
    return resolved;
  }

  async visitPage(fd: FileHandle, start: number, end: number, visit: (entry: HistoryEntry, ordinal: number) => boolean | void): Promise<void> {
    if (end <= start) return;
    const rangeAt = (ordinal: number) => this.ranges.get(ordinal) ?? (this.provisional && ordinal === this.committedEntries
      ? { start: this.provisional.start, end: this.size }
      : undefined);
    const stride = this.ranges.stride;
    let stopped = false;
    const visitRange = async (bytes: ByteRange, ordinal: number, stop: number) => {
      await visitHistoryEntries(fd, bytes.start, bytes.end, (entry, range) => {
        const expected = stride === 1 ? rangeAt(ordinal) : undefined;
        if (expected && (range.start !== expected.start || range.end !== expected.end)) {
          throw new SnapshotChanged("JSONL message no longer matches its indexed range");
        }
        if (entry && ordinal >= start && visit(entry, ordinal) === false) {
          stopped = true;
          return false;
        }
        return ++ordinal < stop;
      });
      if (!stopped && ordinal !== stop) throw new SnapshotChanged("JSONL page no longer matches its indexed ordinals");
    };
    if (stride > 1) {
      const first = Math.floor(start / stride) * stride;
      const lower = rangeAt(first)!.start;
      const upper = rangeAt(Math.ceil(end / stride) * stride)?.start ?? this.size;
      await visitRange({ start: lower, end: upper }, first, end);
      return;
    }
    // 合并相邻区间，跳过消息之间的元数据和超长记录。
    for (let ordinal = start; !stopped && ordinal < end;) {
      const bytes = rangeAt(ordinal)!;
      let stop = ordinal + 1;
      while (stop < end) {
        const next = rangeAt(stop)!;
        if (next.start !== bytes.end) break;
        bytes.end = next.end;
        stop++;
      }
      await visitRange(bytes, ordinal, stop);
      ordinal = stop;
    }
  }
}

interface FileStamp {
  stat: BigIntStats;
  fingerprint: string;
  generation: string;
  anchorGeneration: string;
  invalidated?: true;
  unterminatedEntryStart?: number;
}

const cache = new Map<string, PagerIndex>();
const stamps = new Map<string, FileStamp>(); // 偏移被淘汰后仍可识别原分页边界
const inFlight = new Map<string, Promise<void>>();
const MAX_FILES = 8;
const MAX_STAMPS = 128;
const MAX_ACTIVE_READERS = 4;
const SAMPLE_BYTES = 512;
const waitingReaders: (() => void)[] = [];
let activeReaders = 0;

async function acquireReader(): Promise<void> {
  if (activeReaders < MAX_ACTIVE_READERS) activeReaders++;
  else await new Promise<void>((resolve) => waitingReaders.push(resolve));
}

function releaseReader(): void {
  const next = waitingReaders.shift();
  if (next) next();
  else activeReaders--;
}

function invalidate(path: string): void {
  cache.delete(path);
  // 仍用同一有界 LRU 记住已观察到的缺失/失效；不能把它当作一次普通冷读。
  const stamp = stamps.get(path);
  if (stamp) stamp.invalidated = true;
}

function remember<T>(map: Map<string, T>, path: string, entry: T, capacity: number): void {
  map.delete(path);
  map.set(path, entry);
  if (map.size > capacity) map.delete(map.keys().next().value!);
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  // 部分文件系统在缺少 birthtime 时返回 ctime。
  const knownBirth = (s: BigIntStats) => s.birthtimeNs !== 0n && s.birthtimeNs !== s.ctimeNs;
  return a.dev === b.dev && a.ino === b.ino && (!knownBirth(a) || !knownBirth(b) || a.birthtimeNs === b.birthtimeNs);
}

export function sameSnapshot(a: BigIntStats, b: BigIntStats): boolean {
  return sameFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

async function fingerprint(fd: FileHandle, end: number): Promise<string> {
  // 文件增长时采样头、中、尾识别常见原地改写；不重读整个前缀就无法识别所有改写。
  const length = Math.min(end, SAMPLE_BYTES);
  const last = end - length;
  const samples = new Set([0, Math.floor(last / 2), last]);
  const buffer = Buffer.allocUnsafe(length);
  const digest = createHash("sha256");
  for (const position of samples) {
    await readExactly(fd, buffer, length, position);
    digest.update(buffer);
  }
  return digest.digest("hex");
}

// 与旧绝对游标的进程内代次分开；同一只读快照可以重算，不需要持久化正文或索引。
function anchorSnapshotGeneration(path: string, stat: BigIntStats, fingerprint: string, invalidation?: string): string {
  const { dev, ino, birthtimeNs, size, mtimeNs, ctimeNs } = stat;
  return createHash("sha256").update(JSON.stringify([
    "jsonl-anchor/v1", path, String(dev), String(ino), String(birthtimeNs), String(size),
    String(mtimeNs), String(ctimeNs), fingerprint, invalidation ?? null,
  ])).digest("base64url");
}

async function isAppend(fd: FileHandle, prior: FileStamp, next: BigIntStats): Promise<boolean> {
  return sameFile(prior.stat, next) && next.size > prior.stat.size
    && await fingerprint(fd, Number(prior.stat.size)) === prior.fingerprint;
}

async function preservesLastEntry(fd: FileHandle, prior: FileStamp, after: BigIntStats): Promise<boolean> {
  if (prior.unterminatedEntryStart === undefined) return true;
  // 无换行的完整 JSON 只能追加空白而不改变原记录。
  const lineLimit = prior.unterminatedEntryStart + MAX_LINE_BYTES;
  let position = Number(prior.stat.size);
  const end = Math.min(Number(after.size), lineLimit + 1);
  const bytes = Buffer.allocUnsafe(Math.min(READ_CHUNK, end - position));
  let budget = SAMPLE_BYTES;
  while (position < end) {
    const length = Math.min(budget, bytes.length, end - position);
    await readExactly(fd, bytes, length, position);
    for (let i = 0; i < length; i++) {
      const byte = bytes[i];
      if (byte === LF) return true;
      if (position + i === lineLimit || (byte !== 0x20 && byte !== 0x0d && byte !== 0x09)) return false;
    }
    position += length;
    budget = READ_CHUNK;
  }
  return true;
}

export function warnOversize(path: string, skipped: number, operation = "pager"): void {
  if (skipped) console.warn(`[maestro-mobile] ${operation}: ${path} 跳过 ${skipped} 行超 ${MAX_LINE_BYTES} 字节的异常行`);
}

export async function withPagerIndex<T>(
  path: string, visit: (fd: FileHandle, index: PagerIndex, size: number) => Promise<T>, history?: HistoryIdentity,
  { maxGrowth = Infinity, ifMissing }: { maxGrowth?: number; ifMissing?: () => T } = {},
): Promise<T | undefined> {
  // 同一文件的索引扩展与区间读取互斥。
  const previous = inFlight.get(path);
  let release!: () => void;
  const done = new Promise<void>((resolve) => { release = resolve; });
  inFlight.set(path, done);
  await previous;
  await acquireReader();
  let fd: FileHandle | undefined;
  try {
    try {
      fd = history ? await openHistoryFile(path) : await open(path, "r");
    } catch (error) {
      invalidate(path);
      if (!history && (error as NodeJS.ErrnoException).code === "ENOENT") return ifMissing?.();
      throw error;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const current = await fd.stat({ bigint: true });
      if (!current.isFile()) { invalidate(path); return; }
      if (history) await verifyHistoryHeader(fd, path, history, current);
      const previousStamp = stamps.get(path);
      const prior = previousStamp?.invalidated ? undefined : previousStamp;
      try {
        const unchanged = prior !== undefined && sameSnapshot(prior.stat, current);
        const appended = prior !== undefined && !unchanged && await isAppend(fd, prior, current);
        const index = ((unchanged || appended) ? cache.get(path) : undefined) ?? new PagerIndex();
        cache.delete(path);
        const sameGeneration = unchanged || (appended && await preservesLastEntry(fd, prior, current));
        index.generation = sameGeneration ? prior.generation : randomUUID();
        const size = Number(current.size);
        // 索引前固定指纹，防止并发改写混入当前快照。
        const checkedFingerprint = unchanged ? prior.fingerprint : await fingerprint(fd, size);
        // 能核实连续追加就保持原锚点。冷读只认当前快照，不能用旧短前缀证明追加过的记录未变。
        const observedBreak = previousStamp?.invalidated && sameSnapshot(previousStamp.stat, current);
        index.anchorGeneration = sameGeneration ? prior.anchorGeneration
          : anchorSnapshotGeneration(path, current, checkedFingerprint, observedBreak ? index.generation : undefined);
        const end = Math.min(size, index.size + maxGrowth);
        const skipped = index.size < end ? await index.extend(fd, end, end === size) : 0;
        const stamp: FileStamp = {
          stat: current, fingerprint: checkedFingerprint, generation: index.generation, anchorGeneration: index.anchorGeneration,
          unterminatedEntryStart: end === size ? index.unterminatedEntryStart : unchanged ? prior.unterminatedEntryStart : undefined,
        };
        const result = await visit(fd, index, size);
        const after = await fd.stat({ bigint: true });
        if (sameSnapshot(current, after) || (!history && await isAppend(fd, stamp, after))) {
          remember(cache, path, index, MAX_FILES);
          remember(stamps, path, stamp, MAX_STAMPS);
          warnOversize(path, skipped);
          return result;
        }
      } catch (error) {
        if (!(error instanceof SnapshotChanged)) throw error;
      }
      invalidate(path);
    }
    if (history) throw new Error("target_unavailable");
  } finally {
    if (!cache.has(path) && !stamps.get(path)?.invalidated) stamps.delete(path);
    try { await fd?.close(); } finally {
      if (inFlight.get(path) === done) inFlight.delete(path);
      releaseReader();
      release();
    }
  }
}
