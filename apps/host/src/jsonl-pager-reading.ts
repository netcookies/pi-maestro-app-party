import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import {
  HISTORY_CHANGED, sessionTargetKey,
  type HistoryHit, type HistorySearch, type MessageAnchor, type SessionTargetIdentity,
  type SessionWindow, type TimelineItem, type ToolBodyPage, type WindowQuery,
} from "@maestro-mobile/shared";
import { projectPage } from "./jsonl-pager.js";
import { type PagerIndex, toolResultId, withPagerIndex } from "./jsonl-pager-index.js";

const MAX_WINDOW_BYTES = 512 * 1024;
const WINDOW_BATCH = 8;
const TOOL_PREVIEW = 2048;
const TOOL_CHUNK = 24 * 1024;
const SEARCH_BYTES = 8 * 1024 * 1024;
const SEARCH_ENTRIES = 4096;

export interface ReadingFile {
  target: SessionTargetIdentity;
  path: string;
  history: boolean;
}

// 可恢复的文件快照仍须绑定确切四元组，同一文件可有桌面和历史两个身份。
function generationOf(target: SessionTargetIdentity, anchorGeneration: string): string {
  return createHash("sha256").update(sessionTargetKey(target)).update(anchorGeneration).digest("base64url");
}

/** 协议偏移使用 UTF-16 下标，不在代理对中间切页。 */
function cut(text: string, end: number): number {
  return end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!) && /[\uDC00-\uDFFF]/.test(text[end]!) ? end - 1 : end;
}

function boundItem(item: TimelineItem, generation: string, index: number): TimelineItem {
  item.anchor = { generation, index, itemId: item.id };
  if (item.kind === "tool" && item.text.length > TOOL_PREVIEW) {
    item.text = Buffer.from(item.text.slice(0, cut(item.text, TOOL_PREVIEW)), "utf16le").toString("utf16le");
    item.bodyTruncated = true;
  }
  return item;
}

function bounds(total: number, query: WindowQuery): [number, number] {
  const anchor = query.anchor?.index ?? 0;
  if (query.direction === "after") return [anchor + 1, Math.min(total, anchor + 1 + query.limit)];
  if (query.direction === "around") {
    const start = Math.max(0, Math.min(anchor - Math.floor(query.limit / 2), total - query.limit));
    return [start, Math.min(total, start + query.limit)];
  }
  const end = query.direction === "latest" ? total : anchor;
  return [Math.max(0, end - query.limit), end];
}

const TOO_LARGE = "window_item_too_large";
type WindowResult = { page: SessionWindow; fileGeneration: string };

/** 桌面目标可能已连上但还没持久化首条消息；历史源绝不走此分支。 */
export function pendingWindow(target: SessionTargetIdentity): WindowResult {
  const fileGeneration = "pending";
  const generation = generationOf(target, fileGeneration);
  return { page: { items: [], generation, start: 0, end: 0, totalEntries: 0 }, fileGeneration };
}

async function read<T>(
  file: ReadingFile, anchor: MessageAnchor | undefined,
  visit: (fd: FileHandle, index: PagerIndex, generation: string) => Promise<T | null | typeof TOO_LARGE>,
  pending?: () => T,
): Promise<T> {
  const result = await withPagerIndex(file.path, async (fd, index) => {
    const generation = generationOf(file.target, index.anchorGeneration);
    if (anchor && (anchor.generation !== generation || anchor.index >= index.totalEntries)) return null;
    return visit(fd, index, generation);
  }, file.history ? file.target : undefined, { ifMissing: anchor ? () => null : pending });
  // 应用层错误在快照校验后抛出，不让一次超限请求清空其他客户端仍在用的代次。
  if (result === null) throw new Error(HISTORY_CHANGED);
  if (result === TOO_LARGE) throw new Error(TOO_LARGE);
  if (result === undefined) throw new Error("target_unavailable");
  return result;
}

export function readWindow(file: ReadingFile, query: WindowQuery): Promise<WindowResult> {
  return read<WindowResult>(file, query.anchor, async (fd, index, generation) => {
    const totalEntries = index.totalEntries;
    let [lower, upper] = bounds(totalEntries, query);
    const focus = query.direction === "around" ? query.anchor!.index : query.direction === "after" ? lower : Math.max(lower, upper - 1);
    const items: TimelineItem[] = [];
    // 边界最多与 totalEntries 等宽；正文、参数、锚点和 JSON 转义均按实际 UTF-8 字节计入。
    let remaining = MAX_WINDOW_BYTES - Buffer.byteLength(JSON.stringify({ generation, start: totalEntries, end: totalEntries, totalEntries, items }));
    let start = focus, end = focus;
    const pending = new Map<number, TimelineItem[]>();
    while (start > lower || end < upper) {
      // 从定位项向两侧连续扩展；latest/before 只向前，after 只向后。一个序号的多项不能拆开。
      const older = end === upper || (start > lower && focus - start < end - focus);
      const ordinal = older ? start - 1 : end;
      if (!pending.has(ordinal)) {
        // 分小批投影，不能先在内存中攒满 500 条大消息再裁页。
        const from = older ? Math.max(lower, ordinal + 1 - WINDOW_BATCH) : ordinal;
        const to = older ? ordinal + 1 : Math.min(upper, ordinal + WINDOW_BATCH);
        for (let i = from; i < to; i++) pending.set(i, []);
        const batch = await projectPage(fd, index, from, to, { select: (item, i) => boundItem(item, generation, i) });
        for (const item of batch) pending.get(item.anchor!.index)!.push(item);
      }
      const group = pending.get(ordinal)!;
      pending.delete(ordinal);
      const bytes = group.length ? Buffer.byteLength(JSON.stringify(group)) - 2 + Number(items.length > 0) : 0;
      if (bytes > remaining) {
        if (!items.length) return TOO_LARGE;
        // 留在未交付一侧，下一次从精确边界继续，不掠过超限记录。
        if (older) lower = start;
        else upper = end;
        continue;
      }
      remaining -= bytes;
      if (older) { start--; items.unshift(...group); }
      else { end++; items.push(...group); }
    }
    const anchor = query.anchor;
    if (query.direction === "around" && anchor?.itemId !== undefined
      && !items.some((item) => item.anchor!.index === anchor.index && item.id === anchor.itemId)) return null;
    return { page: { items, generation, start, end, totalEntries }, fileGeneration: index.generation };
  }, () => pendingWindow(file.target));
}

export function readToolBody(file: ReadingFile, anchor: MessageAnchor, offset: number): Promise<ToolBodyPage> {
  return read(file, anchor, async (fd, index) => {
    const items = await projectPage(fd, index, anchor.index, anchor.index + 1, {
      select: (item) => item.kind === "tool" && item.id === anchor.itemId ? item : undefined,
      loadImages: false,
    });
    const text = items[0]?.text;
    if (text === undefined || offset > text.length || cut(text, offset) !== offset) return null;
    const end = cut(text, Math.min(offset + TOOL_CHUNK, text.length));
    return { text: text.slice(offset, end), ...(end < text.length ? { nextOffset: end } : {}) };
  });
}

export interface SearchPosition { generation: string; index: number; checkFrom?: number }

/** 冷索引按字节扩展，热索引也只回读有限条目。每条命中均可用同一代次直接 around。 */
export async function searchPage(
  file: ReadingFile, query: HistorySearch, limit: number, position?: SearchPosition,
): Promise<{ matches: HistoryHit[]; next?: SearchPosition }> {
  const keyword = query.keyword.trim().toLowerCase();
  const page = await withPagerIndex(file.path, async (fd, index, size) => {
    const generation = generationOf(file.target, index.anchorGeneration);
    const start = position?.index ?? 0;
    if (position && generation !== position.generation) return null;
    // 其他读者可能淘汰偏移缓存；只补建一批，不把重建中的短索引误报为换代。
    if (start > index.totalEntries) return index.size < size ? { matches: [], next: position } : null;
    const end = index.searchEnd(start, SEARCH_ENTRIES, SEARCH_BYTES);
    let count = 0, last = -1, uncached: string | undefined;
    const done = () => count >= limit || uncached !== undefined;
    const items = await projectPage(fd, index, start, end, {
      loadImages: false,
      searchDone: done,
      select(item, ordinal, entry) {
        // 一条消息只给一个定位；例如 assistant 正文与交互工具可来自同一条记录。
        if (last === ordinal || (query.questionsOnly && (item.kind !== "user" || entry.type !== "message"))) return;
        const at = item.text.toLowerCase().indexOf(keyword);
        if (at < 0) return;
        const from = cut(item.text, Math.max(0, at - 64));
        const to = cut(item.text, Math.min(item.text.length, from + 240));
        item.text = Buffer.from(item.text.slice(from, to), "utf16le").toString("utf16le");
        item.anchor = { generation, index: ordinal, itemId: item.id };
        const id = toolResultId(entry);
        if (id && index.firstResult(id) === undefined) uncached = id;
        last = ordinal;
        count++;
        return item;
      },
    });
    let nextIndex = done() ? last + 1 : end;
    let checkFrom: number | undefined;
    if (uncached) {
      // 工具索引溢出时只核对此条命中；不能在搜索请求里无界回扫整份文件。
      const from = position?.checkFrom ?? 0;
      const to = Math.min(last, index.searchEnd(from, SEARCH_ENTRIES, SEARCH_BYTES));
      let duplicate = false;
      await index.visitPage(fd, from, to, (entry) => {
        if (toolResultId(entry) === uncached) { duplicate = true; return false; }
      });
      if (duplicate || to < last) items.pop();
      if (!duplicate && to < last) {
        nextIndex = last;
        checkFrom = to;
      }
    }
    const matches = items.map(({ anchor, text, kind }) => ({ target: file.target, anchor: anchor!, text, kind }));
    const next = nextIndex < index.totalEntries || index.size < size ? { generation, index: nextIndex, checkFrom } : undefined;
    return { matches, next };
  }, file.history ? file.target : undefined, { maxGrowth: SEARCH_BYTES });
  if (page === null) throw new Error(HISTORY_CHANGED);
  if (!page) throw new Error("target_unavailable");
  return page;
}
