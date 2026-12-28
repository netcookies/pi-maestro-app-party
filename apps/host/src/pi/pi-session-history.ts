import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, realpath, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  addRecentPiEntry,
  boundedPreviewText as boundedText,
  MAX_MESSAGE_PREVIEW_LENGTH as MAX_PREVIEW_LENGTH,
  projectPiMessage,
  type PiMessageSummary,
} from "./pi-message-summary.js";

// 多目录共享上限，单个大目录也可复用全部预算。
const MAX_CACHED_PROJECTS = 8;
const MAX_CACHED_FILES = 8_192;
const MAX_OPEN_FILES = 8;
const SDK_PREVIEW_TAIL_BYTES = 256 * 1024;
const SDK_PREVIEW_CHUNK_BYTES = 16 * 1024;
const MAX_HEADER_LENGTH = 1024 * 1024;
const MAX_LINE_LENGTH = 4 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
// Pi 的 ID 允许非 UUID，遵循 1.12 的 assertValidSessionId。
const SESSION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

type Entry = Record<string, unknown>;

interface HistorySummary extends PiMessageSummary {
  path: string;
  id: string;
  cwd: string;
  created: string;
  modified: string;
  firstMessage: string;
  name?: string;
  model?: string;
  messageCount: number;
}

interface FileSummary {
  revision: string;
  summary: HistorySummary | undefined;
}

interface DirectorySnapshot {
  path: string;
  revision: string;
  names: string[] | undefined;
  files: Map<string, FileSummary>;
}

export function comparisonKey(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

/** 两种历史源各自按最近使用淘汰；超大查询仍返回全部结果，不把截断列表当成完整快照。 */
export function cacheSessionProject<T>(cache: Map<string, T>, key: string, value: T, sizeOf: (item: T) => number): void {
  cache.delete(key);
  if (sizeOf(value) > MAX_CACHED_FILES) return;
  cache.set(key, value);
  let total = 0;
  for (const item of cache.values()) total += sizeOf(item);
  for (const [oldest, item] of cache) {
    if (cache.size <= MAX_CACHED_PROJECTS && total <= MAX_CACHED_FILES) break;
    cache.delete(oldest);
    total -= sizeOf(item);
  }
}

function revision(stats: BigIntStats): string {
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

async function ifPresent<T>(operation: Promise<T>): Promise<T | undefined> {
  try {
    return await operation;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

async function directoryStats(path: string): Promise<BigIntStats | undefined> {
  const stats = await ifPresent(lstat(path, { bigint: true }));
  // agent 根以下的目录不允许符号链接。
  if (stats && !stats.isDirectory()) throw new Error(`Unsafe Pi session directory: ${path}`);
  return stats;
}

function asEntry(value: unknown): Entry | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Entry : undefined;
}

function parseEntry(line: string): Entry | undefined {
  try {
    return asEntry(JSON.parse(line));
  } catch {
    // 未写完的 JSONL 行不参与摘要，I/O 错误仍然上报。
    return undefined;
  }
}

/** 只读打开时的大小，限制残行，避免追赶持续追加的文件。 */
async function* lines(file: FileHandle, size: number): AsyncGenerator<string | undefined> {
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let oversized = false;
  for (let position = 0; position < size;) {
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - position), position);
    if (!bytesRead) break;
    position += bytesRead;
    const chunk = decoder.write(buffer.subarray(0, bytesRead));
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf("\n", start);
      const end = newline < 0 ? chunk.length : newline;
      if (!oversized && pending.length + end - start > MAX_LINE_LENGTH) {
        pending = "";
        oversized = true;
      }
      if (!oversized) pending += chunk.slice(start, end);
      if (newline < 0) break;
      yield oversized ? undefined : pending;
      pending = "";
      oversized = false;
      start = end + 1;
    }
  }
  if (oversized) yield undefined;
  else if (pending) yield pending + decoder.end();
}

function readHeader(entry: Entry | undefined, cwd: string, path: string): HistorySummary | undefined {
  if (entry?.type !== "session" || typeof entry.id !== "string" || entry.id.length > MAX_PREVIEW_LENGTH
    || !SESSION_ID.test(entry.id) || typeof entry.cwd !== "string" || !isAbsolute(entry.cwd)
    || entry.cwd.includes("\0") || comparisonKey(resolve(entry.cwd)) !== comparisonKey(cwd)
    || (entry.version !== undefined && (!Number.isInteger(entry.version) || Number(entry.version) < 1))
    || typeof entry.timestamp !== "string" || !Number.isFinite(Date.parse(entry.timestamp))) return undefined;
  const created = new Date(entry.timestamp).toISOString();
  return { path, id: boundedText(entry.id), cwd, created, modified: created, firstMessage: "", messageCount: 0 };
}

export interface HistoryIdentity {
  sessionId: string;
  normalizedCwd: string;
}

/** 列表和打开之间文件可能已被替换。只信任实际读取的句柄及其首行，不信任缓存中的路径。 */
export async function openHistoryFile(path: string): Promise<FileHandle> {
  const listed = await ifPresent(lstat(path, { bigint: true }));
  if (!listed?.isFile()) throw new Error("target_unavailable");
  const file = await open(path, READ_FLAGS);
  try {
    const opened = await file.stat({ bigint: true });
    // SDK 可能返回含符号链接的 agent 根（如 macOS /tmp），但根下的 sessions/项目/文件不能跳转。
    const agentRoot = resolve(path, "../../..");
    const expectedPath = join(await realpath(agentRoot), relative(agentRoot, path));
    const physical = await realpath(path);
    if (!opened.isFile() || !sameFile(listed, opened) || comparisonKey(physical) !== comparisonKey(expectedPath)) {
      throw new Error("target_unavailable");
    }
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

/** 首行和正文必须属于同一文件版本；重试时也要重新校验。 */
export async function verifyHistoryHeader(file: FileHandle, path: string, expected: HistoryIdentity, stamp: BigIntStats): Promise<void> {
  for await (const line of lines(file, Math.min(Number(stamp.size), MAX_HEADER_LENGTH + 1))) {
    const header = line && line.length <= MAX_HEADER_LENGTH ? readHeader(parseEntry(line), expected.normalizedCwd, path) : undefined;
    if (header?.id === expected.sessionId && revision(await file.stat({ bigint: true })) === revision(stamp)) return;
    break;
  }
  throw new Error("target_unavailable");
}

export interface HistoryPreviewTarget extends HistoryIdentity {
  path: string;
}

async function readSdkPreviewTail(file: FileHandle, size: number): Promise<PiMessageSummary> {
  const floor = Math.max(0, size - SDK_PREVIEW_TAIL_BYTES);
  const buffer = Buffer.allocUnsafe(size - floor);
  const preview: PiMessageSummary = {};
  let lineEnd = buffer.length;
  // 先读最后一个小块，找到两种摘要就停止；拼接按字节定位，不切断 UTF-8。
  for (let end = buffer.length; end > 0;) {
    const begin = Math.max(0, end - SDK_PREVIEW_CHUNK_BYTES);
    for (let offset = begin; offset < end;) {
      const { bytesRead } = await file.read(buffer, offset, end - offset, floor + offset);
      if (!bytesRead) return {};
      offset += bytesRead;
    }
    for (let searchEnd = Math.min(end, lineEnd); searchEnd > begin;) {
      const newline = buffer.subarray(begin, searchEnd).lastIndexOf(0x0a);
      if (newline < 0) break;
      const lineStart = begin + newline + 1;
      if (lineEnd > lineStart && addRecentPiEntry(preview, parseEntry(buffer.toString("utf8", lineStart, lineEnd)))) return preview;
      lineEnd = searchEnd = lineStart - 1;
    }
    end = begin;
  }
  // 达到 I/O 上限时丢弃窗口左侧不完整的记录，不返回半行或猜出的时间。
  if (floor === 0 && lineEnd > 0) addRecentPiEntry(preview, parseEntry(buffer.toString("utf8", 0, lineEnd)));
  return preview;
}

/** SDK 只提供拼接全文，无法区分角色或定位时间。仅补读已选列表行，按文件版本复用有界摘要。 */
export class SdkHistoryPreviewReader {
  private readonly cache = new Map<string, { revision: string; preview: PiMessageSummary }>();
  private readonly flights = new Map<string, Promise<PiMessageSummary>>();

  async read<T>(targets: readonly (readonly [T, HistoryPreviewTarget])[]): Promise<ReadonlyMap<T, PiMessageSummary>> {
    const previews = new Map<T, PiMessageSummary>();
    for (let start = 0; start < targets.length; start += MAX_OPEN_FILES) {
      await Promise.all(targets.slice(start, start + MAX_OPEN_FILES).map(async ([record, target]) => {
        previews.set(record, await this.one(target));
      }));
    }
    return previews;
  }

  private one(target: HistoryPreviewTarget): Promise<PiMessageSummary> {
    const key = JSON.stringify([target.path, target.sessionId, target.normalizedCwd]);
    let pending = this.flights.get(key);
    if (!pending) {
      pending = this.refresh(key, target).finally(() => this.flights.delete(key));
      this.flights.set(key, pending);
    }
    return pending;
  }

  private async refresh(key: string, target: HistoryPreviewTarget): Promise<PiMessageSummary> {
    try {
      const listed = await lstat(target.path, { bigint: true });
      if (!listed.isFile()) return {};
      const stamp = revision(listed);
      const cached = this.cache.get(key);
      this.cache.delete(key);
      if (cached?.revision === stamp) {
        this.cache.set(key, cached);
        return cached.preview;
      }
      const file = await openHistoryFile(target.path);
      try {
        const opened = await file.stat({ bigint: true });
        if (revision(opened) !== stamp || opened.size > BigInt(Number.MAX_SAFE_INTEGER)) return {};
        await verifyHistoryHeader(file, target.path, target, opened);
        const preview = await readSdkPreviewTail(file, Number(opened.size));
        if (revision(await lstat(target.path, { bigint: true })) !== stamp) return {};
        this.cache.set(key, { revision: stamp, preview });
        if (this.cache.size > MAX_CACHED_FILES) this.cache.delete(this.cache.keys().next().value!);
        return preview;
      } finally {
        await file.close();
      }
    } catch {
      // 预览是可选字段。列表后删除、替换或无法安全打开时，不降低列表的可用性。
      return {};
    }
  }
}

async function summarize(file: FileHandle, size: number, cwd: string, path: string): Promise<HistorySummary | undefined> {
  let summary: HistorySummary | undefined;
  let activity = 0;
  for await (const line of lines(file, size)) {
    if (!summary) {
      // 目录编码可能碰撞，读取正文前先核实文件首行。
      summary = line && line.length <= MAX_HEADER_LENGTH ? readHeader(parseEntry(line), cwd, path) : undefined;
      if (!summary) return undefined;
      continue;
    }
    if (!line) continue;
    const entry = parseEntry(line);
    if (entry?.type === "session_info") {
      summary.name = typeof entry.name === "string" ? boundedText(entry.name.trim()) || undefined : undefined;
    } else if (entry?.type === "model_change" && typeof entry.modelId === "string" && entry.modelId) {
      const provider = typeof entry.provider === "string" && entry.provider ? `${entry.provider.slice(0, MAX_PREVIEW_LENGTH)}/` : "";
      summary.model = boundedText(provider + entry.modelId.slice(0, MAX_PREVIEW_LENGTH));
    } else if (entry?.type === "message") {
      summary.messageCount++;
      const message = projectPiMessage(entry.message, entry.timestamp);
      if (!message) continue;
      if (message.at !== undefined && message.at > activity) activity = message.at;
      if (message.text) summary.lastMessage = message.text;
      if (message.role === "user") {
        if (!summary.firstMessage && message.text) summary.firstMessage = message.text;
        if (message.at !== undefined) summary.lastUserMessageAt = new Date(message.at).toISOString();
      }
    }
  }
  if (summary) {
    if (activity) summary.modified = new Date(activity).toISOString();
    if (!summary.firstMessage) summary.firstMessage = "(no messages)";
  }
  return summary;
}

async function readSummary(path: string, cwd: string, cached?: FileSummary): Promise<FileSummary | undefined> {
  const listed = await ifPresent(lstat(path, { bigint: true }));
  if (!listed?.isFile()) return undefined;
  const listedRevision = revision(listed);
  if (cached?.revision === listedRevision) return cached;

  let file: FileHandle | undefined;
  try {
    file = await open(path, READ_FLAGS);
  } catch (error) {
    // 枚举后文件可能被移除或改为链接。
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP") return undefined;
    throw error;
  }
  try {
    const opened = await file.stat({ bigint: true });
    const physicalPath = await ifPresent(realpath(path));
    if (!opened.isFile() || !sameFile(listed, opened) || !physicalPath
      || comparisonKey(physicalPath) !== comparisonKey(path)) return undefined;
    const summary = await summarize(file, Number(opened.size), cwd, path);
    const current = await ifPresent(lstat(path, { bigint: true }));
    if (!current?.isFile() || revision(opened) !== revision(current)) return undefined;
    // 本次读取期间发生追加或原地改写时，下次查询重新读取，不缓存混合版本。
    return { revision: revision(opened), summary };
  } finally {
    await file.close();
  }
}

/** 仅 Bolt、无可导入 SDK 时使用；不遍历其他项目或自定义根。 */
export class PiSessionHistoryReader {
  private readonly snapshots = new Map<string, DirectorySnapshot>();
  private readonly flights = new Map<string, Promise<HistorySummary[]>>();

  async list(agentRoot: string, cwd: string): Promise<HistorySummary[]> {
    // 手机传入的 cwd 只用于选择项目，不能作为文件读取路径。
    if (!isAbsolute(cwd) || cwd.includes("\0")) throw new Error("Pi session cwd must be an absolute path");
    const project = resolve(cwd);
    const key = JSON.stringify([agentRoot, project]);
    let refresh = this.flights.get(key);
    if (!refresh) {
      refresh = this.refresh(key, agentRoot, project).finally(() => this.flights.delete(key));
      this.flights.set(key, refresh);
    }
    return (await refresh).map((summary) => ({ ...summary }));
  }

  private async refresh(key: string, agentRoot: string, cwd: string): Promise<HistorySummary[]> {
    const empty = () => {
      this.snapshots.delete(key);
      return [];
    };
    const agent = await ifPresent(realpath(agentRoot));
    if (!agent) return empty();
    const sessions = join(agent, "sessions");
    if (!await directoryStats(sessions)) return empty();
    // 沿用 Pi 1.12 目录编码，但不能像 getDefaultSessionDir 一样创建目录。
    const path = join(sessions, `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
    const stats = await directoryStats(path);
    if (!stats) return empty();
    const physicalPath = await ifPresent(realpath(path));
    if (!physicalPath) return empty();
    if (comparisonKey(physicalPath) !== comparisonKey(path)) throw new Error(`Unsafe Pi session directory: ${path}`);

    const dirRevision = revision(stats);
    const previous = this.snapshots.get(key);
    const cache = previous?.path === path ? previous : undefined;
    let names = cache?.revision === dirRevision ? cache.names : undefined;
    if (!names) {
      const entries = await ifPresent(readdir(path, { withFileTypes: true }));
      if (!entries) return empty();
      // 仅限普通文件，按 Pi 文件名优先缓存最新记录。
      names = entries.filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
        .map((entry) => entry.name).sort().reverse();
    }

    const files = new Map<string, FileSummary>();
    const summaries: HistorySummary[] = [];
    for (let index = 0; index < names.length; index += MAX_OPEN_FILES) {
      const batch = names.slice(index, index + MAX_OPEN_FILES);
      const loaded = await Promise.allSettled(batch.map((name) => readSummary(join(path, name), cwd, cache?.files.get(name))));
      for (const [offset, result] of loaded.entries()) {
        if (result.status === "rejected") throw result.reason;
        if (!result.value) continue;
        if (index + offset < MAX_CACHED_FILES) files.set(batch[offset]!, result.value);
        if (result.value.summary) summaries.push(result.value.summary);
      }
    }

    const current = await directoryStats(path);
    if (!current) return empty();
    const currentPath = await ifPresent(realpath(path));
    if (!currentPath) return empty();
    if (!sameFile(stats, current) || comparisonKey(currentPath) !== comparisonKey(path)) {
      throw new Error(`Pi session directory changed during listing: ${path}`);
    }
    // 大目录仍优先保留最近的文件摘要，下一页只对比各文件版本，不重读未变正文。
    cacheSessionProject(this.snapshots, key, {
      path, revision: dirRevision, names: names.length <= MAX_CACHED_FILES ? names : undefined, files,
    }, (snapshot) => snapshot.names?.length ?? snapshot.files.size);
    return summaries.sort((a, b) => b.modified.localeCompare(a.modified) || b.id.localeCompare(a.id));
  }
}
