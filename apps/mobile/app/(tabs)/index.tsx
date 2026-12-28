/** 工作台：Current 会话用量、执行概览和统一决策收件箱。 */
import React, { useMemo, useState } from "react";
import { View, Text, StyleSheet, TouchableOpacity, SectionList } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useRouter } from "expo-router";
import { useHost } from "../../src/store";
import { useTheme, MIUIX_RADIUS, MIUIX_TYPE, MIUIX_SPACE, hexToRgba } from "../../src/theme";
import { LineIcon } from "../../src/components/LineIcon";
import { SpringCard } from "../../src/components/SpringCard";
import { PulsingDot } from "../../src/components/PulsingDot";
import { selectDashboardTab } from "../../src/tab-pager";
import { useI18n } from "../../src/i18n";
import {
  aggregateSessionUsage,
  deriveDashboardMetrics,
  getActiveUsageTargets,
  selectMissingUsageTargets,
  getCacheHitPercent,
  isSessionListHydrated,
  type InboxItem,
  type PendingAskItem,
} from "../../src/dashboard-logic";
import { monitorWindowKey } from "../../src/monitor-data";
import { sessionTargetKey, type SessionExecutionSummary, type SessionUsageSummary, type MonitorWindowSummary } from "@maestro-mobile/shared";
import { useDecisionInbox } from "../../src/decision-inbox";
import { inboxStrings } from "../../src/inbox-strings";

type InboxTab = "pending" | "processed" | "history";
type Project = { key: string; label?: string; cwd?: string; data: InboxItem[] };

// A full path distinguishes sibling projects with the same display name. The provider
// already sorted the rows; keep both first-project and within-project encounter order.
function groupProjects(items: readonly InboxItem[]): Project[] {
  const groups = new Map<string, Project>();
  for (const item of items) {
    const key = item.cwd || item.projectLabel || "";
    const group = groups.get(key) ?? { key, label: item.projectLabel, cwd: item.cwd, data: [] };
    group.data.push(item);
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** 用量数值格式化：token 数缩写（k），1 位小数；0 显示 0 */
function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export default function DashboardScreen({ active = true, onSelectTab }: { active?: boolean; onSelectTab?: (index: number) => void }) {
  const router = useRouter();
  const { state, isConnected, connectionState, fetchSessionUsage, hostUrl, token, activate, connect } = useHost();
  const { theme } = useTheme();
  const { t, lang } = useI18n();
  const copy = inboxStrings[lang];
  const styles = React.useMemo(() => makeStyles(theme), [theme]);
  const selectTab = (index: number, route: "/host-sessions" | "/monitor" | "/settings") => {
    selectDashboardTab(onSelectTab, index, route, (target) => router.push(target as "/host-sessions" | "/monitor" | "/settings"));
  };
  const inbox = useDecisionInbox();
  const [tab, setTab] = useState<InboxTab>("pending");
  const items = inbox[tab];
  const projects = useMemo(() => groupProjects(items), [items]);
  const { historyStatus, loadHistory } = inbox;
  React.useEffect(() => {
    if (active && isConnected && tab === "history" && historyStatus === "idle") loadHistory();
  }, [active, isConnected, tab, historyStatus, loadHistory]);

  /** 只聚合会话 Tab Current 集合中的 exact-target usage。 */
  const [usage, setUsage] = React.useState<SessionUsageSummary | null>(null);
  const usageTargets = useMemo(
    () => getActiveUsageTargets([...state.sessions.values()], state.activeSessionTargets.entries()),
    [state.activeSessionTargets, state.sessions],
  );
  const listedUsageByTarget = useMemo(() => new Map(
    usageTargets.flatMap(({ targetKey }) => {
      const summary = state.hostSessionUsage.get(targetKey);
      return summary?.entries ? [[targetKey, summary] as const] : [];
    }),
  ), [state.hostSessionUsage, usageTargets]);
  React.useEffect(() => {
    let cancelled = false;
    setUsage(aggregateSessionUsage([...listedUsageByTarget.values()]));
    const missingUsageTargets = selectMissingUsageTargets(usageTargets, listedUsageByTarget);
    if (!active || !isConnected || missingUsageTargets.length === 0) return () => { cancelled = true; };

    void Promise.all(missingUsageTargets.map(async ({ sessionId, targetKey }) => ({
      targetKey,
      summary: await fetchSessionUsage(sessionId),
    }))).then((results) => {
      if (cancelled) return;
      const usageByTarget = new Map(listedUsageByTarget);
      for (const { targetKey, summary } of results) {
        if (summary?.entries) usageByTarget.set(targetKey, summary);
      }
      setUsage(aggregateSessionUsage([...usageByTarget.values()]));
    });
    return () => { cancelled = true; };
  }, [active, fetchSessionUsage, isConnected, listedUsageByTarget, usageTargets]);

  const pairingPrompt = connectionState === "connecting"
    ? t.connectingHost
    : connectionState === "reconnecting"
      ? t.reconnectingHost
      : hostUrl ? t.notConnected : t.goToPair;
  const live = isConnected && state.hostSessionListFresh && isSessionListHydrated(state.hostSessionList);
  const retryConnection = () => {
    if (!hostUrl) selectTab(3, "/settings");
    else if (connectionState === "disconnected") connect(hostUrl, token);
    else activate();
  };

  const pendingAsks = React.useMemo<PendingAskItem[]>(() => {
    const list: PendingAskItem[] = state.dialogs
      .filter((d) => d.status === "pending")
      .map((d) => ({
        requestId: d.request.id,
        sessionId: d.request.sessionId,
        ...(d.target ? { target: d.target } : {}),
        method: d.request.method,
        title: d.request.title,
        message: d.request.message,
      }));

    return list;
  }, [state.dialogs]);

  const pendingPlans = React.useMemo(() => state.planRequests.filter((entry) => entry.status === "pending"), [state.planRequests]);

  const workspaceWindows = useMemo(
    () => {
      const windows = new Map<string, MonitorWindowSummary>();
      for (const projection of state.workspaceWindowProjections.values()) {
        for (const window of projection.data.windows) {
          if (window.presentation?.visibility !== "monitor_tab") continue;
          const key = window.target ? sessionTargetKey(window.target) : monitorWindowKey(window);
          windows.set(key, window);
        }
      }
      return [...windows.values()];
    },
    [state.workspaceWindowProjections],
  );
  const executionSummaryList = useMemo(() => {
    const summaries = [...state.sessionExecutionSummaries.values()];
    const activeTargetKeys = new Set(state.activeSessionTargets.values());
    return activeTargetKeys.size > 0
      ? summaries.filter((summary) => activeTargetKeys.has(sessionTargetKey(summary.target)))
      : summaries;
  }, [state.activeSessionTargets, state.sessionExecutionSummaries]);
  const executionSummaries = useMemo<SessionExecutionSummary[] | undefined>(
    () => executionSummaryList.length > 0 ? executionSummaryList : undefined,
    [executionSummaryList],
  );
  const sessionErrors = useMemo(
    () => [...state.sessionAlerts].map(([key, error]) => {
      const summary = state.sessionExecutionSummaries.get(key);
      return {
        key,
        windowName: summary?.workspace?.label ?? summary?.target.sessionId ?? key,
        code: error.code,
        message: error.message,
      };
    }),
    [state.sessionAlerts, state.sessionExecutionSummaries],
  );

  const sessionListSessions = useMemo(
    () => [...state.sessions.values()].filter((session) => session.presentation?.visibility === "session_list"),
    [state.sessions],
  );
  const sessionWindowCounts = useMemo(() => {
    const sessionIds = new Set(sessionListSessions.map((session) => session.id));
    const active = [...state.activeSessionTargets.entries()].filter(
      ([sessionId, targetKey]) => sessionIds.has(sessionId) && !targetKey.includes('"history"'),
    ).length;
    return { active, total: sessionIds.size };
  }, [sessionListSessions, state.activeSessionTargets]);

  const metrics = React.useMemo(
    () => deriveDashboardMetrics({
      monitor: workspaceWindows.length > 0 ? { windows: workspaceWindows, observedAt: new Date().toISOString() } : state.monitor,
      maestro: state.maestro,
      pendingAsks,
      pendingPlans: pendingPlans.length,
      executionSummaries,
      sessions: sessionListSessions,
      sessionWindowCounts,
      sessionErrors,
    }, new Date()),
    [executionSummaries, pendingAsks, pendingPlans.length, sessionErrors, sessionListSessions, sessionWindowCounts, state.maestro, state.monitor, workspaceWindows],
  );

  const goals = executionSummaryList.flatMap((summary) => summary.goal ? [summary.goal] : []);
  const metricCards = [
    { value: `${metrics.activeWindows} / ${metrics.totalWindows}`, label: copy.activeWindows, monitor: false },
    { value: metrics.totalTasks === null ? "--" : `${metrics.completedTasks} / ${metrics.totalTasks}`, label: copy.tasksCompleted, monitor: true },
    { value: `${metrics.activeSessionsToday} / ${metrics.totalSessions}`, label: copy.activeToday, monitor: false },
    { value: executionSummaries ? String(goals.length) : "--", label: copy.goals, monitor: true, preview: goals[0]?.text },
  ];
  const history = tab === "history";
  const empty = tab === "pending" ? live && copy.emptyPending
    : tab === "processed" ? copy.emptyProcessed
    : isConnected && historyStatus === "ready" && !inbox.historyHasMore && !inbox.historyGap && copy.emptyHistory;
  const priorityColor = { urgent: theme.error, high: theme.warning, normal: theme.muted };
  const renderItem = ({ item }: { item: InboxItem }) => {
    const color = priorityColor[item.priority];
    const canOpen = live && item.canOpen;
    const age = item.at === undefined ? null : Math.max(0, Math.floor((Date.now() - item.at) / 60_000));
    return (
      <View style={[styles.item, item.longWaiting && { borderColor: theme.warning }]}>
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityState={{ disabled: !canOpen }}
          disabled={!canOpen}
          onPress={canOpen ? () => inbox.openItem(item) : undefined}
          style={styles.itemMain}
        >
          <View style={styles.itemMeta}>
            <Text style={styles.kind}>{copy.kind[item.kind]}</Text>
            <Text style={[styles.priority, { color, backgroundColor: hexToRgba(color, 0.1) }]}>{copy.priority[item.priority]}</Text>
            {item.longWaiting && <Text style={styles.waiting}>{copy.waitingLong}</Text>}
            {age !== null && <Text style={styles.sectionMeta}>{copy.since(age)}</Text>}
          </View>
          {item.title && <Text style={styles.itemTitle} numberOfLines={2}>{item.title}</Text>}
          {item.body && <Text style={styles.itemSummary} numberOfLines={3}>{item.body}</Text>}
          {canOpen ? (
            <View style={styles.details}>
              <Text style={styles.linkText}>{copy.openDetails}</Text>
              <LineIcon name="chevronRight" size={16} color={theme.accent} />
            </View>
          ) : <Text style={styles.hint}>{copy.unavailable}</Text>}
        </TouchableOpacity>
        {tab === "pending" && item.reviewable && (
          <TouchableOpacity accessibilityRole="button" style={styles.review} onPress={() => inbox.markReviewed(item)}>
            <LineIcon name="check" size={16} color={theme.accent} />
            <Text style={styles.linkText}>{copy.markReviewed}</Text>
          </TouchableOpacity>
        )}
      </View>
    );
  };

  return (
    <View style={[styles.container, { backgroundColor: theme.bg }]}>
      {/* 统一定制顶栏：顶部状态栏背景与 Header 融为一体，只有下方微阴影 */}
      <View style={[styles.headerContainer, { backgroundColor: theme.headerBg, borderBottomColor: theme.border }]}>
        <SafeAreaView edges={["top"]} style={{ backgroundColor: theme.headerBg }}>
          <View style={styles.topHeader}>
            <View>
              <Text style={[styles.topHeaderTitle, { color: theme.text }]}>{t.tabWorkbench}</Text>
              <Text style={[styles.topHeaderSub, { color: theme.muted }]}>
                {copy.subtitle}
              </Text>
            </View>
            <View
              style={[
                styles.topHeaderOnlineBadge,
                {
                  borderColor: isConnected ? "rgba(16, 185, 129, 0.4)" : "rgba(239, 68, 68, 0.4)",
                  backgroundColor: isConnected ? "rgba(16, 185, 129, 0.15)" : "rgba(239, 68, 68, 0.15)",
                },
              ]}
            >
              <PulsingDot color={isConnected ? theme.success : theme.error} size={6} active={isConnected} />
              <Text style={[styles.topHeaderOnlineText, { color: isConnected ? theme.success : theme.error }]}>
                {isConnected ? t.onlineBadge : t.offlineBadge}
              </Text>
            </View>
          </View>
        </SafeAreaView>
      </View>

      {inbox.notice && (
        <View style={[styles.notice, styles.banner]} accessibilityLiveRegion="polite">
          <Text style={styles.message}>{inbox.notice}</Text>
          <TouchableOpacity accessibilityRole="button" onPress={inbox.clearNotice} style={styles.action}>
            <Text style={styles.linkText}>{t.close}</Text>
          </TouchableOpacity>
        </View>
      )}
      <SectionList
        sections={projects}
        keyExtractor={(item) => item.key}
        contentContainerStyle={styles.content}
        stickySectionHeadersEnabled={false}
        renderItem={renderItem}
        renderSectionHeader={({ section }) => (
          <View style={styles.sectionHeader}>
            <View style={styles.project}>
              <Text style={styles.projectTitle} numberOfLines={1}>{section.label || section.cwd || copy.unknownProject}</Text>
              {section.cwd && section.label !== section.cwd && (
                <Text style={styles.sectionMeta} numberOfLines={1} ellipsizeMode="middle">{section.cwd}</Text>
              )}
            </View>
            <Text style={styles.sectionMeta}>{section.data.length}</Text>
          </View>
        )}
        ListHeaderComponent={
          <>
            {/* Hero：会话 Tab Current 集合的 Token usage 总和；点击进入会话页。 */}
            <SpringCard
              style={styles.hero}
              onPress={() => (isConnected ? selectTab(0, "/host-sessions") : selectTab(3, "/settings"))}
              accessibilityRole="button"
              accessibilityLabel={isConnected ? t.openSessionHint : pairingPrompt}
            >
              <View style={styles.heroTop}>
                <Text style={styles.heroLabel}>{t.heroTitle}</Text>
                <View
                  style={[
                    styles.liveBadge,
                    {
                      borderColor: isConnected ? "rgba(16, 185, 129, 0.4)" : "rgba(239, 68, 68, 0.4)",
                      backgroundColor: isConnected ? "rgba(16, 185, 129, 0.15)" : "rgba(239, 68, 68, 0.15)",
                    },
                  ]}
                >
                  <PulsingDot color={isConnected ? theme.success : theme.error} size={6} active={isConnected} />
                  <Text style={[styles.liveText, { color: isConnected ? theme.success : theme.error }]}>
                    {isConnected ? t.hostConnected : pairingPrompt}
                  </Text>
                </View>
              </View>
              {usage && usage.entries > 0 ? (
                <>
                  <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6, marginTop: 12 }}>
                    <Text style={styles.heroValue}>{formatTokens(usage.totalTokens)}</Text>
                    <Text style={{ fontSize: 12, color: theme.dim, fontFamily: "monospace" }}>{t.tokensLabel}</Text>
                  </View>
                  <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginTop: 8 }}>
                    <Text style={[styles.heroCaption, { color: theme.muted }]}>
                      {t.output} {formatTokens(usage.output)} · {t.cost} ${usage.cost.toFixed(4)}
                    </Text>
                    <Text style={[styles.heroCaption, { color: theme.accent, fontWeight: "700" }]}>
                      {t.cacheTokensLabel} {formatTokens(usage.cacheRead + usage.cacheWrite)}{getCacheHitPercent(usage) === null ? "" : ` (${getCacheHitPercent(usage)}%)`}
                    </Text>
                  </View>
                </>
              ) : (
                <>
                  <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6, marginTop: 12 }}>
                    <Text style={styles.heroValue}>--</Text>
                    <Text style={{ fontSize: 12, color: theme.dim, fontFamily: "monospace" }}>{t.tokensLabel}</Text>
                  </View>
                  <Text style={[styles.heroCaption, { color: theme.muted }]}>
                    {isConnected ? t.openSessionHint : pairingPrompt}
                  </Text>
                </>
              )}
            </SpringCard>
            <Text accessibilityRole="header" style={styles.sectionTitle}>{copy.overview}</Text>
            <View style={styles.grid}>
              {metricCards.map((card) => (
                <SpringCard
                  key={card.label}
                  style={styles.metric}
                  onPress={() => card.monitor ? selectTab(2, "/monitor") : selectTab(0, "/host-sessions")}
                  accessibilityRole="button"
                  accessibilityLabel={`${card.label}: ${card.value}`}
                >
                  <Text style={[styles.metricValue, { color: card.monitor ? theme.accent : theme.text }]}>{card.value}</Text>
                  <Text style={styles.metricLabel}>{card.label}</Text>
                  {card.preview && <Text style={styles.goal} numberOfLines={2}>{card.preview}</Text>}
                </SpringCard>
              ))}
            </View>
            <View style={styles.sectionHeader}>
              <Text accessibilityRole="header" style={styles.inboxTitle}>{copy.inboxTitle}</Text>
              <Text style={styles.kind}>{copy.pending} · {live ? inbox.pending.length : "--"}</Text>
            </View>
            <View style={styles.tabs}>
              {(["pending", "processed", "history"] as const).map((key) => (
                <TouchableOpacity
                  key={key}
                  style={[styles.tab, tab === key && styles.tabActive]}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: tab === key }}
                  accessibilityLabel={copy[key]}
                  onPress={() => setTab(key)}
                >
                  <Text style={[styles.tabText, tab === key && styles.tabTextActive]}>{copy[key]}</Text>
                </TouchableOpacity>
              ))}
            </View>
            {!live && (
              <View style={styles.notice}>
                <Text style={styles.message}>{isConnected ? copy.awaitingLive : pairingPrompt}</Text>
                {connectionState !== "connecting" && (
                  <TouchableOpacity accessibilityRole="button" onPress={retryConnection} style={styles.action}>
                    <Text style={styles.linkText}>{!isConnected && !hostUrl ? t.goToPair : copy.retryConnection}</Text>
                  </TouchableOpacity>
                )}
              </View>
            )}
            {history && <View accessibilityLiveRegion="polite">
              {!isConnected && <Text style={styles.hint}>{copy.historyOffline}</Text>}
              {inbox.historyGap && <Text style={styles.warning}>{copy.historyGap}</Text>}
              {historyStatus === "unsupported" && <Text style={styles.hint}>{copy.legacyHistory}</Text>}
              {historyStatus === "loading" && <Text style={styles.hint}>{copy.loadingHistory}</Text>}
              {historyStatus === "error" && (
                <View style={styles.notice}>
                  <Text style={styles.message}>{copy.historyError}</Text>
                  {isConnected && <TouchableOpacity accessibilityRole="button" onPress={() => loadHistory()} style={styles.action}>
                    <Text style={styles.linkText}>{copy.retryHistory}</Text>
                  </TouchableOpacity>}
                </View>
              )}
            </View>}
          </>
        }
        ListEmptyComponent={empty ? <Text style={styles.emptyText}>{empty}</Text> : null}
        ListFooterComponent={history && isConnected && historyStatus === "ready" && inbox.historyHasMore ? (
          <TouchableOpacity accessibilityRole="button" onPress={() => loadHistory()} style={styles.action}>
            <Text style={styles.linkText}>{copy.loadMoreHistory}</Text>
          </TouchableOpacity>
        ) : null}
      />
    </View>
  );
}

function makeStyles(theme: ReturnType<typeof useTheme>["theme"]) {
  return StyleSheet.create({
    container: { flex: 1, backgroundColor: theme.bg },
    headerContainer: {
      backgroundColor: theme.headerBg,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.border,
      shadowColor: "#000",
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.06,
      shadowRadius: 3,
      elevation: 3,
      zIndex: 20,
    },
    topHeader: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      paddingHorizontal: 20,
      paddingVertical: 12,
    },
    topHeaderTitle: { fontSize: 20, fontWeight: "700" },
    topHeaderSub: { fontSize: 11, fontFamily: "monospace", marginTop: 2 },
    topHeaderOnlineBadge: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      borderWidth: 1,
      paddingHorizontal: 10,
      paddingVertical: 4,
      borderRadius: 14,
    },
    topHeaderOnlineText: { fontSize: 11, fontWeight: "600" },
    content: { padding: MIUIX_SPACE.lg, paddingBottom: 24 },
    // Hero（设计稿 hero：纯净深邃卡片 + 细微光边框，无悬浮阴影）
    hero: {
      backgroundColor: theme.cardBg,
      borderRadius: 24,
      padding: 18,
      borderWidth: 1,
      borderColor: theme.border,
      marginBottom: MIUIX_SPACE.md,
    },
    heroTop: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
    heroLabel: { fontSize: 11, fontWeight: "600", color: theme.muted },
    heroValue: { fontSize: 32, fontWeight: "700", color: theme.text, fontFamily: "monospace", fontVariant: ["tabular-nums"] },
    heroCaption: { fontSize: 11, color: theme.dim, fontFamily: "monospace" },
    liveBadge: {
      flexDirection: "row",
      alignItems: "center",
      gap: 5,
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: 12,
      borderWidth: 1,
    },
    liveText: { fontSize: 10, fontFamily: "monospace", fontWeight: "700" },
    // 2x2 指标卡（设计稿 grid/metric）
    grid: { flexDirection: "row", flexWrap: "wrap", gap: MIUIX_SPACE.sm, marginBottom: MIUIX_SPACE.md },
    metric: {
      flexGrow: 1,
      flexBasis: "46%",
      backgroundColor: theme.cardBg,
      borderWidth: 1,
      borderColor: theme.border,
      borderRadius: 16,
      padding: 14,
    },
    metricValue: { fontSize: 20, fontWeight: "700", fontFamily: "monospace", fontVariant: ["tabular-nums"] },
    metricLabel: { fontSize: MIUIX_TYPE.footnote2, color: theme.muted, marginTop: 4 },
    // 分区头（设计稿 section-title）
    sectionHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginTop: MIUIX_SPACE.md, marginBottom: MIUIX_SPACE.sm },
    sectionTitle: { marginBottom: MIUIX_SPACE.sm, fontSize: MIUIX_TYPE.footnote1, fontWeight: "700", color: theme.muted },
    sectionMeta: { fontSize: MIUIX_TYPE.footnote2, color: theme.dim, fontVariant: ["tabular-nums"] },
    linkText: { fontSize: MIUIX_TYPE.footnote1, color: theme.accent, fontWeight: "600" },
    goal: { color: theme.text, fontSize: MIUIX_TYPE.footnote1, marginTop: MIUIX_SPACE.xs },
    inboxTitle: { flex: 1, color: theme.text, fontSize: MIUIX_TYPE.title4, fontWeight: "700" },
    tabs: { flexDirection: "row", backgroundColor: theme.inputBg, padding: 3, borderRadius: MIUIX_RADIUS.lg },
    tab: { flex: 1, minHeight: 44, paddingHorizontal: MIUIX_SPACE.xs, justifyContent: "center", borderRadius: MIUIX_RADIUS.md },
    tabActive: { backgroundColor: theme.cardBg },
    tabText: { textAlign: "center", color: theme.muted, fontWeight: "600", fontSize: MIUIX_TYPE.footnote1 },
    tabTextActive: { color: theme.accent, fontWeight: "700" },
    project: { flex: 1, marginRight: MIUIX_SPACE.sm },
    projectTitle: { color: theme.text, fontSize: MIUIX_TYPE.body2, fontWeight: "700" },
    item: { backgroundColor: theme.cardBg, borderRadius: MIUIX_RADIUS.lg, borderWidth: 1, borderColor: theme.border, marginBottom: MIUIX_SPACE.sm },
    itemMain: { padding: MIUIX_SPACE.md, gap: MIUIX_SPACE.sm },
    itemMeta: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: MIUIX_SPACE.sm },
    kind: { color: theme.accent, fontWeight: "700", fontSize: MIUIX_TYPE.footnote1 },
    priority: { fontSize: MIUIX_TYPE.footnote2, fontWeight: "700", borderRadius: MIUIX_RADIUS.sm, paddingVertical: 3, paddingHorizontal: MIUIX_SPACE.sm },
    waiting: { color: theme.error, fontSize: MIUIX_TYPE.footnote1, fontWeight: "600" },
    itemTitle: { fontSize: MIUIX_TYPE.body1, fontWeight: "600", color: theme.text },
    itemSummary: { fontSize: MIUIX_TYPE.body2, lineHeight: 20, color: theme.muted },
    details: { flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: MIUIX_SPACE.xs },
    review: { minHeight: 44, flexDirection: "row", gap: MIUIX_SPACE.sm, justifyContent: "center", alignItems: "center", borderTopColor: theme.border, borderTopWidth: StyleSheet.hairlineWidth },
    action: { minHeight: 44, alignItems: "center", justifyContent: "center", paddingHorizontal: MIUIX_SPACE.sm },
    notice: { flexDirection: "row", alignItems: "center", gap: MIUIX_SPACE.sm, marginTop: MIUIX_SPACE.sm, backgroundColor: theme.cardBg, paddingHorizontal: MIUIX_SPACE.md, paddingVertical: MIUIX_SPACE.xs, borderRadius: MIUIX_RADIUS.md },
    banner: { marginHorizontal: MIUIX_SPACE.lg, borderWidth: 1, borderColor: theme.accent },
    message: { flex: 1, fontSize: MIUIX_TYPE.footnote1, color: theme.text },
    hint: { color: theme.muted, fontSize: MIUIX_TYPE.footnote1, marginTop: MIUIX_SPACE.sm },
    warning: { color: theme.warning, fontSize: MIUIX_TYPE.footnote1, marginTop: MIUIX_SPACE.sm },
    emptyText: { color: theme.muted, textAlign: "center", marginVertical: MIUIX_SPACE.xl, fontSize: MIUIX_TYPE.body2 },
  });
}
