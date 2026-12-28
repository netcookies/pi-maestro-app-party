import type { SessionSummaryPatch } from "@maestro-mobile/shared";

export const MAX_MESSAGE_PREVIEW_LENGTH = 256;

export type PiMessageSummary = Pick<SessionSummaryPatch, "lastMessage" | "lastUserMessageAt">;

type Entry = Record<string, unknown>;

function asEntry(value: unknown): Entry | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Entry : undefined;
}

export function boundedPreviewText(text: string): string {
  // 不截断代理对，也不让缓存内的小切片引用整段原文。
  const prefix = text.slice(0, MAX_MESSAGE_PREVIEW_LENGTH).replace(/[\uD800-\uDBFF]$/u, "");
  return Buffer.from(prefix, "utf16le").toString("utf16le");
}

export function messagePreview(content: unknown): string | undefined {
  let preview = "";
  const append = (text: string) => {
    const part = text.trimStart();
    if (!part) return;
    if (preview) preview += " ";
    preview += part.slice(0, MAX_MESSAGE_PREVIEW_LENGTH - preview.length).trimEnd();
  };
  if (typeof content === "string") append(content);
  else if (Array.isArray(content)) {
    for (const value of content) {
      const block = asEntry(value);
      if (block?.type === "text" && typeof block.text === "string") append(block.text);
      if (preview.length >= MAX_MESSAGE_PREVIEW_LENGTH) break;
    }
  }
  const bounded = boundedPreviewText(preview).replace(/\s+/gu, " ").trim();
  return bounded || undefined;
}

export function piMessageTimestamp(value: unknown): number | undefined {
  const time = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? time : undefined;
}

export function projectPiMessage(value: unknown, fallbackAt?: unknown): {
  role: "user" | "assistant";
  at?: number;
  text?: string;
} | undefined {
  const message = asEntry(value);
  if (message?.role !== "user" && message?.role !== "assistant") return undefined;
  const at = piMessageTimestamp(message.timestamp) ?? piMessageTimestamp(fallbackAt);
  // 不拿工具输出、思考块、失败重试或图片正文当预览。纯图片用户消息仍有交互时间。
  const failed = message.role === "assistant"
    && (message.stopReason === "error" || message.stopReason === "aborted" || typeof message.errorMessage === "string");
  return { role: message.role, at, text: failed ? undefined : messagePreview(message.content) };
}

/** 以从新到旧的顺序消费，找到两种摘要即停止。 */
export function addRecentPiEntry(summary: PiMessageSummary, value: unknown): boolean {
  const entry = asEntry(value);
  if (entry?.type !== "message") return false;
  const message = projectPiMessage(entry.message, entry.timestamp);
  if (!message) return false;
  if (!summary.lastMessage && message.text) summary.lastMessage = message.text;
  if (!summary.lastUserMessageAt && message.role === "user" && message.at !== undefined) {
    summary.lastUserMessageAt = new Date(message.at).toISOString();
  }
  return Boolean(summary.lastMessage && summary.lastUserMessageAt);
}

export function recentPiMessages(entries: Iterable<unknown>): PiMessageSummary {
  const summary: PiMessageSummary = {};
  for (const entry of entries) if (addRecentPiEntry(summary, entry)) break;
  return summary;
}

/** 用于已加载的 TUI entries；从尾部短路，不复制、重读或反转历史。 */
export function* newestPiEntries(entries: readonly unknown[]): Generator<unknown> {
  for (let index = entries.length - 1; index >= 0; index--) yield entries[index];
}
