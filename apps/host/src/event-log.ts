import type { HostEvent, MessageAnchor, NotificationHistory, NotificationRecord, SessionTargetIdentity, ToolBodyPage } from "@maestro-mobile/shared";
import { HISTORY_CHANGED, sessionTargetKey } from "@maestro-mobile/shared";

/** 分布式 Omit：对联合类型的每个成员分别 Omit（TS 默认 Omit 不是分布式的） */
export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/**
 * EventLog — 事件日志（顺序序列号 + 持久化支持）
 * 用于断线重连后的增量同步
 */
export class EventLog {
  private readonly events: Array<{ value: HostEvent; bytes: number }> = [];
  private retainedBytes = 0;
  private nextSeq = 1;
  private readonly maxEntries: number;
  private readonly maxBytes: number;

  constructor(maxEntries = 10_000, maxBytes = 16 * 1024 * 1024) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
  }

  get nextSequence(): number {
    return this.nextSeq;
  }

  record(event: DistributiveOmit<HostEvent, "seq">): HostEvent {
    const seq = this.nextSeq++;
    const full: HostEvent = { ...event, seq } as HostEvent;
    const bytes = Buffer.byteLength(JSON.stringify(full), "utf8");
    if (bytes <= this.maxBytes) {
      this.events.push({ value: full, bytes });
      this.retainedBytes += bytes;
      while (this.events.length > this.maxEntries || this.retainedBytes > this.maxBytes) {
        const removed = this.events.shift();
        if (!removed) break;
        this.retainedBytes -= removed.bytes;
      }
    }
    return full;
  }

  /** 复用已有的有界事件日志，不为每个连接再缓存一份实时工具正文。 */
  toolBody(target: SessionTargetIdentity, anchor: MessageAnchor, offset: number): ToolBodyPage {
    const event = this.events.find(({ value }) => value.seq === anchor.index)?.value;
    if (!event || (event.type !== "timeline_item" && event.type !== "timeline_snapshot") || !event.target
      || sessionTargetKey(event.target) !== sessionTargetKey(target)) throw new Error(HISTORY_CHANGED);
    const item = event.type === "timeline_item" ? event.item : event.items.find((candidate) => candidate.id === anchor.itemId);
    if (item?.kind !== "tool" || item.id !== anchor.itemId || offset > item.text.length) throw new Error(HISTORY_CHANGED);
    const text = item.text.slice(offset, offset + 24 * 1024);
    const end = offset + text.length;
    return { text, ...(end < item.text.length ? { nextOffset: end } : {}) };
  }

  notificationHistory(instanceId: string, after: number, previous?: string, limit = 50): NotificationHistory {
    const head = this.nextSeq - 1;
    const reset = (previous !== undefined && previous !== instanceId) || after > head;
    const cursor = reset ? 0 : after;
    const events: NotificationRecord[] = [];
    let gap = reset || cursor + 1 < (this.events[0]?.value.seq ?? this.nextSeq);
    let through = cursor;
    let bytes = 0;
    for (const entry of this.events) {
      if (entry.value.seq <= cursor) continue;
      if (entry.value.seq > through + 1) gap = true;
      if (entry.value.type === "notification_event") {
        if (entry.bytes > 256 * 1024) gap = true;
        else {
          if (events.length >= limit || bytes + entry.bytes > 256 * 1024) return { instanceId, through, gap, events, hasMore: true };
          events.push(entry.value);
          bytes += entry.bytes;
        }
      }
      through = entry.value.seq;
    }
    return { instanceId, through: head, gap: gap || through !== head, events, hasMore: false };
  }

  eventsSince(seq: number): HostEvent[] {
    return this.events.filter((entry) => entry.value.seq > seq).map((entry) => entry.value);
  }

  get all(): HostEvent[] {
    return this.events.map((entry) => entry.value);
  }
}