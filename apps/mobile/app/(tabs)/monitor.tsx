import React, { useCallback, useMemo, useState } from "react";
import { ActivityIndicator, FlatList, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { useRouter } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { useHost } from "../../src/store";
import { useTheme, MIUIX_SPACE, MIUIX_TYPE } from "../../src/theme";
import { LineIcon } from "../../src/components/LineIcon";
import { PulsingDot } from "../../src/components/PulsingDot";
import { HostSessionCard } from "../../src/components/HostSessionCard";
import { useI18n } from "../../src/i18n";
import type { HostSessionSummary } from "@maestro-mobile/shared";
import { routeForOpenedSession, selectSessionTarget } from "../../src/session-navigation";
import { hostSessionRowKey, sessionRoleRevision, useHostSessionPages } from "../../src/host-session-pagination";

export default function MonitorScreen({ active = true }: { active?: boolean }) {
  const router = useRouter();
  const { state, isConnected, listHostSessions } = useHost();
  const { theme } = useTheme();
  const { t } = useI18n();
  const [openError, setOpenError] = useState<object>();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const roleRevision = useMemo(
    () => state.executionProjectionsLoaded || state.workspaceWindowProjections.size
      ? sessionRoleRevision(state.workspaceWindowProjections.values(), "monitor_tab") : undefined,
    [state.executionProjectionsLoaded, state.workspaceWindowProjections],
  );
  const list = useHostSessionPages({
    scope: "monitor", active, connected: isConnected, connectionGeneration: state.connectionGeneration,
    patches: state.sessionSummaryPatches, roleRevision, listHostSessions,
  });
  const { sessions, canOpen, context, failed, loading, refreshing, loadingMore } = list;
  const error = failed ? t.connectionError : openError === context ? `${t.openSessionDetail} · ${t.error}` : undefined;

  const openSession = useCallback((session: HostSessionSummary) => {
    if (!canOpen(session)) return;
    try {
      router.push(routeForOpenedSession(selectSessionTarget(session), "monitor"));
      setOpenError(undefined);
    } catch {
      setOpenError(context);
    }
  }, [canOpen, context, router]);

  return (
    <View style={[styles.container, { backgroundColor: theme.bg }]}>
      <View style={[styles.headerContainer, { backgroundColor: theme.headerBg, borderBottomColor: theme.border }]}>
        <SafeAreaView edges={["top"]} style={{ backgroundColor: theme.headerBg }}>
          <View style={styles.topHeader}>
            <Text style={[styles.title, { color: theme.text }]}>{t.tabMonitor}</Text>
            <View
              style={[
                styles.connection,
                {
                  borderColor: isConnected ? "rgba(16, 185, 129, 0.4)" : "rgba(239, 68, 68, 0.4)",
                  backgroundColor: isConnected ? "rgba(16, 185, 129, 0.15)" : "rgba(239, 68, 68, 0.15)",
                },
              ]}
            >
              <PulsingDot color={isConnected ? theme.success : theme.error} size={6} active={isConnected} />
              <Text style={{ color: isConnected ? theme.success : theme.error, fontSize: 11 }}>{isConnected ? t.onlineBadge : t.offlineBadge}</Text>
            </View>
          </View>
        </SafeAreaView>
      </View>
      {error ? (
        <View style={styles.errorPanel}>
          <Text style={[styles.errorText, { color: theme.error }]}>{error}</Text>
          <TouchableOpacity accessibilityRole="button" onPress={() => {
            setOpenError(undefined);
            if (failed) void list.retry();
          }}>
            <Text style={{ color: theme.accent }}>{failed ? t.retry : t.close}</Text>
          </TouchableOpacity>
        </View>
      ) : null}
      <FlatList
        data={sessions}
        keyExtractor={hostSessionRowKey}
        renderItem={({ item }) => <HostSessionCard session={item} opening={false} onPress={() => openSession(item)} />}
        contentContainerStyle={[styles.list, sessions.length === 0 && styles.emptyList]}
        refreshing={refreshing}
        onRefresh={() => { setOpenError(undefined); void list.refresh(); }}
        ListEmptyComponent={(
          <View style={styles.empty}>
            {loading || refreshing || loadingMore ? (
              <><ActivityIndicator color={theme.accent} /><Text style={[styles.emptyText, { color: theme.dim }]}>{t.loadingSessions}</Text></>
            ) : !error ? (
              <>
                <LineIcon name="eye" size={26} color={theme.dim} />
                <Text style={[styles.emptyTitle, { color: theme.muted }]}>{t.noMonitorSessions}</Text>
                <Text style={[styles.emptyText, { color: theme.dim }]}>{t.noMonitorSessionsDesc}</Text>
              </>
            ) : null}
          </View>
        )}
        ListFooterComponent={sessions.length > 0 && loadingMore ? <ActivityIndicator color={theme.accent} /> : null}
      />
    </View>
  );
}

function makeStyles(theme: ReturnType<typeof useTheme>["theme"]) {
  return StyleSheet.create({
    container: { flex: 1 },
    headerContainer: { borderBottomWidth: StyleSheet.hairlineWidth, shadowColor: "#000", shadowOpacity: 0.06, shadowRadius: 3, elevation: 3 },
    topHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 20, paddingVertical: 12 },
    title: { fontSize: 20, fontWeight: "700" },
    connection: { flexDirection: "row", alignItems: "center", gap: 6, borderWidth: 1, borderRadius: 14, paddingHorizontal: 10, paddingVertical: 4 },
    list: { padding: MIUIX_SPACE.lg, paddingBottom: 32 },
    emptyList: { flexGrow: 1 },
    errorPanel: { padding: 12, alignItems: "center", gap: 6 },
    errorText: { fontSize: 11, textAlign: "center" },
    empty: { flex: 1, alignItems: "center", justifyContent: "center", padding: 32, gap: 8 },
    emptyTitle: { fontSize: MIUIX_TYPE.body1, fontWeight: "700", marginTop: 8, textAlign: "center" },
    emptyText: { fontSize: MIUIX_TYPE.footnote1, textAlign: "center" },
  });
}
