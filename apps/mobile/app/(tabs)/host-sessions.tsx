import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, FlatList, StyleSheet, Text, TextInput, TouchableOpacity, View } from "react-native";
import { useRouter } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { sessionTargetKey, type HistoryHit, type HostSessionSummary, type SessionTargetIdentity } from "@maestro-mobile/shared";
import { useHost } from "../../src/store";
import { useTheme, MIUIX_RADIUS, MIUIX_SPACE, MIUIX_TYPE } from "../../src/theme";
import { LineIcon } from "../../src/components/LineIcon";
import { HostSessionCard } from "../../src/components/HostSessionCard";
import { SessionListAction, SessionListFilterSheet, SessionListSheet } from "../../src/components/SessionListControls";
import { SessionMessageSearch } from "../../src/components/SessionMessageSearch";
import { useI18n } from "../../src/i18n";
import { createFilterState, updateFilterState, type FilterState } from "../../src/filter-state";
import { sessionRoleRevision, useHostSessionPages } from "../../src/host-session-pagination";
import { buildSessionListRows, inSessionListView, pendingSessionKeys, sessionListTarget, sessionProjectName, type SessionListItem, type SessionListView } from "../../src/session-list-model";
import { sessionListStrings } from "../../src/session-list-strings";
import { routeForOpenedSession, selectSessionTarget } from "../../src/session-navigation";
import { useSessionPreferences, type SessionLocalPreferences } from "../../src/session-preferences";

type OptionsMenu = { context: object } & ({ type: "project"; cwd: string } | { type: "session" | "alias"; key: string });
type SearchEntry = { hostUrl: string; generation: number; cwd?: string };
type ArchiveUndo = { hostUrl: string; generation: number; target: SessionTargetIdentity; previous?: boolean };

export default function HostSessionsScreen({ active = true }: { active?: boolean }) {
  const router = useRouter();
  const { theme } = useTheme();
  const { t, lang } = useI18n();
  const s = sessionListStrings[lang];
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const { state, listHostSessions, isConnected, connectionState, hostUrl, getHerdrStatus, supportsHerdrLaunch, supportsSessionWindows, searchMessages } = useHost();
  const preferences = useSessionPreferences();
  const generation = state.connectionGeneration;
  const roleRevision = useMemo(
    () => state.executionProjectionsLoaded || state.workspaceWindowProjections.size
      ? sessionRoleRevision(state.workspaceWindowProjections.values(), "session_list") : undefined,
    [state.executionProjectionsLoaded, state.workspaceWindowProjections],
  );
  const pending = useMemo(() => {
    if (!isConnected) return new Set<string>();
    const keys = pendingSessionKeys([...state.dialogs, ...state.planRequests]);
    for (const projection of state.workspaceWindowProjections.values()) {
      for (const window of projection.data.windows) {
        if (window.target && window.pendingAsk) keys.add(sessionTargetKey(window.target));
      }
    }
    return keys;
  }, [isConnected, state.dialogs, state.planRequests, state.workspaceWindowProjections]);

  const [filterState, setFilterState] = useState<FilterState>(() => createFilterState());
  const [queryInput, setQueryInput] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [sessionView, setSessionView] = useState<SessionListView>("current");
  const [filterOpen, setFilterOpen] = useState(false);
  // 抽屉中的项目多选在点应用后才提交，避免每次勾选都触发请求。
  const [cwdDraft, setCwdDraft] = useState<string[]>([]);
  const [openError, setOpenError] = useState<object>();
  const [herdrAvailable, setHerdrAvailable] = useState(false);
  const [menu, setMenu] = useState<OptionsMenu>();
  const [aliasDraft, setAliasDraft] = useState("");
  const [undo, setUndo] = useState<ArchiveUndo>();
  const [messageSearch, setMessageSearch] = useState<SearchEntry>();

  const allView = sessionView === "current" ? "all" : sessionView;
  const includeCurrent = useCallback((session: HostSessionSummary) => inSessionListView(session, "current", preferences, pending), [preferences, pending]);
  const includeAll = useCallback((session: HostSessionSummary) => inSessionListView(session, allView, preferences, pending), [allView, preferences, pending]);
  const listOptions = {
    connected: isConnected, connectionGeneration: generation, roleRevision, patches: state.sessionSummaryPatches,
    listHostSessions, filter: filterState.filter,
  };
  const currentList = useHostSessionPages({
    ...listOptions, scope: "current", active: active && sessionView === "current", includeSession: includeCurrent,
    startupList: state.hostSessionList, startupListFresh: state.hostSessionListFresh,
  });
  const allList = useHostSessionPages({ ...listOptions, active: active && sessionView !== "current", includeSession: includeAll, localView: allView });
  const list = sessionView === "current" ? currentList : allList;
  const { sessions, canOpen, context, failed, loading, refreshing, loadingMore, hasMore, limited } = list;

  // Herdr 可用性决定加号入口是否显示；完整启动流程在 herdr-new-session 页。
  useEffect(() => {
    if (!supportsHerdrLaunch || !isConnected) {
      setHerdrAvailable(false);
      return;
    }
    let current = true;
    void getHerdrStatus().then((value) => {
      const data = (value as { result?: { status?: string } }).result ?? (value as { status?: string });
      if (current) setHerdrAvailable(data?.status === "available");
    }).catch(() => { if (current) setHerdrAvailable(false); });
    return () => { current = false; };
  }, [getHerdrStatus, isConnected, supportsHerdrLaunch]);

  const setFilter = useCallback((patch: Partial<FilterState["filter"]>) => {
    setFilterState((current) => updateFilterState(current, patch));
  }, []);
  useEffect(() => {
    const timer = setTimeout(() => setFilter({ query: queryInput }), 250);
    return () => clearTimeout(timer);
  }, [queryInput, setFilter]);

  const searchEnabled = active && isConnected && supportsSessionWindows;
  const searchVisible = searchEnabled && messageSearch !== undefined && messageSearch.hostUrl === hostUrl && messageSearch.generation === generation;
  useEffect(() => {
    if (messageSearch && !searchVisible) setMessageSearch(undefined);
  }, [messageSearch, searchVisible]);

  const handleOpen = useCallback((session: HostSessionSummary) => {
    if (!canOpen(session)) return;
    try {
      const target = sessionListTarget(session);
      if (!target) throw new Error("session_target_unavailable");
      router.push(routeForOpenedSession(selectSessionTarget(session)));
      preferences.updateSession(target, { lastViewedAt: Date.now() });
      setOpenError(undefined);
    } catch {
      setOpenError(context);
    }
  }, [canOpen, context, preferences, router]);

  const handleMessageOpen = useCallback((hit: HistoryHit) => {
    if (!searchVisible) return;
    try {
      const { target, anchor } = hit;
      router.push({ pathname: "/session", params: { id: target.sessionId, targetKey: sessionTargetKey(target), anchor: JSON.stringify(anchor), from: "sessions" } });
      preferences.updateSession(target, { lastViewedAt: Date.now() });
      setOpenError(undefined);
    } catch {
      setOpenError(context);
    }
    setMessageSearch(undefined);
  }, [context, preferences, router, searchVisible]);

  const projects = useMemo(() => [...new Set([...currentList.projectCwds, ...allList.projectCwds])]
    .filter((cwd) => cwd.trim() && !cwd.includes("\0")).sort(), [currentList.projectCwds, allList.projectCwds]);
  const cwdOptions = useMemo(() => [...new Set([
    ...projects, ...(filterState.filter.cwds ?? []), ...sessions.map((session) => session.cwd).filter(Boolean),
  ])].sort(), [filterState.filter.cwds, projects, sessions]);
  const rows = useMemo(() => buildSessionListRows(sessions, preferences, pending, preferences.prefs.sort), [pending, preferences, sessions]);
  const openMessageSearch = (cwd?: string) => {
    if (!searchEnabled) return;
    const selected = cwd ?? (filterState.filter.cwds?.length === 1 ? filterState.filter.cwds[0] : undefined);
    setMenu(undefined);
    setMessageSearch({ hostUrl, generation, cwd: selected && projects.includes(selected) ? selected : undefined });
  };
  const changeLocal = (item: SessionListItem, fields: Partial<SessionLocalPreferences>) => {
    if (!preferences.ready || !item.target || !canOpen(item.session)) return false;
    preferences.updateSession(item.target, fields);
    return true;
  };
  const toggleArchive = (item: SessionListItem) => {
    const previous = item.local.archived;
    if (item.target && changeLocal(item, { archived: previous ? undefined : true }) && !previous) {
      setUndo({ hostUrl, generation, target: item.target, previous });
    }
  };
  const closeMenu = () => setMenu(undefined);
  const activeMenu = active && preferences.ready && menu?.context === context ? menu : undefined;
  const selectedItem = activeMenu && activeMenu.type !== "project"
    ? rows.find((row): row is SessionListItem => row.type === "session" && row.key === activeMenu.key && canOpen(row.session)) : undefined;
  const projectMenu = activeMenu?.type === "project" ? activeMenu.cwd : undefined;
  const projectPrefs = preferences.getProject(projectMenu);
  const undoCurrent = undo?.generation === generation && undo?.hostUrl === hostUrl && preferences.getSession(undo.target).archived ? undo : undefined;

  const selectedCount = (filterState.filter.cwds?.length ?? 0) + (filterState.filter.query ? 1 : 0);
  const loadedLabel = list.total === undefined ? String(sessions.length) : `${sessions.length}/${list.total}`;
  const connectionLabel = connectionState === "connecting" ? t.connectingHost
    : connectionState === "reconnecting" ? t.reconnectingHost
    : isConnected ? t.onlineBadge : t.notConnected;
  const error = failed ? t.connectionError : openError === context ? `${t.openSessionDetail} · ${t.error}` : undefined;
  const emptyLabel = !isConnected ? connectionLabel : sessionView === "unread" ? s.noUnread : sessionView === "archived" ? s.noArchived : t.noMatchingSessions;
  const views = [
    ["current", t.filterCurrent], ["all", t.filterAll], ["unread", s.unread], ["archived", s.archived],
  ] as const;

  return (
    <View style={styles.container}>
      <View style={styles.headerContainer}>
        <SafeAreaView edges={["top"]} style={{ backgroundColor: theme.headerBg }}>
          <View style={styles.topHeader}>
            <View style={styles.headerTitleWrap}>
              <Text style={styles.topHeaderTitle}>{t.tabSessions}</Text>
              <Text style={styles.topHeaderSub} numberOfLines={1}>
                {hostUrl ? hostUrl.replace(/^wss?:\/\//, "").replace(/\/ws$/, "") : connectionLabel}
              </Text>
            </View>
            <View style={styles.headerActions}>
              <ActivityIndicator animating={refreshing || (loading && sessions.length > 0)} color={theme.accent} size="small" />
              {supportsHerdrLaunch && herdrAvailable ? (
                <TouchableOpacity onPress={() => router.push("/herdr-new-session")} accessibilityRole="button" accessibilityLabel={t.herdrNewSession} style={styles.iconButton}>
                  <Text style={styles.add}>+</Text>
                </TouchableOpacity>
              ) : null}
              {supportsSessionWindows && isConnected ? (
                <TouchableOpacity onPress={() => openMessageSearch()} accessibilityRole="button" accessibilityLabel={s.searchMessages} style={styles.iconButton}>
                  <LineIcon name="chat" size={18} color={theme.text} />
                </TouchableOpacity>
              ) : null}
              <TouchableOpacity onPress={() => setSearchOpen((value) => !value)} accessibilityRole="button" accessibilityLabel={t.searchPlaceholder}
                accessibilityState={{ expanded: searchOpen }} style={styles.iconButton}>
                <LineIcon name="search" size={18} color={theme.text} />
              </TouchableOpacity>
            </View>
          </View>
          {searchOpen && (
            <View style={styles.searchRow}>
              <LineIcon name="search" size={16} color={theme.muted} />
              <TextInput autoFocus value={queryInput} onChangeText={setQueryInput} accessibilityLabel={t.searchPlaceholder}
                placeholder={t.searchPlaceholder} placeholderTextColor={theme.muted} style={styles.searchInput} />
              {queryInput.length > 0 && <TouchableOpacity onPress={() => setQueryInput("")} accessibilityRole="button" accessibilityLabel={t.clearSearch}><LineIcon name="x" size={15} color={theme.muted} /></TouchableOpacity>}
            </View>
          )}
        </SafeAreaView>
      </View>
      {undoCurrent ? (
        <View style={styles.undoBar}>
          <Text style={styles.undoText} accessibilityLiveRegion="polite">{s.archiveFeedback}</Text>
          <TouchableOpacity accessibilityRole="button" accessibilityLabel={s.undo} style={styles.textButton} onPress={() => {
            preferences.updateSession(undoCurrent.target, { archived: undoCurrent.previous });
            setUndo(undefined);
          }}><Text style={styles.link}>{s.undo}</Text></TouchableOpacity>
          <TouchableOpacity accessibilityRole="button" accessibilityLabel={t.close} style={styles.textButton} onPress={() => setUndo(undefined)}>
            <LineIcon name="x" size={18} color={theme.muted} />
          </TouchableOpacity>
        </View>
      ) : null}
      {error ? (
        <View style={styles.errorPanel}>
          <Text style={styles.errorText}>{error}</Text>
          <TouchableOpacity accessibilityRole="button" style={styles.textButton} onPress={() => {
            setOpenError(undefined);
            if (failed) void list.retry();
          }}><Text style={styles.link}>{failed ? t.retry : t.close}</Text></TouchableOpacity>
        </View>
      ) : null}
      <FlatList
        data={rows}
        keyExtractor={(row) => row.key}
        renderItem={({ item }) => {
          if (item.type === "session") return (
            <HostSessionCard session={item.session} item={item} compact={preferences.prefs.compact} opening={false} onPress={() => handleOpen(item.session)}
              controls={preferences.ready && item.target && canOpen(item.session) ? {
                onOptions: () => setMenu({ type: "session", context, key: item.key }),
                onPin: () => { changeLocal(item, { pinned: item.local.pinned ? undefined : true }); },
                onArchive: () => toggleArchive(item),
              } : undefined} />
          );
          const name = sessionProjectName(item.cwd);
          const groupBody = (
            <View style={styles.groupText}>
              <Text style={styles.groupTitle} numberOfLines={1}>{name} · {item.count}{item.project.pinned ? ` · ${s.pinned}` : ""}{item.project.muted ? ` · ${s.muted}` : ""}</Text>
              <Text style={styles.groupPath} numberOfLines={1} ellipsizeMode="middle">{item.cwd}</Text>
            </View>
          );
          return (
            <View style={styles.group}>
              {preferences.ready && item.cwd ? (
                <>
                  <TouchableOpacity style={styles.groupButton} accessibilityRole="button"
                    accessibilityLabel={`${item.project.collapsed ? s.expand : s.collapse}: ${item.cwd}`} accessibilityState={{ expanded: !item.project.collapsed }}
                    onPress={() => preferences.updateProject(item.cwd, { collapsed: !item.project.collapsed })}>
                    <LineIcon name={item.project.collapsed ? "chevronRight" : "chevronDown"} size={16} color={theme.muted} />
                    {groupBody}
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.textButton} accessibilityRole="button" accessibilityLabel={`${s.projectOptions}: ${item.cwd}`}
                    onPress={() => setMenu({ type: "project", context, cwd: item.cwd })}><Text style={styles.more}>⋯</Text></TouchableOpacity>
                </>
              ) : groupBody}
            </View>
          );
        }}
        contentContainerStyle={styles.list}
        keyboardShouldPersistTaps="handled"
        refreshing={false}
        onRefresh={() => { setOpenError(undefined); void list.refresh(); }}
        onEndReached={() => { if (sessions.length > 0 && hasMore && !failed && !loadingMore) void list.loadMore(); }}
        onEndReachedThreshold={0.35}
        ListEmptyComponent={error ? null : loading || refreshing || loadingMore ? (
          <View style={styles.center}><ActivityIndicator color={theme.accent} /><Text style={styles.centerText}>{t.loadingSessions}</Text></View>
        ) : hasMore || limited ? null : <View style={styles.center}><Text style={styles.centerText}>{emptyLabel}</Text></View>}
        ListFooterComponent={(rows.length > 0 || hasMore || limited) ? (
          <View style={styles.footer}>
            {rows.length > 0 && loadingMore && <ActivityIndicator color={theme.accent} />}
            {rows.length > 0 && <Text style={styles.footerCount}>{loadedLabel}</Text>}
            {limited ? <Text style={styles.footerText}>{s.sessionLimit}</Text> : hasMore && !failed ? (
              <>
                <Text style={styles.footerText}>{s.partialSessions}</Text>
                <SessionListAction label={s.moreSessions} disabled={loadingMore || refreshing} onPress={() => void list.loadMore()} />
              </>
            ) : null}
          </View>
        ) : null}
      />

      <View style={styles.floatingBarContainer} pointerEvents="box-none">
        <View style={styles.floatingPill}>
          {views.map(([view, label]) => (
            <TouchableOpacity key={view} style={[styles.floatingTabBtn, sessionView === view && { backgroundColor: theme.accent }]}
              onPress={() => { closeMenu(); setSessionView(view); }} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected: sessionView === view }}>
              <Text numberOfLines={1} style={[styles.floatingTabText, sessionView === view && { color: "#fff" }]}>{label}</Text>
            </TouchableOpacity>
          ))}
        </View>
        <TouchableOpacity style={styles.filterFab} onPress={() => { setCwdDraft(filterState.filter.cwds ?? []); setFilterOpen(true); }}
          accessibilityRole="button" accessibilityLabel={t.filterSessions}>
          <LineIcon name="filter" size={19} color="#fff" />
          {selectedCount > 0 && <Text style={styles.filterCount}>{selectedCount}</Text>}
        </TouchableOpacity>
      </View>

      {active && filterOpen ? (
        <SessionListFilterSheet projects={cwdOptions} draft={cwdDraft} setDraft={setCwdDraft} compact={preferences.prefs.compact} sort={preferences.prefs.sort}
          preferencesReady={preferences.ready} onDensity={(compact) => preferences.updatePrefs({ compact })} onSort={(sort) => preferences.updatePrefs({ sort })}
          onClose={() => setFilterOpen(false)} onApply={() => {
            setFilter({ cwds: cwdDraft.length ? cwdDraft : undefined }); setFilterOpen(false);
          }} />
      ) : null}
      {projectMenu ? (
        <SessionListSheet title={`${s.projectOptions} · ${sessionProjectName(projectMenu)}`} onClose={closeMenu}>
          <SessionListAction label={projectPrefs.pinned ? s.unpinProject : s.pinProject}
            onPress={() => { preferences.updateProject(projectMenu, { pinned: !projectPrefs.pinned }); closeMenu(); }} />
          <SessionListAction label={projectPrefs.muted ? s.unmuteProject : s.muteProject}
            onPress={() => { preferences.updateProject(projectMenu, { muted: !projectPrefs.muted }); closeMenu(); }} />
          {searchEnabled && projects.includes(projectMenu) ? <SessionListAction label={s.searchMessages} onPress={() => openMessageSearch(projectMenu)} /> : null}
        </SessionListSheet>
      ) : selectedItem ? (
        <SessionListSheet title={`${activeMenu?.type === "alias" ? s.alias : s.sessionOptions} · ${selectedItem.title}`} onClose={closeMenu}>
          {activeMenu?.type === "alias" ? (
            <>
              <Text style={styles.footerText}>{s.aliasHint}</Text>
              <TextInput autoFocus maxLength={120} accessibilityLabel={s.alias} style={styles.alias} value={aliasDraft} onChangeText={setAliasDraft} />
              <SessionListAction label={t.apply} primary onPress={() => { changeLocal(selectedItem, { alias: aliasDraft.trim() || undefined }); closeMenu(); }} />
            </>
          ) : (
            <>
              <SessionListAction label={selectedItem.local.pinned ? s.unpinSession : s.pinSession}
                onPress={() => { changeLocal(selectedItem, { pinned: selectedItem.local.pinned ? undefined : true }); closeMenu(); }} />
              <SessionListAction label={s.alias} onPress={() => {
                setAliasDraft(selectedItem.local.alias ?? ""); setMenu({ type: "alias", context, key: selectedItem.key });
              }} />
              <SessionListAction label={selectedItem.local.manualUnread ? s.clearUnreadMark : s.markUnread}
                onPress={() => { changeLocal(selectedItem, { manualUnread: selectedItem.local.manualUnread ? undefined : true }); closeMenu(); }} />
              <SessionListAction label={selectedItem.local.muted ? s.unmuteSession : s.muteSession}
                onPress={() => { changeLocal(selectedItem, { muted: selectedItem.local.muted ? undefined : true }); closeMenu(); }} />
              <SessionListAction label={selectedItem.local.archived ? s.restoreSession : s.archiveSession} onPress={() => { toggleArchive(selectedItem); closeMenu(); }} />
            </>
          )}
        </SessionListSheet>
      ) : null}
      {searchVisible ? <SessionMessageSearch key={generation} initialProject={messageSearch.cwd} projects={projects} searchMessages={searchMessages}
        onHit={handleMessageOpen} onClose={() => setMessageSearch(undefined)} /> : null}
    </View>
  );
}

function makeStyles(theme: ReturnType<typeof useTheme>["theme"]) {
  return StyleSheet.create({
    container: { flex: 1, backgroundColor: theme.bg },
    headerContainer: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.border, backgroundColor: theme.headerBg, shadowColor: "#000", shadowOpacity: 0.06, shadowRadius: 3, elevation: 3, zIndex: 2 },
    topHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: MIUIX_SPACE.xl, paddingVertical: MIUIX_SPACE.md },
    headerTitleWrap: { flex: 1, minWidth: 0 },
    topHeaderTitle: { color: theme.text, fontSize: MIUIX_TYPE.title3, fontWeight: "700" },
    topHeaderSub: { color: theme.muted, fontSize: MIUIX_TYPE.footnote2, fontFamily: "monospace" },
    headerActions: { flexDirection: "row", alignItems: "center", gap: MIUIX_SPACE.sm, marginLeft: MIUIX_SPACE.sm },
    iconButton: { width: 44, height: 44, borderRadius: MIUIX_RADIUS.pill, alignItems: "center", justifyContent: "center", borderWidth: 1, borderColor: theme.border },
    add: { color: theme.text, fontSize: MIUIX_TYPE.title3, fontWeight: "600" },
    filterCount: { position: "absolute", right: -3, top: -4, color: "#fff", backgroundColor: theme.warning, fontSize: MIUIX_TYPE.footnote2, minWidth: 16, height: 16, borderRadius: MIUIX_RADIUS.pill, textAlign: "center", overflow: "hidden" },
    searchRow: { flexDirection: "row", alignItems: "center", gap: MIUIX_SPACE.sm, marginHorizontal: MIUIX_SPACE.lg, marginBottom: MIUIX_SPACE.sm, paddingHorizontal: MIUIX_SPACE.md, minHeight: 44, borderRadius: MIUIX_RADIUS.md, backgroundColor: theme.inputBg },
    searchInput: { flex: 1, fontSize: MIUIX_TYPE.footnote1, color: theme.text },
    alias: { minHeight: 44, marginVertical: MIUIX_SPACE.sm, borderRadius: MIUIX_RADIUS.md, paddingHorizontal: MIUIX_SPACE.md, backgroundColor: theme.inputBg, color: theme.text, fontSize: MIUIX_TYPE.body2 },
    list: { padding: MIUIX_SPACE.lg, paddingBottom: 112 },
    floatingBarContainer: { position: "absolute", bottom: MIUIX_SPACE.xl, left: MIUIX_SPACE.lg, right: MIUIX_SPACE.lg, gap: MIUIX_SPACE.sm, flexDirection: "row", alignItems: "center", zIndex: 5 },
    floatingPill: { flex: 1, flexDirection: "row", alignItems: "center", borderRadius: MIUIX_RADIUS.pill, padding: MIUIX_SPACE.xs, borderWidth: 1, borderColor: theme.border, backgroundColor: theme.cardBg, shadowColor: "#000", shadowOpacity: 0.12, shadowRadius: 6, elevation: 5 },
    floatingTabBtn: { flex: 1, minWidth: 0, alignItems: "center", justifyContent: "center", minHeight: 44, paddingHorizontal: MIUIX_SPACE.xs, borderRadius: MIUIX_RADIUS.pill },
    floatingTabText: { color: theme.muted, fontSize: MIUIX_TYPE.footnote2, fontWeight: "700", textAlign: "center" },
    filterFab: { position: "relative", width: 46, height: 46, borderRadius: MIUIX_RADIUS.pill, backgroundColor: theme.accent, alignItems: "center", justifyContent: "center", shadowColor: "#000", shadowOpacity: 0.18, shadowRadius: 6, elevation: 6 },
    group: { flexDirection: "row", alignItems: "center", marginTop: MIUIX_SPACE.xs, marginBottom: MIUIX_SPACE.sm },
    groupButton: { flex: 1, minHeight: 44, flexDirection: "row", alignItems: "center", gap: MIUIX_SPACE.xs },
    groupText: { flex: 1, minWidth: 0 },
    groupTitle: { color: theme.text, fontSize: MIUIX_TYPE.footnote1, fontWeight: "700" },
    groupPath: { color: theme.muted, fontSize: MIUIX_TYPE.footnote2, fontFamily: "monospace", marginTop: 2 },
    textButton: { minWidth: 44, minHeight: 44, paddingHorizontal: MIUIX_SPACE.sm, alignItems: "center", justifyContent: "center" },
    more: { color: theme.muted, fontSize: MIUIX_TYPE.title2, fontWeight: "700" },
    center: { alignItems: "center", justifyContent: "center", padding: MIUIX_SPACE.xxl, gap: MIUIX_SPACE.sm },
    centerText: { color: theme.muted, fontSize: MIUIX_TYPE.footnote1 },
    errorPanel: { alignItems: "center", paddingTop: MIUIX_SPACE.md },
    errorText: { color: theme.error, textAlign: "center" },
    link: { color: theme.accent, fontWeight: "700", fontSize: MIUIX_TYPE.footnote1 },
    undoBar: { backgroundColor: theme.cardBg, flexDirection: "row", alignItems: "center", paddingLeft: MIUIX_SPACE.lg },
    undoText: { flex: 1, color: theme.text, fontSize: MIUIX_TYPE.footnote1 },
    footer: { alignItems: "center", gap: MIUIX_SPACE.sm, paddingVertical: MIUIX_SPACE.md },
    footerCount: { color: theme.muted, fontSize: MIUIX_TYPE.footnote2, fontFamily: "monospace" },
    footerText: { color: theme.muted, fontSize: MIUIX_TYPE.footnote1, textAlign: "center" },
  });
}
