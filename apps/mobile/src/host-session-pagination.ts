import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { sessionTargetKey, type HostSessionList, type HostSessionListScope, type HostSessionSummary, type SessionPresentation, type SessionSummaryPatch, type SessionTargetIdentity, type SessionVisibility, type WorkspaceWindowProjection } from "@maestro-mobile/shared";
import { isSessionPresentation as isServerSessionPresentation } from "@maestro-mobile/mobile-sdk/protocol";
import { filterSessionSummaries, type SessionFilter } from "./filter-state";

export { isServerSessionPresentation };

/** 列表成员和角色的版本标记，忽略遥测活跃度及排序变动。 */
export function sessionRoleRevision(projections: Iterable<WorkspaceWindowProjection>, visibility?: SessionVisibility): string {
  return JSON.stringify(
    [...projections].flatMap((projection) => projection.data.windows)
      .filter((window) => (window.presentation?.role === "monitor" || window.presentation?.role === "session")
        && (visibility === undefined || window.presentation.visibility === visibility))
      .map((window) => JSON.stringify([
        window.target ? sessionTargetKey(window.target) : [window.sessionId, window.identity.workspaceId, window.identity.ownerId, window.identity.ownerNonce, window.endpointId],
        window.presentation?.role, window.presentation?.visibility, window.presentation?.revision,
      ]))
      .sort(),
  );
}

export function filterSessionsByVisibility(
  sessions: readonly HostSessionSummary[],
  visibility: SessionVisibility,
): HostSessionSummary[] {
  return sessions.filter((session) => session.presentation?.visibility === visibility);
}

/** Current shows a known runtime in the Sessions list, including readonly sleeping telemetry. */
export function isCurrentSessionSummary(session: HostSessionSummary): boolean {
  const status = session.runtimeStatus;
  return (status === "running" || status === "idle" || status === "sleeping")
    && session.presentation?.visibility === "session_list";
}

export const MAX_SESSION_LIST_ROWS = 5_000;
export const MAX_AUTO_EMPTY_SESSION_PAGES = 3;
const MAX_SESSION_LIST_CURSORS = 512;

export interface HostSessionPageState {
  sessions: HostSessionSummary[];
  nextCursor?: string;
  hasMore: boolean;
  total?: number;
  revision?: number;
  /** 已停止继续收集，不代表 Host 上没有更多会话。 */
  limited?: true;
}

export function mergeSessionPresentation<T extends { presentation?: SessionPresentation }>(
  current: T | undefined,
  incoming: T,
): T {
  const currentRevision = current?.presentation?.revision;
  const incomingRevision = incoming.presentation?.revision;
  if (current && currentRevision !== undefined && incomingRevision !== undefined && incomingRevision < currentRevision) {
    return current;
  }
  return incoming.presentation && isServerSessionPresentation(incoming.presentation)
    ? incoming
    : current ? { ...incoming, presentation: current.presentation } : incoming;
}

export type TargetedCapability = "unknown" | "supported" | "unsupported";

export function shouldRequestTargetedSummaries(input: {
  capability: TargetedCapability;
  inFlight: boolean;
  failureCount: number;
  maxFailures: number;
  retryAt: number;
  now: number;
}): boolean {
  return input.capability !== "unsupported"
    && !input.inFlight
    && input.failureCount < input.maxFailures
    && input.now >= input.retryAt;
}

export function isTargetedResponseCurrent(input: {
  expectedGeneration: number;
  currentGeneration: number;
  expectedHostIdentity: string;
  currentHostIdentity: string;
  connected: boolean;
}): boolean {
  return input.connected
    && input.expectedGeneration === input.currentGeneration
    && input.expectedHostIdentity === input.currentHostIdentity;
}

export function canLoadMoreSessions(input: {
  connected: boolean;
  hasMore: boolean;
  nextCursor?: string;
  loading: boolean;
  lastRequestedCursor?: string;
  firstPageInFlight?: boolean;
}): boolean {
  return input.connected
    && input.hasMore
    && Boolean(input.nextCursor)
    && !input.loading
    && !input.firstPageInFlight
    && input.lastRequestedCursor !== input.nextCursor;
}

function exactSummaryKey(session: HostSessionSummary): string | undefined {
  return session.target ? sessionTargetKey(session.target) : session.targetKey;
}

/** 回退键仅用于 React 行和列表合并，不能用于打开会话。 */
export function hostSessionRowKey(session: HostSessionSummary): string {
  return exactSummaryKey(session) ?? session.id;
}

export function mergeHostSessionPage(
  current: HostSessionSummary[],
  response: HostSessionList,
  reset: boolean,
  maxRows = Infinity,
): HostSessionPageState {
  const merged = reset ? [] : current.slice(0, maxRows);
  const indexes = new Map(merged.map((session, index) => [hostSessionRowKey(session), index]));
  let limited = !reset && current.length > maxRows;

  for (const session of response.sessions) {
    const key = hostSessionRowKey(session);
    const index = indexes.get(key);
    if (index === undefined) {
      if (merged.length >= maxRows) {
        limited = true;
        break;
      }
      indexes.set(key, merged.length);
      merged.push(session);
    } else if ((merged[index].summaryRevision ?? 0) <= (session.summaryRevision ?? 0)) {
      merged[index] = mergeSessionPresentation(merged[index], session);
    }
  }

  // 旧 Host 省略分页字段；达到客户端上限也不能当成完整结果。
  const paginated = typeof response.hasMore === "boolean";
  limited ||= merged.length >= maxRows && response.hasMore === true;
  const nextCursor = !limited && response.hasMore ? response.nextCursor : undefined;

  return {
    sessions: merged,
    nextCursor,
    hasMore: Boolean(nextCursor),
    total: paginated ? response.total : undefined,
    revision: merged.reduce((max, session) => Math.max(max, session.presentation?.revision ?? 0), 0) || undefined,
    ...(limited ? { limited: true } : {}),
  };
}

export function removeHostSessionSummary(
  current: readonly HostSessionSummary[],
  target: SessionTargetIdentity,
): HostSessionSummary[] {
  const key = sessionTargetKey(target);
  return current.filter((session) => exactSummaryKey(session) !== key);
}

function applySummaryPatch(session: HostSessionSummary, patch: SessionSummaryPatch, revision: number): HostSessionSummary {
  if ((session.summaryRevision ?? 0) >= revision) return session;
  const usage = patch.usage;
  // reset 结束上一轮运行时投影，应用新值前清除旧指标。
  const base = patch.reset
    ? (({ activeSince: _activeSince, lastActivityAt: _lastActivityAt, messageCount: _messageCount,
        usage: _usage, totalTokens: _totalTokens, cost: _cost, context: _context,
        lastMessage: _lastMessage, lastUserMessageAt: _lastUserMessageAt, desktopInputAt: _desktopInputAt,
        ...withoutStale } = session) => withoutStale)(session)
    : session;
  return {
    ...base,
    ...(patch.lastMessage !== undefined ? { lastMessage: patch.lastMessage } : {}),
    ...(patch.lastUserMessageAt !== undefined ? { lastUserMessageAt: patch.lastUserMessageAt } : {}),
    ...(patch.desktopInputAt !== undefined ? { desktopInputAt: patch.desktopInputAt } : {}),
    ...(patch.runtimeStatus !== undefined ? { runtimeStatus: patch.runtimeStatus } : {}),
    ...(patch.activeSince !== undefined ? (patch.activeSince === null ? { activeSince: undefined } : { activeSince: patch.activeSince }) : {}),
    ...(patch.lastActivityAt !== undefined ? { lastActivityAt: patch.lastActivityAt, updatedAt: patch.lastActivityAt } : {}),
    ...(patch.messageCount !== undefined ? { messageCount: patch.messageCount } : {}),
    ...(usage !== undefined ? { usage, totalTokens: usage.totalTokens, cost: usage.cost } : {}),
    ...(patch.context !== undefined ? { context: patch.context } : {}),
    summaryRevision: revision,
  } as HostSessionSummary;
}

export function patchHostSessionSummary(
  current: readonly HostSessionSummary[],
  target: SessionTargetIdentity,
  patch: SessionSummaryPatch,
  revision: number,
): HostSessionSummary[] {
  const key = sessionTargetKey(target);
  return current.map((session) => exactSummaryKey(session) === key ? applySummaryPatch(session, patch, revision) : session);
}

type SummaryPatches = ReadonlyMap<string, { patch: SessionSummaryPatch; revision: number }>;

/** 仅更新已加载行，未知目标的补丁不能证明其列表归属。 */
export function applyHostSessionSummaryPatches(sessions: HostSessionSummary[], updates: SummaryPatches): HostSessionSummary[] {
  if (!updates.size) return sessions;
  let changed = false;
  const next: HostSessionSummary[] = [];
  for (const session of sessions) {
    const key = exactSummaryKey(session);
    const update = key === undefined ? undefined : updates.get(key);
    if (!update || update.revision < (session.summaryRevision ?? 0)) {
      next.push(session);
      continue;
    }
    if (update.patch.reset && update.patch.runtimeStatus === "sleeping") {
      // 迟到的分页响应不能恢复已注销的进程代次。
      changed = true;
      continue;
    }
    const patched = applySummaryPatch(session, update.patch, update.revision);
    changed ||= patched !== session;
    next.push(patched);
  }
  return changed ? next : sessions;
}

export function mergeTargetedHostSessions(
  current: HostSessionPageState,
  response: HostSessionList,
): HostSessionPageState {
  if (response.targeted !== true) return current;
  const merged = mergeHostSessionPage(current.sessions, response, false);
  return { ...current, sessions: merged.sessions };
}

export function shouldBlockSessionListError(sessionCount: number): boolean {
  return sessionCount === 0;
}

export function shouldShowSessionListSkeleton(input: {
  connected: boolean;
  loading: boolean;
  sessionCount: number;
}): boolean {
  return input.sessionCount === 0 && (!input.connected || input.loading);
}

export function isLoadMoreResponseCurrent(input: {
  expectedGeneration: number;
  currentGeneration: number;
  expectedQuery: string;
  currentQuery: string;
  expectedCursor: string;
  currentCursor?: string;
}): boolean {
  return input.expectedGeneration === input.currentGeneration
    && input.expectedQuery === input.currentQuery
    && input.expectedCursor === input.currentCursor;
}

type ListRequest = { scope?: HostSessionListScope; limit: number; cursor?: string; query?: string; cwd?: string };
type ListConnection = { connected: boolean; generation: number };
type ListContext = {
  active: boolean;
  connection: ListConnection;
  roleRevision?: string;
  key: string;
  slot: "unfiltered" | "filtered";
  options: Omit<ListRequest, "limit" | "cursor">;
};
type ListSnapshot = {
  context: ListContext;
  page: HostSessionPageState;
  usedCursors: ReadonlySet<string>;
};
type ListOperation = { context: ListContext; cursor?: string; failed: boolean };
type ListSnapshots = Partial<Record<ListContext["slot"], ListSnapshot>>;

function snapshotFor(snapshots: ListSnapshots, context: ListContext) {
  const snapshot = snapshots[context.slot];
  return snapshot && snapshot.context.key === context.key
    && snapshot.context.connection.generation === context.connection.generation ? snapshot : undefined;
}

function liveListSnapshot(snapshot: ListSnapshot | undefined, context: ListContext): ListSnapshot | undefined {
  return snapshot && context.connection.connected && snapshot.context.connection === context.connection
    && snapshot.context.roleRevision === context.roleRevision ? snapshot : undefined;
}

/** 各列表按连接分别保留未筛选及最近一次筛选的分页进度。 */
export function useHostSessionPages({
  scope, filter, active, connected, connectionGeneration, roleRevision,
  patches, listHostSessions, startupList, startupListFresh, includeSession, localView,
}: {
  scope?: HostSessionListScope;
  filter?: SessionFilter;
  /** 本机归档/未读等视图复用同一服务端分页，不影响游标身份。 */
  includeSession?: (session: HostSessionSummary) => boolean;
  localView?: string;
  active: boolean;
  connected: boolean;
  connectionGeneration: number;
  roleRevision?: string;
  patches: SummaryPatches;
  listHostSessions(options: ListRequest): Promise<HostSessionList>;
  startupList?: HostSessionList | null;
  startupListFresh?: boolean;
}) {
  const query = filter?.query || undefined;
  const cwd = filter?.cwds?.length === 1 ? filter.cwds[0] : undefined;
  const key = JSON.stringify([scope, query, [...(filter?.cwds ?? [])].sort()]);
  const slot = query || filter?.cwds?.length ? "filtered" : "unfiltered";
  const connection = useMemo(() => ({ connected, generation: connectionGeneration }), [connected, connectionGeneration]);
  const context = useMemo<ListContext>(() => ({
    active, connection, roleRevision, key, slot,
    options: { ...(scope ? { scope } : {}), ...(query ? { query } : {}), ...(cwd ? { cwd } : {}) },
  }), [active, connection, roleRevision, key, slot, scope, query, cwd]);
  const startup = scope === "current" && slot === "unfiltered" ? startupList : undefined;
  const [snapshots, setSnapshots] = useState<ListSnapshots>({});
  const snapshotsRef = useRef(snapshots);
  const [operation, setOperation] = useState<ListOperation>();
  const operationRef = useRef(operation);
  const latestRef = useRef({ patches, listHostSessions });
  const contextRef = useRef<ListContext>(undefined);
  const startupRef = useRef<{ list: HostSessionList; connection: ListConnection; roleRevision?: string }>(undefined);
  const autoScan = useRef<{ context: ListContext; localView?: string; count: number }>(undefined);

  const saveSnapshots = useCallback((next: ListSnapshots) => {
    snapshotsRef.current = next;
    setSnapshots(next);
  }, []);
  const saveOperation = useCallback((next?: ListOperation) => {
    operationRef.current = next;
    setOperation(next);
  }, []);

  useLayoutEffect(() => {
    latestRef.current = { patches, listHostSessions };
  }, [patches, listHostSessions]);
  useLayoutEffect(() => {
    contextRef.current = context;
    return () => {
      contextRef.current = undefined;
      if (operationRef.current?.context === context) operationRef.current = undefined;
    };
  }, [context]);
  useLayoutEffect(() => {
    // 即使未选中「当前」，也需记录启动时的角色基线。
    if (!connected || !startupList || !startupListFresh) {
      startupRef.current = undefined;
      return;
    }
    const seen = startupRef.current;
    if (!seen || seen.list !== startupList || seen.connection !== connection || seen.roleRevision === undefined) {
      startupRef.current = { list: startupList, connection, roleRevision };
    }
  }, [connected, connection, roleRevision, startupList, startupListFresh]);
  useLayoutEffect(() => {
    let next = snapshotsRef.current;
    for (const name of ["unfiltered", "filtered"] as const) {
      const snapshot = next[name];
      if (!snapshot || snapshot.context.connection.generation !== connectionGeneration) continue;
      const sessions = applyHostSessionSummaryPatches(snapshot.page.sessions, patches);
      // 首次收到工作区投影只建立基线，不算角色变化。
      const baseline = snapshot.context.connection === connection && snapshot.context.roleRevision === undefined
        && roleRevision !== undefined ? { ...snapshot.context, roleRevision } : snapshot.context;
      if (sessions !== snapshot.page.sessions || baseline !== snapshot.context) {
        next = { ...next, [name]: { ...snapshot, context: baseline, page: { ...snapshot.page, sessions } } };
      }
    }
    if (next !== snapshotsRef.current) saveSnapshots(next);
  }, [connection, connectionGeneration, patches, roleRevision, saveSnapshots]);

  const installPage = useCallback((response: HostSessionList, previous?: ListSnapshot, cursor?: string) => {
    const page = mergeHostSessionPage(previous?.page.sessions ?? [], response, cursor === undefined,
      scope === "monitor" ? undefined : MAX_SESSION_LIST_ROWS);
    page.sessions = applyHostSessionSummaryPatches(page.sessions, latestRef.current.patches);
    const usedCursors = new Set(previous?.usedCursors);
    if (cursor) usedCursors.add(cursor);
    if (scope !== "monitor" && page.hasMore && usedCursors.size >= MAX_SESSION_LIST_CURSORS) {
      page.limited = true;
      page.nextCursor = undefined;
      page.hasMore = false;
    }
    if (!cursor) autoScan.current = undefined;
    saveSnapshots({ ...snapshotsRef.current, [context.slot]: { context, page, usedCursors } });
  }, [context, saveSnapshots, scope]);

  const request = useCallback(async (nextPage: boolean, manual = false) => {
    if (!active || !connected || contextRef.current !== context) return;
    const operation = operationRef.current;
    if (operation?.context === context && (!operation.failed || !manual)) return;
    const snapshot = snapshotFor(snapshotsRef.current, context);
    const previous = nextPage ? liveListSnapshot(snapshot, context) : undefined;
    const cursor = previous?.page.nextCursor;
    if (nextPage && !cursor) return;
    const pending = { context, cursor, failed: false };
    const current = () => operationRef.current === pending && contextRef.current === context;
    saveOperation(pending);
    try {
      const limit = scope === "monitor" || (scope === "current" && !cursor) ? 100 : 30;
      const response = await latestRef.current.listHostSessions({ ...context.options, limit, ...(cursor ? { cursor } : {}) });
      if (!current()) return;
      if (response.hasMore && (!response.nextCursor || response.nextCursor === cursor || previous?.usedCursors.has(response.nextCursor))) {
        throw new Error("session_list_pagination_stalled");
      }
      // 在途请求期间，前一页可能已被补丁更新。
      installPage(response, cursor ? snapshotFor(snapshotsRef.current, context) : undefined, cursor);
      saveOperation();
    } catch {
      if (current()) saveOperation({ ...pending, failed: true });
    }
  }, [active, connected, context, installPage, saveOperation, scope]);

  useEffect(() => {
    if (!active || !connected) return;
    const snapshot = snapshotFor(snapshotsRef.current, context);
    if (liveListSnapshot(snapshot, context)) return;
    // 只复用同连接、同角色基线的启动首屏，不能覆盖已翻页数据。
    const bootstrap = startupRef.current;
    if (startup && bootstrap && bootstrap.list === startup && bootstrap.connection === connection
      && bootstrap.roleRevision === roleRevision && snapshot?.context.connection !== connection) {
      installPage(startup);
      saveOperation();
    } else {
      void request(false);
    }
  }, [active, connected, connection, context, roleRevision, startup, startupListFresh, installPage, request, saveOperation]);

  const snapshot = snapshotFor(snapshots, context);
  const live = liveListSnapshot(snapshot, context);
  const scopeSessions = useMemo(() => {
    const rows = snapshot?.page.sessions ?? (startup ? applyHostSessionSummaryPatches(startup.sessions.slice(0, MAX_SESSION_LIST_ROWS), patches) : []);
    if (scope === "monitor") return filterSessionsByVisibility(rows, "monitor_tab");
    const filtered = filterSessionSummaries(rows, filter);
    return scope === "current" ? filtered.filter(isCurrentSessionSummary) : filtered;
  }, [snapshot?.page.sessions, startup, patches, filter, scope]);
  const sessions = useMemo(() => includeSession ? scopeSessions.filter(includeSession) : scopeSessions, [includeSession, scopeSessions]);
  const projectCwds = useMemo(() => {
    const result = new Set<string>();
    if (scope === "monitor") return result;
    for (const entry of Object.values(snapshots)) {
      if (entry.context.connection.generation !== connectionGeneration) continue;
      for (const session of entry.page.sessions) if (session.cwd) result.add(session.cwd);
    }
    if (scope === "current" && startupListFresh && startupList) {
      for (let i = 0; i < Math.min(startupList.sessions.length, MAX_SESSION_LIST_ROWS); i++) {
        const cwd = startupList.sessions[i]?.cwd;
        if (cwd) result.add(cwd);
      }
    }
    return result;
  }, [connectionGeneration, scope, snapshots, startupList, startupListFresh]);
  const currentOperation = operation?.context === context ? operation : undefined;
  const hasMore = active && Boolean(live?.page.nextCursor);
  const autoPage = hasMore && (scope === "monitor" || sessions.length === 0);
  useEffect(() => {
    if (autoScan.current?.context !== context || autoScan.current?.localView !== localView || sessions.length > 0) {
      autoScan.current = { context, localView, count: 0 };
    }
    if (!autoPage || currentOperation) return;
    // 本机筛选可在加载多页后才有命中；每次只自动推进少量空页，之后留下继续入口。
    if (scope !== "monitor" && autoScan.current.count >= MAX_AUTO_EMPTY_SESSION_PAGES) return;
    autoScan.current.count++;
    void request(true);
  }, [autoPage, context, currentOperation, live?.page.nextCursor, localView, request, scope, sessions.length]);

  const canOpen = useCallback((session: HostSessionSummary) => {
    if (!active || contextRef.current !== context) return false;
    const snapshot = snapshotFor(snapshotsRef.current, context);
    return liveListSnapshot(snapshot, context)?.page.sessions.includes(session) ?? false;
  }, [active, context]);

  return {
    context, sessions, canOpen, hasMore, projectCwds,
    limited: snapshot?.page.limited === true || (!snapshot && (startup?.sessions.length ?? 0) > MAX_SESSION_LIST_ROWS),
    total: snapshot?.page.sessions.length === sessions.length ? snapshot?.page.total : undefined,
    failed: currentOperation?.failed === true,
    loading: active && connected && !live && !currentOperation?.failed,
    refreshing: currentOperation !== undefined && !currentOperation.failed && !currentOperation.cursor,
    loadingMore: currentOperation !== undefined && currentOperation.cursor !== undefined && !currentOperation.failed,
    refresh: () => request(false, true),
    loadMore: () => request(true),
    retry: () => request(currentOperation?.cursor !== undefined, true),
  };
}
