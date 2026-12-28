import React, { useMemo } from "react";
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import Swipeable from "react-native-gesture-handler/ReanimatedSwipeable";
import type { HostSessionSummary } from "@maestro-mobile/shared";
import { useTheme, MIUIX_RADIUS, MIUIX_SPACE, MIUIX_TYPE } from "../theme";
import { lastSessionInteraction, sessionPreview, type SessionListItem } from "../session-list-model";
import { sessionListStrings } from "../session-list-strings";
import { LineIcon } from "./LineIcon";
import { PulsingDot } from "./PulsingDot";
import { SpringCard } from "./SpringCard";
import { formatRelativeTime, useI18n } from "../i18n";

interface CardControls {
  onOptions: () => void;
  onPin: () => void;
  onArchive: () => void;
}

export function HostSessionCard({ session, opening, onPress, item, compact, controls }: {
  session: HostSessionSummary;
  opening: boolean;
  onPress: () => void;
  item?: SessionListItem;
  compact?: boolean;
  controls?: CardControls;
}) {
  const { theme } = useTheme();
  const { t, lang } = useI18n();
  const s = sessionListStrings[lang];
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const status = session.runtimeStatus;
  const active = status === "running" || status === "idle" || status === "sleeping";
  const context = session.context;
  const title = item?.title ?? (session.name || session.cwdName || session.title || session.id);
  const statusColor = status === "running" ? theme.success : status === "idle" ? theme.info : status === "sleeping" ? theme.warning : theme.dim;
  const statusLabel = status === "running" ? t.running : status === "idle" ? t.statusIdle : status === "sleeping" ? t.statusSleeping : t.statusHistory;
  const cacheDenominator = session.usage ? session.usage.input + session.usage.cacheRead : 0;
  const cacheHit = cacheDenominator > 0 && session.usage ? `${Math.round((session.usage.cacheRead / cacheDenominator) * 100)}%` : "--";
  const preview = item ? sessionPreview(session.lastMessage) : "";
  const visit = item?.local.lastViewedAt !== undefined ? new Date(item.local.lastViewedAt) : undefined;
  const lastVisited = visit && Number.isFinite(visit.getTime()) ? visit.toISOString() : undefined;
  const statusAt = status === "running" && session.activeSince && !item
    ? `${t.statusActive} ${relativeTime(session.activeSince, lang, t)}`
    : relativeTime(item ? lastSessionInteraction(session) : session.lastActivityAt ?? session.updatedAt, lang, t);
  const flags = [item?.pending && s.decisionPending, item?.unread && s.unread, item?.local.pinned && s.pinned,
    item?.local.archived && s.archived, item?.muted && s.muted].filter(Boolean).join(" · ");
  const pinLabel = item?.local.pinned ? s.unpinSession : s.pinSession;
  const archiveLabel = item?.local.archived ? s.restoreSession : s.archiveSession;

  const card = (
    <View style={[styles.sessionCard, active && { borderColor: theme.accent }]}>
      <SpringCard style={styles.body} onPress={onPress} onLongPress={controls?.onOptions} accessibilityRole="button"
        accessibilityLabel={[title, statusLabel, flags, preview].filter(Boolean).join(" · ")}>
        <View style={styles.sessionHeader}>
          <View style={styles.sessionHeaderLeft}>
            <PulsingDot color={statusColor} active={status === "running"} size={8} />
            <Text style={styles.sessionTitle} numberOfLines={1}>{title}</Text>
          </View>
          {!compact && (
            <View style={[styles.badge, { borderColor: statusColor }]}>
              <Text style={[styles.badgeText, { color: statusColor }]}>#{session.id.slice(0, 8)}</Text>
            </View>
          )}
          {opening && <ActivityIndicator size="small" color={theme.accent} />}
        </View>
        {flags ? <Text style={[styles.flags, item?.pending && { color: theme.text }]} numberOfLines={1}>{flags}</Text> : null}
        {preview ? <Text style={styles.preview} numberOfLines={compact ? 1 : 2}>{preview}</Text> : null}
        {compact ? <Text style={styles.metadata} numberOfLines={1}>{statusLabel} · {statusAt}</Text> : (
          <>
            <View style={styles.pathRow}>
              <LineIcon name="folder" size={13} color={theme.muted} />
              <Text style={styles.pathText} numberOfLines={1} ellipsizeMode="middle">{session.cwd || session.path}</Text>
            </View>
            <View style={styles.stats}>
              <Stat label={t.contextLabel} value={context?.percent != null ? `${Math.round(context.percent)}%` : "--"} theme={theme} />
              <Stat label={t.tokensLabel} value={session.totalTokens ? `${Math.round(session.totalTokens / 1000)}k` : "--"} theme={theme} />
              <Stat label={t.cacheLabel} value={cacheHit} theme={theme} />
              <Stat label={t.messagesAndTime} value={`${session.messageCount ?? "--"} · ${statusAt}`} theme={theme} />
            </View>
            {lastVisited ? <Text style={styles.metadata} numberOfLines={1}>{s.lastViewed} · {relativeTime(lastVisited, lang, t)}</Text> : null}
          </>
        )}
      </SpringCard>
      {controls ? (
        <TouchableOpacity style={styles.more} accessibilityRole="button" accessibilityLabel={`${s.sessionOptions}: ${title}`} onPress={controls.onOptions}>
          <Text style={styles.moreText}>⋯</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
  if (!controls) return <View style={styles.cardGap}>{card}</View>;
  return (
    <Swipeable containerStyle={styles.cardGap} overshootRight={false} dragOffsetFromRightEdge={18} rightThreshold={44}
      renderRightActions={(_progress, _translation, swipe) => (
        // 快捷按钮有等价的长按菜单和可聚焦的更多按钮。
        <View style={styles.swipeActions} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <TouchableOpacity style={styles.swipeButton} accessibilityRole="button" accessibilityLabel={pinLabel} onPress={() => { swipe.close(); controls.onPin(); }}>
            <Text style={styles.swipeText}>{pinLabel}</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.swipeButton} accessibilityRole="button" accessibilityLabel={archiveLabel} onPress={() => { swipe.close(); controls.onArchive(); }}>
            <Text style={styles.swipeText}>{archiveLabel}</Text>
          </TouchableOpacity>
        </View>
      )}>
      {card}
    </Swipeable>
  );
}

function relativeTime(value: string | undefined, lang: ReturnType<typeof useI18n>["lang"], t: ReturnType<typeof useI18n>["t"]): string {
  if (value && Date.parse(value) > Date.now()) return new Date(value).toLocaleString(lang);
  return formatRelativeTime(value, t);
}

function Stat({ label, value, theme }: { label: string; value: string; theme: ReturnType<typeof useTheme>["theme"] }) {
  return (
    <View style={{ width: "48%" }}>
      <Text style={{ color: theme.muted, fontSize: MIUIX_TYPE.footnote2 }}>{label}</Text>
      <Text style={{ color: theme.text, fontSize: MIUIX_TYPE.footnote2, fontFamily: "monospace", fontWeight: "600" }}>{value}</Text>
    </View>
  );
}

function makeStyles(theme: ReturnType<typeof useTheme>["theme"]) {
  return StyleSheet.create({
    cardGap: { marginBottom: MIUIX_SPACE.sm, borderRadius: MIUIX_RADIUS.lg },
    sessionCard: { flexDirection: "row", backgroundColor: theme.cardBg, borderWidth: 1, borderColor: theme.border, borderRadius: MIUIX_RADIUS.lg },
    body: { flex: 1, minWidth: 0, padding: MIUIX_SPACE.md },
    sessionHeader: { flexDirection: "row", alignItems: "center", gap: MIUIX_SPACE.sm },
    sessionHeaderLeft: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: MIUIX_SPACE.sm },
    sessionTitle: { color: theme.text, fontSize: MIUIX_TYPE.body2, fontWeight: "700", flex: 1 },
    badge: { paddingHorizontal: MIUIX_SPACE.sm, paddingVertical: 2, borderRadius: MIUIX_RADIUS.pill, backgroundColor: theme.secondaryContainer ?? theme.inputBg, borderWidth: 1 },
    badgeText: { fontSize: MIUIX_TYPE.footnote2, fontFamily: "monospace", fontWeight: "600" },
    preview: { color: theme.text, fontSize: MIUIX_TYPE.footnote1, marginTop: MIUIX_SPACE.xs },
    flags: { color: theme.muted, fontSize: MIUIX_TYPE.footnote2, fontWeight: "700", marginTop: MIUIX_SPACE.xs },
    metadata: { color: theme.muted, fontSize: MIUIX_TYPE.footnote2, marginTop: MIUIX_SPACE.xs },
    pathRow: { flexDirection: "row", alignItems: "center", gap: MIUIX_SPACE.xs, marginVertical: MIUIX_SPACE.sm },
    pathText: { color: theme.muted, fontSize: MIUIX_TYPE.footnote2, fontFamily: "monospace", flex: 1 },
    stats: { flexDirection: "row", flexWrap: "wrap", columnGap: MIUIX_SPACE.sm, rowGap: MIUIX_SPACE.xs, backgroundColor: theme.inputBg, borderRadius: MIUIX_RADIUS.md, padding: MIUIX_SPACE.sm },
    more: { width: 44, minHeight: 44, alignSelf: "flex-start", alignItems: "center", justifyContent: "center" },
    moreText: { color: theme.muted, fontSize: MIUIX_TYPE.title2, fontWeight: "700" },
    swipeActions: { flexDirection: "row", gap: MIUIX_SPACE.xs, paddingLeft: MIUIX_SPACE.xs },
    swipeButton: { width: 84, backgroundColor: theme.inputBg, borderRadius: MIUIX_RADIUS.md, alignItems: "center", justifyContent: "center", padding: MIUIX_SPACE.sm },
    swipeText: { color: theme.text, fontSize: MIUIX_TYPE.footnote2, fontWeight: "700", textAlign: "center" },
  });
}
