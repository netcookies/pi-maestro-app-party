/**
 * Dashboard 纯逻辑 — 态势总览数据推导（不依赖 React / store，可单测）
 *
 * 数据来源合同：
 * - monitor: 当前窗口快照；调用方优先使用 Protocol v2 workspace projections
 * - executionSummaries: Desktop Plugin 精确 target 的实时执行摘要
 * - sessionErrors: 当前连接期间收到的会话错误
 * - maestro: flow-schedule 调度投影（MaestroState）
 * - pendingAsks: extension-ui 队列中待用户处理的 ask 弹窗
 *
 * 注意：Token 用量只来自 Host 的 exact-target session usage；无有效 usage 样本时不显示虚构数字。
 */
import type {
  MaestroState,
  MonitorState,
  HostSessionList,
  NotificationRecord,
  MonitorAttentionSummary,
  MonitorWindowSummary,
  SessionExecutionSummary,
  SessionState,
  SessionTargetIdentity,
  SessionUsageSummary,
} from "@maestro-mobile/shared";
import { isSessionTargetIdentity, sessionTargetKey } from "@maestro-mobile/shared";
import type { PlanRefineState } from "@maestro-mobile/mobile-sdk";
import type { AppState } from "./app-state";
import type { DialogEntry } from "./extension-ui-queue";

/** A session list snapshot marks target projection hydration for the active connection. */
export function isSessionListHydrated(list: HostSessionList | null): boolean {
  return list !== null;
}

/** extension-ui 队列中待处理弹窗的最小投影（解耦 DialogEntry 结构） */
export interface PendingAskItem {
  requestId: string;
  sessionId: string;
  target?: SessionTargetIdentity;
  method: string;
  title?: string;
  message?: string;
}

/** 「需要关注」按窗口分组的告警 */
export interface AttentionGroup {
  key: string;
  windowName: string;
  items: MonitorAttentionSummary[];
}

export interface DashboardInput {
  monitor: MonitorState | null;
  maestro: MaestroState | null;
  pendingAsks: PendingAskItem[];
  pendingPlans?: number;
  executionSummaries?: readonly SessionExecutionSummary[];
  sessions?: readonly SessionState[];
  /** 会话 Tab 的 Current / All 数量，优先于 Monitor 窗口投影。 */
  sessionWindowCounts?: { active: number; total: number };
  sessionErrors?: readonly { key: string; windowName: string; code: string; message: string }[];
}

export interface DashboardMetrics {
  totalWindows: number;
  /** 活跃窗口（status === running，即 telemetry heartbeat 新鲜） */
  activeWindows: number;
  /** 今日 Run 完成：updatedAt 在今日（本地时区）且 state=completed 的调度数 */
  runsCompletedToday: number;
  /** 进行中（active）的调度数 */
  runsActive: number;
  /** Teammate 工作中：各窗口 facets.teammate-agents 中 status=running 的 agent 总数 */
  teammatesWorking: number;
  /** 可见的 teammate agent 总数 */
  teammatesTotal: number;
  /** 当前 exact-target session list 中今日有活动的会话数。 */
  activeSessionsToday: number;
  totalSessions: number;
  /** 当前 exact-target execution summaries 中已完成/全部 todo 数；无摘要时为 null。 */
  completedTasks: number | null;
  totalTasks: number | null;
  /** 等待处理 = 待处理 Ask + 待处理 Plan + 系统警告 */
  waitingAsk: number;
  waitingPlan: number;
  waitingAttention: number;
  waitingCount: number;
  attentionGroups: AttentionGroup[];
}

/** Monitor 窗口列表 key（与 monitor.tsx / teammate.tsx 一致） */
export function windowKey(w: MonitorWindowSummary): string {
  return `${w.identity.workspaceId}-${w.identity.ownerId}`;
}

/** 本地时区同一天判断（Invalid Date 恒为 false） */
export function isSameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear()
    && a.getMonth() === b.getMonth()
    && a.getDate() === b.getDate()
  );
}

/** 提取窗口 teammate-agents facet 的 agents 数组（结构异常时安全返回空） */
function agentsOfWindow(w: MonitorWindowSummary): Array<{ status?: unknown }> {
  for (const f of w.facets ?? []) {
    if (f && typeof f === "object" && !Array.isArray(f)) {
      const facet = f as unknown as Record<string, unknown>;
      if (facet.kind === "teammate-agents") {
        const data = facet.data as { agents?: unknown } | undefined;
        if (data && Array.isArray(data.agents)) {
          return data.agents.filter((a): a is { status?: unknown } =>
            typeof a === "object" && a !== null) as Array<{ status?: unknown }>;
        }
      }
    }
  }
  return [];
}

/** 提取窗口上下文压力百分比（0-100；无数据返回 null） */
export function getWindowContextPressure(w: MonitorWindowSummary): number | null {
  for (const f of w.facets ?? []) {
    if (f && typeof f === "object" && !Array.isArray(f)) {
      const facet = f as unknown as Record<string, unknown>;
      if (facet.kind === "teammate-agents") {
        const data = facet.data as { contextPressure?: unknown } | undefined;
        if (data && data.contextPressure !== undefined && data.contextPressure !== null) {
          const cp = data.contextPressure;
          if (typeof cp === "number" && Number.isFinite(cp)) {
            return Math.max(0, Math.min(100, Math.round(cp)));
          }
          if (typeof cp === "object" && cp !== null && "percent" in cp) {
            const p = (cp as { percent?: unknown }).percent;
            if (typeof p === "number" && Number.isFinite(p)) {
              return Math.max(0, Math.min(100, Math.round(p)));
            }
          }
        }
      }
    }
  }
  return null;
}

export interface ActiveUsageTarget {
  sessionId: string;
  targetKey: string;
}

/** 返回会话 Tab Current 集合中的非历史 exact target；每个 sessionId 至多一个 target。 */
export function getActiveUsageTargets(
  sessions: readonly SessionState[],
  activeSessionTargets: Iterable<readonly [string, string]>,
): ActiveUsageTarget[] {
  const visibleSessionIds = new Set(
    sessions.filter((session) => session.presentation?.visibility === "session_list").map((session) => session.id),
  );
  return [...activeSessionTargets]
    .filter(([sessionId, targetKey]) => {
      if (!visibleSessionIds.has(sessionId)) return false;
      try {
        const target = JSON.parse(targetKey) as unknown;
        return Array.isArray(target) && target[1] !== "history";
      } catch {
        return false;
      }
    })
    .map(([sessionId, targetKey]) => ({ sessionId, targetKey }));
}

export function selectMissingUsageTargets(
  targets: readonly ActiveUsageTarget[],
  usageByTarget: ReadonlyMap<string, SessionUsageSummary>,
): ActiveUsageTarget[] {
  return targets.filter(({ targetKey }) => !usageByTarget.has(targetKey));
}

/** 汇总所有 Current exact-target 会话的 usage；没有有效样本时返回 null。 */
export function aggregateSessionUsage(usages: readonly SessionUsageSummary[]): SessionUsageSummary | null {
  const valid = usages.filter((usage) => usage.entries > 0);
  if (valid.length === 0) return null;
  return valid.reduce<SessionUsageSummary>((total, usage) => ({
    sessionId: "active-sessions",
    entries: total.entries + usage.entries,
    input: total.input + usage.input,
    output: total.output + usage.output,
    cacheRead: total.cacheRead + usage.cacheRead,
    cacheWrite: total.cacheWrite + usage.cacheWrite,
    reasoning: total.reasoning + usage.reasoning,
    totalTokens: total.totalTokens + usage.totalTokens,
    cost: total.cost + usage.cost,
    context: null,
  }), {
    sessionId: "active-sessions",
    entries: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    totalTokens: 0,
    cost: 0,
    context: null,
  });
}

/** 汇总缓存命中率：沿用会话列表口径 cacheRead / (input + cacheRead)。 */
export function getCacheHitPercent(usage: SessionUsageSummary): number | null {
  const denominator = usage.input + usage.cacheRead;
  return denominator > 0 ? Math.round((usage.cacheRead / denominator) * 100) : null;
}

/** 态势总览指标推导（纯函数；now 可注入便于测试） */
export function deriveDashboardMetrics(input: DashboardInput, now: Date = new Date()): DashboardMetrics {
  const windows = input.monitor?.windows ?? [];
  const schedules = input.maestro?.schedules ?? [];

  let teammatesWorking = 0;
  let teammatesTotal = 0;
  const attentionGroups: AttentionGroup[] = [];

  for (const w of windows) {
    const agents = agentsOfWindow(w);
    teammatesTotal += agents.length;
    const agentsRunning = agents.filter((a) => a.status === "running").length;
    teammatesWorking += agentsRunning;
    const warnings = Array.isArray(w.attention)
      ? w.attention.filter((item) => item.code !== "ask_pending")
      : [];
    if (warnings.length > 0) {
      attentionGroups.push({
        key: windowKey(w),
        windowName: w.name ?? "未命名窗口",
        items: warnings,
      });
    }
  }

  if (input.executionSummaries) {
    teammatesWorking = input.executionSummaries.reduce((total, summary) => total + summary.teammate.running, 0);
    teammatesTotal = input.executionSummaries.reduce((total, summary) => total + summary.teammate.total, 0);
  }

  for (const error of input.sessionErrors ?? []) {
    attentionGroups.push({
      key: `session-error:${error.key}`,
      windowName: error.windowName,
      items: [{ code: error.code, severity: "error", message: error.message }],
    });
  }

  const runsCompletedToday = schedules.filter(
    (s) => s.state === "completed" && isSameLocalDay(new Date(s.updatedAt), now),
  ).length;
  const runsActive = schedules.filter((s) => s.state === "active").length;
  const sessions = input.sessions ?? [];
  const activeSessionsToday = sessions.filter((session) => isSameLocalDay(new Date(session.updatedAt), now)).length;
  const totalSessions = sessions.length;
  // `todos` is a bounded window per session, so aggregate counts come from the producer.
  const completedTasks = input.executionSummaries
    ? input.executionSummaries.reduce((total, summary) => total + (summary.todoCounts?.done
      ?? summary.todos.filter((todo) => ["completed", "done"].includes(todo.status.toLowerCase())).length), 0)
    : null;
  const totalTasks = input.executionSummaries
    ? input.executionSummaries.reduce((total, summary) => total + (summary.todoCounts?.total ?? summary.todos.length), 0)
    : null;

  const waitingAsk = input.pendingAsks.length;
  const waitingPlan = input.pendingPlans ?? 0;
  const waitingAttention = attentionGroups.reduce((n, g) => n + g.items.length, 0);

  return {
    totalWindows: input.sessionWindowCounts?.total ?? windows.length,
    activeWindows: input.sessionWindowCounts?.active ?? windows.filter((w) => w.status === "running").length,
    runsCompletedToday,
    runsActive,
    activeSessionsToday,
    totalSessions,
    completedTasks,
    totalTasks,
    teammatesWorking,
    teammatesTotal,
    waitingAsk,
    waitingPlan,
    waitingAttention,
    waitingCount: waitingAsk + waitingPlan + waitingAttention,
    attentionGroups,
  };
}

export type InboxKind = "ask" | "planReview" | "planConfirm" | "plan" | "refine" | "failure" | "wait" | "complete" | "attention";
export type InboxPriority = "urgent" | "high" | "normal";

export interface InboxItem {
  key: string;
  kind: InboxKind;
  priority: InboxPriority;
  title?: string;
  body?: string;
  at?: number;
  deadlineAt?: number;
  longWaiting?: boolean;
  target?: SessionTargetIdentity;
  requestId?: string;
  cwd?: string;
  projectLabel?: string;
  canOpen: boolean;
  reviewable?: boolean;
}

export const INBOX_LONG_WAIT_MS = 5 * 60_000;
export const INBOX_OUTCOME_WINDOW_MS = 24 * 60 * 60_000;
const DEADLINE_SOON_MS = 60_000;
const PRIORITY_RANK: Record<InboxPriority, number> = { urgent: 0, high: 1, normal: 2 };

export function inboxTime(value: string | undefined): number | undefined {
  const date = value ? Date.parse(value) : NaN;
  return Number.isFinite(date) ? date : undefined;
}

function inboxText(value: string | undefined, limit: number): string | undefined {
  return value?.trim().slice(0, limit) || undefined;
}

export function isLiveInboxTarget(target: unknown, id: string): target is SessionTargetIdentity {
  return isSessionTargetIdentity(target) && target.sessionId === id
    && target.endpointId !== "history" && target.processGeneration !== "persisted";
}

export interface InboxTargetInfo {
  target: SessionTargetIdentity;
  title?: string;
  desktopInputAt?: string;
}

/** 只能从本连接的目标投影建立索引，绝不把历史通知的 target 当成当前在线目标。 */
export function getInboxTargets(state: AppState, refineTarget?: SessionTargetIdentity): ReadonlyMap<string, InboxTargetInfo> {
  const targets = new Map<string, InboxTargetInfo>();
  const add = (target: SessionTargetIdentity | undefined, id: string, title?: string, desktopInputAt?: string) => {
    if (!isLiveInboxTarget(target, id)) return;
    const key = sessionTargetKey(target);
    if (state.sessionSummaryPatches.get(key)?.patch.reset) return;
    const existing = targets.get(key);
    const input = state.sessionSummaryPatches.get(key)?.patch.desktopInputAt ?? desktopInputAt ?? existing?.desktopInputAt;
    targets.set(key, { target, title: title || existing?.title, desktopInputAt: input });
  };
  if (state.hostSessionListFresh) {
    for (const session of state.hostSessionList?.sessions ?? []) {
      if (session.target?.endpointId === session.endpointId && session.runtimeStatus !== "history") {
        add(session.target, session.sessionId, session.name ?? session.title, session.desktopInputAt);
      }
    }
  }
  for (const projection of state.workspaceWindowProjections.values()) {
    for (const window of projection.data.windows) if (window.runtimeStatus !== "history") add(window.target, window.sessionId, window.name);
  }
  for (const { target, patch } of state.sessionSummaryPatches.values()) {
    if (patch.runtimeStatus === "idle" || patch.runtimeStatus === "running") {
      add(target, target.sessionId, state.targetedSessions.get(sessionTargetKey(target))?.title, patch.desktopInputAt);
    }
  }
  for (const summary of state.sessionExecutionSummaries.values()) add(summary.target, summary.target.sessionId);
  for (const entry of state.dialogs) if (entry.status === "pending") add(entry.target, entry.request.sessionId);
  for (const entry of state.planRequests) if (entry.status === "pending") add(entry.target, entry.sessionId);
  if (refineTarget) add(refineTarget, refineTarget.sessionId);
  return targets;
}

export function inboxRequestKey(kind: InboxKind, sessionId: string, target: SessionTargetIdentity | undefined, requestId: string): string {
  // 缺失目标的旧客户端条目只供阅读；不会与精确目标合并。
  return JSON.stringify([kind, target ? sessionTargetKey(target) : [sessionId], requestId]);
}

export function inboxRecordKind(record: NotificationRecord): InboxKind | undefined {
  switch (record.kind) {
    case "ask_pending": return "ask";
    case "plan_review_pending": return "planReview";
    case "plan_confirm_pending": return "planConfirm";
    case "plan_pending": return "plan";
    case "agent_settled": return "complete";
    case "session_error": return "failure";
  }
}

export function isInboxDecision(kind: InboxKind): boolean {
  return kind === "ask" || kind === "plan" || kind === "planReview" || kind === "planConfirm" || kind === "refine";
}

export function inboxRecordKey(record: Pick<NotificationRecord, "instanceId" | "eventId">): string {
  return JSON.stringify([record.instanceId ?? null, record.eventId]);
}

/** Host uses the original session_error sequence for its normalized notification identity. */
export function inboxSessionErrorKey(instanceId: string | undefined, sourceSeq: number | undefined): string | undefined {
  if (instanceId === undefined || sourceSeq === undefined) return;
  return inboxRecordKey({ instanceId, eventId: `${instanceId}:${sourceSeq}:session_error` });
}

export function inboxTargetMeta(target: SessionTargetIdentity | undefined, targets: ReadonlyMap<string, InboxTargetInfo>): Pick<InboxItem, "target" | "cwd" | "projectLabel" | "canOpen"> {
  return {
    target,
    cwd: target?.normalizedCwd,
    projectLabel: target?.normalizedCwd.split(/[\\/]+/).filter(Boolean).at(-1) ?? target?.normalizedCwd,
    canOpen: Boolean(target && targets.has(sessionTargetKey(target))),
  };
}

export function inboxItemFromRecord(record: NotificationRecord, targets: ReadonlyMap<string, InboxTargetInfo>): InboxItem | undefined {
  const kind = inboxRecordKind(record);
  if (!kind) return;
  const target = isLiveInboxTarget(record.target, record.sessionId) ? record.target : undefined;
  return {
    key: inboxRecordKey(record), kind,
    priority: kind === "failure" || record.priority === "high" ? "high" : "normal",
    title: inboxText(record.title, 140), body: inboxText(record.body, 240),
    at: inboxTime(record.occurredAt), requestId: record.requestId, deadlineAt: record.deadlineAt,
    ...inboxTargetMeta(target, targets),
  };
}

export function inboxDialogPending(entry: DialogEntry, now: number): boolean {
  const timeout = entry.request.timeout;
  return entry.status === "pending" && (timeout === undefined || (Number.isFinite(timeout) && timeout > 0 && now < entry.receivedAt + timeout));
}

function byInboxPriority(a: InboxItem, b: InboxItem): number {
  return PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]
    || (a.at ?? Number.MAX_SAFE_INTEGER) - (b.at ?? Number.MAX_SAFE_INTEGER)
    || a.key.localeCompare(b.key);
}

export function sortInboxPending(items: readonly InboxItem[]): InboxItem[] {
  return [...items].sort(byInboxPriority);
}

export function sortInboxHistory(items: readonly InboxItem[]): InboxItem[] {
  return [...items].sort((a, b) => (b.at ?? 0) - (a.at ?? 0) || a.key.localeCompare(b.key));
}

/** 只从当前队列和 Refine 投影生成可处理请求；通知（包括补拉历史）不产生待决策请求。 */
export function projectInboxPending(
  state: AppState, targets: ReadonlyMap<string, InboxTargetInfo>, liveRecords: readonly NotificationRecord[],
  now: number, refineState?: PlanRefineState, refineTarget?: SessionTargetIdentity,
): InboxItem[] {
  const metadata = new Map<string, NotificationRecord>();
  for (const record of liveRecords) {
    const kind = inboxRecordKind(record);
    if (!kind || !record.requestId || !isLiveInboxTarget(record.target, record.sessionId)) continue;
    const key = inboxRequestKey(kind, record.sessionId, record.target, record.requestId);
    if ((metadata.get(key)?.seq ?? -1) < record.seq) metadata.set(key, record);
  }
  const entries = new Map<string, InboxItem>();
  const decision = (kind: InboxKind, id: string, requestId: string, target: SessionTargetIdentity | undefined,
    at: number | undefined, title?: string, body?: string, deadline?: number, key = inboxRequestKey(kind, id, target, requestId)) => {
    const record = metadata.get(key);
    const end = record?.deadlineAt === undefined ? deadline : Math.min(record.deadlineAt, deadline ?? Infinity);
    if (end !== undefined && (!Number.isFinite(end) || end <= now)) return;
    const since = at ?? inboxTime(record?.occurredAt);
    const longWaiting = since !== undefined && now - since >= INBOX_LONG_WAIT_MS;
    const urgent = longWaiting || (end !== undefined && end - now <= DEADLINE_SOON_MS);
    entries.set(key, {
      key, kind, priority: urgent ? "urgent" : "high", at: since, requestId, deadlineAt: end, longWaiting,
      ...inboxTargetMeta(target, targets), title: inboxText(title, 140), body: inboxText(body, 240),
    });
  };
  for (const entry of state.dialogs) {
    if (!inboxDialogPending(entry, now)) continue;
    const { request } = entry;
    const target = isLiveInboxTarget(entry.target, request.sessionId) ? entry.target : undefined;
    decision("ask", request.sessionId, request.id, target, entry.receivedAt, request.title, request.message,
      request.timeout === undefined ? undefined : entry.receivedAt + request.timeout);
  }
  for (const entry of state.planRequests) {
    if (entry.status !== "pending" || entry.request.sessionId !== entry.sessionId) continue;
    const target = isLiveInboxTarget(entry.target, entry.sessionId) ? entry.target : undefined;
    decision(entry.request.kind === "review" ? "planReview" : "planConfirm", entry.sessionId, entry.request.requestId,
      target, entry.receivedAt, entry.request.pathLabel, entry.request.markdown);
  }
  if (refineTarget && isLiveInboxTarget(refineTarget, refineTarget.sessionId) && refineState?.kind === "live"
    && !refineState.terminal && (refineState.snapshot.status === "opening" || refineState.snapshot.status === "running" || refineState.snapshot.status === "ready")) {
    const { planRequestId, refineSessionId, operationId, markdown } = refineState.snapshot;
    const related = inboxRequestKey("planReview", refineTarget.sessionId, refineTarget, planRequestId);
    const plan = entries.get(related);
    const key = plan?.key ?? inboxRequestKey("refine", refineTarget.sessionId, refineTarget, JSON.stringify([refineSessionId, operationId]));
    decision("refine", refineTarget.sessionId, planRequestId, refineTarget, plan?.at, plan?.title, markdown, undefined, key);
  }
  const windows = state.workspaceWindowProjections.size
    ? [...state.workspaceWindowProjections.values()].flatMap((projection) => projection.data.windows)
    : state.monitor?.windows ?? [];
  const decisionsByTarget = new Set([...entries.values()].filter((entry) => entry.kind === "ask" && entry.target).map((entry) => sessionTargetKey(entry.target!)));
  for (const window of windows) {
    const target = isLiveInboxTarget(window.target, window.sessionId) ? window.target : undefined;
    const key = target ? sessionTargetKey(target) : windowKey(window);
    for (const alert of window.attention ?? []) {
      // 遥测只证明正在等待，不证明某个 request 仍可回应。
      if (alert.code === "ask_pending" && decisionsByTarget.has(key)) continue;
      const kind = alert.code === "ask_pending" ? "wait" : alert.severity === "error" ? "failure" : "attention";
      const id = JSON.stringify([kind, key, alert.code]);
      entries.set(id, {
        key: id, kind, priority: alert.severity === "error" ? "high" : "normal",
        title: inboxText(window.name, 140), body: inboxText(alert.message, 240), ...inboxTargetMeta(target, targets),
      });
    }
  }
  return sortInboxPending([...entries.values()]);
}
