import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { AppState as NativeAppState } from "react-native";
import { useRootNavigationState, useRouter } from "expo-router";
import { sessionTargetKey, type NotificationRecord } from "@maestro-mobile/shared";
import { useHost, type HostStoreValue } from "./store";
import { useSessionPreferences, type SessionPreferences } from "./session-preferences";
import { useI18n } from "./i18n";
import { inboxStrings } from "./inbox-strings";
import {
  getInboxTargets, inboxItemFromRecord, inboxRecordKey, inboxRequestKey, inboxSessionErrorKey, inboxTargetMeta, inboxTime,
  INBOX_OUTCOME_WINDOW_MS, isInboxDecision, projectInboxPending, sortInboxHistory, sortInboxPending,
  type InboxItem, type InboxTargetInfo,
} from "./dashboard-logic";
import {
  acceptNotificationPage, EMPTY_NOTIFICATION_ARCHIVE, getQuickReplyTicket, inboxNotificationPointer,
  inboxRecordDedupeKey, inboxRoute, isQuickReplyCurrent, MAX_QUICK_REPLY_LENGTH, mergeInboxRecords, RECENT_LIVE_REMINDER_MS,
  recordForPointer, shouldAlertInbox, type InboxNotificationPointer, type NotificationArchive, type QuickReplyTicket,
} from "./notification-inbox";
import {
  deliverInboxNotification, emitInAppBanner, getNotificationSettings, subscribeInboxNotificationResponses,
  supportsAuthenticatedQuickReply, useNotificationSettings, type InboxNotificationIntent,
} from "./notifications";
import { InboxQuickReply } from "./components/InboxQuickReply";

const MAX_LOCAL_ROWS = 200;
const MAX_SEEN = 600;
const NAVIGATION_WINDOW_MS = 12_000;
const AUTO_HISTORY_PAGES = 8;
const CLOCK_INTERVAL_MS = 10_000;
const MAX_RUN_STARTS_PER_TARGET = 8;
const DELIVERY_PREFIX = Date.now().toString(36);
let deliverySequence = 0;
const EMPTY_RECORDS: readonly NotificationRecord[] = [];
const EMPTY_TARGETS: ReadonlyMap<string, InboxTargetInfo> = new Map();

type HistoryStatus = "idle" | "loading" | "ready" | "error" | "unsupported";
type NoticeKey = "unavailable" | "requestHandled" | "replyUnavailable";
interface DecisionInbox {
  pending: readonly InboxItem[];
  processed: readonly InboxItem[];
  history: readonly InboxItem[];
  historyStatus: HistoryStatus;
  historyGap: boolean;
  historyHasMore: boolean;
  notice: string | null;
  clearNotice(): void;
  loadHistory(): void;
  openItem(item: InboxItem): void;
  openBanner(pointer: InboxNotificationPointer): void;
  markReviewed(item: InboxItem): void;
}

const InboxContext = createContext<DecisionInbox>({
  pending: [], processed: [], history: [], historyStatus: "idle", historyGap: false, historyHasMore: false,
  notice: null, clearNotice() {}, loadHistory() {}, openItem() {}, openBanner() {}, markReviewed() {},
});

export function useDecisionInbox() { return useContext(InboxContext); }

interface Connection {
  readonly ready: boolean;
  readonly generation: number;
  readonly history: boolean;
}
interface Delivery {
  connection: Connection;
  pointer: InboxNotificationPointer;
  item: InboxItem;
  quickReply?: QuickReplyTicket;
  alertAt: number;
}
interface LocalFailure {
  item: InboxItem & { at: number };
  code: string;
  sourceSeq?: number;
}
interface Runtime {
  archive: NotificationArchive;
  liveArchive: readonly NotificationRecord[];
  historyStatus: HistoryStatus;
  fetch?: { controller: AbortController; connection: Connection };
  seen: Set<string>;
  processed: Map<string, InboxItem>;
  localHistory: Map<string, InboxItem>;
  outcomeInstance?: string;
  localFailures: Map<string, LocalFailure>;
  failureSequence: number;
  runStarts: Map<string, readonly number[]>;
  reviewed: Set<string>;
  deliveries: Map<string, Delivery>;
  previous?: {
    connection: Connection;
    pending: readonly InboxItem[];
    alerts: HostStoreValue["state"]["sessionAlerts"];
  };
}

function newRuntime(): Runtime {
  return {
    archive: EMPTY_NOTIFICATION_ARCHIVE, liveArchive: EMPTY_RECORDS, historyStatus: "idle",
    seen: new Set(), processed: new Map(), localHistory: new Map(), localFailures: new Map(), failureSequence: 0,
    runStarts: new Map(), reviewed: new Set(), deliveries: new Map(),
  };
}

function putBounded<V>(map: Map<string, V>, key: string, entry: V) {
  map.delete(key);
  map.set(key, entry);
  if (map.size > MAX_LOCAL_ROWS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function claim(seen: Set<string>, key: string, limit = MAX_SEEN): boolean {
  if (seen.has(key)) return false;
  seen.add(key);
  if (seen.size > limit) {
    const oldest = seen.values().next().value;
    if (oldest !== undefined) seen.delete(oldest);
  }
  return true;
}

function localErrorSequence(state: HostStoreValue["state"], key: string, alert: { code: string; message: string }): number | undefined {
  const item = state.targetedTimelines.get(key)?.findLast((row) => row.isError || row.status === "failed" || row.error !== undefined);
  if (item?.error?.code !== alert.code || item.error.message !== alert.message) return;
  const match = /^session-error-([1-9]\d*)$/.exec(item.id);
  const seq = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(seq) ? seq : undefined;
}

function withAvailability(item: InboxItem, targets: ReadonlyMap<string, InboxTargetInfo>): InboxItem {
  const available = Boolean(item.target && targets.has(sessionTargetKey(item.target)));
  return available === item.canOpen ? item : { ...item, canOpen: available };
}

function muteFor(item: InboxItem, preferences: SessionPreferences): boolean {
  return Boolean(preferences.getSession(item.target).muted || preferences.getProject(item.cwd).muted);
}

function desktopInputFor(item: InboxItem, targets: ReadonlyMap<string, InboxTargetInfo>, received?: string): string | undefined {
  const fromTarget = item.target && targets.get(sessionTargetKey(item.target))?.desktopInputAt;
  return (inboxTime(received) ?? -Infinity) > (inboxTime(fromTarget) ?? -Infinity) ? received : fromTarget;
}

interface ViewState {
  runtime: Runtime;
  connection: Connection;
  host: HostStoreValue;
  targets: ReadonlyMap<string, InboxTargetInfo>;
  decisions: readonly InboxItem[];
  outcomeKeys: ReadonlySet<string>;
  prefs: SessionPreferences;
  labels: typeof inboxStrings.en;
  liveReady: boolean;
  navigationReady: boolean;
}

interface NavigationIntent {
  intent: InboxNotificationIntent;
  runtime?: Runtime;
  until: number;
  controller?: AbortController;
}

/** 通知控制只在一个根 Provider；历史有自己的游标，不写入实时队列或调用应答 API。 */
export function DecisionInboxProvider({ children }: { children: React.ReactNode }) {
  const host = useHost();
  const { state, isConnected, supportsNotificationHistory, getNotificationHistory, hostUrl, token } = host;
  const prefs = useSessionPreferences();
  const settings = useNotificationSettings();
  const { lang } = useI18n();
  const labels = inboxStrings[lang];
  const router = useRouter();
  const navigationReady = Boolean(useRootNavigationState()?.key);
  // Host/凭证变更时不显示旧内存、跳转票或回复草稿；没有任何敏感内容写进本地存储。
  const runtime = useMemo(newRuntime, [hostUrl, token]);
  const generation = state.connectionGeneration;
  const connection = useMemo<Connection>(() => ({ ready: isConnected, generation, history: supportsNotificationHistory }),
    [isConnected, generation, supportsNotificationHistory]);
  const liveReady = isConnected && state.hostSessionListFresh;
  const [now, setNow] = useState(Date.now);
  const [appState, setAppState] = useState(NativeAppState.currentState);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const [notice, setNotice] = useState<{ runtime: Runtime; key: NoticeKey } | null>(null);
  const [composer, setComposer] = useState<{ runtime: Runtime; delivery: Delivery }>();
  const activeComposer = useRef<Delivery | undefined>(undefined);
  const dismissComposer = useCallback(() => {
    activeComposer.current = undefined;
    setComposer(undefined);
  }, []);
  const requested = useRef<NavigationIntent | undefined>(undefined);
  const consumedResponses = useRef(new Set<string>());
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const wire = isConnected ? host.notificationEvents ?? EMPTY_RECORDS : EMPTY_RECORDS;
  const targets = useMemo(() => liveReady ? getInboxTargets(state, host.refineTarget) : EMPTY_TARGETS, [host.refineTarget, liveReady, state]);
  const decisions = useMemo(() => isConnected
    ? projectInboxPending(state, targets, wire, now, host.refineState, host.refineTarget) : [],
  [host.refineState, host.refineTarget, isConnected, now, state, targets, wire]);
  const current = useRef<ViewState>({ runtime, connection, host, targets, decisions, outcomeKeys: new Set(), prefs, labels, liveReady, navigationReady });

  useEffect(() => {
    const subscription = NativeAppState.addEventListener("change", (next) => {
      setAppState(next);
      if (next === "active") setNow(Date.now());
      else dismissComposer();
    });
    return () => subscription.remove();
  }, [dismissComposer]);
  useEffect(() => {
    if (appState !== "active") return;
    const clock = setInterval(() => setNow(Date.now()), CLOCK_INTERVAL_MS);
    return () => clearInterval(clock);
  }, [appState]);

  const fetchHistory = useCallback((pages: number) => {
    if (!connection.ready || !connection.history || runtime.fetch || current.current.connection !== connection) return;
    const flight = { controller: new AbortController(), connection };
    const isCurrent = () => !flight.controller.signal.aborted && current.current.runtime === runtime && current.current.connection === connection;
    runtime.fetch = flight;
    runtime.historyStatus = "loading";
    redraw();
    void (async () => {
      try {
        for (let index = 0; index < pages; index += 1) {
          const { instanceId, through } = runtime.archive;
          const page = await getNotificationHistory(through, instanceId, flight.controller.signal);
          if (!isCurrent()) return;
          runtime.archive = acceptNotificationPage(runtime.archive, page);
          if (!page.hasMore) break;
        }
        runtime.historyStatus = "ready";
      } catch {
        if (isCurrent()) runtime.historyStatus = "error";
      } finally {
        if (runtime.fetch === flight) runtime.fetch = undefined;
        if (isCurrent()) redraw();
      }
    })();
  }, [connection, getNotificationHistory, runtime]);
  const loadHistory = useCallback(() => fetchHistory(1), [fetchHistory]);

  useEffect(() => {
    fetchHistory(AUTO_HISTORY_PAGES);
    return () => {
      if (runtime.fetch?.connection !== connection) return;
      runtime.fetch.controller.abort();
      runtime.fetch = undefined;
      runtime.historyStatus = "idle";
    };
  }, [connection, fetchHistory, runtime]);
  useEffect(() => {
    if (appState === "active") fetchHistory(AUTO_HISTORY_PAGES);
  }, [appState, fetchHistory]);

  useEffect(() => {
    if (!wire.length) return;
    runtime.liveArchive = mergeInboxRecords(wire, runtime.liveArchive);
    redraw();
  }, [runtime, wire]);

  const activeInstance = (wire.length ? wire.at(-1)?.instanceId : undefined) ?? runtime.archive.instanceId;
  const archiveVisible = activeInstance === runtime.archive.instanceId;
  const records = mergeInboxRecords(wire, runtime.liveArchive, archiveVisible ? runtime.archive.events : EMPTY_RECORDS)
    .filter((record) => !activeInstance || !record.instanceId || record.instanceId === activeInstance);
  const recordItems = records.flatMap((record) => {
    const item = inboxItemFromRecord(record, targets);
    return item ? [{ item, seq: record.seq }] : [];
  });
  const newOutcomeInstance = runtime.outcomeInstance !== undefined && activeInstance !== undefined && runtime.outcomeInstance !== activeInstance;
  const currentStart = (key: string) => inboxTime(state.sessionSummaryPatches.get(key)?.patch.activeSince ?? undefined);
  const startedBetween = (key: string, after: number, through: number) => {
    const current = currentStart(key);
    const matches = (start: number) => start > after && start <= through;
    return (current !== undefined && matches(current)) || (!newOutcomeInstance && runtime.runStarts.get(key)?.some(matches));
  };
  const failures = new Map<string, InboxItem & { at: number }>();
  const failureSequences = new Map<string, number>();
  const completions = new Map<string, InboxItem & { at: number }>();
  for (const { item, seq } of recordItems) {
    if ((item.kind !== "complete" && item.kind !== "failure") || !item.target || !item.canOpen
      || item.at === undefined || now - item.at > INBOX_OUTCOME_WINDOW_MS) continue;
    const key = sessionTargetKey(item.target);
    const byTarget = item.kind === "failure" ? failures : completions;
    if (byTarget.has(key)) continue;
    byTarget.set(key, { ...item, at: item.at, reviewable: true });
    if (item.kind === "failure") failureSequences.set(key, seq);
  }
  const localFailures = newOutcomeInstance ? undefined : runtime.localFailures;
  const outcomes = new Map<string, InboxItem>(failures);
  for (const [key, local] of localFailures ?? []) {
    if (!targets.has(key) || now - local.item.at > INBOX_OUTCOME_WINDOW_MS) continue;
    const wireFailure = failures.get(key);
    const newerRawError = local.sourceSeq !== undefined && activeInstance !== undefined
      ? local.sourceSeq > (failureSequences.get(key) ?? Infinity)
      : wireFailure && wireFailure.body !== local.item.body && wireFailure.at <= local.item.at;
    if (!wireFailure || newerRawError) outcomes.set(key, local.item);
  }
  for (const [key, item] of completions) {
    const failure = outcomes.get(key);
    const runState = state.targetedSessions.get(key)?.runState;
    // 没有跨帧的轮次 ID；只有看到失败后的新一轮启动，才能让完成替代失败。
    if (state.sessionAlerts.has(key) || runState === "aborting" || runState === "error"
      || (failure && (failure.at === undefined || !startedBetween(key, failure.at, item.at)))) continue;
    outcomes.set(key, item);
  }
  for (const summary of state.sessionExecutionSummaries.values()) {
    const key = sessionTargetKey(summary.target);
    if (!targets.has(key)) continue;
    for (const job of summary.backgroundJobs) {
      if (job.status !== "failed") continue;
      const at = inboxTime(job.finishedAt);
      if (at !== undefined && now - at > INBOX_OUTCOME_WINDOW_MS) continue;
      const id = JSON.stringify(["job", key, job.id, job.finishedAt]);
      outcomes.set(id, {
        key: id, kind: "failure", priority: "high", title: targets.get(key)?.title, body: job.error?.message.slice(0, 240),
        at, ...inboxTargetMeta(summary.target, targets), reviewable: true,
      });
    }
  }
  const pendingOutcomes = [...outcomes.values()].filter((item) => {
    if (runtime.reviewed.has(item.key)) return false;
    if (item.kind !== "failure" || !item.target) return true;
    const local = localFailures?.get(sessionTargetKey(item.target));
    const wireKey = inboxSessionErrorKey(activeInstance, local?.sourceSeq);
    // 补拉可能晚于原始错误；用源事件序号对齐，而非用错误文案归并不同轮次。
    if (!local || !wireKey) return true;
    if (item.key === local.item.key) return !runtime.reviewed.has(wireKey);
    return item.key !== wireKey || !runtime.reviewed.has(local.item.key);
  });
  const outcomeKeys = new Set(pendingOutcomes.map((item) => item.key));
  const pending = sortInboxPending([...decisions, ...pendingOutcomes]);
  useLayoutEffect(() => {
    current.current = { runtime, connection, host, targets, decisions, outcomeKeys, prefs, labels, liveReady, navigationReady };
  });
  const pendingKeys = new Set(pending.map((item) => item.key));
  const processed = sortInboxHistory([...runtime.processed.values()]
    .filter((item) => !pendingKeys.has(item.key)).map((item) => withAvailability(item, targets)));
  const historyItems = sortInboxHistory([...recordItems.map(({ item }) => item),
    ...[...runtime.localHistory.values()].map((item) => withAvailability(item, targets))]).slice(0, MAX_LOCAL_ROWS);

  const backToInbox = useCallback((key: NoticeKey = "unavailable") => {
    const view = current.current;
    setNotice({ runtime: view.runtime, key });
    if (view.navigationReady) router.navigate({ pathname: "/", params: { tab: "workbench" } });
  }, [router]);

  const routeItem = useCallback((item: InboxItem) => {
    const view = current.current;
    const live = view.host.state;
    const clock = Date.now();
    const pendingNow = view.liveReady ? projectInboxPending(live, view.targets, view.host.notificationEvents ?? EMPTY_RECORDS,
      clock, view.host.refineState, view.host.refineTarget) : [];
    const route = view.liveReady && inboxRoute(item, view.targets, pendingNow, clock);
    if (!route || !view.navigationReady) {
      const matchable = view.liveReady && item.target && view.targets.has(sessionTargetKey(item.target));
      backToInbox(!route && matchable && (item.requestId !== undefined || isInboxDecision(item.kind)) ? "requestHandled" : "unavailable");
      return;
    }
    setNotice(null);
    router.push(route);
  }, [backToInbox, router]);

  const openItem = useCallback((item: InboxItem) => {
    if (current.current.runtime === runtime) routeItem(item);
  }, [routeItem, runtime]);
  const markReviewed = useCallback((item: InboxItem) => {
    if (current.current.runtime !== runtime || !item.reviewable || !pending.some((entry) => entry.key === item.key && entry.reviewable)) return;
    claim(runtime.reviewed, item.key);
    putBounded(runtime.processed, item.key, { ...item, at: item.at ?? Date.now(), reviewable: false });
    redraw();
  }, [pending, runtime]);

  const openBanner = useCallback((pointer: InboxNotificationPointer) => {
    const view = current.current;
    const delivery = view.runtime.deliveries.get(pointer.ticket);
    if (!delivery || delivery.connection !== view.connection) { backToInbox(); return; }
    routeItem(delivery.item);
  }, [backToInbox, routeItem]);

  useEffect(() => {
    try {
      return subscribeInboxNotificationResponses((intent, id) => {
        if (!claim(consumedResponses.current, id, MAX_LOCAL_ROWS)) return;
        dismissComposer();
        requested.current?.controller?.abort();
        const view = current.current;
        requested.current = { intent, runtime: view.host.hostUrl ? view.runtime : undefined, until: Date.now() + NAVIGATION_WINDOW_MS };
        redraw();
      });
    } catch { /* 无 Expo 原生能力时仍保留应用内横幅 */ }
  }, [dismissComposer]);

  useEffect(() => {
    const navigation = requested.current;
    if (!navigation) return;
    const fallback = () => {
      if (requested.current !== navigation) return;
      requested.current = undefined;
      navigation.controller?.abort();
      backToInbox();
    };
    const timer = setTimeout(fallback, Math.max(0, navigation.until - Date.now()));
    if (!navigationReady || appState !== "active") return () => clearTimeout(timer);
    const pointer = navigation.intent.pointer;
    if (!pointer || (navigation.runtime && navigation.runtime !== runtime)) {
      fallback();
      return () => clearTimeout(timer);
    }
    if (!liveReady || navigation.controller) return () => clearTimeout(timer);
    navigation.runtime = runtime;
    const delivery = runtime.deliveries.get(pointer.ticket);
    if (delivery?.connection === connection && delivery.pointer.seq === pointer.seq && delivery.pointer.instanceId === pointer.instanceId) {
      requested.current = undefined;
      const reply = delivery.quickReply;
      if (navigation.intent.action === "unlock" && navigation.intent.liveResponse && supportsAuthenticatedQuickReply()
        && reply && Date.now() - delivery.alertAt < RECENT_LIVE_REMINDER_MS
        && isQuickReplyCurrent(reply, state.dialogs, generation, Date.now()) && targets.has(sessionTargetKey(reply.target))) {
        setNotice(null);
        activeComposer.current = delivery;
        setComposer({ runtime, delivery });
      } else {
        dismissComposer();
        routeItem(delivery.item);
      }
      return () => clearTimeout(timer);
    }
    if (!connection.history || !pointer.instanceId || !pointer.seq) {
      fallback();
      return () => clearTimeout(timer);
    }
    // 冷启动和跨连接默认点击只用历史查一个精确序号，不打开快捷回复，不推进历史分页游标。
    const controller = new AbortController();
    navigation.controller = controller;
    void getNotificationHistory(pointer.seq - 1, pointer.instanceId, controller.signal).then((page) => {
      if (controller.signal.aborted || requested.current !== navigation) return;
      const view = current.current;
      if (view.connection !== connection || view.runtime !== runtime || !view.liveReady || NativeAppState.currentState !== "active") {
        fallback();
        return;
      }
      const record = recordForPointer(page, pointer);
      const item = record && inboxItemFromRecord(record, view.targets);
      if (!item) { fallback(); return; }
      requested.current = undefined;
      routeItem(item);
    }).catch(() => { if (!controller.signal.aborted) fallback(); });
    return () => clearTimeout(timer);
  });

  useEffect(() => () => {
    // 切换连接时销毁正在解析的点击；尚未开始的冷启动普通点击可等短暂连接恢复。
    const navigation = requested.current;
    if (navigation?.controller) {
      navigation.controller.abort();
      requested.current = undefined;
    }
  }, [connection, runtime]);

  const reply = composer?.delivery.quickReply;
  const canCompose = Boolean(composer && reply && composer.runtime === runtime && composer.delivery.connection === connection
    && liveReady && appState === "active" && targets.has(sessionTargetKey(reply.target))
    && isQuickReplyCurrent(reply, state.dialogs, generation, now)
    && now - composer.delivery.alertAt < RECENT_LIVE_REMINDER_MS);
  useEffect(() => {
    if (!composer || canCompose) return;
    dismissComposer();
    if (composer.runtime === runtime) setNotice({ runtime, key: "replyUnavailable" });
  }, [canCompose, composer, dismissComposer, runtime]);

  const submitReply = (raw: string) => {
    const view = current.current;
    const text = raw.trim();
    if (!mounted.current || !composer || !reply || activeComposer.current !== composer.delivery || !text || text.length > MAX_QUICK_REPLY_LENGTH
      || !claim(view.runtime.seen, `reply:${composer.delivery.pointer.ticket}`)) return;
    dismissComposer();
    // 最终同步复验；HostStore 再以真实队列、代次和 receivedAt 核验后才进入原 answerDialog 链路。
    if (NativeAppState.currentState !== "active" || !view.liveReady || composer.runtime !== view.runtime || composer.delivery.connection !== view.connection
      || Date.now() - composer.delivery.alertAt >= RECENT_LIVE_REMINDER_MS
      || !view.targets.has(sessionTargetKey(reply.target)) || !isQuickReplyCurrent(reply, view.host.state.dialogs, view.connection.generation, Date.now())
      || !view.host.answerDialog(reply.requestId, text, { target: reply.target, connectionGeneration: reply.generation, receivedAt: reply.receivedAt })) {
      backToInbox("replyUnavailable");
    }
    // 不声称已送达：存量协议负责送达、失败提示和恢复 pending；不保存或重发上次回复。
  };

  useEffect(() => {
    const view = current.current;
    if (!liveReady) {
      runtime.previous = undefined;
      return;
    }
    const clock = Date.now();
    const previous = runtime.previous?.connection === connection ? runtime.previous : undefined;
    runtime.previous = { connection, pending: decisions, alerts: state.sessionAlerts };
    let changed = false;
    if (newOutcomeInstance) {
      runtime.localFailures.clear();
      runtime.runStarts.clear();
    }
    if (activeInstance !== undefined) runtime.outcomeInstance = activeInstance;
    for (const key of targets.keys()) {
      const at = currentStart(key);
      const starts = runtime.runStarts.get(key) ?? [];
      if (at !== undefined && !starts.includes(at)) {
        putBounded(runtime.runStarts, key, [...starts, at].slice(-MAX_RUN_STARTS_PER_TARGET));
      }
    }
    const legacyFailures: InboxItem[] = [];
    for (const [key, alert] of state.sessionAlerts) {
      const info = targets.get(key);
      if (!info) continue;
      const body = alert.message.trim().slice(0, 240) || undefined;
      const sourceSeq = localErrorSequence(state, key, alert);
      const existing = runtime.localFailures.get(key);
      let local = existing;
      if (!local || local.code !== alert.code || local.item.body !== body
        || (sourceSeq !== undefined && sourceSeq !== local.sourceSeq)
        || (sourceSeq === undefined && previous && previous.alerts.get(key) !== alert && startedBetween(key, local.item.at, clock))) {
        const item: LocalFailure["item"] = {
          key: inboxSessionErrorKey(activeInstance, sourceSeq) ?? JSON.stringify(["session-error", key, ++runtime.failureSequence]),
          kind: "failure", priority: "high", at: clock, title: info.title, body,
          ...inboxTargetMeta(info.target, targets), reviewable: true,
        };
        local = { item, code: alert.code, sourceSeq };
        putBounded(runtime.localFailures, key, local);
        changed = true;
      }
      if (!supportsNotificationHistory && previous && existing !== local && !failures.has(key)) {
        putBounded(runtime.localHistory, local.item.key, { ...local.item, reviewable: false });
        legacyFailures.push(local.item);
      }
    }
    if (previous) {
      const currentKeys = new Set(decisions.map((item) => item.key));
      for (const item of previous.pending) if (isInboxDecision(item.kind) && !currentKeys.has(item.key)) {
        // 本连接内不再等待，但不能推断是应答、取消、超时或撤回。
        putBounded(runtime.processed, item.key, { ...item, at: clock, reviewable: false });
        changed = true;
      }
    }
    const readyToNotify = prefs.ready && settings.ready;
    if (readyToNotify) {
      const announce = (item: InboxItem, record?: NotificationRecord, requirePending = false) => {
        if (!item.target || !item.canOpen || !shouldAlertInbox(item, settings, {
          muted: muteFor(item, prefs), desktopInputAt: desktopInputFor(item, targets, record?.desktopInputAt), now: clock,
        })) return;
        const pointer = inboxNotificationPointer(`inbox-${DELIVERY_PREFIX}-${++deliverySequence}`, record);
        const targetKey = sessionTargetKey(item.target);
        const reply = record && supportsAuthenticatedQuickReply() ? getQuickReplyTicket(record, state.dialogs, generation, clock) : undefined;
        const delivery: Delivery = { connection, pointer, item, quickReply: reply, alertAt: clock };
        putBounded(runtime.deliveries, pointer.ticket, delivery);
        const requireOutcome = record?.kind === "agent_settled" || record?.kind === "session_error";
        const stillCurrent = () => {
          const latest = current.current;
          return mounted.current && latest.connection === connection && latest.runtime === runtime && latest.liveReady && latest.targets.has(targetKey)
            && (!requirePending || latest.decisions.some((entry) => entry.key === item.key))
            && (!requireOutcome || latest.outcomeKeys.has(item.key))
            && (record?.deadlineAt === undefined || Date.now() < record.deadlineAt)
            && shouldAlertInbox(item, getNotificationSettings(), { muted: muteFor(item, latest.prefs),
              desktopInputAt: desktopInputFor(item, latest.targets, record?.desktopInputAt), now: Date.now() });
        };
        const type = item.kind === "complete" ? "settled" : item.kind === "failure" ? "error" : isInboxDecision(item.kind) ? "ask" : "wait";
        void deliverInboxNotification({
          banner: { id: pointer.ticket, type, kind: item.kind, title: item.title ?? labels.kind[item.kind], body: item.body ?? "", pointer },
          targetKey, priority: item.priority, systemTitle: labels.notificationTitle, unlockLabel: labels.unlockToReply,
          channels: { high: labels.highPriorityChannel, normal: labels.routineChannel },
          systemBody: type === "ask" ? labels.notificationDecision : type === "error" ? labels.notificationFailure
            : type === "settled" ? labels.notificationComplete : labels.notificationWaiting,
          stillCurrent,
          canReply: () => Boolean(reply && isQuickReplyCurrent(reply, current.current.host.state.dialogs, generation, Date.now())),
        });
      };
      for (const record of wire) {
        const key = `wire:${inboxRecordKey(record)}`;
        const item = inboxItemFromRecord(record, targets);
        if (!item?.target || item.at === undefined || clock - item.at > RECENT_LIVE_REMINDER_MS || (record.deadlineAt !== undefined && clock >= record.deadlineAt)) {
          claim(runtime.seen, key);
          continue;
        }
        if (!item.canOpen || ((item.kind === "complete" || item.kind === "failure") && !outcomeKeys.has(item.key))) continue;
        const pendingKey = record.requestId && inboxRequestKey(item.kind, record.sessionId, item.target, record.requestId);
        const decision = isInboxDecision(item.kind) ? decisions.find((entry) => entry.key === pendingKey) : undefined;
        if (isInboxDecision(item.kind) && !decision) continue; // Wire 提醒可早于当前队列一帧；等待队列而不合成请求。
        if (claim(runtime.seen, key) && claim(runtime.seen, `dedupe:${inboxRecordDedupeKey(record)}`)
          && (!decision || claim(runtime.seen, `decision:${decision.key}`))) {
          announce(decision ?? item, record, Boolean(decision));
        }
      }
      for (const item of decisions) {
        if (!isInboxDecision(item.kind)) continue;
        if (!supportsNotificationHistory || item.kind === "refine") {
          // 老 Host/Refine 无独立 wire 通知，只对连续连接中真实出现的新事项提醒。
          if (claim(runtime.seen, `decision:${item.key}`) && previous && !previous.pending.some((old) => old.key === item.key)) {
            const local = { ...item, at: item.at ?? clock };
            putBounded(runtime.localHistory, local.key, local);
            announce(local, undefined, true);
            changed = true;
          }
        }
        if (item.longWaiting && claim(runtime.seen, `wait:${item.key}`) && previous?.pending.some((old) => old.key === item.key && !old.longWaiting)) {
          const wait: InboxItem = { ...item, kind: "wait", priority: "normal", at: clock };
          putBounded(runtime.localHistory, `wait:${item.key}`, { ...wait, key: `wait:${item.key}` });
          announce(wait, undefined, true);
          changed = true;
        }
      }
      for (const item of legacyFailures) announce(item);
    }
    if (changed && view.runtime === runtime) redraw();
  });

  useEffect(() => () => { emitInAppBanner(null); }, [connection, runtime]);

  const value = {
    pending, processed, history: historyItems,
    historyStatus: !isConnected ? "idle" as const : !supportsNotificationHistory ? "unsupported" as const : runtime.historyStatus,
    historyGap: runtime.archive.gap || !archiveVisible, historyHasMore: isConnected && runtime.archive.hasMore,
    notice: notice?.runtime === runtime ? labels[notice.key] : null,
    clearNotice: () => setNotice(null), loadHistory, openItem, openBanner, markReviewed,
  };
  return (
    <InboxContext.Provider value={value}>
      {children}
      {canCompose && composer && reply ? <InboxQuickReply key={composer.delivery.pointer.ticket} title={reply.request.title} question={reply.request.message}
        close={dismissComposer} details={() => { dismissComposer(); routeItem(composer.delivery.item); }} send={submitReply} /> : null}
    </InboxContext.Provider>
  );
}
