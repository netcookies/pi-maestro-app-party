import { normalize, resolve } from "node:path";
import type { HostSessionList, HostSessionListScope, HostSessionSummary, JsonValue, MonitorState, OperationStatus, SessionPresentation, SessionRuntimeStatus, SessionSnapshot, TimelineItem } from "@maestro-mobile/shared";
import type { SessionDirectory, SessionDirectoryTarget, SessionTargetIdentity } from "../control/SessionDirectory.js";
import { HISTORY_CHANGED, type SessionHistoryPage } from "@maestro-mobile/shared";
import type { UsageTotals } from "../usage-reader.js";
import { replayPageBeforeJsonl, replayTailFromJsonl } from "../jsonl-pager.js";

type HistoryListPreview = Pick<HostSessionSummary, "lastMessage" | "lastUserMessageAt">;

export interface SessionListSource {
  readonly projectRoot?: string;
  listSessions(cwd?: string): Promise<unknown[]>;
  readHistoryPreviews?(records: readonly unknown[]): Promise<ReadonlyMap<unknown, HistoryListPreview>>;
}

const MAX_LIST_PAGE_SIZE = 100;

export interface SessionListOptions {
  scope?: HostSessionListScope;
  cwd?: string;
  projectCwds?: string[];
  query?: string;
  limit?: number;
  cursor?: string;
  includeMonitor?: boolean;
  sessionIds?: string[];
  latestForCwds?: string[];
}

export interface QueryResult<T> {
  ok: boolean;
  value?: T;
  status?: Extract<OperationStatus, "unknown" | "failed">;
  error?: { code: string; message?: string };
  revision: number;
}

function asIso(value: unknown): string {
  const date = new Date(String(value ?? ""));
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date(0).toISOString();
}

function summaryOf(record: Record<string, unknown>): HostSessionSummary {
  const cwd = typeof record.cwd === "string" && record.cwd ? normalize(record.cwd) : "";
  const title = String(record.firstMessage ?? record.title ?? "");
  const path = String(record.path ?? record.sessionFile ?? "");
  const lastMessage = typeof record.lastMessage === "string" && record.lastMessage.length <= 256 ? record.lastMessage : undefined;
  const lastUserMessageAt = typeof record.lastUserMessageAt === "string" && Number.isFinite(Date.parse(record.lastUserMessageAt))
    ? asIso(record.lastUserMessageAt) : undefined;

  const target: SessionTargetIdentity = {
    sessionId: String(record.id ?? ""),
    endpointId: "history",
    normalizedCwd: cwd,
    processGeneration: "persisted",
  };
  return {
    id: target.sessionId,
    sessionId: target.sessionId,
    endpointId: target.endpointId,
    target,
    targetKey: targetIdentityKey(target),
    runtimeStatus: "history",
    cwd,
    cwdName: cwd.split("/").filter(Boolean).at(-1) ?? cwd,
    path,
    title: title.length > 80 ? `${title.slice(0, 80)}…` : title,
    ...(typeof record.name === "string" && record.name ? { name: record.name } : {}),
    ...(typeof record.model === "string" ? { model: record.model } : {}),
    messageCount: typeof record.messageCount === "number" ? record.messageCount : 0,
    updatedAt: asIso(record.modified ?? record.updatedAt),
    ...(record.created || record.createdAt ? { createdAt: asIso(record.created ?? record.createdAt) } : {}),
    ...(lastMessage !== undefined ? { lastMessage } : {}),
    ...(lastUserMessageAt ? { lastUserMessageAt } : {}),
  };
}

function targetIdentityKey(identity: SessionTargetIdentity): string {
  return JSON.stringify([identity.sessionId, identity.endpointId, identity.normalizedCwd, identity.processGeneration]);
}

function listKey(session: HostSessionSummary): string {
  return session.targetKey ?? session.id;
}

function cursorFor(session: HostSessionSummary, asOf: string): string {
  return Buffer.from(JSON.stringify({ updatedAt: session.updatedAt, id: listKey(session), asOf }), "utf8").toString("base64url");
}

function readCursor(cursor: string): { updatedAt: string; id: string; asOf?: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { updatedAt?: unknown; id?: unknown; asOf?: unknown };
    if (typeof parsed.updatedAt !== "string" || typeof parsed.id !== "string") throw new Error("invalid cursor");
    if (parsed.asOf !== undefined && (typeof parsed.asOf !== "string" || !Number.isFinite(Date.parse(parsed.asOf)))) throw new Error("invalid cursor");
    return { updatedAt: parsed.updatedAt, id: parsed.id, asOf: parsed.asOf };
  } catch {
    throw new Error("invalid cursor");
  }
}

function readonlyPresentation(revision: number): SessionPresentation {
  return {
    role: "session",
    visibility: "session_list",
    control: {
      mode: "readonly",
      canPrompt: false,
      canSteer: false,
      canFollowUp: false,
      canAbort: false,
      canAnswerAsk: false,
      canPlan: false,
    },
    revision,
  };
}

/** 已注册的 Desktop socket 即使尚未附着 Host reader，也属于活跃目标。 */
function runtimeStatusForTarget(target: SessionDirectoryTarget): SessionRuntimeStatus {
  return target.kind === "desktop" ? target.runtimeStatus ?? "idle" : "history";
}


function presentationForTarget(
  target: SessionDirectoryTarget,
  revision: number,
  sourcePresentation?: SessionPresentation,
): SessionPresentation {
  const targetPresentation = target.presentation ?? readonlyPresentation(revision);
  if (!sourcePresentation) return targetPresentation;
  return {
    ...targetPresentation,
    ...sourcePresentation,
    control: targetPresentation.control,
    revision: Math.max(targetPresentation.revision, sourcePresentation.revision),
  };
}

function summaryForTarget(
  target: SessionDirectoryTarget,
  revision: number,
  observedAt: string,
  base?: HostSessionSummary,
  sourcePresentation?: SessionPresentation,
): HostSessionSummary {
  const cwd = target.identity.normalizedCwd;
  const cwdName = cwd.split("/").filter(Boolean).at(-1) ?? cwd;
  // 历史记录可提供标题，消息与桌面输入只认精确 live target 的投影。
  const { lastMessage: _message, lastUserMessageAt: _userAt, desktopInputAt: _inputAt, ...metadata } = base ?? {};
  return {
    ...metadata,
    id: target.identity.sessionId,
    sessionId: target.identity.sessionId,
    endpointId: target.identity.endpointId,
    target: { ...target.identity },
    targetKey: targetIdentityKey(target.identity),
    runtimeStatus: runtimeStatusForTarget(target),
    cwd,
    cwdName,
    path: target.sessionFile ?? base?.path ?? "",
    title: base?.title || cwdName || target.identity.sessionId,
    messageCount: target.messageCount ?? base?.messageCount ?? 0,
    updatedAt: target.lastActivityAt ?? base?.updatedAt ?? observedAt,
    presentation: presentationForTarget(target, revision, sourcePresentation),
    ...(target.activeSince ? { activeSince: target.activeSince } : {}),
    ...(target.lastActivityAt ? { lastActivityAt: target.lastActivityAt } : {}),
    ...(target.lastMessage !== undefined ? { lastMessage: target.lastMessage } : {}),
    ...(target.lastUserMessageAt ? { lastUserMessageAt: target.lastUserMessageAt } : {}),
    ...(target.desktopInputAt ? { desktopInputAt: target.desktopInputAt } : {}),
    ...(target.summaryRevision !== undefined ? { summaryRevision: target.summaryRevision } : {}),
    ...(target.usage ? { usage: target.usage, totalTokens: target.usage.totalTokens, cost: target.usage.cost } : {}),
    ...(target.context !== undefined ? { context: target.context } : {}),
  };
}

export class SessionQueryService {
  private readonly desktopHistory = new Map<string, { sessionFile: string; fileGeneration?: string; endEntryExclusive: number }>();

  constructor(
    private readonly source: SessionListSource,
    private readonly directory: SessionDirectory,
    _presentationFor?: (sessionId: string) => SessionPresentation | undefined,
    private readonly now: () => number = Date.now,
    private readonly monitorState?: () => Promise<MonitorState>,
    private readonly targetFor?: (sessionId: string) => SessionDirectoryTarget | undefined,
  ) {}

  async list(options: SessionListOptions = {}): Promise<HostSessionList> {
    const targeted = options.sessionIds !== undefined || options.latestForCwds !== undefined;
    for (const values of [options.sessionIds, options.latestForCwds]) {
      if (values && values.length > 100) throw new Error("targeted filters accept at most 100 values");
      if (values?.some((value) => typeof value !== "string" || value.length === 0)) throw new Error("targeted filters require non-empty strings");
    }
    if (targeted && (options.limit !== undefined || options.cursor !== undefined || options.query !== undefined || options.cwd !== undefined)) {
      throw new Error("targeted session lookup cannot be combined with paging or search filters");
    }
    if (options.cursor && options.limit === undefined) throw new Error("cursor requires limit");
    if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > MAX_LIST_PAGE_SIZE)) {
      throw new Error("limit must be between 1 and 100");
    }
    const cursor = options.cursor ? readCursor(options.cursor) : undefined;
    const projectCwds = options.projectCwds?.map((cwd) => normalize(cwd.trim())).filter(Boolean);
    const query = options.query?.trim().toLocaleLowerCase();
    const records = options.scope ? [] : await this.source.listSessions(options.cwd);
    const historyRecords = new Map<HostSessionSummary, unknown>();
    const summaries = records.map((record) => {
      const summary = summaryOf(record as Record<string, unknown>);
      if (summary.path && this.source.readHistoryPreviews) historyRecords.set(summary, record);
      return summary;
    });
    const catalogCwd = options.cwd ?? this.source.projectRoot;
    const historyIds = new Set<string>();
    for (const summary of summaries) {
      if (!summary.target || !summary.path) continue;
      this.directory.registerHistoryTarget(summary.target, summary.path, summary.messageCount);
      historyIds.add(summary.sessionId);
    }
    if (!options.scope && catalogCwd) this.directory.pruneHistory(resolve(catalogCwd), historyIds);
    const monitorWindows = this.monitorState ? (await this.monitorState()).windows : [];
    const windowsByTargetKey = new Map<string, typeof monitorWindows>();
    for (const window of monitorWindows) {
      if (window.target) {
        const targetKey = targetIdentityKey(window.target);
        const exactWindows = windowsByTargetKey.get(targetKey) ?? [];
        exactWindows.push(window);
        windowsByTargetKey.set(targetKey, exactWindows);
      }
    }
    const observedAt = new Date(this.now()).toISOString();
    // 没有活动时间的窗口必须跨页共用同一个排序时间，否则每次翻页都会跑到游标之前。
    const asOf = cursor?.asOf ?? observedAt;
    const desktopTargets = this.directory.list("desktop");
    const bySession = new Map<string, SessionDirectoryTarget[]>();
    for (const target of desktopTargets) {
      const group = bySession.get(target.identity.sessionId);
      if (group) group.push(target);
      else bySession.set(target.identity.sessionId, [target]);
    }

    const knownSessionIds = new Set(summaries.map((session) => session.sessionId));
    for (const window of monitorWindows) {
      if (knownSessionIds.has(window.sessionId)) continue;
      const cwd = window.cwd ?? "";
      summaries.push({
        id: window.sessionId,
        sessionId: window.sessionId,
        endpointId: window.endpointId,
        runtimeStatus: window.runtimeStatus,
        cwd,
        cwdName: cwd.split("/").filter(Boolean).at(-1) ?? cwd,
        path: "",
        title: window.name ?? window.sessionId,
        messageCount: 0,
        updatedAt: asOf,
        presentation: window.presentation,
        ...(window.target ? { target: { ...window.target }, targetKey: targetIdentityKey(window.target) } : {}),
      });
    }
    const projectedTargetKeys = new Set<string>();
    let sessions: HostSessionSummary[] = [];
    const projectDesktop = (target: SessionDirectoryTarget, base?: HostSessionSummary) => {
      const key = targetIdentityKey(target.identity);
      if (projectedTargetKeys.has(key)) return;
      projectedTargetKeys.add(key);
      const exactWindows = windowsByTargetKey.get(key);
      const presentation = exactWindows?.length === 1 ? exactWindows[0]?.presentation : undefined;
      sessions.push(summaryForTarget(target, this.directory.revision, asOf, base, presentation));
    };
    for (const summary of summaries) {
      const targets = bySession.get(summary.sessionId);
      if (targets) {
        for (const target of targets) {
          // 同一 ID 在不同项目/进程中可能复用，不能把别的窗口的标题或路径填给它。
          if (summary.cwd !== target.identity.normalizedCwd) continue;
          if (summary.path && target.sessionFile && summary.path !== target.sessionFile) continue;
          if (summary.runtimeStatus !== "history" && summary.targetKey !== targetIdentityKey(target.identity)) continue;
          projectDesktop(target, summary);
        }
      } else {
        const target = this.targetFor?.(summary.sessionId);
        if (target?.kind === "desktop") projectDesktop(target, target.identity.normalizedCwd === summary.cwd ? summary : undefined);
        else if (!summary.path && summary.presentation?.visibility !== "monitor_tab") sessions.push(summary);
      }
      if (summary.path) sessions.push(summary);
    }
    for (const target of desktopTargets) projectDesktop(target);
    const cwd = options.cwd && resolve(options.cwd);
    sessions = sessions.filter((session) => {
      const visibility = session.presentation?.visibility ?? "session_list";
      if (options.scope === "monitor") {
        if (visibility !== "monitor_tab") return false;
      } else if (options.scope === "current") {
        if (visibility !== "session_list" || session.runtimeStatus === "history") return false;
      } else if (!options.includeMonitor && visibility === "monitor_tab") return false;
      if (cwd && session.cwd !== cwd) return false;
      if (projectCwds && !projectCwds.includes(session.cwd)) return false;
      if (!query) return true;
      return [session.id, session.cwd, session.title, session.name, session.model]
        .some((value) => value?.toLocaleLowerCase().includes(query));
    });

    sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || listKey(b).localeCompare(listKey(a)));
    if (targeted) {
      const selectedSessionIds = new Set(options.sessionIds ?? []);
      const latestForCwds = new Set(options.latestForCwds ?? []);
      const selectedCwds = new Map<string, string>();
      if (latestForCwds.size > 0) {
        for (const session of sessions) {
          if (latestForCwds.has(session.cwd) && !selectedCwds.has(session.cwd)) {
            selectedCwds.set(session.cwd, session.sessionId);
            if (selectedCwds.size === latestForCwds.size) break;
          }
        }
      }
      const selected = sessions.filter((session) => selectedSessionIds.has(session.sessionId)
        || selectedCwds.get(session.cwd) === session.sessionId);
      return {
        sessions: await this.presentListPage(selected, historyRecords),
        observedAt,
        targeted: true,
      };
    }
    const total = sessions.length;
    let start = 0;
    if (cursor) {
      start = sessions.findIndex((session) => session.updatedAt < cursor.updatedAt || (session.updatedAt === cursor.updatedAt && listKey(session).localeCompare(cursor.id) < 0));
      if (start < 0) start = sessions.length;
    }
    if (options.limit !== undefined) {
      sessions = sessions.slice(start, start + options.limit);
      const last = sessions.at(-1);
      return {
        sessions: await this.presentListPage(sessions, historyRecords),
        observedAt,
        hasMore: start + sessions.length < total,
        total,
        ...(start + sessions.length < total && last ? { nextCursor: cursorFor(last, asOf) } : {}),
      };
    }
    return { sessions: await this.presentListPage(sessions, historyRecords), observedAt };
  }

  private async presentListPage(sessions: readonly HostSessionSummary[], historyRecords: ReadonlyMap<HostSessionSummary, unknown>): Promise<HostSessionSummary[]> {
    const selected: unknown[] = [];
    if (historyRecords.size > 0) {
      // 在过滤、排序和分页之后补齐。旧端仍可拿到全列表，但不会因此多读整个项目。
      for (const session of sessions) {
        const record = historyRecords.get(session);
        if (record !== undefined) selected.push(record);
        if (selected.length >= MAX_LIST_PAGE_SIZE) break;
      }
    }
    const loaded = selected.length > 0 ? await this.source.readHistoryPreviews?.(selected) : undefined;
    return sessions.map((session) => {
      const preview = loaded?.get(historyRecords.get(session));
      return this.withPresentation(preview ? { ...session, ...preview } : session);
    });
  }

  async snapshot(target: SessionTargetIdentity, includeTimeline = true): Promise<QueryResult<SessionSnapshot>> {
    const entry = this.directory.resolve(target);
    if (!entry) return { ok: false, status: "unknown", error: { code: "target_unavailable" }, revision: this.directory.revision };
    const runtimeStatus = runtimeStatusForTarget(entry);
    const updatedAt = entry.lastActivityAt ?? new Date(this.now()).toISOString();
    let timeline: TimelineItem[] = [];
    let hasMoreHistory = false;
    if (includeTimeline && entry.sessionFile) {
      const page = await replayTailFromJsonl(entry.sessionFile, 80, entry.kind === "history" ? entry.identity : undefined);
      timeline = page.items;
      hasMoreHistory = page.hasMore;
      if (this.directory.resolve(target)?.sessionFile !== entry.sessionFile) {
        return { ok: false, status: "unknown", error: { code: "target_unavailable" }, revision: this.directory.revision };
      }
      this.desktopHistory.set(targetIdentityKey(entry.identity), {
        sessionFile: entry.sessionFile, fileGeneration: page.fileGeneration,
        endEntryExclusive: page.totalEntries - page.cursor,
      });
    }
    return {
      ok: true,
      value: {
        session: {
          id: entry.identity.sessionId,
          cwd: entry.identity.normalizedCwd,
          title: entry.identity.normalizedCwd.split("/").filter(Boolean).at(-1) ?? entry.identity.sessionId,
          runState: runtimeStatus === "running" ? "streaming" : "idle",
          messageCount: entry.messageCount ?? 0,
          pendingMessageCount: 0,
          updatedAt,
          ...(entry.sessionFile ? { sessionFile: entry.sessionFile } : {}),
          ...(entry.model ? { model: structuredClone(entry.model) as unknown as JsonValue } : {}),
          ...(entry.thinkingLevel ? { thinkingLevel: entry.thinkingLevel } : {}),
          presentation: entry.presentation ?? readonlyPresentation(this.directory.revision),
        },
        timeline,
        nextSeq: 0,
        historyAvailable: Boolean(entry.sessionFile),
        hasMoreHistory,
      },
      revision: this.directory.revision,
    };
  }

  async history(target: SessionTargetIdentity, count?: number): Promise<QueryResult<SessionHistoryPage>> {
    const entry = this.directory.resolve(target);
    if (!entry) return { ok: false, status: "unknown", error: { code: "target_unavailable" }, revision: this.directory.revision };
    if (!entry.sessionFile) return { ok: true, value: { items: [], hasMore: false, totalEntries: 0, historyAvailable: false }, revision: this.directory.revision };
    const sessionFile = entry.sessionFile;
    const key = targetIdentityKey(entry.identity);
    const history = entry.kind === "history" ? entry.identity : undefined;
    const cached = this.desktopHistory.get(key);
    let boundary = cached;
    if (!boundary) {
      const tail = await replayTailFromJsonl(sessionFile, 80, history);
      boundary = { sessionFile, fileGeneration: tail.fileGeneration, endEntryExclusive: tail.totalEntries - tail.cursor };
    }
    const page = await replayPageBeforeJsonl(sessionFile, boundary.endEntryExclusive, count ?? 100, boundary.fileGeneration, history);
    if (this.directory.resolve(target)?.sessionFile !== sessionFile) {
      return { ok: false, status: "unknown", error: { code: "target_unavailable" }, revision: this.directory.revision };
    }
    if (boundary.sessionFile !== sessionFile || page.fileGeneration !== boundary.fileGeneration || this.desktopHistory.get(key) !== cached) {
      return { ok: false, status: "failed", error: { code: HISTORY_CHANGED }, revision: this.directory.revision };
    }
    this.desktopHistory.set(key, { ...boundary, endEntryExclusive: page.cursor });
    return { ok: true, value: { items: page.items, hasMore: page.hasMore, totalEntries: page.totalEntries, historyAvailable: true }, revision: this.directory.revision };
  }

  async usage(target: SessionTargetIdentity): Promise<QueryResult<UsageTotals>> {
    const entry = this.directory.resolve(target);
    if (!entry) return { ok: false, status: "unknown", error: { code: "target_unavailable" }, revision: this.directory.revision };
    const usage = entry.usage;
    return {
      ok: true,
      value: {
        entries: usage ? 1 : 0,
        input: usage?.input ?? 0,
        output: usage?.output ?? 0,
        cacheRead: usage?.cacheRead ?? 0,
        cacheWrite: usage?.cacheWrite ?? 0,
        reasoning: 0,
        totalTokens: usage?.totalTokens ?? 0,
        cost: usage?.cost ?? 0,
      },
      revision: this.directory.revision,
    };
  }

  private withPresentation(session: HostSessionSummary): HostSessionSummary {
    return {
      ...session,
      presentation: session.presentation ?? readonlyPresentation(this.directory.revision),
    };
  }
}
