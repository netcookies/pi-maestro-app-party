import React, { useCallback, useEffect, useRef, useState, useMemo } from "react";
import {
  View, Text, StyleSheet, FlatList, TextInput, TouchableOpacity, KeyboardAvoidingView, Platform, ActivityIndicator,
  AppState as NativeAppState, AccessibilityInfo, LayoutAnimation, UIManager, Dimensions, ScrollView, Modal,
} from "react-native";
import * as Clipboard from "expo-clipboard";
import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useHost, herdrCloseOutcome } from "../src/store";
import { useTheme, MIUIX_RADIUS, MIUIX_TYPE, MIUIX_SPACE, hexToRgba } from "../src/theme";
import { getConfig, loadConfig } from "../src/config";
import { LineIcon } from "../src/components/LineIcon";
import { useI18n } from "../src/i18n";
import { hapticNotificationSuccess } from "../src/utils/haptics";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { sessionTargetKey, type DesktopPlanResponse, type SessionTargetIdentity, type TimelineItem } from "@maestro-mobile/shared";
import type { MobilePlanRefineAction } from "@maestro-mobile/mobile-sdk/protocol";
import type { PlanEntry } from "../src/plan-queue";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { ExtensionUiDialog } from "../src/components/ExtensionUiDialog";
import { AskWizardDialog, type AskAnswer } from "../src/components/AskWizardDialog";
import { isRefiningPlanVisible, shouldClearRefiningPlan } from "../src/plan-refine-cleanup";
import { PlanSurface } from "../src/components/PlanSurface";
import { selectActiveAskWizard, buildAskWizardPayload } from "../src/ask-wizard";
import { setActiveViewingSession } from "../src/notifications";
import { ChatComposer } from "../src/components/ChatComposer";
import { pickImagesFromLibrary } from "../src/image-picker";
import { useSessionDraft, draftScopeKey } from "../src/drafts";
import { isFollowUpOutcomeUnknown } from "../src/follow-up-delivery";
import { selectExecutionSummaryForSession, executionTodoCounts } from "../src/session-execution";
import {
  EXECUTION_SECTION_ORDER,
  activeLoopCount,
  availableExecutionSections,
  executionGlyph,
  executionSectionCounts,
  executionTone,
  formatExecutionId,
  formatGoalDuration,
  formatGoalTokens,
  formatLoopInterval,
  goalBudgetProgress,
  goalChipLabel,
  goalTone,
  hasActiveExecution,
  isExecutionItemDone,
  loopChipLabel,
  loopTone,
  todoDurationBars,
  type ExecutionSectionCount,
  type ExecutionSectionKey,
} from "../src/execution-presentation";
import { SpringBottomSheet } from "../src/components/SpringBottomSheet";
import { buildTimelineRows, timelineRowContains, timelineRowKey, type TimelineRow } from "../src/timeline-rows";
import { findReaderRequestItem, isSessionDetailHydrated, readerAskTimeline } from "../src/session-detail-state";
import { sessionTargetKeyForRoute } from "../src/session-navigation";
import { readerStrings } from "../src/reader-strings";
import { useSessionReader, type ReaderWindow } from "../src/use-session-reader";
import { useReaderViewport } from "../src/use-reader-viewport";
import { ReaderExpansion } from "../src/reader-expansion";
import { ReaderTimelineRow } from "../src/components/ReaderTimelineRow";
import { ReaderPageButton, SessionReaderControls } from "../src/components/SessionReaderControls";
import { startupCacheIdentity } from "../src/mobile-startup-cache";

// Android 需显式开启 LayoutAnimation（模块加载时一次性开启，置于组件外）
if (Platform.OS === "android" && UIManager.setLayoutAnimationEnabledExperimental) {
  UIManager.setLayoutAnimationEnabledExperimental(true);
}

const EMPTY_TIMELINE: TimelineItem[] = [];

function modelIdOf(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value !== "object" || value === null) return undefined;
  const model = value as { id?: unknown };
  return typeof model.id === "string" && model.id.length > 0 ? model.id : undefined;
}

function modelNameOf(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value !== "object" || value === null) return undefined;
  const model = value as { name?: unknown; id?: unknown };
  if (typeof model.name === "string" && model.name.length > 0) return model.name;
  return typeof model.id === "string" && model.id.length > 0 ? model.id : undefined;
}

export default function SessionScreen() {
  const { id, targetKey, from, model: paramModel, anchor, requestId } = useLocalSearchParams<{
    id: string; targetKey?: string; from?: string; model?: string; anchor?: string; requestId?: string;
  }>();
  const router = useRouter();
  const {
    state, hostUrl, token, sendPrompt, followUp, sendAbort, controlGoal, answerDialog, cancelDialog, respondPlan, cancelPlan,
    supportsRefine, refineState, refineTarget, sendRefineAction, selectSessionTarget, loadSessionHistory, loadMoreHistory,
    searchHistory, setThinking, listSkills, listModels, isConnected, connectionState, lastError, clearError: dispatchLocalError,
    getHerdrSettings, getHerdrStatus, launchPiSession, closeHerdrSession, supportsHerdrSessionClose,
    supportsSessionWindows, setSessionReader, readSessionWindow, applySessionWindow, searchMessages, readToolBody,
  } = useHost();
  const { theme } = useTheme();
  const { t, lang } = useI18n();
  const words = readerStrings(lang);
  const cfg = getConfig();
  const insets = useSafeAreaInsets();
  const selectedTargetKey = sessionTargetKeyForRoute(targetKey, state.activeSessionTargets.get(id ?? ""));
  const readerScope = useMemo(() => {
    const identity = startupCacheIdentity(hostUrl, token);
    return JSON.stringify([identity.hostUrl, identity.tokenFingerprint, id, selectedTargetKey]);
  }, [hostUrl, token, id, selectedTargetKey]);
  const [focused, setFocused] = useState(false);
  const [inForeground, setInForeground] = useState(NativeAppState.currentState === "active");
  const exactRequestKey = JSON.stringify([readerScope, requestId]);
  const [dismissedRequestKey, setDismissedRequestKey] = useState<string>();
  const requestedInteraction = dismissedRequestKey === exactRequestKey ? undefined : requestId;
  const followUpNoticeTargetKey = id && selectedTargetKey ? JSON.stringify([id, selectedTargetKey]) : undefined;
  const followUpNoticeTargetKeyRef = useRef(followUpNoticeTargetKey);
  followUpNoticeTargetKeyRef.current = followUpNoticeTargetKey;
  const history = selectedTargetKey ? state.sessionHistory.get(selectedTargetKey) : undefined;
  const targetProjectionReady = Boolean(selectedTargetKey && state.targetedSessions.has(selectedTargetKey));
  const session = selectedTargetKey ? state.targetedSessions.get(selectedTargetKey) : id ? state.sessions.get(id) : undefined;
  const resolvedModel = session?.model ?? paramModel;

  const [floatingToolbarCollapsed, setFloatingToolbarCollapsed] = useState(false);
  const [executionOperationError, setExecutionOperationError] = useState<string | null>(null);
  const [goalControlPending, setGoalControlPending] = useState(false);
  const goalControlPendingRef = useRef(false);
  const [executionDetailsOpen, setExecutionDetailsOpen] = useState(false);
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false);
  const [closeMessage, setCloseMessage] = useState<string | null>(null);
  const [resumeState, setResumeState] = useState<"idle" | "launching" | "failed" | "unknown">("idle");
  const [herdrLaunch, setHerdrLaunch] = useState<{
    settings: { resumeHistory: boolean } | null;
    launchedSpaces: Array<{ paneId: string; cwd: string; sessionId?: string; endpointId?: string; processGeneration?: string }>;
    herdrAvailable: boolean;
  }>({ settings: null, launchedSpaces: [], herdrAvailable: false });
  const [executionSection, setExecutionSection] = useState<ExecutionSectionKey>("todo");
  const [expandedTodoSummaries, setExpandedTodoSummaries] = useState<Set<string>>(() => new Set());
  const toggleTodoSummary = (key: string) => setExpandedTodoSummaries((previous) => {
    const next = new Set(previous);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const detailLimit = detailsExpanded ? 20 : 5;
  const executionSummary = selectExecutionSummaryForSession(state, selectedTargetKey);
  const executionCounts = executionSummary ? executionSectionCounts(executionSummary) : null;
  const openExecutionSection = (section: ExecutionSectionKey) => {
    setExecutionSection(section);
    setExecutionDetailsOpen(true);
  };
  const executionSectionMeta: Record<ExecutionSectionKey, { title: string; count: ExecutionSectionCount; empty: string }> = executionSummary && executionCounts
    ? {
      todo: { title: t.executionTodo, count: executionCounts.todo, empty: t.executionEmptyTodo },
      teammate: { title: t.executionTeammate, count: executionCounts.teammate, empty: t.executionEmptyTeammate },
      background: { title: t.executionBackground, count: executionCounts.background, empty: t.executionEmptyBackground },
      goal: { title: t.executionGoal, count: executionCounts.goal, empty: t.executionGoalEmpty },
      loop: { title: t.executionLoop, count: executionCounts.loop, empty: t.executionLoopEmpty },
    }
    : {
      todo: { title: "", count: { active: 0, done: 0, total: 0 }, empty: "" },
      teammate: { title: "", count: { active: 0, done: 0, total: 0 }, empty: "" },
      background: { title: "", count: { active: 0, done: 0, total: 0 }, empty: "" },
      goal: { title: "", count: { active: 0, done: 0, total: 0 }, empty: "" },
      loop: { title: "", count: { active: 0, done: 0, total: 0 }, empty: "" },
    };
  const executionSections = executionSummary ? availableExecutionSections(executionSummary) : EXECUTION_SECTION_ORDER;
  const executionGoal = executionSummary?.goal;
  const executionGoalLabel = goalChipLabel(executionGoal, { title: t.executionGoal, paused: t.executionGoalPaused });
  const goalBudget = goalBudgetProgress(executionGoal);
  const executionLoops = executionSummary?.loop;
  const executionLoopLabel = loopChipLabel(executionLoops, { title: t.executionLoop, count: t.executionLoopCount });
  const todoBars = useMemo(() => (executionSummary ? todoDurationBars(executionSummary.todos) : []), [executionSummary]);
  const hasSectionContent = (section: ExecutionSectionKey): boolean => {
    if (!executionSummary) return false;
    if (section === "goal") return Boolean(executionSummary.goal);
    if (section === "loop") return activeLoopCount(executionSummary.loop) > 0;
    return executionSectionMeta[section].count.total > 0;
  };

  const toneColor = (tone: ReturnType<typeof executionTone>): string =>
    tone === "success" ? theme.success : tone === "warning" ? theme.warning : tone === "error" ? theme.error : theme.muted;
  const executionStatusLabel = (status: string | undefined): string =>
    status ? (t.executionStatusLabels[status.toLowerCase()] ?? status) : "";
  const executionRows = useMemo(() => {
    if (!executionSummary) return [];
    if (executionSection === "todo") {
      return executionSummary.todos.map((item) => ({
        key: `todo-${item.id}`,
        id: formatExecutionId(item.id),
        assignee: item.assigneeLabel ? (item.assigneeLabel.startsWith("@") ? item.assigneeLabel : `@${item.assigneeLabel}`) : undefined,
        title: item.subject,
        meta: [
          executionStatusLabel(item.status),
          item.durationMs && item.durationMs > 0 ? formatGoalDuration(Math.round(item.durationMs / 1000)) : "",
        ].filter(Boolean).join(" · "),
        summary: item.summary,
        glyph: executionGlyph("todo", item.status),
        isDone: isExecutionItemDone("todo", item.status),
        color: toneColor(executionTone("todo", item.status)),
      }));
    }
    if (executionSection === "teammate") {
      return executionSummary.teammate.agents.map((item, index) => ({
        key: `agent-${item.correlationId ?? index}`,
        id: undefined,
        assignee: item.agent ? (item.agent.startsWith("@") ? item.agent : `@${item.agent}`) : undefined,
        title: item.name ?? item.agent ?? item.correlationId ?? "—",
        meta: [executionStatusLabel(item.status), item.phase, item.pendingInteractions ? `${item.pendingInteractions} ${t.executionRunning}` : ""].filter(Boolean).join(" · "),
        summary: undefined,
        glyph: executionGlyph("teammate", item.status),
        isDone: isExecutionItemDone("teammate", item.status),
        color: toneColor(executionTone("teammate", item.status)),
      }));
    }
    if (executionSection === "background") {
      return executionSummary.backgroundJobs.map((item) => ({
        key: `job-${item.id}`,
        id: undefined,
        assignee: undefined,
        title: item.label ?? item.id,
        meta: [executionStatusLabel(item.status), typeof item.progress === "number" ? `${Math.round(item.progress * 100)}%` : ""].filter(Boolean).join(" · "),
        summary: undefined,
        glyph: executionGlyph("background", item.status),
        isDone: isExecutionItemDone("background", item.status),
        color: toneColor(executionTone("background", item.status)),
      }));
    }
    // Goal/Loop 段由专用区块渲染，不进入通用行模型。
    return [];
  }, [executionSummary, executionSection, theme, t]);

  const [reduceMotion, setReduceMotion] = useState(false);

  useEffect(() => {
    let active = true;
    void AsyncStorage.getItem("maestro-mobile.floating-toolbar-collapsed").then((value) => {
      if (!active || value !== "true") return;
      setFloatingToolbarCollapsed(true);
    }).catch((error) => {
      console.warn("Failed to load floating-toolbar preference", error);
    });
    return () => { active = false; };
  }, []);

  const toggleFloatingToolbar = () => {
    animateLayout();
    const next = !floatingToolbarCollapsed;
    setFloatingToolbarCollapsed(next);
    void AsyncStorage.setItem("maestro-mobile.floating-toolbar-collapsed", String(next)).catch((error) => {
      console.warn("Failed to save floating-toolbar preference", error);
    });
  };

  // reduce-motion 时跳过布局动画，并隔离 Fabric 初次布局阶段的异常。
  const animateLayout = useCallback(() => {
    try {
      if (!reduceMotion) LayoutAnimation.easeInEaseOut();
    } catch {}
  }, [reduceMotion]);

  // 优化项 1 落地：FloatingToolBar 状态回显与操作
  const [planMode, setPlanMode] = useState("YOLO");
  const [actionSheetType, setActionSheetType] = useState<"think" | "plan" | null>(null);

  useEffect(() => { void loadConfig(); }, []);
  useEffect(() => {
    const sub = NativeAppState.addEventListener("change", (value) => setInForeground(value === "active"));
    return () => sub.remove();
  }, []);
  useFocusEffect(useCallback(() => {
    setFocused(true);
    selectSessionTarget(id ?? null, selectedTargetKey);
    setActiveViewingSession(id ?? null, selectedTargetKey);
    return () => {
      setFocused(false);
      selectSessionTarget(null);
      setActiveViewingSession(null);
    };
  }, [id, selectedTargetKey, selectSessionTarget]));

  const openModelPicker = () => {
    if (control?.mode !== "desktop_plugin") return;
    const curId = modelIdOf(session?.model) ?? currentModelId ?? "";
    router.push({
      pathname: "/model-select",
      params: {
        id: id ?? "",
        currentModelId: curId,
        ...(targetKey ? { targetKey } : {}),
      },
    });
  };

  const openThinkingPicker = () => {
    if (control?.mode === "desktop_plugin") setActionSheetType("think");
  };
  const openPlanPicker = () => setActionSheetType("plan");
  // Compact 由 Desktop TUI 自己控制；Host 不再提供进程内 session 控制入口。

  // 技能请求必须跟随协议连接状态重试；冷启动时的一次失败不能永久留下空抽屉。
  useEffect(() => {
    if (!id || !isConnected || !history || history.target.endpointId === "history") return;
    let active = true;
    void listSkills(id)
      .then((skills) => {
        if (active) setAvailableSkills(Array.isArray(skills) ? skills : []);
      })
      .catch(() => {
        if (active) setAvailableSkills([]);
      });
    return () => {
      active = false;
    };
  }, [id, isConnected, history?.target, listSkills]);
  const draftTargetKeyRef = useRef(selectedTargetKey ?? targetKey ?? "unresolved");
  if (selectedTargetKey || targetKey) draftTargetKeyRef.current = selectedTargetKey ?? targetKey!;
  const draftScope = useMemo(() => draftScopeKey(hostUrl, id ?? "", draftTargetKeyRef.current), [hostUrl, id, selectedTargetKey, targetKey]);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [followUpNotice, setFollowUpNotice] = useState<{ targetKey: string; status: "pending" | "accepted" | "unknown" } | null>(null);
  const followUpNoticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const followUpNoticeGeneration = useRef(0);
  const draft = useSessionDraft(draftScope, (error) => setDraftError(error instanceof Error ? error.message : String(error)));
  const [sending, setSending] = useState(false);
  const [historyState, setHistoryState] = useState<"idle" | "loading" | "loaded" | "error">("idle");
  const [historyRetry, setHistoryRetry] = useState(0);
  const historyRequestKey = `${id ?? ""}:${selectedTargetKey ?? targetKey ?? ""}:${state.connectionGeneration}`;
  const historyStartedRef = useRef("");
  const [composerHeight, setComposerHeight] = useState(0);
  // ChatComposer 状态（store listSkills 返回 {name, description} 对象列表）
  const [availableSkills, setAvailableSkills] = useState<{ name: string; description?: string }[]>([]);
  const [refiningPlan, setRefiningPlan] = useState<PlanEntry | undefined>();
  const [currentModelId, setCurrentModelId] = useState<string | undefined>(modelIdOf(resolvedModel));
  // 选中文本抽屉状态（存放当前长按查看/选择的消息文本）
  const [selectionText, setSelectionText] = useState<string | null>(null);
  useEffect(() => setSelectionText(null), [readerScope]);

  const displayModelName = modelNameOf(resolvedModel) ?? currentModelId ?? "Model";

  const thinkLevel = session?.thinkingLevel ?? "xhigh";

  // 确保 session.model 发生变更或由子页面更新后同步回显当前模型 Badge
  useEffect(() => {
    const curName = modelIdOf(resolvedModel);
    if (curName) {
      setCurrentModelId(curName);
    }
  }, [resolvedModel]);
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const detailHydrated = isSessionDetailHydrated({
    targetKey: selectedTargetKey,
    targetProjectionReady,
    hasTimelineSnapshot: Boolean(history),
  });
  const liveTimeline = (selectedTargetKey ? state.targetedTimelines.get(selectedTargetKey) : undefined) ?? EMPTY_TIMELINE;
  const readerWindow = selectedTargetKey ? state.sessionWindows.get(selectedTargetKey) : undefined;
  const lastVisible = useRef<{ scope: string; window: ReaderWindow } | null>(null);
  useEffect(() => {
    if (detailHydrated) lastVisible.current = { scope: readerScope, window: readerWindow ?? { mode: "follow", items: liveTimeline } };
    else if (connectionState !== "reconnecting") lastVisible.current = null;
  }, [detailHydrated, readerScope, readerWindow, liveTimeline, connectionState]);
  const cached = !detailHydrated && connectionState === "reconnecting" && lastVisible.current?.scope === readerScope
    ? lastVisible.current.window : undefined;
  const readingWindow = readerWindow ?? cached;
  const timeline = readingWindow?.items ?? liveTimeline;
  const statusPatch = selectedTargetKey ? state.sessionSummaryPatches.get(selectedTargetKey)?.patch : undefined;
  const messageCount = statusPatch?.messageCount ?? session?.messageCount ?? 0;
  const interactionReady = focused && isConnected && detailHydrated && !(statusPatch?.reset && statusPatch.runtimeStatus === "sleeping");

  useEffect(() => {
    followUpNoticeGeneration.current += 1;
    if (followUpNoticeTimer.current) clearTimeout(followUpNoticeTimer.current);
    followUpNoticeTimer.current = null;
    setFollowUpNotice(null);
    return () => {
      followUpNoticeGeneration.current += 1;
      if (followUpNoticeTimer.current) clearTimeout(followUpNoticeTimer.current);
      followUpNoticeTimer.current = null;
    };
  }, [id, selectedTargetKey]);

  // 只有 exact target 已解析后才允许请求该 target 的历史；解析期间保持 loading，不能用旧 target 或 session 级 timeline 兜底。
  const shouldLoadHistory = !detailHydrated;
  useEffect(() => {
    if (!focused || !isConnected || !id || !selectedTargetKey) {
      historyStartedRef.current = "";
      setHistoryState("idle");
      return;
    }
    if (!shouldLoadHistory) {
      setHistoryState("loaded");
      return;
    }
    if (historyStartedRef.current === historyRequestKey) return;
    let active = true;
    const controller = new AbortController();
    historyStartedRef.current = historyRequestKey;
    setHistoryState("loading");
    void loadSessionHistory(id, selectedTargetKey, { signal: controller.signal })
      .then(() => { if (active) setHistoryState("loaded"); })
      .catch(() => { if (active) setHistoryState("error"); });
    return () => {
      active = false;
      controller.abort();
      if (historyStartedRef.current === historyRequestKey) historyStartedRef.current = "";
    };
  }, [historyRequestKey, historyRetry, id, focused, isConnected, loadSessionHistory, selectedTargetKey, shouldLoadHistory]);

  const reader = useSessionReader({
    scope: readerScope, connectionGeneration: state.connectionGeneration, target: history?.target, focused,
    connected: isConnected, hydrated: detailHydrated, supportsWindows: supportsSessionWindows,
    window: readingWindow, liveItems: liveTimeline, legacyHasMore: history?.hasMore ?? false, messageCount,
    streaming: session?.runState === "streaming", routeAnchor: anchor,
    unverifiedReplaySeq: selectedTargetKey ? state.sessionFileWindows.get(selectedTargetKey)?.unverifiedReplaySeq : undefined,
    knownTailEnd: selectedTargetKey ? state.sessionFileWindows.get(selectedTargetKey)?.livePage?.end : undefined,
    readSessionWindow, applySessionWindow, searchMessages, readToolBody, setSessionReader,
    reloadSnapshot: (signal) => id && selectedTargetKey ? loadSessionHistory(id, selectedTargetKey, { signal }) : Promise.resolve(),
    loadLegacyBefore: () => id && selectedTargetKey ? loadMoreHistory(id, selectedTargetKey, Math.min(cfg.historyPageSize, 200)) : Promise.resolve(null),
    searchLegacy: (query) => id && selectedTargetKey ? searchHistory(id, query, cfg.searchMaxResults, cfg.previewLength) : Promise.resolve({ matches: [] }),
  });
  const highlighted = reader.location?.itemId;
  const previousRows = useRef<{ scope: string; rows: TimelineRow[] }>({ scope: readerScope, rows: [] });
  const renderedRows = useMemo(() => {
    if (!detailHydrated && !cached) return [];
    const rows = buildTimelineRows(timeline, reader.filter, previousRows.current.scope === readerScope ? previousRows.current.rows : [], highlighted);
    previousRows.current = { scope: readerScope, rows };
    return rows;
  }, [detailHydrated, cached, timeline, reader.filter, readerScope, highlighted]);
  const fileGeneration = readingWindow?.page?.generation;
  const expansion = useMemo(() => new ReaderExpansion(), [readerScope, fileGeneration]);
  const tail = timeline[timeline.length - 1];
  const liveTail = liveTimeline[liveTimeline.length - 1];
  const currentEnd = (!readingWindow?.page || readingWindow.page.end === readingWindow.page.totalEntries)
    && (reader.mode === "follow" || (tail?.id === liveTail?.id && (reader.newCount === 0 || reader.checkedNewTail)));
  const readerEnabled = focused && isConnected && detailHydrated;
  const [dismissedAskIds, setDismissedAskIds] = useState<Set<string>>(new Set());

  // 恢复已忽略或已完成的 ask 交互 ID，重启 app 后不重复弹出
  useEffect(() => {
    void AsyncStorage.getItem("maestro-mobile.dismissed-asks").then((raw) => {
      if (raw) {
        try {
          const arr = JSON.parse(raw);
          if (Array.isArray(arr)) {
            setDismissedAskIds(new Set(arr));
          }
        } catch {}
      }
    });
  }, []);

  const markAsksDismissed = useCallback((callIds: readonly string[]) => {
    setDismissedAskIds((prev) => {
      const next = new Set(prev);
      for (const callId of callIds) next.add(callId);
      void AsyncStorage.setItem("maestro-mobile.dismissed-asks", JSON.stringify([...next])).catch(() => {});
      return next;
    });
  }, []);

  const isCurrentDialog = useCallback((entry: { request: { id: string; sessionId: string }; target?: Parameters<typeof sessionTargetKey>[0]; status: string }) =>
    entry.request.sessionId === id && entry.status === "pending" && (!requestedInteraction || entry.request.id === requestedInteraction)
      && Boolean(selectedTargetKey)
      && Boolean(entry.target)
      && sessionTargetKey(entry.target!) === selectedTargetKey, [id, requestedInteraction, selectedTargetKey]);

  const directDialog = useMemo(() => state.dialogs.find(isCurrentDialog), [state.dialogs, isCurrentDialog]);

  // Prefer the authoritative extension-ui request when available. A readerless
  // Desktop session has no timeline row yet, while a live session may project the
  // same ask through both sources; the helper pairs both IDs to suppress duplicates.
  const shouldShowDetailLoading = !detailHydrated && historyState !== "error";
  const activeAskWizard = useMemo(() => interactionReady
    ? selectActiveAskWizard(readerAskTimeline(liveTimeline, requestedInteraction, history?.target), directDialog?.request, dismissedAskIds)
    : null,
  [dismissedAskIds, directDialog, history?.target, interactionReady, liveTimeline, requestedInteraction]);

  // TUI 先提交时，Host 会清掉 direct dialog，但 timeline 结果可能稍后才到。
  // 记住已配对的 timeline ID，避免 direct 清理后的短暂空窗重新弹出同一道题。
  const pairedDirectAskRef = useRef<{ requestId: string; timelineIds: string[] } | undefined>(undefined);
  useEffect(() => {
    const currentRequestId = directDialog?.request.id;
    const previous = pairedDirectAskRef.current;
    if (currentRequestId && activeAskWizard?.requestId === currentRequestId) {
      const timelineIds = activeAskWizard.dismissIds.filter((id) => id !== currentRequestId);
      if (previous && previous.requestId !== currentRequestId && previous.timelineIds.length > 0) {
        markAsksDismissed(previous.timelineIds);
      }
      pairedDirectAskRef.current = { requestId: currentRequestId, timelineIds };
      return;
    }
    if (!currentRequestId && previous) {
      pairedDirectAskRef.current = undefined;
      if (previous.timelineIds.length > 0) markAsksDismissed(previous.timelineIds);
    }
  }, [activeAskWizard, directDialog, markAsksDismissed]);

  // 待处理单项交互弹窗：优先本地直通 dialog
  const activeAskDialog = useMemo(() => {
    if (!interactionReady) return null;
    if (activeAskWizard) return null; // 存在问答向导时优先展示向导
    if (directDialog && dismissedAskIds.has(directDialog.request.id)) return null;
    if (directDialog) {
      return {
        request: directDialog.request,
        isDirect: true,
      };
    }

    return null;
  }, [activeAskWizard, directDialog, dismissedAskIds, interactionReady]);

  const activePlan = useMemo(() => interactionReady && Boolean(selectedTargetKey) ? state.planRequests.find((entry) => entry.sessionId === id
    && entry.status === "pending" && (!requestedInteraction || entry.request.requestId === requestedInteraction)
    && Boolean(entry.target)
    && sessionTargetKey(entry.target) === selectedTargetKey) : undefined,
  [id, interactionReady, requestedInteraction, selectedTargetKey, state.planRequests]);

  const isRefiningPlanMatching = interactionReady && (!requestedInteraction || refiningPlan?.request.requestId === requestedInteraction) && isRefiningPlanVisible({
    selectedTargetKey,
    refiningPlanTargetKey: refiningPlan?.target ? sessionTargetKey(refiningPlan.target) : undefined,
    refiningPlanRequestId: refiningPlan?.request.requestId,
    refineState,
  });
  const visiblePlan = activePlan ?? (isRefiningPlanMatching ? refiningPlan : undefined);
  const isSameRefineTarget = Boolean(
    refineTarget && selectedTargetKey && sessionTargetKey(refineTarget) === selectedTargetKey,
  );
  const isLiveRefineMatching = Boolean(
    interactionReady && refineState?.kind === "live"
    && isSameRefineTarget
    && (!requestedInteraction || refineState.snapshot.planRequestId === requestedInteraction)
    && (!visiblePlan || (
      refineState.snapshot.revision === visiblePlan.request.revision
      && refineState.snapshot.planRequestId === visiblePlan.request.requestId
    )),
  );
  useEffect(() => {
    if (activePlan && refiningPlan && activePlan.request.requestId !== refiningPlan.request.requestId) setRefiningPlan(undefined);
  }, [activePlan, refiningPlan]);

  // refine 终态或 plan 移出队列时清理本地暂存的 refiningPlan，避免弹窗在 apply 后永远挂起。
  useEffect(() => {
    if (!refiningPlan) return;
    const hasPending = state.planRequests.some((entry) =>
      entry.sessionId === id && entry.status === "pending" && entry.request.requestId === refiningPlan.request.requestId);
    const refineTargetKey = refineTarget ? sessionTargetKey(refineTarget) : undefined;
    const refiningPlanTargetKey = refiningPlan.target ? sessionTargetKey(refiningPlan.target) : undefined;
    if (shouldClearRefiningPlan({
      refineState,
      refineTargetKey,
      selectedTargetKey,
      refiningPlanTargetKey,
      refiningPlanRequestId: refiningPlan.request.requestId,
      refiningPlanRevision: refiningPlan.request.revision,
      hasPendingPlanRequest: hasPending,
    })) {
      setRefiningPlan(undefined);
    }
  }, [state.planRequests, refiningPlan, id, refineState, refineTarget, selectedTargetKey]);

  // 通知落在精确请求：不能用同会话内另一条待处理请求替代。
  const routedRequestVisible = Boolean(activeAskWizard || activeAskDialog || activePlan || isLiveRefineMatching || visiblePlan);
  const requestItem = requestedInteraction && history?.target ? findReaderRequestItem(timeline, requestedInteraction, history.target) : undefined;
  const locatedRequest = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!readerEnabled || !requestedInteraction || routedRequestVisible || !requestItem || locatedRequest.current === exactRequestKey || anchor) return;
    locatedRequest.current = exactRequestKey;
    reader.jumpToLoaded(requestItem);
  }, [anchor, exactRequestKey, readerEnabled, reader.jumpToLoaded, requestItem, requestedInteraction, routedRequestVisible]);
  const requestUnavailable = Boolean(readerEnabled && requestedInteraction && !routedRequestVisible && !requestItem);

  const waitingForLocation = reader.waitingForRestore || reader.windowPending === "around";
  const viewport = useReaderViewport({
    scope: readerScope, rows: renderedRows, mode: waitingForLocation ? "reading" : reader.mode,
    location: reader.location, tailRequest: reader.tailRequest,
    // 恢复精确位置时，不能把暂存尾窗的首个可见行当成新的阅读锚点。
    enabled: readerEnabled && inForeground && reader.preferences.ready && !waitingForLocation,
    currentEnd, canMarkTail: reader.filter === "all" && !reader.windowPending && !reader.waitingForRestore
      && !routedRequestVisible && !closeConfirmOpen && !executionDetailsOpen && !actionSheetType && !selectionText,
    hasEarlier: reader.hasEarlier, hasLater: reader.hasLater, paging: Boolean(reader.windowPending), messageCount,
    tailAnchor: tail?.anchor, generation: fileGeneration, bottomTolerance: cfg.stickBottomTolerance, pageThreshold: cfg.loadMoreThreshold,
    setMode: reader.setMode, page: (direction) => void reader.edge(direction), recordVisible: reader.recordVisible,
    persist: (anchor, atTail) => {
      if (!history?.target) return;
      if (atTail && !anchor && reader.local.readAnchor) reader.preferences.updateSession(history.target, { readAnchor: undefined });
      reader.preferences.markRead(history.target, { anchor, atTail, messageCount, updatedAt: session?.updatedAt });
    },
    onExactScrollFailed: () => reader.notify("exactUnavailable"),
  });
  const { listRef, listKey, ...viewportProps } = viewport;

  const control = interactionReady ? session?.presentation?.control : undefined;
  const canPrompt = control?.canPrompt === true;
  const canFollowUp = control?.canFollowUp === true;
  const canAbort = control?.canAbort === true;
  const readOnly = !session || (!canPrompt && !(session.runState === "streaming" && canFollowUp));
  const composerPlaceholder = readOnly ? t.readOnlyComposer : "Message...";

  // 向导作答只通过会话的 extension-ui 直通通道转发。
  // 若同一会话存在 pending 的 extension-ui 直通弹窗，则把答案打包成 value 提交；
  // 否则仅记录已忽略状态（只读会话无法回传答案）。
  const handleAnswerWizard = async (answers: AskAnswer[]) => {
    if (!activeAskWizard) return;
    const dismissIds = activeAskWizard.dismissIds.filter((id) => id !== activeAskWizard.requestId);
    if (dismissIds.length > 0) markAsksDismissed(dismissIds);

    const payload = buildAskWizardPayload(answers);
    if (activeAskWizard.requestId) {
      answerDialog(activeAskWizard.requestId, payload);
    }
  };

  const handleCancelWizard = () => {
    if (!activeAskWizard) return;
    const dismissIds = activeAskWizard.dismissIds.filter((id) => id !== activeAskWizard.requestId);
    if (dismissIds.length > 0) markAsksDismissed(dismissIds);
    if (activeAskWizard.requestId) cancelDialog(activeAskWizard.requestId);
  };

  const handleAnswerAsk = async (value: string | string[]) => {
    if (!activeAskDialog) return;
    if (activeAskDialog.isDirect) {
      void answerDialog(activeAskDialog.request.id, value);
    }
  };

  const handleCancelAsk = () => {
    if (!activeAskDialog) return;
    if (activeAskDialog.isDirect) {
      cancelDialog(activeAskDialog.request.id);
    }
  };

  const handlePlanResponse = (response: DesktopPlanResponse, target: Parameters<typeof sessionTargetKey>[0]) => {
    if (response.status === "decision" && response.decision.action === "refine") {
      const entry = state.planRequests.find((item) => item.request.requestId === response.requestId && item.status === "pending"
        && sessionTargetKey(item.target) === sessionTargetKey(target));
      if (entry) setRefiningPlan(entry);
    } else {
      setRefiningPlan(undefined);
    }
    respondPlan(response.requestId, response, target);
  };

  const handleRefineAction = useCallback(async (action: MobilePlanRefineAction, target: SessionTargetIdentity) => {
    const verb = action.action.action;
    if (verb === "apply" || verb === "discard" || verb === "cancel") {
      setRefiningPlan(undefined);
    }
    return sendRefineAction(action, target);
  }, [sendRefineAction]);

  const handlePlanCancel = (request: { requestId: string }, target: Parameters<typeof sessionTargetKey>[0]) => {
    cancelPlan(request.requestId, target);
  };

  // T7：运行态与可交互性完全来自会话状态与服务端 presentation.control，不再做窗口/PID/name 推断
  const isSessionStreaming = session?.runState === "streaming";
  const composerEnabled = (canPrompt || (session?.runState === "streaming" && canFollowUp)) && interactionReady;

  // ── Herdr：本 Host 启动的会话可结束；历史会话可恢复 ─────────────────────
  const isHistorySession = history?.target.endpointId === "history";

  useEffect(() => {
    if (!supportsHerdrSessionClose) return;
    void (async () => {
      try {
        const response = (await getHerdrSettings()) as {
          result?: { settings?: { resumeHistory: boolean }; launchedSpaces?: Array<{ paneId: string; cwd: string; sessionId?: string; endpointId?: string; processGeneration?: string }> };
          settings?: { resumeHistory: boolean };
          launchedSpaces?: Array<{ paneId: string; cwd: string; sessionId?: string; endpointId?: string; processGeneration?: string }>;
        };
        const data = response.result ?? response;
        setHerdrLaunch({
          settings: data.settings ? { resumeHistory: data.settings.resumeHistory } : null,
          launchedSpaces: data.launchedSpaces ?? [],
          herdrAvailable: true,
        });
      } catch {
        setHerdrLaunch({ settings: null, launchedSpaces: [], herdrAvailable: false });
      }
    })();
  }, [getHerdrSettings, supportsHerdrSessionClose]);

  const isOwnedHerdrSession = Boolean(history && herdrLaunch.launchedSpaces.some((entry) =>
    entry.sessionId === history.target.sessionId && entry.endpointId === history.target.endpointId
    && entry.cwd === history.target.normalizedCwd && entry.processGeneration === history.target.processGeneration));

  const canCloseHerdrSession = supportsHerdrSessionClose
    && herdrLaunch.herdrAvailable
    && interactionReady
    && !isHistorySession
    && isOwnedHerdrSession;

  const resumeEnabled = herdrLaunch.settings?.resumeHistory === true
    && interactionReady && isHistorySession
    && Boolean(session?.sessionFile)
    && resumeState !== "launching";

  const handleCloseHerdrSession = useCallback(async () => {
    const target = history?.target;
    if (!canCloseHerdrSession || !id || !target) { setCloseMessage(t.herdrNotOwned); return; }
    setCloseConfirmOpen(false);
    setCloseMessage(null);
    try {
      const outcome = await closeHerdrSession(id, target);
      const kind = herdrCloseOutcome(outcome);
      if (kind === "closed") {
        setCloseMessage(t.herdrCloseSuccess);
        router.back();
        return;
      }
      setCloseMessage(kind === "herdr_session_busy" ? t.herdrSessionBusy
        : kind === "close_timeout" ? t.herdrCloseTimeout
        : t.herdrNotOwned);
    } catch {
      setCloseMessage(t.herdrFailed);
    }
  }, [canCloseHerdrSession, history, closeHerdrSession, id, router, t]);

  const handleResumeSession = useCallback(async () => {
    if (!resumeEnabled || !session?.sessionFile || !session.cwd) return;
    setResumeState("launching");
    try {
      const outcome = await launchPiSession(session.cwd, undefined, { resumeSessionRef: session.sessionFile });
      const data = (outcome as { result?: { status?: string } }).result ?? (outcome as { status?: string });
      if (data.status === "ready") {
        setResumeState("idle");
        router.back();
        return;
      }
      setResumeState(data.status === "failed" ? "failed" : "unknown");
    } catch {
      setResumeState("failed");
    }
  }, [resumeEnabled, session, launchPiSession, router]);

  // 活跃工作态感知：从用户发送消息开始，贯穿思考（thinking）、工具执行（tool）、模型流式输出，直到完整任务终结
  const [isTurnWorking, setIsTurnWorking] = useState(false);
  const lastItem = liveTail;

  useEffect(() => {
    // 1. 若 Host 明确广播进入 streaming，或者本地处于发送中，必须保持工作中
    if (session?.runState === "streaming" || sending) {
      setIsTurnWorking(true);
      return;
    }

    // 2. 若本地网络请求还在发送中，保持工作中
    if (sending) {
      setIsTurnWorking(true);
      return;
    }

    // 3. 检查会话空闲终结态：若 Host 明确处于 idle 或会话未知，收敛为非工作中
    if (session?.runState === "idle" || !session) {
      setIsTurnWorking(false);
      return;
    }

    // 4. 检查消息流中间态：如果最新消息依然在思考、等待首包或正在执行工具，保持工作中
    if (lastItem) {
      if (lastItem.kind === "user") {
        setIsTurnWorking(true);
        return;
      }
      if (lastItem.kind === "thinking") {
        setIsTurnWorking(true);
        return;
      }
      if (lastItem.kind === "tool" && lastItem.status === "running") {
        setIsTurnWorking(true);
        return;
      }
    }

    // 5. 其他情况下默认收敛为非工作中
    setIsTurnWorking(false);
  }, [session?.runState, sending, lastItem?.id, lastItem?.kind, lastItem?.status]);

  const handleAbort = useCallback(() => {
    setSending(false);
    setIsTurnWorking(false);
    if (id) void sendAbort(id);
  }, [id, sendAbort]);

  const isStreaming = Boolean(isTurnWorking || isSessionStreaming || sending);

  useEffect(() => {
    let cancelled = false;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((v) => { if (!cancelled) setReduceMotion(v); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const streamingTailId = isStreaming && liveTail?.kind === "assistant" ? liveTail.id : undefined;
  const renderItem = useCallback(({ item }: { item: TimelineRow }) => (
    <ReaderTimelineRow row={item} highlight={Boolean(highlighted && timelineRowContains(item, highlighted))}
      streaming={item.type === "item" && item.item.id === streamingTailId} expansion={expansion} onSelect={setSelectionText}
      collapseThinking={reader.preferences.prefs.collapseThinking} bookmarks={reader.bookmarks}
      bookmarkEnabled={reader.bookmarkEnabled} onBookmark={reader.toggleBookmark} loadBody={reader.toolLoader} />
  ), [highlighted, streamingTailId, expansion, reader.preferences.prefs.collapseThinking, reader.bookmarks, reader.bookmarkEnabled, reader.toggleBookmark, reader.toolLoader]);

  return (
    <View style={[styles.container, { backgroundColor: theme.headerBg }]}>
    <SafeAreaView style={[styles.container, { backgroundColor: theme.headerBg }]} edges={["top", "bottom"]}>
    <KeyboardAvoidingView
      style={[styles.container, { backgroundColor: theme.headerBg }]}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <View style={styles.header}>
        <TouchableOpacity
          onPress={() => {
            if (from === "sessions" || from === "monitor" || from === "workbench") {
              router.back();
            } else {
              router.replace("/(tabs)");
            }
          }}
          style={styles.backBtn}
          accessibilityRole="button"
          accessibilityLabel={t.labelBackToSessions}
          hitSlop={{ top: 16, bottom: 16, left: 16, right: 24 }}
        >
          <LineIcon name="arrowLeft" size={20} color={theme.text} strokeWidth={2.4} />
        </TouchableOpacity>
        <Text style={styles.headerTitle} numberOfLines={1}>{session?.title ?? t.tabSessions}</Text>
        
        {/* 右侧：本 Host 经 Herdr 启动的会话显示「结束会话」；其余保持模型 Badge */}
        {canCloseHerdrSession ? (
          <TouchableOpacity
            onPress={() => setCloseConfirmOpen(true)}
            style={styles.modelHeaderBtn}
            accessibilityRole="button"
            accessibilityLabel={t.herdrCloseSession}
            hitSlop={{ top: 15, bottom: 15, left: 20, right: 20 }}
          >
            <Text style={styles.modelHeaderBtnText} numberOfLines={1}>{t.herdrCloseSession}</Text>
            <LineIcon name="x" size={13} color={theme.error} />
          </TouchableOpacity>
        ) : (
          <TouchableOpacity
            onPress={openModelPicker}
            style={styles.modelHeaderBtn}
            accessibilityRole="button"
            accessibilityLabel={t.selectModel}
            hitSlop={{ top: 15, bottom: 15, left: 20, right: 20 }}
          >
            <Text style={styles.modelHeaderBtnText} numberOfLines={1}>
              {displayModelName}
            </Text>
            <LineIcon name="chevronDown" size={11} color={theme.accent} />
          </TouchableOpacity>
        )}
      </View>
      {executionSummary && executionCounts && (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={[styles.executionChips, { borderBottomColor: theme.border }]} contentContainerStyle={styles.executionChipsContent}>
          {executionSections.map((section) => {
            const meta = executionSectionMeta[section];
            const isGoal = section === "goal";
            const isLoop = section === "loop";
            const live = isGoal || isLoop ? true : meta.count.active > 0;
            const tone = isGoal
              ? toneColor(goalTone(executionGoal))
              : isLoop
                ? toneColor(loopTone(executionLoops))
                : live ? theme.warning : meta.count.total > 0 && meta.count.done === meta.count.total ? theme.success : theme.muted;
            const chipText = isGoal
              ? executionGoalLabel
              : isLoop
                ? executionLoopLabel
                : live ? `${meta.title} ${meta.count.active} · ${meta.count.done}/${meta.count.total}` : `${meta.title} ${meta.count.done}/${meta.count.total}`;
            return (
              <TouchableOpacity
                key={section}
                onPress={() => openExecutionSection(section)}
                style={[styles.executionChip, { backgroundColor: theme.cardBg, borderColor: live ? theme.warning : theme.border }]}
                accessibilityRole="button"
                accessibilityLabel={isGoal
                  ? executionGoalLabel
                  : isLoop
                    ? executionLoopLabel
                    : live
                      ? `${meta.title} ${meta.count.active} ${t.executionRunning}, ${meta.count.done} ${t.executionDone}, ${meta.count.total}`
                      : `${meta.title} ${meta.count.done} ${t.executionDone} / ${meta.count.total}`}
              >
                <View style={[styles.executionChipDot, { backgroundColor: tone }]} />
                <Text style={[styles.executionChipText, { color: theme.text }]} numberOfLines={1}>
                  {chipText}
                </Text>
              </TouchableOpacity>
            );
          })}
          {executionSummary.workspace && (
            <TouchableOpacity
              onPress={() => openExecutionSection("teammate")}
              style={[styles.executionChip, { backgroundColor: theme.cardBg, borderColor: theme.border }]}
              accessibilityRole="button"
              accessibilityLabel={`${t.executionWorkspace} ${executionSummary.workspace.label ?? executionSummary.workspace.workspaceId ?? ""}`}
            >
              <Text style={[styles.executionChipText, { color: theme.muted }]} numberOfLines={1}>
                {executionSummary.workspace.label ?? executionSummary.workspace.workspaceId ?? t.executionWorkspace}
              </Text>
            </TouchableOpacity>
          )}
        </ScrollView>
      )}

      <SessionReaderControls reader={reader} items={timeline} enabled={readerEnabled} legacy={!supportsSessionWindows || (detailHydrated && !fileGeneration)}
        requestUnavailable={requestUnavailable} dismissRequest={() => setDismissedRequestKey(exactRequestKey)} />

      <FlatList
        key={listKey}
        ref={listRef}
        data={renderedRows}
        keyExtractor={timelineRowKey}
        renderItem={renderItem}
        ListHeaderComponent={<ReaderPageButton direction="before" visible={reader.hasEarlier} loading={reader.windowPending === "before"}
          enabled={readerEnabled && !reader.windowPending} onPress={() => void reader.edge("before")} />}
        ListFooterComponent={<ReaderPageButton direction="after" visible={reader.hasLater} loading={reader.windowPending === "after"}
          enabled={readerEnabled && !reader.windowPending} onPress={() => void reader.edge("after")} />}
        ListEmptyComponent={shouldShowDetailLoading && !cached ? (
          <View style={styles.skeletonWrap} accessibilityLabel={t.loadingSessionDetail}>
            {[0, 1, 2, 3, 4].map((index) => (
              <View key={index} style={[styles.skeletonRow, { backgroundColor: theme.cardBg, borderColor: theme.border }]} />
            ))}
          </View>
        ) : historyState === "error" ? (
          <View style={styles.emptyWrap}>
            <Text style={[styles.emptyTitle, { color: theme.error }]}>{t.retrySessionDetail}</Text>
            <TouchableOpacity onPress={() => { historyStartedRef.current = ""; setHistoryState("idle"); setHistoryRetry((value) => value + 1); }} accessibilityRole="button">
              <Text style={[styles.emptySub, { color: theme.accent }]}>{t.retry}</Text>
            </TouchableOpacity>
          </View>
        ) : (
          <View style={styles.emptyWrap}>
            <Text style={[styles.emptyTitle, { color: theme.muted }]}>{reader.filter === "dialogue" ? words.noDialogue : reader.filter === "important" ? words.noImportant : t.noSessionMessages}</Text>
            {reader.filter === "all" && <Text style={[styles.emptySub, { color: theme.dim }]}>{t.noSessionMessagesDesc}</Text>}
          </View>
        )}
        style={[styles.list, { backgroundColor: theme.bg }]}
        contentContainerStyle={styles.listContent}
        initialNumToRender={12}
        keyboardShouldPersistTaps="handled"
        scrollEventThrottle={32}
        {...viewportProps}
      />

      {/* 底部悬浮 Floating Bar：左侧是纯单色状态药丸，右侧是向下一键到底 FAB，水平基线完全一致 */}
      {!actionSheetType && (
        <View
          style={[
            styles.floatingBarContainer,
            { bottom: composerHeight + 12 },
          ]}
          pointerEvents="box-none"
        >
          <View style={[styles.floatingToolPill, { backgroundColor: theme.cardBg, borderColor: theme.border }]}>
            {floatingToolbarCollapsed ? (
              <TouchableOpacity
                style={styles.floatingToolBtnOnlyIcon}
                onPress={toggleFloatingToolbar}
                accessibilityRole="button"
                accessibilityLabel={t.toolbarExpand}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              >
                <LineIcon name="chevronRight" size={14} color={theme.accent} strokeWidth={2.2} />
              </TouchableOpacity>
            ) : (
              <>
                {/* 1. 计划模式（排在第一位，无图标） */}
                <TouchableOpacity
                  style={styles.floatingToolBtn}
                  onPress={() => setActionSheetType("plan")}
                  accessibilityRole="button"
                  accessibilityLabel={t.labelPlanMode}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 6 }}
                >
                  <Text style={[styles.floatingToolText, { color: theme.text }]} numberOfLines={1}>{planMode}</Text>
                </TouchableOpacity>

                <View style={[styles.pillDivider, { backgroundColor: theme.border }]} />

                {/* 2. 模型（带闪电图标） */}
                <TouchableOpacity
                  style={styles.floatingToolBtn}
                  onPress={openModelPicker}
                  accessibilityRole="button"
                  accessibilityLabel={t.selectModel}
                  hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
                >
                  <View style={styles.floatingToolIconWrap}>
                    <LineIcon name="bolt" size={14} color={theme.accent} />
                  </View>
                  <Text style={[styles.floatingToolText, { color: theme.text }]} numberOfLines={1}>{displayModelName}</Text>
                </TouchableOpacity>

                <View style={[styles.pillDivider, { backgroundColor: theme.border }]} />

                {/* 3. 思考等级（带学士帽图标） */}
                <TouchableOpacity
                  style={styles.floatingToolBtn}
                  onPress={() => setActionSheetType("think")}
                  accessibilityRole="button"
                  accessibilityLabel={t.labelThinkLevel}
                  hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
                >
                  <View style={styles.floatingToolIconWrap}>
                    <LineIcon name="academicCap" size={14} color={theme.accent} />
                  </View>
                  <Text style={[styles.floatingToolText, { color: theme.text }]}>{thinkLevel}</Text>
                </TouchableOpacity>

                <View style={[styles.pillDivider, { backgroundColor: theme.border }]} />

                {/* 4. 折叠把手（位于同一个胶囊外框内，右侧无缝包覆，无双圆弧缺陷） */}
                <TouchableOpacity
                  style={styles.floatingToolBtnOnlyIcon}
                  onPress={toggleFloatingToolbar}
                  accessibilityRole="button"
                  accessibilityLabel={t.toolbarCollapse}
                  hitSlop={{ top: 8, bottom: 8, left: 6, right: 8 }}
                >
                  <LineIcon name="arrowLeft" size={13} color={theme.muted} strokeWidth={2.2} />
                </TouchableOpacity>
              </>
            )}
          </View>

          {reader.mode === "reading" ? (
            <TouchableOpacity
              style={[styles.fab, { backgroundColor: theme.accent, opacity: readerEnabled ? 1 : 0.65 }]}
              accessibilityRole="button"
              accessibilityLabel={reader.newCount > 0 ? `${words.latest} · ${words.newMessages(reader.newCount)}` : words.latest}
              accessibilityState={{ disabled: !readerEnabled }}
              disabled={!readerEnabled}
              onPress={() => void reader.goLatest()}
            >
              {reader.newCount > 0 && <Text accessibilityLiveRegion="polite" style={styles.fabText}>{words.newMessages(reader.newCount)}</Text>}
              <LineIcon name="arrowDown" size={18} color="#fff" strokeWidth={2.4} />
            </TouchableOpacity>
          ) : <View style={{ width: 44, height: 44 }} />}
        </View>
      )}

      <View
        onLayout={(e) => setComposerHeight(e.nativeEvent.layout.height)}
        style={{ backgroundColor: theme.headerBg, paddingBottom: Math.max(insets.bottom > 0 ? 4 : 8, 4) }}
      >
      {followUpNotice && followUpNotice.targetKey === followUpNoticeTargetKey ? (
        <View
          accessibilityLiveRegion="polite"
          style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 20, paddingBottom: 6 }}
        >
          {followUpNotice.status === "pending" ? (
            <ActivityIndicator size="small" color={theme.accent} />
          ) : followUpNotice.status === "accepted" ? (
            <LineIcon name="check" size={14} color={theme.success} />
          ) : null}
          <Text style={[styles.toolError, { color: followUpNotice.status === "pending" ? theme.muted : followUpNotice.status === "accepted" ? theme.success : theme.warning }]} numberOfLines={2}>
            {followUpNotice.status === "pending" ? t.followUpSubmitting : followUpNotice.status === "accepted" ? t.followUpQueued : t.followUpUnknown}
          </Text>
        </View>
      ) : null}
      {/* 投递失败必须可见：消息未送达时不能只保留草稿而不告知用户 */}
      {draftError ? (
        <TouchableOpacity
          onPress={() => setDraftError(null)}
          accessibilityRole="button"
          accessibilityLabel={t.close}
          style={{ paddingHorizontal: 20, paddingBottom: 6 }}
        >
          <Text style={[styles.toolError, { color: theme.error }]} numberOfLines={3}>{draftError}</Text>
        </TouchableOpacity>
      ) : null}
      {lastError ? (
        <TouchableOpacity
          onPress={() => dispatchLocalError()}
          accessibilityRole="button"
          accessibilityLabel={t.close}
          style={{ paddingHorizontal: 20, paddingBottom: 6 }}
        >
          <Text style={[styles.toolError, { color: theme.error }]} numberOfLines={3}>{lastError}</Text>
        </TouchableOpacity>
      ) : null}
      {/* 历史会话：composer 位置替换为【恢复会话】按钮（live target 时禁用） */}
      {isHistorySession ? (
        <View style={{ paddingHorizontal: 20, paddingBottom: 10, gap: 8 }}>
          <TouchableOpacity
            onPress={() => void handleResumeSession()}
            disabled={!resumeEnabled}
            accessibilityRole="button"
            accessibilityLabel={t.herdrResumeSession}
            style={[styles.modelApplyBtn, { backgroundColor: theme.buttonPrimary, alignSelf: "stretch", alignItems: "center", paddingVertical: 12, opacity: resumeEnabled ? 1 : 0.5 }]}
          >
            {resumeState === "launching" ? (
              <ActivityIndicator size="small" color="#fff" />
            ) : (
              <Text style={styles.modelApplyBtnText}>{t.herdrResumeSession}</Text>
            )}
          </TouchableOpacity>
          {!herdrLaunch.settings?.resumeHistory ? (
            <Text style={{ color: theme.muted, fontSize: 11 }}>{t.herdrResumeHistorySummary}</Text>
          ) : (
            <Text style={{ color: theme.muted, fontSize: 11 }}>{t.herdrSessionRunning}</Text>
          )}
          {resumeState === "failed" ? <Text style={{ color: theme.error, fontSize: 11 }}>{t.herdrFailed}</Text> : null}
          {resumeState === "unknown" ? <Text style={{ color: theme.warning, fontSize: 11 }}>{t.herdrUnknown}</Text> : null}
        </View>
      ) : null}
      <Modal
        visible={closeConfirmOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setCloseConfirmOpen(false)}
      >
        <View style={{ flex: 1, backgroundColor: "rgba(0,0,0,0.6)", justifyContent: "center", alignItems: "center", padding: 24 }}>
          <View style={{ width: "100%", maxWidth: 320, backgroundColor: theme.cardBg, borderRadius: 20, padding: 20, borderWidth: 1, borderColor: theme.border }}>
            <Text style={{ fontSize: 16, fontWeight: "700", color: theme.text, marginBottom: 8 }}>{t.herdrCloseConfirmTitle}</Text>
            <Text style={{ fontSize: 13, color: theme.muted, marginBottom: 20, lineHeight: 18 }}>{t.herdrCloseConfirmMessage}</Text>
            <View style={{ flexDirection: "row", gap: 10 }}>
              <TouchableOpacity
                style={{ flex: 1, paddingVertical: 12, borderRadius: 12, backgroundColor: theme.error, alignItems: "center", justifyContent: "center" }}
                onPress={() => void handleCloseHerdrSession()}
                accessibilityRole="button"
                accessibilityLabel={t.herdrCloseSession}
              >
                <Text style={{ color: "#fff", fontWeight: "700", fontSize: 13 }}>{t.herdrCloseSession}</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={{ flex: 1, paddingVertical: 12, borderRadius: 12, borderWidth: 1, borderColor: theme.border, alignItems: "center", justifyContent: "center" }}
                onPress={() => setCloseConfirmOpen(false)}
              >
                <Text style={{ color: theme.muted, fontSize: 13, fontWeight: "600" }}>{t.cancel}</Text>
              </TouchableOpacity>
            </View>
            {closeMessage ? <Text style={{ color: theme.muted, fontSize: 11, marginTop: 10, textAlign: "center" }}>{closeMessage}</Text> : null}
          </View>
        </View>
      </Modal>
      <ChatComposer
        key={followUpNoticeTargetKey ?? "follow-up-unresolved"}
        actions={{
          send: async (text, imgs) => {
            if (!id) return;
            if (!isConnected) throw new Error("未连接到主机");
            const submission = draft.captureSubmission();
            setIsTurnWorking(true);
            setSending(true);
            try {
              await sendPrompt(id, text, imgs);
              draft.completeSubmission(submission);
            } catch (err) {
              setIsTurnWorking(false);
              throw err;
            } finally {
              setSending(false);
            }
          },
          followUp: canFollowUp ? async (text) => {
            if (!id || !selectedTargetKey || !followUpNoticeTargetKey) return "stale" as const;
            if (!isConnected) throw new Error("未连接到主机");
            const noticeTargetKey = followUpNoticeTargetKey;
            const noticeGeneration = ++followUpNoticeGeneration.current;
            if (followUpNoticeTimer.current) clearTimeout(followUpNoticeTimer.current);
            followUpNoticeTimer.current = null;
            setFollowUpNotice({ targetKey: noticeTargetKey, status: "pending" });
            try {
              await followUp(id, text);
              if (followUpNoticeTargetKeyRef.current !== noticeTargetKey || followUpNoticeGeneration.current !== noticeGeneration) return "stale" as const;
              setFollowUpNotice({ targetKey: noticeTargetKey, status: "accepted" });
              followUpNoticeTimer.current = setTimeout(() => {
                followUpNoticeTimer.current = null;
                if (followUpNoticeGeneration.current === noticeGeneration) setFollowUpNotice((current) => current?.targetKey === noticeTargetKey ? null : current);
              }, 2500);
            } catch (error) {
              if (followUpNoticeTargetKeyRef.current !== noticeTargetKey || followUpNoticeGeneration.current !== noticeGeneration) return "stale" as const;
              if (isFollowUpOutcomeUnknown(error)) {
                setFollowUpNotice({ targetKey: noticeTargetKey, status: "unknown" });
                return "unknown" as const;
              }
              setFollowUpNotice(null);
              throw error;
            }
          } : undefined,
          listSkills: async () => (id ? listSkills(id) : []),
          pickImage: async () => {
            const picked = await pickImagesFromLibrary(1);
            return picked.length > 0 ? picked[0] : null;
          },
          openModelPicker,
          openThinkingPicker,
          openPlanPicker,
          // T7：abort 能力来自服务端 presentation.control.canAbort，只读会话不提供终止
          abort: canAbort ? handleAbort : undefined,
        }}
        isStreaming={isStreaming}
        onAbort={canAbort ? handleAbort : undefined}
        sending={sending || !isConnected}
        skills={availableSkills}
        text={draft.text}
        onTextChange={draft.setText}
        disabled={!composerEnabled}
        placeholder={composerPlaceholder}
      />
      </View>

      {Boolean(visiblePlan || isLiveRefineMatching) && (
        <PlanSurface
          request={visiblePlan?.request ?? {
            type: "desktop_plan_request" as const,
            requestId: refineState?.kind === "live" ? refineState.snapshot.planRequestId : "plan:unknown",
            kind: "confirm" as const,
            sessionId: id ?? "",
            operationId: refineState?.kind === "live" ? refineState.snapshot.operationId : 1,
            cwd: refineTarget?.normalizedCwd ?? "",
            mode: "tui",
            markdown: refineState?.kind === "live" ? refineState.snapshot.markdown : "",
            revision: refineState?.kind === "live" ? refineState.snapshot.revision : 1,
            pathLabel: "current.md",
            availableActions: ["execute", "modify", "refine"],
            workflow: { allowNew: true },
            modelTransition: { current: refineState?.kind === "live" ? refineState.snapshot.currentModel : "" },
            decisionDocuments: [],
            drafts: [],
          }}
          target={visiblePlan?.target ?? refineTarget!}
          initialDraft={visiblePlan?.editedMarkdown}
          initialRefineOpen={isLiveRefineMatching}
          onResponse={handlePlanResponse}
          onCancel={handlePlanCancel}
          supportsRefine={supportsRefine}
          refineState={refineState}
          refineTarget={refineTarget}
          onRefineAction={handleRefineAction}
          onListModels={listModels}
          sessionModel={modelIdOf(session?.model) ?? currentModelId}
        />
      )}

      {activeAskWizard && (
        <AskWizardDialog
          questions={activeAskWizard.questions}
          onAnswer={handleAnswerWizard}
          onCancel={handleCancelWizard}
        />
      )}

      {activeAskDialog && (
        <ExtensionUiDialog
          request={activeAskDialog.request}
          onAnswer={handleAnswerAsk}
          onCancel={handleCancelAsk}
        />
      )}

      <SpringBottomSheet
        visible={executionDetailsOpen && Boolean(executionSummary)}
        onClose={() => setExecutionDetailsOpen(false)}
        contentHeight={executionSection === "goal"
          ? Math.min(Math.round(Dimensions.get("window").height * 0.78), 420)
          : executionSection === "loop"
            ? Math.min(Math.round(Dimensions.get("window").height * 0.78), 200 + (executionLoops?.length ?? 0) * 72)
            : Math.min(Math.round(Dimensions.get("window").height * 0.78), 220 + executionRows.length * 48)}
        containerStyle={{ maxHeight: Math.round(Dimensions.get("window").height * 0.82) }}
      >
        {executionSummary && (
          <View style={{ gap: 12 }}>
            <View style={styles.sheetHeader}>
              <Text style={[styles.sheetTitle, { color: theme.text }]}>{t.executionTitle}</Text>
              <TouchableOpacity
                onPress={() => setExecutionDetailsOpen(false)}
                accessibilityRole="button"
                accessibilityLabel={t.planActionClose}
                hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
                style={{ padding: 8, marginRight: -8, alignItems: "center", justifyContent: "center" }}
              >
                <LineIcon name="x" size={16} color={theme.muted} />
              </TouchableOpacity>
            </View>
            {!isConnected ? (
              <Text style={[styles.sheetDesc, { color: theme.warning }]}>{t.executionOffline}</Text>
            ) : null}

            {/* Section switcher: each header chip opens its own section here. */}
            <View style={styles.executionSegments}>
              {executionSections.map((section) => {
                const meta = executionSectionMeta[section];
                const selected = executionSection === section;
                const title = section === "goal" ? t.executionGoal : section === "loop" ? t.executionLoop : meta.title;
                const total = section === "goal" ? (executionGoal ? 1 : 0) : meta.count.total;
                return (
                  <TouchableOpacity
                    key={section}
                    onPress={() => { setExecutionSection(section); setDetailsExpanded(false); }}
                    style={[
                      styles.executionSegment,
                      {
                        borderColor: selected ? theme.accent : theme.border,
                        backgroundColor: selected ? theme.inputBg : "transparent",
                      },
                    ]}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    accessibilityLabel={`${title} ${total}`}
                  >
                    <Text
                      style={[styles.executionSegmentText, { color: selected ? theme.accent : theme.muted, fontWeight: selected ? "700" : "500" }]}
                      numberOfLines={1}
                    >
                      {title} {total}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            {!hasSectionContent(executionSection) ? (
              <Text style={[styles.sheetDesc, { color: theme.muted }]}>{executionSectionMeta[executionSection].empty}</Text>
            ) : executionSection === "goal" && executionGoal ? (
              <ScrollView
                style={{ maxHeight: Math.round(Dimensions.get("window").height * 0.52) }}
                contentContainerStyle={{ gap: 10, paddingBottom: 16 }}
                showsVerticalScrollIndicator
              >
                <View style={styles.executionRow}>
                  <View style={styles.executionRowHeader}>
                    <Text style={[styles.executionGlyph, { color: toneColor(goalTone(executionGoal)) }]}>
                      {executionGlyph("goal", executionGoal.status)}
                    </Text>
                    <View style={styles.executionRowMain}>
                      <Text style={[styles.executionRowTitle, { color: theme.text }]} selectable>
                        {executionGoal.text}
                      </Text>
                      <Text style={[styles.executionRowMeta, { color: theme.muted }]} numberOfLines={1}>
                        {[
                          executionStatusLabel(executionGoal.status),
                          typeof executionGoal.iteration === "number" ? `${t.executionGoalIterations} ${executionGoal.iteration}` : "",
                          typeof executionGoal.verificationFailures === "number" && executionGoal.verificationFailures > 0
                            ? `${t.executionGoalVerificationFailures} ${executionGoal.verificationFailures}`
                            : "",
                        ].filter(Boolean).join(" · ")}
                      </Text>
                    </View>
                  </View>
                </View>
                {control?.mode === "desktop_plugin" && control.canGoalControl === true && executionGoal && selectedTargetKey && (executionGoal.status === "active" || executionGoal.status === "paused") ? (
                  <TouchableOpacity
                    accessibilityRole="button"
                    accessibilityLabel={executionGoal.status === "active" ? t.executionGoalPause : t.executionGoalResume}
                    disabled={!isConnected || goalControlPending}
                    accessibilityState={{ disabled: !isConnected || goalControlPending, busy: goalControlPending }}
                    onPress={() => {
                      if (goalControlPendingRef.current) return;
                      goalControlPendingRef.current = true;
                      setGoalControlPending(true);
                      setExecutionOperationError(null);
                      void controlGoal(id!, selectedTargetKey, executionGoal.status === "active" ? "pause" : "resume")
                        .catch((error) => {
                          setExecutionOperationError(error instanceof Error ? error.message : String(error));
                        })
                        .finally(() => {
                          goalControlPendingRef.current = false;
                          setGoalControlPending(false);
                        });
                    }}
                    style={[styles.goalControlButton, { borderColor: theme.border, opacity: isConnected && !goalControlPending ? 1 : 0.5 }]}
                  >
                    {goalControlPending
                      ? <ActivityIndicator size="small" color={theme.text} />
                      : <LineIcon name={executionGoal.status === "active" ? "pause" : "play"} size={15} color={theme.text} />}
                    <Text style={[styles.goalControlText, { color: theme.text }]}>
                      {executionGoal.status === "active" ? t.executionGoalPause : t.executionGoalResume}
                    </Text>
                  </TouchableOpacity>
                ) : null}
                {executionOperationError ? (
                  <Text accessibilityRole="alert" style={[styles.sheetDesc, { color: theme.error }]}>{executionOperationError}</Text>
                ) : null}
                {typeof executionGoal.timeUsedSeconds === "number" ? (
                  <View style={[styles.goalMetaRow, { marginLeft: 24 }]}>
                    <Text style={[styles.goalMetaLabel, { color: theme.muted }]}>{t.executionGoalElapsed}</Text>
                    <Text style={[styles.goalMetaLabel, { color: theme.text }]}>{formatGoalDuration(executionGoal.timeUsedSeconds)}</Text>
                  </View>
                ) : null}
                {goalBudget !== undefined ? (
                  <View style={{ gap: 5, marginLeft: 24 }}>
                    <View style={styles.goalMetaRow}>
                      <Text style={[styles.goalMetaLabel, { color: theme.muted }]}>{t.executionGoalBudget}</Text>
                      <Text style={[styles.goalMetaLabel, { color: theme.text }]}>
                        {`${formatGoalTokens(executionGoal.tokensUsed)}/${formatGoalTokens(executionGoal.tokenBudget)} · ${Math.round(goalBudget * 100)}%`}
                      </Text>
                    </View>
                    <View style={[styles.goalBudgetTrack, { backgroundColor: theme.border }]}>
                      <View style={[styles.goalBudgetFill, { width: `${Math.round(goalBudget * 100)}%`, backgroundColor: goalBudget >= 1 ? theme.error : theme.warning }]} />
                    </View>
                  </View>
                ) : null}
                {executionGoal.pauseReason ? (
                  <View style={{ gap: 4, marginLeft: 24 }}>
                    <Text style={[styles.goalMetaLabel, { color: theme.muted }]}>{t.executionGoalPauseReason}</Text>
                    <Text style={[styles.sheetDesc, { color: theme.warning }]}>{executionGoal.pauseReason}</Text>
                  </View>
                ) : null}
                {executionGoal.acceptance && executionGoal.acceptance.length > 0 ? (
                  <View style={{ gap: 4, marginLeft: 24 }}>
                    <Text style={[styles.goalMetaLabel, { color: theme.muted }]}>{t.executionGoalAcceptance}</Text>
                    {executionGoal.acceptance.map((command, index) => (
                      <Text
                        key={`${index}-${command.slice(0, 24)}`}
                        style={[styles.goalAcceptanceCommand, { color: theme.text }]}
                        selectable
                      >
                        {command}
                      </Text>
                    ))}
                  </View>
                ) : null}
              </ScrollView>
            ) : executionSection === "loop" && executionLoops && executionLoops.length > 0 ? (
              <ScrollView
                style={{ maxHeight: Math.round(Dimensions.get("window").height * 0.52) }}
                contentContainerStyle={{ gap: 10, paddingBottom: 16 }}
                showsVerticalScrollIndicator
              >
                {executionLoops.map((item) => (
                  <View key={item.id} style={styles.executionRow}>
                    <View style={styles.executionRowHeader}>
                      <Text style={[styles.executionGlyph, { color: toneColor(executionTone("loop", item.status)) }]}>
                        {executionGlyph("loop", item.status)}
                      </Text>
                      <View style={styles.executionRowMain}>
                        <View style={styles.executionRowHeadline}>
                          <Text style={[styles.executionIdTag, { color: theme.dim }]}>{item.id}</Text>
                          <Text style={[styles.executionRowTitle, { color: theme.text }]} numberOfLines={2}>
                            {item.task}
                          </Text>
                        </View>
                        <Text style={[styles.executionRowMeta, { color: theme.muted }]} numberOfLines={1}>
                          {[
                            executionStatusLabel(item.status),
                            `${t.executionLoopRuns} ${item.runCount}/${item.maxRuns}`,
                            formatLoopInterval(item.intervalMs) ? `${t.executionLoopInterval} ${formatLoopInterval(item.intervalMs)}` : "",
                          ].filter(Boolean).join(" · ")}
                        </Text>
                      </View>
                    </View>
                  </View>
                ))}
              </ScrollView>
            ) : (
              <ScrollView
                style={{ maxHeight: Math.round(Dimensions.get("window").height * 0.52) }}
                contentContainerStyle={{ gap: 10, paddingBottom: 16 }}
                showsVerticalScrollIndicator
              >
                {executionSection === "todo" && todoBars.length > 0 ? (
                  <View
                    style={styles.todoBars}
                    accessible
                    accessibilityRole="image"
                    accessibilityLabel={`${t.executionTodoDuration} ${todoBars.map((bar) => `${bar.id} ${formatGoalDuration(Math.round(bar.durationMs / 1000))}`).join(", ")}`}
                  >
                    {todoBars.map((bar) => (
                      <View key={bar.id} style={styles.todoBarItem}>
                        <View style={[styles.todoBarFill, { height: bar.height, backgroundColor: theme.accent }]} />
                        <Text style={[styles.todoBarLabel, { color: theme.dim }]} numberOfLines={1}>{bar.id}</Text>
                      </View>
                    ))}
                  </View>
                ) : null}
                {executionRows.slice(0, detailLimit).map((row) => (
                  <View key={row.key} style={styles.executionRow}>
                    <View style={styles.executionRowHeader}>
                      <Text style={[styles.executionGlyph, { color: row.color }]}>
                        {row.glyph}
                      </Text>
                      <View style={styles.executionRowMain}>
                        <View style={styles.executionRowHeadline}>
                          {row.id ? (
                            <Text style={[styles.executionIdTag, { color: theme.dim }]}>
                              {row.id}
                            </Text>
                          ) : null}
                          {row.assignee ? (
                            <Text style={[styles.executionAssigneeTag, { color: theme.accent }]}>
                              {row.assignee}
                            </Text>
                          ) : null}
                          <Text
                            style={[
                              styles.executionRowTitle,
                              {
                                color: row.isDone ? theme.muted : theme.text,
                                textDecorationLine: row.isDone ? "line-through" : "none",
                              },
                            ]}
                            numberOfLines={2}
                          >
                            {row.title}
                          </Text>
                        </View>
                        {row.meta ? (
                          <Text style={[styles.executionRowMeta, { color: theme.muted }]} numberOfLines={1}>
                            {row.meta}
                          </Text>
                        ) : null}
                        {row.summary ? (
                          <TouchableOpacity
                            onPress={() => toggleTodoSummary(row.key)}
                            accessibilityRole="button"
                            accessibilityLabel={t.executionTodoSummaryToggle}
                          >
                            <Text
                              style={[styles.executionRowSummary, { color: theme.muted }]}
                              numberOfLines={expandedTodoSummaries.has(row.key) ? undefined : 2}
                            >
                              {row.summary}
                            </Text>
                          </TouchableOpacity>
                        ) : null}
                      </View>
                    </View>
                  </View>
                ))}
                {executionRows.length > detailLimit ? (
                  <TouchableOpacity
                    onPress={() => setDetailsExpanded(true)}
                    accessibilityRole="button"
                    accessibilityLabel={`${t.executionShowAll} ${Math.min(20, executionRows.length)}`}
                  >
                    <Text style={[styles.sheetDesc, { color: theme.accent, marginTop: 4 }]}>
                      {t.executionShowAll} {Math.min(20, executionRows.length)}
                    </Text>
                  </TouchableOpacity>
                ) : null}
              </ScrollView>
            )}
          </View>
        )}
      </SpringBottomSheet>

      {/* 底部物理弹簧 ActionSheet：思考等级与计划模式。 */}
      <SpringBottomSheet
        visible={Boolean(actionSheetType)}
        onClose={() => setActionSheetType(null)}
        contentHeight={actionSheetType === "think" ? 380 : actionSheetType === "plan" ? 320 : 200}
      >
        {actionSheetType === "think" && (
          <View>
            <View style={styles.sheetHeader}>
              <Text style={[styles.sheetTitle, { color: theme.text }]}>{t.thinkLevelTitle}</Text>
              <TouchableOpacity onPress={() => setActionSheetType(null)}>
                <LineIcon name="x" size={16} color={theme.muted} />
              </TouchableOpacity>
            </View>
            <View style={{ gap: 6 }}>
              {["off", "minimal", "low", "medium", "high", "xhigh", "max"].map((lvl) => (
                <TouchableOpacity
                  key={lvl}
                  style={[
                    styles.sheetOption,
                    { borderColor: thinkLevel === lvl ? theme.accent : theme.border, backgroundColor: theme.inputBg },
                  ]}
                  onPress={async () => {
                    if (!id || control?.mode !== "desktop_plugin") return;
                    const result = await setThinking(id, lvl);
                    if (!result.ok) return;
                    // 不把请求值写入显示状态；等待 session_updated 的 Pi 实际值（包括 clamp）。
                    setActionSheetType(null);
                  }}
                >
                  <Text style={[styles.sheetOptionText, { color: theme.text }]}>{lvl}</Text>
                  {thinkLevel === lvl && <LineIcon name="check" size={16} color={theme.accent} strokeWidth={2.4} />}
                </TouchableOpacity>
              ))}
            </View>
          </View>
        )}

        {actionSheetType === "plan" && (
          <View>
            <View style={styles.sheetHeader}>
              <Text style={[styles.sheetTitle, { color: theme.text }]}>{t.planModeTitle}</Text>
              <TouchableOpacity onPress={() => setActionSheetType(null)}>
                <LineIcon name="x" size={16} color={theme.muted} />
              </TouchableOpacity>
            </View>
            <View style={{ gap: 6 }}>
              {[
                { id: "YOLO", label: "YOLO (极速全自动)" },
                { id: "APPROVAL DEFAULT", label: "APPROVAL DEFAULT (默认审批)" },
                { id: "APPROVAL acceptEdits", label: "APPROVAL acceptEdits (审批编辑)" },
                { id: "APPROVAL donAsk", label: "APPROVAL donAsk (静默兜底)" },
                { id: "PLAN", label: "PLAN (只读规划模式)" },
              ].map((item) => (
                <TouchableOpacity
                  key={item.id}
                  style={[
                    styles.sheetOption,
                    { borderColor: planMode === item.id ? theme.accent : theme.border, backgroundColor: theme.inputBg },
                  ]}
                  onPress={() => {
                    setPlanMode(item.id);
                    setActionSheetType(null);
                  }}
                >
                  <Text style={[styles.sheetOptionText, { color: theme.text }]}>{item.label}</Text>
                  {planMode === item.id && <LineIcon name="check" size={16} color={theme.accent} strokeWidth={2.4} />}
                </TouchableOpacity>
              ))}
            </View>
          </View>
        )}

      </SpringBottomSheet>

      {/* 文本选择抽屉：长按消息呼出，手柄支持三档自由拖拽吸附（36% / 60% / 88%） */}
      {(() => {
        if (!selectionText) return null;
        const screenH = Dimensions.get("window").height;
        const text = selectionText;
        const len = text.length;
        const lines = text.split("\n").length;
        const snapPoints = [
          Math.round(screenH * 0.36),
          Math.round(screenH * 0.60),
          Math.round(screenH * 0.88),
        ];
        // 初始档位：短文紧凑档(0)，中篇普通档(1)，长篇沉浸档(2)
        const initialSnapIndex = (len < 120 && lines <= 3) ? 0 : (len < 500 && lines <= 10) ? 1 : 2;
        const textH = snapPoints[2] - 110;

        return (
          <SpringBottomSheet
            visible={Boolean(selectionText)}
            onClose={() => setSelectionText(null)}
            snapPoints={snapPoints}
            initialSnapIndex={initialSnapIndex}
            containerStyle={{ height: snapPoints[2] }}
          >
            <View style={styles.sheetHeader}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
                <LineIcon name="chat" size={16} color={theme.accent} />
                <Text style={[styles.sheetTitle, { color: theme.text }]} numberOfLines={1}>{t.labelCopySnippet}</Text>
              </View>
              <TouchableOpacity
                onPress={async () => {
                  await Clipboard.setStringAsync(selectionText);
                  void hapticNotificationSuccess();
                  setSelectionText(null);
                }}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  paddingVertical: 5,
                  paddingHorizontal: 9,
                  borderRadius: MIUIX_RADIUS.sm,
                  backgroundColor: theme.inputBg,
                  borderWidth: 1,
                  borderColor: theme.border,
                }}
                accessibilityRole="button"
                accessibilityLabel={t.labelCopyAllBtn}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              >
                <LineIcon name="copy" size={14} color={theme.accent} />
                <Text style={{ fontSize: 12, color: theme.accent, fontWeight: "600" }}>{t.labelCopyAll}</Text>
              </TouchableOpacity>
            </View>
            <Text style={{ fontSize: 12, color: theme.muted, marginBottom: 10 }}>
              {t.selectionTip}
            </Text>
            {Platform.OS === "ios" ? (
              <TextInput
                value={selectionText ?? ""}
                editable={false}
                multiline={true}
                scrollEnabled={true}
                selectionColor={theme.accent}
                style={{
                  fontSize: 15,
                  lineHeight: 24,
                  color: theme.text,
                  fontFamily: "Menlo",
                  height: textH,
                  paddingTop: 4,
                  paddingBottom: 28,
                }}
              />
            ) : (
              <ScrollView style={{ height: textH }} contentContainerStyle={{ paddingBottom: 28 }}>
                <Text
                  selectable={true}
                  selectionColor={theme.accent}
                  style={{
                    fontSize: 15,
                    lineHeight: 24,
                    color: theme.text,
                    fontFamily: "monospace",
                  }}
                >
                  {selectionText ?? ""}
                </Text>
              </ScrollView>
            )}
          </SpringBottomSheet>
        );
      })()}
    </KeyboardAvoidingView>
    </SafeAreaView>
    </View>
  );
}

function makeStyles(theme: ReturnType<typeof useTheme>["theme"]) {
  return StyleSheet.create({
    executionChips: { flexGrow: 0, maxHeight: 42, borderBottomWidth: StyleSheet.hairlineWidth },
    executionChipsContent: { alignItems: "center", gap: 7, paddingHorizontal: MIUIX_SPACE.md, paddingVertical: 6 },
    executionChip: { flexDirection: "row", alignItems: "center", gap: 6, borderWidth: StyleSheet.hairlineWidth, borderRadius: MIUIX_RADIUS.pill, paddingHorizontal: 10, paddingVertical: 5, maxWidth: 190 },
    executionChipDot: { width: 7, height: 7, borderRadius: 4 },
    executionChipText: { fontSize: MIUIX_TYPE.footnote2, fontWeight: "600" },
    executionSegments: { flexDirection: "row", gap: 6 },
    executionSegment: { flexGrow: 1, minHeight: 34, borderWidth: 1, borderRadius: MIUIX_RADIUS.sm, alignItems: "center", justifyContent: "center", paddingHorizontal: 8 },
    executionSegmentText: { fontSize: MIUIX_TYPE.footnote2 },
    executionRow: { paddingVertical: 4 },
    executionRowHeader: { flexDirection: "row", alignItems: "flex-start", gap: 8 },
    executionGlyph: { fontSize: 13, fontWeight: "700", width: 16, textAlign: "center", lineHeight: 20 },
    executionRowMain: { flex: 1, gap: 2 },
    executionRowHeadline: { flexDirection: "row", alignItems: "flex-start", flexWrap: "wrap", gap: 6 },
    executionIdTag: { fontSize: 12, fontWeight: "600", lineHeight: 20 },
    executionAssigneeTag: { fontSize: 12, fontWeight: "600", lineHeight: 20 },
    executionRowTitle: { flex: 1, minWidth: "60%", fontSize: MIUIX_TYPE.footnote1, fontWeight: "500", lineHeight: 20 },
    executionRowMeta: { fontSize: 11, lineHeight: 15, marginLeft: 24 },
    executionRowSummary: { fontSize: 11, lineHeight: 15, marginLeft: 24, marginTop: 2 },
    todoBars: { flexDirection: "row", alignItems: "flex-end", gap: 8, minHeight: 48, paddingHorizontal: 2, paddingBottom: 2 },
    todoBarItem: { flex: 1, maxWidth: 56, alignItems: "center", justifyContent: "flex-end", gap: 3 },
    todoBarFill: { width: "100%", minHeight: 2, borderRadius: 2 },
    todoBarLabel: { fontSize: 9, lineHeight: 12 },
    goalMetaRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
    goalControlButton: { minHeight: 38, alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 7, borderWidth: StyleSheet.hairlineWidth, borderRadius: 6, paddingHorizontal: 12, marginLeft: 24 },
    goalControlText: { fontSize: MIUIX_TYPE.footnote1, fontWeight: "600" },
    goalMetaLabel: { fontSize: 11, lineHeight: 15 },
    goalBudgetTrack: { height: 6, borderRadius: 3, overflow: "hidden" },
    goalBudgetFill: { height: 6, borderRadius: 3 },
    goalAcceptanceCommand: { fontSize: 11, lineHeight: 16, fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace" },
    container: { flex: 1, backgroundColor: theme.bg },
    header: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      paddingHorizontal: MIUIX_SPACE.lg,
      paddingVertical: MIUIX_SPACE.sm,
      backgroundColor: theme.headerBg,
      borderBottomWidth: 1,
      borderBottomColor: theme.border,
    },
    headerTitle: {
      fontSize: 15,
      fontWeight: "600",
      color: theme.text,
      flex: 1,
      textAlign: "center",
      marginHorizontal: 8,
    },
    headerStatus: { fontSize: MIUIX_TYPE.footnote2, color: theme.muted, minWidth: 56, textAlign: "right" },
    headerRight: { flexDirection: "row", alignItems: "center", gap: 6, minWidth: 72, justifyContent: "flex-end" },
    skeletonWrap: { padding: 16, gap: 12 },
    skeletonRow: { height: 72, borderRadius: MIUIX_RADIUS.md, borderWidth: 1, opacity: 0.8 },
    emptyWrap: { alignItems: "center", paddingVertical: 64, gap: 6 },
    emptyTitle: { fontSize: MIUIX_TYPE.body2, fontWeight: "600" },
    emptySub: { fontSize: MIUIX_TYPE.footnote1 },
    backBtn: { paddingVertical: 4, paddingRight: 8, minWidth: 72, alignItems: "flex-start" },
    list: { flex: 1 },
    listContent: { padding: 16, paddingBottom: 120 },
    toolError: { color: theme.error, fontSize: MIUIX_TYPE.footnote1, marginTop: 4 },
    composer: {
      flexDirection: "row",
      padding: 12,
      backgroundColor: theme.headerBg,
      borderTopWidth: 1,
      borderTopColor: theme.border,
      alignItems: "flex-end",
      gap: 8,
    },
    input: {
      flex: 1,
      backgroundColor: theme.inputBg,
      borderRadius: 8,
      paddingHorizontal: 12,
      paddingVertical: 10,
      color: theme.text,
      borderWidth: 1,
      borderColor: theme.border,
      maxHeight: 120,
    },
    sendButton: {
      backgroundColor: theme.buttonPrimary,
      borderRadius: 8,
      paddingHorizontal: 16,
      paddingVertical: 12,
    },
    sendText: { color: "#fff", fontWeight: "600" },
    abortButton: {
      alignSelf: "center",
      backgroundColor: theme.buttonDanger,
      borderRadius: 16,
      paddingHorizontal: 20,
      paddingVertical: 6,
      marginBottom: 8,
    },
    abortText: { color: "#fff", fontSize: MIUIX_TYPE.footnote1, fontWeight: "600" },
    fab: {
      minWidth: 44,
      minHeight: 44,
      paddingHorizontal: 12,
      borderRadius: 22,
      flexDirection: "row",
      gap: 6,
      alignItems: "center",
      justifyContent: "center",
      shadowColor: "#000",
      shadowOpacity: 0.25,
      shadowRadius: 8,
      shadowOffset: { width: 0, height: 4 },
      elevation: 6,
    },
    fabText: { color: "#fff", fontSize: MIUIX_TYPE.footnote1, fontWeight: "700" },
    modelHeaderBtn: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      paddingHorizontal: 10,
      paddingVertical: 4,
      borderRadius: 14,
      borderWidth: 1,
      borderColor: hexToRgba(theme.accent, 0.35),
      backgroundColor: hexToRgba(theme.accent, 0.14),
      maxWidth: 140,
    },
    modelHeaderBtnText: { fontSize: 11, fontFamily: "monospace", color: theme.accent, fontWeight: "600" },
    floatingBarContainer: {
      position: "absolute",
      left: 0,
      right: 20,
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      zIndex: 50,
    },
    floatingToolPillWrap: {
      position: "absolute",
      left: 20,
      zIndex: 40,
    },
    floatingToolPill: {
      flexDirection: "row",
      alignItems: "center",
      borderRadius: 20,
      borderTopLeftRadius: 0,
      borderBottomLeftRadius: 0,
      borderWidth: 1,
      borderLeftWidth: 0,
      paddingLeft: 6,
      paddingRight: 6,
      paddingVertical: 2.5,
      shadowColor: "#000",
      shadowOffset: { width: 0, height: 3 },
      shadowOpacity: 0.2,
      shadowRadius: 6,
      elevation: 5,
    },
    floatingToolBtn: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: 7,
      paddingVertical: 3.5,
      borderRadius: 12,
    },
    floatingToolIconWrap: {
      width: 16,
      height: 16,
      alignItems: "center",
      justifyContent: "center",
      marginRight: 4,
    },
    floatingToolBtnOnlyIcon: {
      width: 24,
      height: 24,
      alignItems: "center",
      justifyContent: "center",
      borderRadius: 12,
      marginLeft: 2,
    },
    floatingToolText: { fontSize: 11, fontFamily: "monospace", fontWeight: "700" },
    pillDivider: { width: 1, height: 12, opacity: 0.4 },
    modelApplyBtn: { paddingHorizontal: 12, paddingVertical: 5, borderRadius: 14 },
    modelApplyBtnText: { color: "#fff", fontSize: 11, fontWeight: "700" },
    modelSearchRow: {
      flexDirection: "row",
      alignItems: "center",
      marginHorizontal: 16,
      marginVertical: 10,
      borderRadius: MIUIX_RADIUS.md,
      borderWidth: 1,
      paddingHorizontal: 8,
      paddingVertical: 4,
      gap: 6,
    },
    modelSearchInput: { flex: 1, fontSize: 12, paddingVertical: 4 },
    modelCard: {
      padding: 12,
      borderRadius: MIUIX_RADIUS.md,
      borderWidth: 1,
      gap: 4,
    },
    modelCardHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
    modelCardTitle: { fontSize: 13, fontWeight: "700" },
    modelCardProvider: { fontSize: 11, fontFamily: "monospace" },
    modelCardTags: { flexDirection: "row", gap: 6, marginTop: 4 },
    modelTag: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 6 },
    modelTagText: { fontSize: 9, fontWeight: "600" },
    actionSheetOverlay: {
      position: "absolute",
      inset: 0,
      backgroundColor: "rgba(0,0,0,0.6)",
      justifyContent: "flex-end",
      zIndex: 200,
    },
    actionSheetContent: {
      borderTopLeftRadius: 24,
      borderTopRightRadius: 24,
      borderWidth: 1,
      padding: 20,
      maxHeight: 480,
    },
    sheetHeader: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      marginBottom: 14,
    },
    sheetTitle: { fontSize: 13, fontWeight: "700" },
    sheetOption: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      padding: 12,
      borderRadius: MIUIX_RADIUS.md,
      borderWidth: 1,
    },
    sheetOptionText: { fontSize: 13, fontWeight: "600", fontFamily: "monospace" },
    sheetDesc: { fontSize: 12, lineHeight: 18 },
    confirmBtn: { flex: 1, paddingVertical: 10, borderRadius: MIUIX_RADIUS.md, alignItems: "center" },
    confirmBtnText: { color: "#fff", fontSize: 12, fontWeight: "700" },
    cancelBtn: { paddingHorizontal: 20, paddingVertical: 10, borderRadius: MIUIX_RADIUS.md, borderWidth: 1, alignItems: "center" },
    cancelBtnText: { fontSize: 12, fontWeight: "600" },
  });
}