/**
 * HostStore — 全局连接与状态管理（React Context）
 *
 * 职责：
 * - 持有 HostClient（WS 连接）
 * - 持有 AppState（事件流投影）
 * - 暴露 connect / disconnect / sendPrompt / answerDialog 等动作
 */
import React, { createContext, useContext, useEffect, useMemo, useReducer, useRef, useState, useCallback } from "react";
import {
  isSessionTargetIdentity,
  sessionTargetKey,
  type ExtensionUiRequest,
  type HostEvent,
  type HostSessionList,
  type MaestroState,
  type MonitorState,
  type SessionTargetIdentity,
  type TimelineItem,
  type SessionUsageSummary,
  type ExecutionProjection,
  type DesktopPlanResponse,
} from "@maestro-mobile/shared";
import { HostClient, CommandFailedError, createMobileRecovery, type ConnectionState, type HostSessionListOptions, type RecoveryCoordinator, PlanRefineTracker, type PlanRefineState } from "@maestro-mobile/mobile-sdk";
import type { MobilePlanRefineAction, HerdrRuntime, MessageAnchor, NotificationRecord, SessionWindow, WindowQuery } from "@maestro-mobile/mobile-sdk/protocol";
import { SessionPreferencesProvider } from "./session-preferences";
import { beginGracePeriod, endGracePeriod, isAndroidRuntime, isIosRuntime, startBackgroundGuard } from "./background-runtime";
import { getConfig } from "./config";
import { emitInAppError } from "./notifications";
import { recordDiagnostic } from "./diagnostics";

import { isServerSessionPresentation, filterSessionsByVisibility } from "./host-session-pagination";
import { ExtensionUiQueue } from "./extension-ui-queue";
import { PlanQueue } from "./plan-queue";
import { describeSendFailure } from "./delivery-error";
import { monitorStateFromCommandResult, executionProjectionsFromCommandResult } from "./monitor-data";
import {
  loadStartupSnapshot,
  startupCacheIdentity,
  updateStartupSnapshot,
} from "./mobile-startup-cache";
import { singleFlight, stableRequestKey } from "./request-coordinator";
import { projectRecoveryUpdate } from "./recovery-projection";

import {
  createInitialState,
  reduceEvent,
  createAppActions,
  createPlanActions,
  type AppState,
  type AppAction,
  type DialogSendFailedEvent,
} from "./app-state";

export interface QuickReplyFence {
  target: SessionTargetIdentity;
  connectionGeneration: number;
  receivedAt: number;
}

export interface HostStoreValue {
  supportsSessionWindows: boolean;
  supportsNotificationHistory: boolean;
  notificationEvents: readonly NotificationRecord[];
  readSessionWindow: HostClient["readSessionWindow"];
  readToolBody: HostClient["readToolBody"];
  searchMessages: HostClient["searchMessages"];
  getNotificationHistory: HostClient["getNotificationHistory"];
  applySessionWindow(target: SessionTargetIdentity, page: SessionWindow, direction: WindowQuery["direction"], fence?: { anchor?: MessageAnchor; connectionGeneration: number }): void;
  setSessionReader(target: SessionTargetIdentity | null, mode: "follow" | "reading"): void;
  state: AppState;
  connectionState: ConnectionState;
  isConnected: boolean;
  hostUrl: string;
  /** 当前连接使用的 token（P1-5：图片 URL 携带凭证） */
  token?: string;
  connect(url: string, token?: string): void;
  disconnect(): void;
  activate(): void;

  listHostSessions(options?: HostSessionListOptions): Promise<HostSessionList>;
  refreshMaestroState(): Promise<MaestroState | null>;
  refreshMonitor(): Promise<MonitorState>;
  refreshExecutionProjections(): Promise<ExecutionProjection[]>;
  loadSessionHistory(sessionId: string, targetKey?: string, options?: { signal?: AbortSignal }): Promise<void>;
  selectSessionTarget(sessionId: string | null, targetKey?: string): void;
  loadMoreHistory(sessionId: string, targetKey: string, count?: number): Promise<{ items: TimelineItem[]; hasMore: boolean; totalEntries: number } | null>;
  controlGoal(sessionId: string, targetKey: string, action: "pause" | "resume"): Promise<unknown>;
  searchHistory(sessionId: string, keyword: string, maxResults?: number, previewLength?: number): Promise<{ matches: { index: number; text: string; kind: string }[]; totalEntries: number }>;
  listModels(sessionId: string): Promise<{ id: string; provider: string; name: string; reasoning: boolean; vision: boolean }[]>;
  listSkills(sessionId: string): Promise<{ name: string; description?: string }[]>;
  getMaestroSettings(): Promise<{ files: { key: string; label: string; path: string; data: Record<string, unknown> }[]; observedAt: string }>;
  /** 会话 token 用量（JSONL 聚合 + SDK context）；目标会话未打开时返回 null */
  fetchSessionUsage(sessionId: string): Promise<SessionUsageSummary | null>;
  updateMaestroSettings(patch: Record<string, unknown>): Promise<{ ok: boolean; error?: string }>;
  setModel(sessionId: string, modelId: string, provider?: string): Promise<{ ok: boolean; error?: string }>;
  setThinking(sessionId: string, level: string): Promise<{ ok: boolean; error?: string }>;

  sendPrompt(sessionId: string, message: string, images?: { data: string; mime: string }[]): Promise<void>;
  sendSteer(sessionId: string, message: string): Promise<void>;
  followUp(sessionId: string, message: string): Promise<void>;
  sendAbort(sessionId: string): Promise<void>;
  getNotificationConfig(): Promise<unknown[]>;
  testNotification(providerId?: string): Promise<unknown>;
  answerDialog(requestId: string, value: string | string[], fence?: QuickReplyFence): boolean;
  cancelDialog(requestId: string): void;
  respondPlan(requestId: string, response: DesktopPlanResponse, target?: SessionTargetIdentity): void;
  cancelPlan(requestId: string, target?: SessionTargetIdentity): void;
  supportsRefine: boolean;
  refineState: PlanRefineState;
  refineTarget?: SessionTargetIdentity;
  sendRefineAction(action: MobilePlanRefineAction, target: SessionTargetIdentity): Promise<unknown>;
  lastError: string | null;
  /** 清除本地错误提示（可关闭横幅）；只影响本地提示，不影响 host 事件流。 */
  clearError(): void;
  getHerdrStatus(): Promise<unknown>;
  getHerdrSettings(): Promise<unknown>;
  updateHerdrSettings(patch: unknown): Promise<unknown>;
  closeHerdrSession(sessionId: string, target: SessionTargetIdentity): Promise<unknown>;
  closeAllHerdrSessions(): Promise<unknown>;
  launchPiSession(cwd: string, label?: string, options?: { runtime?: HerdrRuntime; resumeSessionRef?: string }): Promise<unknown>;
  supportsHerdrLaunch: boolean;
  supportsHerdrSettings: boolean;
  supportsHerdrSessionClose: boolean;
}

/** Herdr 关闭结果的业务分类（帧级 status 恒 observed/failed，业务结果在 result 内） */
export type HerdrCloseOutcomeView = "closed" | "close_timeout" | "herdr_session_busy" | "herdr_session_not_owned" | "unknown";

export function herdrCloseOutcome(result: unknown): HerdrCloseOutcomeView {
  // 业务结果优先看 result.status（原始 command_result 包裹），其次看顶层 status（SDK sendCommand 拆包后）。
  const record = result as { status?: unknown; result?: { status?: unknown } } | null | undefined;
  const candidate = (typeof record?.result === "object" && record?.result !== null && typeof (record.result as { status?: unknown }).status === "string")
    ? (record.result as { status: string }).status
    : typeof record?.status === "string" ? record.status : undefined;
  return candidate === "closed" || candidate === "close_timeout" || candidate === "herdr_session_busy" || candidate === "herdr_session_not_owned"
    ? candidate
    : "unknown";
}

/** 判断某会话是否由本 Host 经 Herdr 启动（会话页头部按钮显示条件之一） */
export function isHerdrLaunchedSpace(
  settings: unknown,
  sessionId: string,
  endpointId?: string,
): boolean {
  const spaces = (settings as { launchedSpaces?: unknown } | null | undefined)?.launchedSpaces;
  if (!Array.isArray(spaces)) return false;
  return spaces.some((entry) => {
    const pane = entry as { paneId?: unknown };
    // Host 登记以 paneId 为主键；会话页用 sessionId/endpointId 匹配已注册 target 的另一侧由 Host 校验。
    return typeof pane.paneId === "string" && pane.paneId.length > 0 && (sessionId.length > 0 || endpointId !== undefined);
  });
}

export function normalizeThinkingResult(result: unknown): { ok: boolean; error?: string } {
  if (result === null || result === undefined) return { ok: true };
  if (!result || typeof result !== "object") return { ok: false, error: "Invalid thinking level response" };
  const value = result as { ok?: unknown; error?: unknown };
  if (value.ok === false) return { ok: false, error: typeof value.error === "string" ? value.error : "thinking level change failed" };
  return { ok: true };
}

const HostStoreContext = createContext<HostStoreValue | null>(null);

export function HostStoreProvider({ children }: { children: React.ReactNode }) {
  const queueRef = useRef(new ExtensionUiQueue());
  const planQueueRef = useRef(new PlanQueue());
  const clientRef = useRef<HostClient | null>(null);
  const [notificationEvents, setNotificationEvents] = useState<NotificationRecord[]>([]);
  const [connectionState, setConnectionState] = useState<ConnectionState>("disconnected");
  const [hostUrl, setHostUrl] = useState<string>("");
  const [token, setToken] = useState<string | undefined>(undefined);
  // P2-2：重连前记录的活动会话，重连成功后自动补拉 snapshot，避免断线期间消息永久丢失
  const activeSessionRef = useRef<SessionTargetIdentity | null>(null);
  /** Current active exact target for each session id; sibling targets are retained by target key. */
  const sessionTargetsRef = useRef(new Map<string, SessionTargetIdentity>());
  const activeTargetKeysRef = useRef(new Map<string, string>());
  const recoveryRef = useRef<RecoveryCoordinator | null>(null);
  const requestFlightsRef = useRef(new Map<string, Promise<unknown>>());
  const guardRef = useRef<Promise<() => void> | null>(null);
  const releaseGuard = useCallback(() => {
    const guard = guardRef.current;
    guardRef.current = null;
    if (guard) void guard.then((release) => release());
  }, []);

  // H4：实时事件微批 — 同一帧内的 WS 事件合并为一次 reducer 执行，
  // 避免流式 delta 逐条触发全局重渲染。16ms 窗口上限（≈1 帧）。
  const eventBufferRef = useRef<HostEvent[]>([]);
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flushBufferedEvents = useCallback(() => {
    flushTimerRef.current = null;
    const buffered = eventBufferRef.current;
    eventBufferRef.current = [];
    if (buffered.length === 0) return;
    if (buffered.length === 1) {
      dispatch(buffered[0]);
      return;
    }
    dispatch({ type: "__event_batch", events: buffered });
  }, []);
  const flushPendingEvents = useCallback(() => {
    if (!flushTimerRef.current) return;
    clearTimeout(flushTimerRef.current);
    flushBufferedEvents();
  }, [flushBufferedEvents]);
  const dispatchBuffered = useCallback((event: HostEvent) => {
    if (event.type === "notification_event") {
      setNotificationEvents((current) => current.some((item) => item.eventId === event.eventId) ? current : [...current.slice(-199), event]);
    } else if (event.type === "extension_ui_request") {
      recordDiagnostic({ kind: "ask", source: "host", message: event.request.method });
    } else if (event.type === "desktop_plan_request") {
      recordDiagnostic({ kind: "plan", source: "host", message: event.request.kind });
    } else if (event.type === "session_error") {
      recordDiagnostic({ kind: "connection_error", source: "host", message: event.error.code });
    } else if (event.type === "error" || event.type === "command_error") {
      recordDiagnostic({ kind: "connection_error", source: "host", message: event.type });
    }

    if ("target" in event && event.target && isSessionTargetIdentity(event.target)) {
      sessionTargetsRef.current.set(sessionTargetKey(event.target), event.target);
    }
    // 高优先级事件直发：连接状态/错误/弹窗不能等 16ms
    if (
      event.type === "host_status" || event.type === "host_info" || event.type === "error"
      || event.type === "extension_ui_request" || event.type === "extension_ui_cleared"
    ) {
      // 先冲刷已缓冲事件保持顺序，再直发
      if (flushTimerRef.current) {
        clearTimeout(flushTimerRef.current);
        flushBufferedEvents();
      }
      dispatch(event);
      return;
    }
    eventBufferRef.current.push(event);
    if (!flushTimerRef.current) {
      flushTimerRef.current = setTimeout(flushBufferedEvents, 16);
    }
  }, [flushBufferedEvents]);

  const clearBufferedEvents = useCallback(() => {
    if (flushTimerRef.current) clearTimeout(flushTimerRef.current);
    flushTimerRef.current = null;
    eventBufferRef.current = [];
  }, []);

  const [state, dispatch] = useReducer(
    // action 类型必须是 reducer 实际接受的 union；之前窄化为 HostEvent 使所有内部事件都要 as never 强转
    (s: AppState, e: AppAction) => reduceEvent(s, e, { dialogQueue: queueRef.current, planQueue: planQueueRef.current }),
    undefined,
    createInitialState,
  );
  const stateRef = useRef(state);
  stateRef.current = state;
  const [{ state: refineState, target: refineTarget }, setRefine] = useState<{ state: PlanRefineState; target?: SessionTargetIdentity }>({ state: { kind: "idle" } });
  const refineTrackerRef = useRef<PlanRefineTracker | null>(null);
  if (!refineTrackerRef.current) {
    refineTrackerRef.current = new PlanRefineTracker({
      requestSnapshot: () => {
        const live = refineTrackerRef.current?.current;
        const client = clientRef.current;
        const target = refineTrackerRef.current?.target;
        if (!live || live.kind !== "live" || !client || !target) return;
        const action: MobilePlanRefineAction = {
          type: "plan_refine_action",
          refineSessionId: live.snapshot.refineSessionId,
          planRequestId: live.snapshot.planRequestId,
          operationId: live.snapshot.operationId,
          revision: live.snapshot.revision,
          actionId: `snapshot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          action: { action: "snapshot" },
        };
        void client.sendPlanRefineAction(target.sessionId, action, target).catch(() => undefined);
      },
    });
  }

  const getClient = useCallback((): HostClient => {
    if (!clientRef.current) {
      throw new Error("HostClient not initialized");
    }
    return clientRef.current;
  }, []);

  const targetForSession = useCallback((sessionId: string, targetKey?: string): SessionTargetIdentity | undefined => {
    const key = targetKey ?? activeTargetKeysRef.current.get(sessionId);
    if (key) {
      const target = sessionTargetsRef.current.get(key);
      return target?.sessionId === sessionId ? target : undefined;
    }
    const matches = [...sessionTargetsRef.current.values()].filter((target) => target.sessionId === sessionId);
    if (matches.length === 1) return matches[0];
    const liveMatch = matches.find((target) => target.endpointId !== "history" && target.processGeneration !== "persisted");
    return liveMatch ?? (matches.length > 0 ? matches[0] : undefined);
  }, []);

  const targetOptions = useCallback((sessionId: string): { target: SessionTargetIdentity } => {
    const target = targetForSession(sessionId);
    if (!target) throw new Error(`Exact session target is required for ${sessionId}`);
    return { target };
  }, [targetForSession]);

  const connect = useCallback((url: string, tok?: string) => {
    releaseGuard();
    clearBufferedEvents();
    requestFlightsRef.current.clear();
    const initialGeneration = Math.max(stateRef.current.connectionGeneration, recoveryRef.current?.generation ?? 0) + 1;
    recoveryRef.current?.dispose();
    clientRef.current?.close();
    activeSessionRef.current = null;
    sessionTargetsRef.current.clear();
    activeTargetKeysRef.current.clear();
    refineTrackerRef.current?.reset();
    setRefine({ state: { kind: "idle" } });
    setNotificationEvents([]);
    dispatch({ type: "__connection_reset", connectionGeneration: initialGeneration });
    setHostUrl(url);
    setToken(tok);
    const client = new HostClient({
      url,
      token: tok,
      reconnectBaseMs: 1000,
      reconnectMaxMs: 15000,
      onEvent: (event) => {
        if (event.type !== "plan_refine_snapshot" && event.type !== "plan_refine_update"
          && event.type !== "plan_refine_action_result" && event.type !== "plan_refine_terminal") return;
        if (clientRef.current !== client || event.sessionId !== event.target.sessionId) return;
        const refineEvent = event.type === "plan_refine_snapshot" ? event.snapshot
          : event.type === "plan_refine_update" ? event.update
            : event.type === "plan_refine_action_result" ? event.result : event.terminal;
        const tracker = refineTrackerRef.current!;
        if (tracker.applyForTarget(event.target, refineEvent) === "applied") {
          setRefine({ state: tracker.current, target: tracker.target });
        }
      },
      onRevisionChange: (revision) => dispatch({ type: "__revision", revision }),
      // ISS-002：断连导致的命令失败必须提示到 UI（app/session.tsx 承诺「错误由 store.lastError 提示」，
      // 但 lastError 原本只由 host 推的事件写入，本地 reject 进不了 reducer）。
      // ISS-20260910 review F-002：走本地内部事件而非合成 host `error` 帧，避免 seq 占位 0 的域歧义。
      onConnectionError: (message) => {
        recordDiagnostic({ kind: "connection_error", source: "connection", message });
        emitInAppError(message);
        dispatch({ type: "__local_error", message });
      },
      onStateChange: (s) => {
        setConnectionState(s);
        if (s === "disconnected" || s === "reconnecting") {
          recordDiagnostic({ kind: "local", source: "connection", message: s });
          clearBufferedEvents();
        }
      },
    });
    clientRef.current = client;
    recoveryRef.current = createMobileRecovery(client, {
      initialGeneration,
      currentSessionsOnly: true,
      onUpdate: (update) => {
        if (update.type === "reset") {
          clearBufferedEvents();
          refineTrackerRef.current?.reset();
          setRefine({ state: { kind: "idle" } });
          setNotificationEvents([]);
        }
        projectRecoveryUpdate(update, { dispatch, flushPendingEvents, clearPendingEvents: clearBufferedEvents, dispatchBuffered, sessionTargets: sessionTargetsRef.current });
        if (update.type === "bootstrap") {
          const identity = startupCacheIdentity(url, tok);
          if (update.query === "execution_projections") void updateStartupSnapshot(identity, { executionProjections: update.result.projections });
          else if (update.query === "maestro_state") void updateStartupSnapshot(identity, { maestro: update.result });
          else void updateStartupSnapshot(identity, { sessions: update.result });
        }
      },
    });
    client.connect();
  }, [clearBufferedEvents, dispatchBuffered, flushPendingEvents, releaseGuard]);

  const disconnect = useCallback(() => {
    releaseGuard();
    clearBufferedEvents();
    requestFlightsRef.current.clear();
    recoveryRef.current?.dispose();
    recoveryRef.current = null;
    clientRef.current?.close();
    clientRef.current = null;
    queueRef.current.clearAll();
    planQueueRef.current.clearAll();
    activeSessionRef.current = null;
    sessionTargetsRef.current.clear();
    activeTargetKeysRef.current.clear();
    refineTrackerRef.current?.reset();
    setRefine({ state: { kind: "idle" } });
    setNotificationEvents([]);
    dispatch({ type: "__connection_reset", connectionGeneration: stateRef.current.connectionGeneration + 1 });
    setConnectionState("disconnected");
  }, [clearBufferedEvents, releaseGuard]);

  useEffect(() => {
    const subscription = require("react-native").AppState.addEventListener("change", (nextState: string) => {
      if (nextState === "active") {
        releaseGuard();
        void endGracePeriod();
        const client = clientRef.current;
        if (!client) return;
        if (!client.isConnected || !client.isProtocolReady) {
          client.reconnectNow();
          return;
        }
        void recoveryRef.current?.refresh();
        return;
      }
      if (nextState === "background" || nextState === "inactive") {
        if (isAndroidRuntime() && getConfig().backgroundConnectionMode === "best_effort") {
          const client = clientRef.current;
          if (!client || guardRef.current) return;
          // 前台服务仅保活，协议、通知静音与目标隔离仍由同一 SDK 连接维护。
          const guard = startBackgroundGuard(() => {
            if (guardRef.current === guard && clientRef.current === client) client.suspend();
          }).catch(() => {
            recordDiagnostic({ kind: "local", source: "background", message: "background_guard_unavailable" });
            return () => {};
          });
          guardRef.current = guard;
        } else if (isIosRuntime() && getConfig().backgroundConnectionMode === "best_effort") void beginGracePeriod();
      }
    });
    return () => {
      subscription?.remove();
      releaseGuard();
    };
  }, [releaseGuard]);

  const activate = useCallback(() => {
    const client = clientRef.current;
    if (!client) return;
    if (!client.isConnected || !client.isProtocolReady) client.reconnectNow();
    else void recoveryRef.current?.refresh();
  }, []);

  // 冷启动自动连接：App 打开即恢复上次 Host 连接（方向 A 重构后连接卡移入 host-sessions tab，
  // 而 bottom-tabs 默认 lazy mount —— 停留在工作台时永远没人发起连接。这里在 Provider 层兜底，
  // 读单连接参数键；深链配对（pair.tsx）会先写该键再跳转，时序天然正确。
  const autoConnectRef = useRef(false);
  useEffect(() => {
    if (autoConnectRef.current) return;
    autoConnectRef.current = true;
    void (async () => {
      const AsyncStorage = (await import("@react-native-async-storage/async-storage")).default;
      let url = "";
      let tok = "";
      try {
        const raw = await AsyncStorage.getItem("maestro-mobile.host-connection");
        const saved = raw ? (JSON.parse(raw) as { hostUrl?: string; token?: string }) : null;
        if (saved?.hostUrl && /^wss?:\/\//.test(saved.hostUrl)) {
          url = saved.hostUrl;
          tok = saved.token ?? "";
        }
      } catch { /* 坏数据走兜底 */ }
      if (!url) {
        // 兜底：单键缺失时取配对列表第一条（多 Host 场景）
        const { loadPairedHosts } = await import("./paired-hosts");
        const list = await loadPairedHosts();
        if (list[0]) { url = list[0].hostUrl; tok = list[0].token; }
      }
      if (url) {
        const identity = startupCacheIdentity(url, tok.trim() || undefined);
        const cached = await loadStartupSnapshot(identity);
        if (clientRef.current) return;
        connect(url, tok.trim() || undefined);
        if (cached?.sessions) {
          dispatch({
            type: "__host_session_list_load",
            list: { ...cached.sessions, sessions: filterSessionsByVisibility(cached.sessions.sessions, "session_list") },
            connectionGeneration: recoveryRef.current!.generation,
            cached: true,
          });
        }
        if (cached?.maestro) dispatch({ type: "maestro_state", state: cached.maestro, seq: 0 });
      }
    })();
  }, [connect]);

  const listHostSessions = useCallback(async (options: HostSessionListOptions = {}): Promise<HostSessionList> => {
    const requestGeneration = stateRef.current.connectionGeneration;
    const requestClient = getClient();
    const requestKey = stableRequestKey("list_host_sessions", {
      generation: requestGeneration,
      options,
    });
    const list = await singleFlight(requestFlightsRef.current, requestKey, () => requestClient.listHostSessions(options));
    if (requestClient !== clientRef.current || requestGeneration !== stateRef.current.connectionGeneration) {
      throw new Error("Host connection changed while loading sessions");
    }
    if (!list || !Array.isArray(list.sessions) || typeof list.observedAt !== "string") {
      throw new Error("Invalid session list response");
    }
    if (list.sessions.some((session) => session.presentation !== undefined && !isServerSessionPresentation(session.presentation))) {
      throw new Error("Invalid session presentation");
    }
    if (list.sessions.some((session) => session.target !== undefined && (
      !isSessionTargetIdentity(session.target)
      || session.target.sessionId !== session.sessionId
      || session.target.endpointId !== session.endpointId
      || (session.targetKey !== undefined && session.targetKey !== sessionTargetKey(session.target))
    ))) {
      throw new Error("Invalid session target");
    }
    for (const session of list.sessions) {
      if (!session.target || !isSessionTargetIdentity(session.target)) continue;
      const key = session.targetKey ?? sessionTargetKey(session.target);
      sessionTargetsRef.current.set(key, session.target);
    }
    const monitor = options.scope === "monitor" || options.includeMonitor;
    const visibleList = { ...list, sessions: filterSessionsByVisibility(list.sessions, monitor ? "monitor_tab" : "session_list") };
    if (options.scope === "current" && options.limit === 100 && !options.cwd && !options.cursor && !options.query && !options.sessionIds && !options.latestForCwds) {
      if (!stateRef.current.hostSessionListFresh) {
        dispatch({ type: "__host_session_list_load", list: visibleList, connectionGeneration: requestGeneration });
      }
      void updateStartupSnapshot(startupCacheIdentity(hostUrl, token), { sessions: visibleList });
    }
    return visibleList;
  }, [getClient, hostUrl, token]);

  const reading = useMemo<Pick<HostStoreValue, "readSessionWindow" | "readToolBody" | "getNotificationHistory" | "searchMessages" | "applySessionWindow" | "setSessionReader">>(() => ({
    readSessionWindow: (...args) => getClient().readSessionWindow(...args),
    readToolBody: (...args) => getClient().readToolBody(...args),
    getNotificationHistory: (...args) => getClient().getNotificationHistory(...args),
    searchMessages: async (...args) => {
      const client = getClient();
      const page = await client.searchMessages(...args);
      if (client !== clientRef.current) throw new Error("Host changed during search");
      for (const hit of page.matches) sessionTargetsRef.current.set(sessionTargetKey(hit.target), hit.target);
      return page;
    },
    applySessionWindow: (target, page, direction, fence) => {
      if (!sessionTargetsRef.current.has(sessionTargetKey(target)) || (fence && fence.connectionGeneration !== recoveryRef.current?.generation)) return;
      flushPendingEvents();
      dispatch({ type: "__session_window", target, page, direction, ...fence });
    },
    setSessionReader: (target, mode) => dispatch({ type: "__session_reader", target, mode }),
  }), [getClient, flushPendingEvents]);

  const refreshMaestroState = useCallback(async (): Promise<MaestroState | null> => {
    const requestGeneration = stateRef.current.connectionGeneration;
    const requestClient = getClient();
    try {
      const state = await singleFlight(
        requestFlightsRef.current,
        stableRequestKey("get_maestro_state", { generation: requestGeneration }),
        () => requestClient.sendCommand({ type: "get_maestro_state" }),
      ) as MaestroState;
      if (requestClient !== clientRef.current || requestGeneration !== stateRef.current.connectionGeneration) return null;
      if (!state || !Array.isArray(state.schedules)) throw new Error("Invalid Maestro state response");
      dispatch({ type: "maestro_state", state, seq: 0 });
      return state;
    } catch (error) {
      dispatch({ type: "__local_error", message: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }, [dispatch, getClient]);

  const refreshMonitor = useCallback(async (): Promise<MonitorState> => {
    const requestGeneration = stateRef.current.connectionGeneration;
    const requestClient = getClient();
    try {
      const monitor = monitorStateFromCommandResult(await singleFlight(
        requestFlightsRef.current,
        stableRequestKey("get_monitor_state", { generation: requestGeneration }),
        () => requestClient.sendCommand({ type: "get_monitor_state" }),
      ));
      if (requestClient !== clientRef.current || requestGeneration !== stateRef.current.connectionGeneration) throw new Error("Host connection changed while loading monitor");
      dispatch({ type: "monitor_state", state: monitor, seq: 0 });
      return monitor;
    } catch (error) {
      dispatch({ type: "__local_error", message: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }, [getClient, dispatch]);

  const refreshExecutionProjections = useCallback(async (): Promise<ExecutionProjection[]> => {
    try {
      const client = getClient();
      const projectionRequestGeneration = stateRef.current.connectionGeneration;
      const result = await singleFlight(
        requestFlightsRef.current,
        stableRequestKey("get_execution_projections", { generation: projectionRequestGeneration }),
        () => client.getExecutionProjections(),
      );
      const projections = executionProjectionsFromCommandResult(result);
      if (projectionRequestGeneration !== stateRef.current.connectionGeneration || clientRef.current !== client) return projections;
      dispatch({ type: "__execution_projections_load", projections, revision: result.revision, connectionGeneration: projectionRequestGeneration });
      return projections;
    } catch (error) {
      dispatch({ type: "__local_error", message: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }, [dispatch, getClient]);

  const getNotificationConfig = useCallback(async (): Promise<unknown[]> => {
    const result = await getClient().sendCommand({ type: "get_notification_config" });
    return Array.isArray(result) ? result : [];
  }, [getClient]);

  const testNotification = useCallback(async (providerId?: string): Promise<unknown> => {
    return getClient().sendCommand({ type: "test_notification", ...(providerId ? { providerId } : {}) });
  }, [getClient]);


  const sendPrompt = useCallback(async (sessionId: string, message: string, images?: { data: string; mime: string }[]) => {
    try {
      await getClient().sendCommand({ type: "prompt", sessionId, ...targetOptions(sessionId), message, ...(images && images.length > 0 ? { images } : {}) });
    } catch (error) {
      // 投递失败必须可见：此前只 reject，调用方 catch 后静默保留草稿，用户无从得知消息未送达。
      // 走本地内部事件（不冒充 host 事件流的 error 帧，避开其必填 seq 语义）。
      dispatch({ type: "__local_error", message: describeSendFailure(error) });
      throw error;
    }
  }, [getClient, dispatch, targetOptions]);

  const listModels = useCallback(async (sessionId: string) => {
    const result = await getClient().sendCommand({ type: "list_models", sessionId, ...targetOptions(sessionId) });
    if (!Array.isArray(result)) {
      const error = result && typeof result === "object" && "error" in result ? String((result as { error?: unknown }).error ?? "") : "Invalid model list response";
      throw new Error(error || "Invalid model list response");
    }
    return result.filter((model): model is { id: string; provider: string; name: string; reasoning: boolean; vision: boolean } => {
      if (!model || typeof model !== "object") return false;
      const value = model as Record<string, unknown>;
      return typeof value.id === "string" && typeof value.provider === "string" && typeof value.name === "string";
    });
  }, [getClient, targetOptions]);

  const listSkills = useCallback(async (sessionId: string) => {
    const result = await getClient().sendCommand({ type: "list_skills", sessionId, ...targetOptions(sessionId) });
    if (!Array.isArray(result)) {
      const error = result && typeof result === "object" && "error" in result ? String((result as { error?: unknown }).error ?? "") : "Invalid skills response";
      throw new Error(error || "Invalid skills response");
    }
    return result.filter((skill): skill is { name: string; description?: string } => {
      if (!skill || typeof skill !== "object") return false;
      const value = skill as Record<string, unknown>;
      return typeof value.name === "string";
    });
  }, [getClient, targetOptions]);

  const getMaestroSettings = useCallback(async () => {
    const result = await getClient().sendCommand({ type: "get_maestro_settings" });
    return result as { files: { key: string; label: string; path: string; data: Record<string, unknown> }[]; observedAt: string };
  }, [getClient]);

  const updateMaestroSettings = useCallback(async (patch: Record<string, unknown>) => {
    const result = await getClient().sendCommand({ type: "update_maestro_settings", key: "settings", patch });
    return result as { ok: boolean; error?: string };
  }, [getClient]);

  const fetchSessionUsage = useCallback(async (sessionId: string): Promise<SessionUsageSummary | null> => {
    try {
      const target = targetOptions(sessionId).target;
      const requestGeneration = stateRef.current.connectionGeneration;
      const requestClient = getClient();
      const result = await singleFlight(
        requestFlightsRef.current,
        stableRequestKey("get_session_usage", { generation: requestGeneration, target }),
        () => requestClient.sendCommand({ type: "get_session_usage", sessionId, target }),
      );
      if (requestClient !== clientRef.current || requestGeneration !== stateRef.current.connectionGeneration) return null;
      const usage = result as SessionUsageSummary;
      if (usage && typeof usage === "object") dispatch({ type: "__session_usage_load", target, usage, connectionGeneration: requestGeneration });
      return usage;
    } catch {
      return null;
    }
  }, [getClient, targetOptions]);

  const setModel = useCallback(async (sessionId: string, modelId: string, provider?: string) => {
    try {
      await getClient().sendCommand({ type: "set_model", sessionId, ...targetOptions(sessionId), modelId, ...(provider ? { provider } : {}) });
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }, [getClient, targetOptions]);

  const setThinking = useCallback(async (sessionId: string, level: string) => {
    try {
      const result = normalizeThinkingResult(await getClient().sendCommand({ type: "set_thinking", sessionId, ...targetOptions(sessionId), level }));
      if (!result.ok) dispatch({ type: "__local_error", message: result.error ?? "thinking level change failed" });
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      dispatch({ type: "__local_error", message });
      return { ok: false, error: message };
    }
  }, [dispatch, getClient, targetOptions]);

  const sendSteer = useCallback(async (sessionId: string, message: string) => {
    await getClient().sendCommand({ type: "steer", sessionId, ...targetOptions(sessionId), message });
  }, [getClient, targetOptions]);

  const followUp = useCallback(async (sessionId: string, message: string) => {
    await getClient().sendCommand({ type: "follow_up", sessionId, ...targetOptions(sessionId), message });
  }, [getClient, targetOptions]);

  const sendAbort = useCallback(async (sessionId: string) => {
    await getClient().sendCommand({ type: "abort", sessionId, ...targetOptions(sessionId) });
  }, [getClient, targetOptions]);

  const loadSessionHistory = useCallback(async (sessionId: string, targetKey?: string, options?: { signal?: AbortSignal }): Promise<void> => {
    // 重连时只允许已选的四元组加入 SDK 正在恢复的快照，不能由 sessionId 猜测目标。
    const previous = activeSessionRef.current;
    const target = targetForSession(sessionId, targetKey) ?? (previous && previous.sessionId === sessionId
      && sessionTargetKey(previous) === targetKey ? previous : undefined);
    if (!target) {
      const error = new Error(`Exact session target is required for ${sessionId}`);
      dispatch({ type: "__local_error", message: error.message });
      throw error;
    }
    if (targetKey) activeTargetKeysRef.current.set(sessionId, targetKey);
    activeSessionRef.current = target;
    const recovery = recoveryRef.current;
    if (!recovery) throw new Error("Recovery coordinator not initialized");
    recovery.setActiveTarget(target);
    await recovery.recoverSession(target, { ...options, joinPending: true });
  }, [targetForSession]);

  const selectSessionTarget = useCallback((sessionId: string | null, targetKey?: string) => {
    if (sessionId && targetKey) activeTargetKeysRef.current.set(sessionId, targetKey);
    const target = sessionId ? targetForSession(sessionId, targetKey) ?? null : null;
    activeSessionRef.current = target;
    recoveryRef.current?.setActiveTarget(target);
  }, [targetForSession]);

  const loadMoreHistory = useCallback(async (sessionId: string, targetKey: string, count?: number) => {
    const target = targetForSession(sessionId, targetKey);
    const recovery = recoveryRef.current;
    if (!target || !recovery) throw new Error(`Exact session target is required for ${sessionId} (${targetKey})`);
    const generation = recovery.generation;
    const page = await recovery.loadMoreHistory(target, count);
    if (!page || recovery !== recoveryRef.current || generation !== recovery.generation) return null;
    dispatch({ type: "__history_prepend", sessionId, items: page.items, hasMore: page.hasMore, seq: 0, target });
    return page;
  }, [targetForSession]);

  const controlGoal = useCallback(async (sessionId: string, targetKey: string, action: "pause" | "resume") => {
    const target = targetForSession(sessionId, targetKey);
    if (!target || target.endpointId === "history") {
      throw new Error(`Live desktop target is required for Goal ${action}`);
    }
    return getClient().sendCommand({ type: "goal_control", sessionId, target, action });
  }, [getClient, targetForSession]);

  const searchHistory = useCallback(async (sessionId: string, keyword: string, maxResults?: number, previewLength?: number) => {
    const result = await getClient().sendCommand({ type: "search_history", sessionId, ...targetOptions(sessionId), keyword, maxResults, previewLength });
    return result as { matches: { index: number; text: string; kind: string }[]; totalEntries: number };
  }, [getClient, targetOptions]);

  const actions = useMemo(
    () =>
      createAppActions(
        queueRef.current,
        (sessionId, requestId, response, request, requestTarget) => {
          const target = requestTarget;
          if (!target || target.sessionId !== sessionId) {
            dispatch({ type: "__local_error", message: `Exact session target is required for ask response ${requestId}` });
            return;
          }
          void getClient()
            .respondExtensionUi(sessionId, requestId, response, target)
            // ISS-20260910 review F-001：不得静默吞掉。弹窗只在 request/cleared 两个事件时重投影，
            // 而 host 的 cleared 依赖它收到本响应 ⇒ 断连时弹窗永不消失、用户答案丢失且无提示。
            // 走本地内部事件（不冒充 host 事件流的 error 帧，避开其必填 seq 语义）把弹窗重新入队并写 lastError。
            .catch((error: unknown) => {
              const event: DialogSendFailedEvent = {
                type: "__dialog_send_failed",
                request,
                message: error instanceof Error ? error.message : `ask 响应发送失败 (${requestId})`,
              };
              dispatch(event);
            });
        },
        () => dispatch({ type: "__dialog_state_changed" }),
      ),
    // dispatch 是 useReducer 返回的稳定标识，列入依赖不改变 memo 生命周期
    [getClient, dispatch, targetForSession],
  );

  const planActions = useMemo(
    () =>
      createPlanActions(
        planQueueRef.current,
        (sessionId, requestId, response, target) => getClient().respondDesktopPlan(sessionId, requestId, response, target),
        () => dispatch({ type: "__plan_state_changed" }),
        (message) => dispatch({ type: "__local_error", message }),
      ),
    [getClient, dispatch],
  );

  const answerDialog = useCallback(
    (requestId: string, value: string | string[], fence?: QuickReplyFence) => {
      const entry = queueRef.current.get(requestId);
      if (entry?.status !== "pending") return false;
      if (fence) {
        const { request, target, receivedAt } = entry;
        if (!clientRef.current?.isProtocolReady || recoveryRef.current?.generation !== fence.connectionGeneration
          || stateRef.current.connectionGeneration !== fence.connectionGeneration || receivedAt !== fence.receivedAt
          || !target || target.sessionId !== request.sessionId || sessionTargetKey(target) !== sessionTargetKey(fence.target)
          || request.method !== "input" || request.quickReply !== "plain_text" || request.questions || request.options
          || typeof value !== "string" || !value.trim() || value.length > 2048
          || (request.timeout !== undefined && !(Date.now() - receivedAt < request.timeout))) return false;
      }
      actions.answerDialog(requestId, value);
      return queueRef.current.get(requestId)?.status === "answered";
    },
    [actions],
  );
  const cancelDialog = useCallback(
    (requestId: string) => actions.cancelDialog(requestId),
    [actions],
  );

  const cancelPlan = useCallback(
    (requestId: string, target?: SessionTargetIdentity) => planActions.cancelPlan(requestId, target),
    [planActions],
  );
  const respondPlan = useCallback(
    (requestId: string, response: DesktopPlanResponse, target?: SessionTargetIdentity) => planActions.respondPlan(requestId, response, target),
    [planActions],
  );

  const supportsRefine = clientRef.current?.hasCapability("plan_refine") ?? false;
  const sendRefineAction = useCallback(
    (action: MobilePlanRefineAction, target: SessionTargetIdentity) => {
      const client = getClient();
      return client.sendPlanRefineAction(target.sessionId, action, target);
    },
    [getClient],
  );

  const clearError = useCallback(() => {
    dispatch({ type: "__local_error", message: "" });
  }, [dispatch]);

  const supportsHerdrLaunch = clientRef.current?.hasCapability("herdr_launch") ?? false;
  const supportsHerdrSettings = clientRef.current?.hasCapability("herdr_settings") ?? false;
  const supportsHerdrSessionClose = clientRef.current?.hasCapability("herdr_session_close") ?? false;
  const getHerdrStatus = useCallback(() => getClient().sendCommand({ type: "get_herdr_status" }), [getClient]);
  const getHerdrSettings = useCallback(() => getClient().sendCommand({ type: "get_herdr_settings" }), [getClient]);
  const updateHerdrSettings = useCallback((patch: unknown) => getClient().sendCommand({ type: "update_herdr_settings", patch: patch as never }), [getClient]);
  const closeHerdrSession = useCallback((sessionId: string, target: SessionTargetIdentity) => getClient().sendCommand({ type: "close_herdr_session", sessionId, target }), [getClient]);
  const closeAllHerdrSessions = useCallback(() => getClient().sendCommand({ type: "close_all_herdr_sessions" }), [getClient]);
  // 客户端超时必须长于 Host 的注册等待窗口（30s）：否则 Pi 注册稍慢时客户端先超时，
  // 把一次实际成功的启动误报成可重试的「失败」，用户重试会产生重复 pane。
  const HERDR_LAUNCH_COMMAND_TIMEOUT_MS = 45_000;
  const launchPiSession = useCallback((cwd: string, label?: string, options?: { runtime?: HerdrRuntime; resumeSessionRef?: string }) => getClient().sendCommand({
    type: "launch_pi_session",
    cwd,
    ...(label ? { label } : {}),
    ...(options?.runtime ? { runtime: options.runtime } : {}),
    ...(options?.resumeSessionRef ? { resumeSessionRef: options.resumeSessionRef } : {}),
  }, HERDR_LAUNCH_COMMAND_TIMEOUT_MS), [getClient]);

  const value = useMemo<HostStoreValue>(
    () => ({
      ...reading,
      supportsSessionWindows: clientRef.current?.supportsSessionWindows ?? false,
      supportsNotificationHistory: clientRef.current?.hasCapability("notification_history") ?? false,
      notificationEvents,
      state,
      connectionState,
      isConnected: connectionState === "connected",
      hostUrl,
      token,
      connect,
      disconnect,
      activate,
      listHostSessions,
      refreshMaestroState,
      refreshMonitor,
      refreshExecutionProjections,
      loadSessionHistory,
      selectSessionTarget,
      loadMoreHistory,
      controlGoal,
      searchHistory,
      listModels,
      listSkills,
      getMaestroSettings,
      updateMaestroSettings,
      fetchSessionUsage,
      setModel,
      setThinking,
      sendPrompt,
      sendSteer,
      followUp,
      sendAbort,
      getNotificationConfig,
      testNotification,
      answerDialog,
      cancelDialog,
      respondPlan,
      cancelPlan,
      supportsRefine,
      refineState,
      refineTarget,
      sendRefineAction,
      lastError: state.lastError,
      clearError,
      getHerdrStatus,
      getHerdrSettings,
      updateHerdrSettings,
      closeHerdrSession,
      closeAllHerdrSessions,
      launchPiSession,
      supportsHerdrLaunch,
      supportsHerdrSettings,
      supportsHerdrSessionClose,
    }),
    [reading, notificationEvents, state, connectionState, hostUrl, token, connect, disconnect, activate, listHostSessions, refreshMaestroState, refreshMonitor, refreshExecutionProjections, loadSessionHistory, selectSessionTarget, loadMoreHistory, controlGoal, searchHistory, listModels, listSkills, getMaestroSettings, updateMaestroSettings, fetchSessionUsage, setModel, setThinking, sendPrompt, sendSteer, followUp, sendAbort, getNotificationConfig, testNotification, answerDialog, cancelDialog, respondPlan, cancelPlan, supportsRefine, refineState, refineTarget, sendRefineAction, clearError, getHerdrStatus, getHerdrSettings, updateHerdrSettings, closeHerdrSession, closeAllHerdrSessions, launchPiSession],
  );

  return (
    <HostStoreContext.Provider value={value}>
      <SessionPreferencesProvider hostUrl={hostUrl} token={token}>{children}</SessionPreferencesProvider>
    </HostStoreContext.Provider>
  );
}

export function useHost(): HostStoreValue {
  const value = useContext(HostStoreContext);
  if (!value) {
    throw new Error("useHost must be used within HostStoreProvider");
  }
  return value;
}

export type { ExtensionUiRequest };
