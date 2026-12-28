import { HISTORY_CHANGED, isMessageAnchor, type MessageAnchor, type SessionWindow, type WindowQuery } from "@maestro-mobile/mobile-sdk/protocol";
import type { SessionTargetIdentity, TimelineItem } from "@maestro-mobile/shared";

export const FOLLOW_WINDOW_SIZE = 400;
export const READING_WINDOW_SIZE = 600;
// 协议的单次请求上限独立于屏幕能保留的历史范围。
export const MAX_WINDOW_REQUEST = 500;
export const WINDOW_STEP = 200;
export const MAX_READER_HITS = 400;
export const MAX_BOOKMARKS = 24;

export function shouldFollowBottomAfterViewportResize(
  previousHeight: number,
  nextHeight: number,
  wasAtBottom: boolean,
): boolean {
  return wasAtBottom && previousHeight > 0 && nextHeight < previousHeight;
}

export interface SessionDetailHydrationInput {
  targetKey?: string;
  targetProjectionReady: boolean;
  hasTimelineSnapshot: boolean;
}

/** 已完成精确目标快照的详情不受临时交互状态影响。 */
export function isSessionDetailHydrated({ targetKey, targetProjectionReady, hasTimelineSnapshot }: SessionDetailHydrationInput): boolean {
  return Boolean(targetKey && targetProjectionReady && hasTimelineSnapshot);
}

export function parseReaderAnchor(raw: string | undefined): MessageAnchor | undefined {
  if (!raw || raw.length > 32_768) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    return isMessageAnchor(value) ? { generation: value.generation, index: value.index, itemId: value.itemId } : undefined;
  } catch {
    return undefined;
  }
}

export function readerAnchorKey(anchor: MessageAnchor): string {
  return JSON.stringify([anchor.generation, anchor.index, anchor.itemId ?? null]);
}

/** 无 itemId 的锚点只要求同一文件行。精确条目不可用同序号的其他条目替代。 */
export function matchesReaderAnchor(actual: MessageAnchor | undefined, expected: MessageAnchor): boolean {
  return actual !== undefined && actual.generation === expected.generation && actual.index === expected.index
    && (expected.itemId === undefined || actual.itemId === expected.itemId);
}

export function findReaderItem(items: readonly TimelineItem[], anchor: MessageAnchor): TimelineItem | undefined {
  return items.find((item) => matchesReaderAnchor(item.anchor, anchor));
}

export function edgeReaderQuery(page: Omit<SessionWindow, "items"> | undefined, direction: "before" | "after", allowAfterKnownEnd = false): WindowQuery | undefined {
  if (!page || page.totalEntries === 0) return undefined;
  const hasMore = direction === "before" ? page.start > 0 : page.end > 0 && (page.end < page.totalEntries || allowAfterKnownEnd);
  if (!hasMore) return undefined;
  // 原始记录可投影为 0 或多行，必须用服务器边界，不能用 UI 行数或首尾的可见行。
  return { direction, limit: WINDOW_STEP, anchor: { generation: page.generation, index: direction === "before" ? page.start : page.end - 1 } };
}

export function validReaderPage(page: SessionWindow, query: WindowQuery): boolean {
  if (page.end - page.start > query.limit) return false;
  if (query.direction === "latest") return page.end === page.totalEntries;
  const anchor = query.anchor;
  if (!anchor || anchor.generation !== page.generation) return false;
  if (query.direction === "before") return page.end === anchor.index;
  if (query.direction === "after") return page.start === anchor.index + 1;
  return page.start <= anchor.index && anchor.index < page.end && Boolean(findReaderItem(page.items, anchor));
}

export function readerAroundExtension(page: SessionWindow, anchor: MessageAnchor): WindowQuery | undefined {
  if (page.end - page.start < MAX_WINDOW_REQUEST || page.items.length >= READING_WINDOW_SIZE) return undefined; // 短页可能已触及服务端字节预算。
  const spare = Math.min(page.totalEntries, READING_WINDOW_SIZE) - (page.end - page.start);
  if (spare <= 0) return undefined;
  const before = page.start > 0 && (page.end === page.totalEntries || anchor.index - page.start <= page.end - 1 - anchor.index);
  const direction = before ? "before" : "after";
  const edge = edgeReaderQuery(page, direction);
  return edge && { ...edge, limit: Math.min(spare, before ? page.start : page.totalEntries - page.end) };
}

export function isReaderMessage(item: TimelineItem): boolean {
  return item.kind === "user" || (item.kind === "assistant" && (Boolean(item.text.trim()) || Boolean(item.images?.length) || Boolean(item.error)));
}

export function countNewReaderMessages(previous: readonly TimelineItem[], next: readonly TimelineItem[]): number {
  // 更新现有流式行不是新增；不相交的全量重放也不能推断增量。
  const last = previous[previous.length - 1];
  if (!last || last.id === next[next.length - 1]?.id) return 0;
  const at = next.findLastIndex((item) => item.id === last.id);
  return at < 0 ? 0 : next.slice(at + 1).filter(isReaderMessage).length;
}

export type ReaderFault = "historyChanged" | "exactUnavailable" | "loadFailed" | "requestUnavailable";

export function readerFault(error: unknown): ReaderFault {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  if (code === HISTORY_CHANGED || (error instanceof Error && error.message === HISTORY_CHANGED)) return "historyChanged";
  return code === "capability_mismatch" ? "exactUnavailable" : "loadFailed";
}

/** 同一用途只接受最后一次请求；即使传输未能真正取消，也不能应用旧结果。 */
export class ReaderRequestGate {
  private active?: AbortController;

  begin() {
    this.cancel();
    const controller = new AbortController();
    this.active = controller;
    return {
      signal: controller.signal,
      isCurrent: () => this.active === controller && !controller.signal.aborted,
      finish: () => { if (this.active === controller) this.active = undefined; },
    };
  }

  cancel() {
    this.active?.abort();
    this.active = undefined;
  }
}

/** 物理尾部必须经列表的测量和可见项同时确认；跟随容差不是已读阈值。 */
export function isObservedReaderTail(input: {
  offset: number; content: number; viewport: number; lastVisible: boolean; currentEnd: boolean;
}): boolean {
  return input.lastVisible && input.currentEnd && input.content > 0 && input.viewport > 0
    && input.offset >= Math.max(0, input.content - input.viewport) - 2;
}

function readerRequestMatcher(requestId: string, target: SessionTargetIdentity): (item: TimelineItem) => boolean {
  let askId: string | undefined;
  try {
    const decoded: unknown = JSON.parse(requestId);
    const hostTarget = [target.sessionId, target.endpointId, target.normalizedCwd, target.processGeneration].join("\u0000");
    if (Array.isArray(decoded) && decoded.length === 2) {
      if (decoded[0] !== hostTarget || typeof decoded[1] !== "string") return () => false;
      askId = decoded[1];
    }
  } catch { /* 普通 Plan ID 不是 JSON */ }
  return (item) => {
    if (item.kind !== "tool") return false;
    const args = item.toolArgs;
    if (args && typeof args === "object" && !Array.isArray(args) && args.requestId === requestId) return true;
    return item.toolCallId === requestId || (askId !== undefined && item.toolCallId === askId);
  };
}

/** 只取确切的同目标 request 字段；不可按文案、子串或“最近一次”配对。 */
export function findReaderRequestItem(items: readonly TimelineItem[], requestId: string, target: SessionTargetIdentity): TimelineItem | undefined {
  return items.find(readerRequestMatcher(requestId, target));
}

export function readerAskTimeline(items: TimelineItem[], requestId: string | undefined, target: SessionTargetIdentity | undefined): TimelineItem[] {
  if (requestId === undefined) return items;
  // 指定通知请求时，精确项缺失就只用 direct 的问题，绝不借同会话的另一张问卷。
  return target ? items.filter(readerRequestMatcher(requestId, target)) : [];
}
