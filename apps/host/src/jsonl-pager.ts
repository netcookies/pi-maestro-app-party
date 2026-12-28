/** 游标按消息记录计数，而非渲染项数。 */
import { open, type FileHandle } from "node:fs/promises";
import { openHistoryFile, verifyHistoryHeader, type HistoryIdentity } from "./pi/pi-session-history.js";
import type { TimelineItem, JsonValue } from "@maestro-mobile/shared";
import { classifyCustomMessage, isSystemContinuationPrompt } from "./timeline-notice.js";
import { imageBlocksFromContent, materializeImages } from "./image-cache.js";
import { normalizeHostError } from "./host-error.js";
import { type HistoryEntry, type PagerIndex, sameSnapshot, toolResultId, toolToken, visitHistoryEntries, warnOversize, withPagerIndex } from "./jsonl-pager-index.js";

export interface PageResult {
  items: TimelineItem[];
  hasMore: boolean;
  /** 相对游标为从末尾累计取出的条数，绝对游标为下一页的独占上界。 */
  cursor: number;
  totalEntries: number;
  /** 本进程内的文件代次，用于识别失效的绝对边界。 */
  fileGeneration?: string;
}

const emptyPage = (): PageResult => ({ items: [], hasMore: false, cursor: 0, totalEntries: 0 });

export async function replayTailFromJsonl(filePath: string, limit = 100, history?: HistoryIdentity): Promise<PageResult> {
  return readWindow(filePath, limit, 0, undefined, undefined, history);
}

/** 旧版尾部相对游标；文件可能继续增长时应使用绝对边界。 */
export async function replayPageFromJsonl(filePath: string, cursor: number, count = 100): Promise<PageResult> {
  if (cursor <= 0) return emptyPage();
  return readWindow(filePath, count, cursor);
}

/** 追加不移动边界。文件代次不一致时仅返回新代次，调用者需重新获取尾页。 */
export async function replayPageBeforeJsonl(
  filePath: string, endEntryExclusive: number, count = 100, expectedFileGeneration?: string, history?: HistoryIdentity,
): Promise<PageResult> {
  if (endEntryExclusive <= 0 && expectedFileGeneration === undefined) return emptyPage();
  return readWindow(filePath, count, 0, endEntryExclusive, expectedFileGeneration, history);
}

async function readWindow(filePath: string, limit: number, skip: number, absoluteEnd?: number, expected?: string, history?: HistoryIdentity): Promise<PageResult> {
  return await withPagerIndex(filePath, async (fd, index) => {
    const totalEntries = index.totalEntries;
    const fileGeneration = index.generation;
    if ((expected !== undefined && expected !== fileGeneration) || index.size === 0) {
      return { ...emptyPage(), totalEntries, fileGeneration };
    }
    // 保持旧游标语义，只对实际读取的区间裁剪。
    const end = Math.max(0, Math.floor(absoluteEnd ?? (totalEntries - skip)) || 0);
    const count = Math.max(0, Math.floor(limit) || 0);
    const start = count === Infinity ? 0 : Math.max(0, end - count);
    const items = await projectPage(fd, index, start, Math.min(end, totalEntries));
    return { items, hasMore: start > 0, cursor: absoluteEnd === undefined ? skip + end - start : start, totalEntries, fileGeneration };
  }, history) ?? emptyPage();
}

interface ProjectionOptions {
  select?: (item: TimelineItem, ordinal: number, entry: HistoryEntry) => TimelineItem | undefined;
  loadImages?: boolean;
  // 搜索页只用已有工具索引，超限 ID 改由检索游标分批去重。
  searchDone?: () => boolean;
}

/** 所有按序号读取的接口共用同一投影和工具去重逻辑；在保留本页前先裁剪正文。 */
export async function projectPage(
  fd: FileHandle, index: PagerIndex, start: number, end: number,
  { select, loadImages = true, searchDone }: ProjectionOptions = {},
): Promise<TimelineItem[]> {
  const projected: { item: TimelineItem; resultOrdinal?: number }[] = [];
  const unknown = new Set<string>();
  const toolState: ToolState = {
    acceptResult: (id, ordinal) => (index.firstResult(id) ?? ordinal) === ordinal,
    hasResult: (id) => index.firstResult(id) !== undefined,
  };
  await index.visitPage(fd, start, end, (entry, ordinal) => {
    const resultOrdinal = toolResultId(entry) ? ordinal : undefined;
    for (const raw of projectEntry(entry, ordinal, toolState, loadImages)) {
      const item = select ? select(raw, ordinal, entry) : raw;
      if (!item) continue;
      if (!searchDone && item.toolCallId && !toolState.hasResult(item.toolCallId)) unknown.add(item.toolCallId);
      projected.push({ item, resultOrdinal });
      if (searchDone?.()) return false;
    }
  });
  if (searchDone) return projected.map(({ item }) => item);
  const resolved = await index.resolveUncachedResults(fd, unknown);
  const items: TimelineItem[] = [];
  for (const { item, resultOrdinal } of projected) {
    if (item.toolCallId) {
      const first = index.firstResult(item.toolCallId) ?? resolved.get(item.toolCallId);
      if (resultOrdinal !== undefined && resultOrdinal !== first) continue;
      if (first !== undefined) item.status = "completed";
    }
    items.push(item);
  }
  return items;
}

interface ToolState {
  acceptResult: (id: string, ordinal: number) => boolean;
  hasResult: (id: string) => boolean;
}

export function parseMessageLine(
  line: string,
  index: number,
  seenToolResults: Set<string>,
): TimelineItem | undefined {
  let entry: HistoryEntry;
  try { entry = JSON.parse(line) as HistoryEntry; } catch { return; }
  if (!entry || typeof entry !== "object") return;
  return projectEntry(entry, index, {
    acceptResult: (id) => {
      if (seenToolResults.has(id)) return false;
      seenToolResults.add(id);
      return true;
    },
    hasResult: (id) => seenToolResults.has(id),
  })[0];
}

function toCreatedAt(timestamp: number): string {
  return timestamp > 0 && timestamp <= 8.64e15 ? new Date(timestamp).toISOString() : "";
}

function projectEntry(entry: HistoryEntry, index: number, toolState: ToolState, loadImages = true): TimelineItem[] {
  // 支持跨窗口注入的 custom_message（按 timeline-notice 单一函数分类为 notice 或 user）
  if (entry.type === "custom_message") {
    const classified = classifyCustomMessage(entry);
    if (!classified) return [];
    const timestamp = typeof entry.timestamp === "number" ? entry.timestamp : (typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : 0);
    const createdAt = toCreatedAt(timestamp);
    return [{
      id: `replay-custom-${index}`,
      kind: classified.kind,
      text: classified.text,
      createdAt,
      ...(classified.kind === "notice"
        ? { noticeKind: classified.noticeKind, ...(classified.source ? { noticeSource: classified.source } : {}) }
        : {}),
    }];
  }

  if (entry.type !== "message") return [];
  const msg = (entry.message ?? {}) as Record<string, unknown>;
  const role = msg.role;
  const timestamp = typeof msg.timestamp === "number" ? msg.timestamp : 0;
  const createdAt = toCreatedAt(timestamp);

  if (role === "toolResult") {
    const toolCallId = toolToken(msg.toolCallId);
    if (toolCallId && !toolState.acceptResult(toolCallId, index)) return [];
    const text = extractText(msg.content);
    if (!text) return [];
    return [{
      id: `replay-tool-${index}`,
      kind: "tool",
      text,
      createdAt,
      toolName: toolToken(msg.toolName, "tool"),
      toolCallId,
      isError: msg.isError === true,
    }];
  }
  if (role === "tool" || role === "toolCall") {
    const toolName = toolToken(msg.toolName, "tool");
    const text = extractText(msg.content);
    return [{
      id: `replay-toolcall-${index}`,
      kind: "tool",
      text: text || `调用 ${toolName}`,
      createdAt,
      toolName,
    }];
  }

  const text = extractText(msg.content);
  if (role === "user") {
    if (isSystemContinuationPrompt(text)) {
      return [{
        id: `replay-continuation-${index}`,
        kind: "notice",
        noticeKind: "system",
        text,
        createdAt,
      }];
    }
    const imagePaths = loadImages ? materializeImages(imageBlocksFromContent(Array.isArray(msg.content) ? msg.content.filter((block) => block != null) : msg.content)) : [];
    if (!text && imagePaths.length === 0) return [];
    return [{
      id: `replay-user-${index}`,
      kind: "user",
      text: imagePaths.length > 0 && !text ? `[🖼 ${imagePaths.length} 张图片]` : text,
      createdAt,
      ...(imagePaths.length > 0 ? { images: imagePaths } : {}),
    }];
  }
  if (role === "assistant" || role === "system") {
    const items: TimelineItem[] = [];
    if (role === "assistant" && (msg.stopReason === "error" || typeof msg.errorMessage === "string")) {
      const error = normalizeHostError(typeof msg.errorMessage === "string" ? msg.errorMessage : text || "Provider error");
      items.push({ id: `replay-assistant-${index}`, kind: "assistant", text: error.message, createdAt, error, status: "failed" });
    } else if (text) items.push({ id: `replay-assistant-${index}`, kind: "assistant", text, createdAt });
    for (const callItem of toolCallItems(msg.content, createdAt, toolState.hasResult, index)) {
      items.push(callItem);
    }
    return items;
  }
  if (role === "thinking") {
    if (!text) return [];
    return [{ id: `replay-thinking-${index}`, kind: "thinking", text, createdAt }];
  }
  return [];
}

/**
 * 搜索 jsonl 中匹配关键词的消息（返回文件顺序中的匹配项 + 其 timeline 下标范围）
 * 返回匹配消息的序号（从 0 开始，按文件 message 顺序）和文本片段。
 */
export async function searchInJsonl(
  filePath: string,
  keyword: string,
  maxResults = 50,
  history?: HistoryIdentity,
): Promise<{ matches: { index: number; text: string; kind: string }[]; totalEntries: number }> {
  if (!keyword.trim()) return { matches: [], totalEntries: 0 };
  const kw = keyword.toLowerCase();
  const fd = history ? await openHistoryFile(filePath) : await open(filePath, "r");
  try {
    const stamp = await fd.stat({ bigint: true });
    if (history) await verifyHistoryHeader(fd, filePath, history, stamp);
    const size = Number(stamp.size);
    const matches: { index: number; text: string; kind: string }[] = [];
    let totalEntries = 0;
    const skipped = await visitHistoryEntries(fd, 0, size, (entry) => {
      const index = totalEntries++;
      if (!entry || matches.length >= maxResults) return;
      const message = entry.message as HistoryEntry | undefined;
      const text = extractText(message?.content);
      if (text.toLowerCase().includes(kw)) {
        const kind = typeof message?.role === "string" ? message.role : "";
        matches.push({ index, text: text.slice(0, 120), kind });
      }
    });
    if (history && !sameSnapshot(stamp, await fd.stat({ bigint: true }))) throw new Error("target_unavailable");
    warnOversize(filePath, skipped, "pager.search");
    return { matches, totalEntries };
  } finally {
    await fd.close();
  }
}

function toolCallItems(content: unknown, createdAt: string, hasResult: ToolState["hasResult"], index: number): TimelineItem[] {
  if (!Array.isArray(content)) return [];
  const items: TimelineItem[] = [];
  for (const block of content) {
    const value = block as Record<string, unknown>;
    if (value?.type !== "toolCall") continue;
    const name = toolToken(value.name);
    const callId = toolToken(value.id);
    const argsValue = value.arguments;
    let args: Record<string, unknown> | undefined;
    if (argsValue && typeof argsValue === "object") {
      args = argsValue as Record<string, unknown>;
    } else if (typeof argsValue === "string") {
      try {
        const parsed = JSON.parse(argsValue) as unknown;
        if (parsed && typeof parsed === "object") args = parsed as Record<string, unknown>;
      } catch {
        args = undefined;
      }
    }
    if (name === "read") {
      const path = typeof args?.path === "string" ? args.path.trim() : "";
      if (path && TOOL_IMAGE_EXT.test(path)) {
        items.push({ id: `replay-toolcall-${index}-${items.length}`, kind: "tool", text: path, createdAt, toolName: "read" });
      }
    } else if (name.includes("ask") || name.includes("question") || name.includes("confirm")) {
      const isSettled = callId ? hasResult(callId) : false;
      items.push({
        id: callId ? `replay-ask-${callId}` : `replay-ask-${index}-${items.length}`,
        kind: "tool",
        text: `提问交互：${name}`,
        createdAt,
        toolName: name,
        toolCallId: callId || undefined,
        toolArgs: args as unknown as JsonValue,
        status: isSettled ? "completed" : "running",
      });
    }
  }
  return items;
}

const TOOL_IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i;

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    const b = block as Record<string, unknown>;
    if (typeof b?.text === "string") parts.push(b.text);
  }
  return parts.join("\n");
}
