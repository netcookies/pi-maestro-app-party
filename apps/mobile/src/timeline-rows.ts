import type { TimelineItem } from "@maestro-mobile/shared";
import { isSystemContinuationPrompt } from "./notice";

export type TimelineFilter = "all" | "dialogue" | "important";

export type TimelineRow =
  | { type: "item"; item: TimelineItem }
  | { type: "tool_group"; id: string; items: TimelineItem[]; invocationCount: number; status: "running" | "failed" | "completed" | "pending" };

const INTERACTIVE_TOOL_NAMES = new Set(["ask-user-question", "plan", "plan_update", "plan_confirm"]);

function isInteractive(item: TimelineItem): boolean {
  const name = item.toolName?.toLowerCase();
  return !!name && (INTERACTIVE_TOOL_NAMES.has(name) || name.includes("ask") || name.includes("question") || name.includes("confirm") || name.includes("plan"));
}

function isCompletedResult(item: TimelineItem): boolean {
  return item.id.startsWith("live-tool-") || (item.id.startsWith("replay-tool-") && !item.id.startsWith("replay-toolcall-") && !item.id.startsWith("replay-ask-"));
}

export function toolInvocationCount(items: readonly TimelineItem[]): number {
  const callIds = new Set(items.map((item) => item.toolCallId).filter((id): id is string => !!id));
  const withoutCallId = items.filter((item) => !item.toolCallId).length;
  return callIds.size + withoutCallId;
}

function toolStatus(items: TimelineItem[]): "running" | "failed" | "completed" | "pending" {
  const completedCallIds = new Set(items
    .filter((item) => isCompletedResult(item) && item.toolCallId)
    .map((item) => item.toolCallId as string));
  if (items.some((item) => item.status === "running"
    || ((item.id.startsWith("live-toolcall-") || item.id.startsWith("replay-toolcall-"))
      && item.toolCallId !== undefined && !completedCallIds.has(item.toolCallId)))) return "running";
  if (items.some((item) => item.status === "failed" || item.isError || item.error)) return "failed";
  if (items.every((item) => item.status === "completed" || isCompletedResult(item)
    || (item.toolCallId !== undefined && completedCallIds.has(item.toolCallId)))) return "completed";
  return "pending";
}

export function isTimelineFailure(item: TimelineItem): boolean {
  return item.status === "failed" || item.isError === true || item.error !== undefined;
}

function canGroup(item: TimelineItem): boolean {
  return item.kind === "tool" && !item.error && !isInteractive(item);
}

export function isDialogueItem(item: TimelineItem): boolean {
  return isTimelineFailure(item) || item.kind === "assistant"
    || (item.kind === "user" && !isSystemContinuationPrompt(item.text));
}

export function timelineRowKey(row: TimelineRow): string {
  return row.type === "item" ? row.item.id : `tool-group:${row.id}`;
}

export function timelineRowContains(row: TimelineRow, itemId: string): boolean {
  return row.type === "item" ? row.item.id === itemId : row.items.some((item) => item.id === itemId);
}

export function buildTimelineRows(items: readonly TimelineItem[], filter: TimelineFilter = "all", previous: TimelineRow[] = [], focusedItemId?: string): TimelineRow[] {
  const oldRows = new Map(previous.map((row) => [timelineRowKey(row), row]));
  const rows: TimelineRow[] = [];
  let group: TimelineItem[] = [];
  const pushItem = (item: TimelineItem) => {
    const old = oldRows.get(item.id);
    rows.push(old?.type === "item" && old.item === item ? old : { type: "item", item });
  };
  const flush = () => {
    if (group.length === 0) return;
    if (group.length === 1) pushItem(group[0]!);
    else {
      const id = group[0]!.id;
      const old = oldRows.get(`tool-group:${id}`);
      // 流式 delta 保留未改变的数据引用，因此不会重绘其他组或计算其状态。
      rows.push(old?.type === "tool_group" && old.items.length === group.length && group.every((item, index) => item === old.items[index])
        ? old : { type: "tool_group", id, items: group, invocationCount: toolInvocationCount(group), status: toolStatus(group) });
    }
    group = [];
  };

  for (const item of items) {
    if (filter === "dialogue" && !isDialogueItem(item)) continue;
    if (filter === "important" && !isTimelineFailure(item) && item.kind !== "notice" && item.kind !== "system" && !isInteractive(item)) continue;
    if (item.kind === "assistant" && !item.text.trim() && !isTimelineFailure(item) && !(item.images?.length)) continue;
    // 精确命中的工具条目单列展示，不在组的头部冒充命中。
    if (canGroup(item) && item.id !== focusedItemId) group.push(item);
    else {
      flush();
      pushItem(item);
    }
  }
  flush();
  return rows.length === previous.length && rows.every((row, index) => row === previous[index])
    ? previous : rows;
}
