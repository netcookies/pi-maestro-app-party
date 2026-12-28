import type { NotificationHistory, NotificationRecord, SessionTargetIdentity } from "@maestro-mobile/shared";
import { sessionTargetKey } from "@maestro-mobile/shared";
import {
  inboxDialogPending, inboxRecordKey, inboxTime, isInboxDecision, isLiveInboxTarget,
  type InboxItem, type InboxTargetInfo,
} from "./dashboard-logic";
import type { DialogEntry } from "./extension-ui-queue";

const MAX_HISTORY = 200;
export const RECENT_DESKTOP_INPUT_MS = 2 * 60_000;
export const RECENT_LIVE_REMINDER_MS = 5 * 60_000;
export const MAX_QUICK_REPLY_LENGTH = 2_048;

export interface NotificationArchive {
  instanceId?: string;
  through: number;
  gap: boolean;
  hasMore: boolean;
  events: readonly NotificationRecord[];
}

export const EMPTY_NOTIFICATION_ARCHIVE: NotificationArchive = {
  through: 0, gap: false, hasMore: false, events: [],
};

const validSequence = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const validInstance = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_.-]{1,128}$/.test(value);
// 旧 PID/时间标识仍可分页；不同机器可能撞号，不能用于跨启动的系统通知导航。
const routableInstance = (value: unknown): value is string => typeof value === "string"
  && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

function recordOrder(a: NotificationRecord, b: NotificationRecord): number {
  return (inboxTime(b.occurredAt) ?? 0) - (inboxTime(a.occurredAt) ?? 0) || b.seq - a.seq;
}

export function inboxRecordDedupeKey(record: NotificationRecord): string {
  return JSON.stringify([record.instanceId ?? null, record.kind, record.sessionId,
    isLiveInboxTarget(record.target, record.sessionId) ? sessionTargetKey(record.target) : null, record.dedupeKey || record.eventId]);
}

/** 历史仅在内存保留有界摘要；按事件 ID 去重，再按精确目标和 Host 的语义键去重。 */
export function mergeInboxRecords(...sources: ReadonlyArray<readonly NotificationRecord[]>): readonly NotificationRecord[] {
  const byId = new Map<string, NotificationRecord>();
  const semanticKeys = new Set<string>();
  const all = sources.flat().sort(recordOrder);
  for (const record of all) {
    const id = inboxRecordKey(record);
    const semanticKey = inboxRecordDedupeKey(record);
    if (byId.has(id) || semanticKeys.has(semanticKey)) continue;
    byId.set(id, { ...record, title: record.title.slice(0, 140), body: record.body.slice(0, 240) });
    semanticKeys.add(semanticKey);
    if (byId.size >= MAX_HISTORY) break;
  }
  return [...byId.values()];
}

/** 游标只接受 Host 的 through。实时 seq 可能跳号，绝不拿它覆盖历史游标。 */
export function acceptNotificationPage(current: NotificationArchive, page: NotificationHistory): NotificationArchive {
  if (!validInstance(page.instanceId) || !Number.isSafeInteger(page.through) || page.through < 0) throw new Error("invalid_notification_history");
  const reset = (current.instanceId !== undefined && page.instanceId !== current.instanceId) || page.through < current.through;
  const after = reset ? 0 : current.through;
  if (page.hasMore && page.through <= after) throw new Error("notification_history_cursor_stalled");
  if (page.events.some((record) => !validSequence(record.seq) || record.seq > page.through || record.seq <= after
    || (record.instanceId !== undefined && record.instanceId !== page.instanceId))) throw new Error("invalid_notification_history_event");
  return {
    instanceId: page.instanceId, through: page.through, hasMore: page.hasMore,
    gap: reset || current.gap || page.gap,
    events: mergeInboxRecords(page.events.map((record) => ({ ...record, instanceId: page.instanceId })), reset ? [] : current.events),
  };
}

export interface NotificationSettings {
  askEnabled: boolean;
  settledEnabled: boolean;
  failureEnabled: boolean;
  waitEnabled: boolean;
  quietDesktop: boolean;
}

export function shouldAlertInbox(item: InboxItem, settings: NotificationSettings, {
  muted, desktopInputAt, now,
}: { muted: boolean; desktopInputAt?: string; now: number }): boolean {
  if (muted) return false;
  const { kind } = item;
  if (kind === "complete" ? !settings.settledEnabled
    : kind === "failure" ? !settings.failureEnabled
      : kind === "wait" || kind === "attention" ? !settings.waitEnabled : !settings.askEnabled) return false;
  const inputs = inboxTime(desktopInputAt);
  const recentInput = inputs !== undefined && inputs <= now && now - inputs < RECENT_DESKTOP_INPUT_MS;
  // 只用用户实际输入的时间；不读取 heartbeat、普通最后活动或模型生成时间。
  return !(settings.quietDesktop && recentInput && item.priority === "normal"
    && (kind === "complete" || kind === "wait" || kind === "attention"));
}

/** OS 数据只含匿名投递票和 Host 实例内序号，不保存会话/请求/项目/问题正文。 */
export interface InboxNotificationPointer {
  inboxVersion: 1;
  ticket: string;
  instanceId?: string;
  seq?: number;
}

export function inboxNotificationPointer(ticket: string, record?: NotificationRecord): InboxNotificationPointer {
  return routableInstance(record?.instanceId) && validSequence(record?.seq)
    ? { inboxVersion: 1, ticket, instanceId: record.instanceId, seq: record.seq }
    : { inboxVersion: 1, ticket };
}

export function readInboxNotificationPointer(data: unknown): InboxNotificationPointer | undefined {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return;
  const { inboxVersion, ticket, instanceId, seq } = data as Record<string, unknown>;
  if (inboxVersion !== 1 || typeof ticket !== "string" || !/^inbox-[a-z0-9]{1,24}-[0-9]{1,12}$/.test(ticket)) return;
  if (instanceId === undefined && seq === undefined) return { inboxVersion, ticket };
  if (routableInstance(instanceId) && validSequence(seq)) return { inboxVersion, ticket, instanceId, seq };
}

/** 通过 Host 当前实例和精确序号解开冷启动通知。不同实例的同序号不是同一通知。 */
export function recordForPointer(page: Pick<NotificationHistory, "instanceId" | "events">, pointer: InboxNotificationPointer): NotificationRecord | undefined {
  if (pointer.instanceId === undefined || pointer.seq === undefined || page.instanceId !== pointer.instanceId) return;
  return page.events.find((record) => record.seq === pointer.seq
    && (record.instanceId === undefined || record.instanceId === page.instanceId));
}

export interface WorkbenchRoute {
  pathname: "/session";
  params: { id: string; targetKey: string; requestId?: string; from: "workbench" };
}

export function inboxRoute(item: InboxItem, targets: ReadonlyMap<string, InboxTargetInfo>, pending: readonly InboxItem[], now = Date.now()): WorkbenchRoute | undefined {
  if (!item.target) return;
  const targetKey = sessionTargetKey(item.target);
  const currentTarget = targets.get(targetKey)?.target;
  if (!currentTarget) return;
  const { requestId } = item;
  if (isInboxDecision(item.kind) || requestId !== undefined) {
    const unexpired = (deadline: number | undefined) => deadline === undefined || (Number.isFinite(deadline) && now < deadline);
    if (!requestId || !unexpired(item.deadlineAt) || !pending.some((entry) => entry.requestId === requestId
      && isInboxDecision(entry.kind) && unexpired(entry.deadlineAt) && entry.target && sessionTargetKey(entry.target) === targetKey
      && (entry.kind === item.kind || entry.key === item.key || (item.kind === "wait" && item.key === `wait:${entry.key}`)
        || (entry.kind === "refine" && item.kind === "planReview")))) return;
  }
  // 缺失当前精确请求不是会话路由：省掉 requestId 会打开同一会话的其他待办。
  return { pathname: "/session", params: { id: currentTarget.sessionId, targetKey, from: "workbench", ...(requestId ? { requestId } : {}) } };
}

export interface QuickReplyTicket {
  requestId: string;
  target: SessionTargetIdentity;
  generation: number;
  receivedAt: number;
  request: DialogEntry["request"];
  deadlineAt?: number;
}

export function getQuickReplyTicket(record: NotificationRecord, dialogs: readonly DialogEntry[], generation: number, now: number): QuickReplyTicket | undefined {
  if (record.kind !== "ask_pending" || !record.requestId || !isLiveInboxTarget(record.target, record.sessionId)
    || (record.deadlineAt !== undefined && now >= record.deadlineAt)) return;
  const targetKey = sessionTargetKey(record.target);
  const entry = dialogs.find(({ request, target }) => request.id === record.requestId && request.sessionId === record.sessionId
    && target && sessionTargetKey(target) === targetKey);
  if (!entry || !inboxDialogPending(entry, now)) return;
  const { request } = entry;
  // 选择/确认/编辑器、问卷或没有可信 producer 显式声明的 input 一律只打开详情。
  if (request.method !== "input" || request.quickReply !== "plain_text" || request.questions !== undefined || request.options !== undefined) return;
  return { requestId: request.id, target: record.target, generation, receivedAt: entry.receivedAt, request, deadlineAt: record.deadlineAt };
}

export function isQuickReplyCurrent(ticket: QuickReplyTicket, dialogs: readonly DialogEntry[], generation: number, now: number): boolean {
  return ticket.generation === generation && (ticket.deadlineAt === undefined || now < ticket.deadlineAt)
    && dialogs.some((entry) => entry.request === ticket.request && entry.receivedAt === ticket.receivedAt
      && entry.target && sessionTargetKey(entry.target) === sessionTargetKey(ticket.target) && inboxDialogPending(entry, now));
}
