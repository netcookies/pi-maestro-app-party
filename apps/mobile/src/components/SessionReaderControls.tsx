import React from "react";
import { ActivityIndicator, FlatList, Keyboard, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from "react-native";
import type { TimelineItem } from "@maestro-mobile/shared";
import { useTheme } from "../theme";
import { useI18n } from "../i18n";
import { readerStrings } from "../reader-strings";
import { findReaderItem, readerAnchorKey } from "../session-detail-state";
import type { ReaderHit, useSessionReader } from "../use-session-reader";
import { LineIcon } from "./LineIcon";

type Reader = ReturnType<typeof useSessionReader>;

function ReaderButton({ label, onPress, selected, disabled }: { label: string; onPress: () => void; selected?: boolean; disabled?: boolean }) {
  const { theme } = useTheme();
  return (
    <TouchableOpacity onPress={onPress} disabled={disabled} accessibilityRole="button" accessibilityLabel={label}
      accessibilityState={{ selected, disabled }} style={[styles.button, selected && { backgroundColor: theme.inputBg }]}>
      <Text style={{ color: disabled ? theme.dim : selected ? theme.accent : theme.text, fontSize: 12, fontWeight: selected ? "700" : "500" }}>{label}</Text>
    </TouchableOpacity>
  );
}

export function ReaderPageButton({ direction, visible, loading, enabled, onPress }: {
  direction: "before" | "after"; visible: boolean; loading: boolean; enabled: boolean; onPress: () => void;
}) {
  const { lang } = useI18n();
  const { theme } = useTheme();
  const words = readerStrings(lang);
  // 固定的首个单元格用于原生 keep-visible；内容不会在查询开始时突然增高。
  return (
    <View style={styles.edge}>
      {visible && (loading ? <ActivityIndicator size="small" color={theme.accent} accessibilityLabel={words.loading} /> : (
        <ReaderButton label={direction === "before" ? words.earlier : words.later} onPress={onPress} disabled={!enabled} />
      ))}
    </View>
  );
}

export function SessionReaderControls({ reader, items, enabled, legacy, requestUnavailable, dismissRequest }: {
  reader: Reader; items: readonly TimelineItem[]; enabled: boolean; legacy: boolean; requestUnavailable: boolean; dismissRequest: () => void;
}) {
  const { theme } = useTheme();
  const { lang } = useI18n();
  const words = readerStrings(lang);
  const { panel, results } = reader;
  const bookmarkHits: ReaderHit[] = panel === "bookmarks" ? reader.bookmarks.map((anchor) => ({
    key: readerAnchorKey(anchor), index: anchor.index, anchor, text: findReaderItem(items, anchor)?.text.slice(0, 180) ?? words.messageAt(anchor.index),
  })) : [];
  const hits = panel === "bookmarks" ? bookmarkHits : results.hits;
  const warning = reader.notice ?? (requestUnavailable ? "requestUnavailable" : undefined);
  const dismissWarning = reader.notice ? reader.dismissNotice : dismissRequest;
  const openResult = (hit: ReaderHit) => {
    if (!hit.anchor) return;
    Keyboard.dismiss();
    void reader.jumpTo(hit.anchor);
  };

  return (
    <View style={{ backgroundColor: theme.headerBg, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.border }}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} accessibilityLabel={words.toolbar} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.toolbar}>
        <ReaderButton label={words.search} selected={panel === "search"} onPress={() => reader.openPanel("search")} />
        <ReaderButton label={words.questions} selected={panel === "questions"} onPress={() => reader.openPanel("questions")} />
        <ReaderButton label={words.previousTurn} disabled={!enabled} onPress={() => void reader.moveTurn("before")} />
        <ReaderButton label={words.nextTurn} disabled={!enabled} onPress={() => void reader.moveTurn("after")} />
        <ReaderButton label={reader.filter === "dialogue" ? words.allMessages : words.dialogueOnly} selected={reader.filter === "dialogue"}
          onPress={() => reader.setFilter(reader.filter === "dialogue" ? "all" : "dialogue")} />
        <ReaderButton label={reader.filter === "important" ? words.allMessages : words.important} selected={reader.filter === "important"}
          onPress={() => reader.setFilter(reader.filter === "important" ? "all" : "important")} />
        <ReaderButton label={reader.preferences.prefs.collapseThinking ? words.expandThinking : words.collapseThinking} selected={!reader.preferences.prefs.collapseThinking}
          disabled={!reader.preferences.ready} onPress={reader.toggleThinking} />
        <ReaderButton label={words.bookmarks} selected={panel === "bookmarks"} onPress={() => reader.openPanel("bookmarks")} />
        {legacy && <ReaderButton label={words.reloadLatest} disabled={!enabled} onPress={() => void reader.goLatest()} />}
      </ScrollView>
      {reader.windowPending && reader.windowPending !== "initial" ? (
        <View style={styles.notice}>
          <ActivityIndicator size="small" color={theme.accent} accessibilityLabel={words.loading} />
          <ReaderButton label={words.close} onPress={reader.cancelNavigation} />
        </View>
      ) : null}
      {warning ? (
        <View style={styles.notice}>
          <Text accessibilityLiveRegion="polite" style={{ color: theme.warning, flex: 1 }}>{words[warning]}</Text>
          {warning === "historyChanged" && <ReaderButton label={words.reloadLatest} disabled={!enabled} onPress={() => void reader.goLatest()} />}
          <ReaderButton label={words.dismiss} onPress={dismissWarning} />
        </View>
      ) : null}
      {panel && (
        <View style={[styles.panel, { borderTopColor: theme.border }]}>
          <View style={styles.panelHeader}>
            {panel === "search" ? (
              <>
                <TextInput value={reader.keyword} onChangeText={reader.changeKeyword} placeholder={words.searchPlaceholder}
                  accessibilityLabel={words.searchPlaceholder} placeholderTextColor={theme.muted} autoCapitalize="none" autoFocus
                  returnKeyType="search" onSubmitEditing={() => void reader.search()}
                  style={[styles.input, { backgroundColor: theme.inputBg, color: theme.text, borderColor: theme.border }]} />
                <ReaderButton label={words.search} disabled={!enabled || !reader.keyword.trim()} onPress={() => void reader.search()} />
              </>
            ) : (
              <Text style={{ flex: 1, fontWeight: "700", color: theme.text }} accessibilityRole="header">{panel === "questions" ? words.questions : words.bookmarks}</Text>
            )}
            <ReaderButton label={words.close} onPress={reader.closePanel} />
          </View>
          {panel !== "bookmarks" && results.status === "pending" ? <ActivityIndicator size="small" color={theme.accent} accessibilityLabel={words.loading} /> : null}
          {panel !== "bookmarks" && (results.error || legacy) ? (
            <Text style={[styles.feedback, { color: theme.muted }]} accessibilityLiveRegion="polite">{words[results.error ?? "exactUnavailable"]}</Text>
          ) : null}
          {hits.length === 0 && (panel === "bookmarks" || (results.status === "done" && !results.error)) ? (
            <Text style={[styles.feedback, { color: theme.muted }]} accessibilityLiveRegion="polite">
              {panel === "bookmarks" ? words.noBookmarks : panel === "questions" && results.nextCursor ? words.noQuestions : words.noMatches}
            </Text>
          ) : null}
          {hits.length > 0 && (
            <FlatList data={hits} style={styles.hits} keyboardShouldPersistTaps="handled" keyExtractor={(hit) => hit.key}
              renderItem={({ item }) => item.anchor ? (
                <TouchableOpacity onPress={() => openResult(item)} accessibilityRole="button" accessibilityLabel={`${words.messageAt(item.index)} · ${item.text}`}
                  style={[styles.hit, { borderBottomColor: theme.border }]}>
                  <Text style={{ color: theme.accent }}>#{item.index + 1}</Text>
                  <Text style={{ flex: 1, color: theme.text }} numberOfLines={2}>{item.text}</Text>
                  <LineIcon name="chevronRight" color={theme.accent} size={14} />
                </TouchableOpacity>
              ) : (
                <View style={[styles.hit, { borderBottomColor: theme.border }]}><Text style={{ color: theme.text }} numberOfLines={2}>{item.text}</Text></View>
              )} />
          )}
          {panel !== "bookmarks" && (results.nextCursor || results.status === "error" || (panel === "questions" && !legacy && results.status === "idle")) ? (
            <ReaderButton label={results.status === "done" ? words.more : words.retry} disabled={!enabled || results.status === "pending"}
              onPress={() => void reader.moreResults()} />
          ) : null}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  toolbar: { paddingHorizontal: 8, alignItems: "center", gap: 4 },
  button: { paddingHorizontal: 9, minHeight: 44, justifyContent: "center", borderRadius: 10 },
  notice: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 12, alignSelf: "stretch" },
  panel: { paddingHorizontal: 12, paddingBottom: 6, borderTopWidth: StyleSheet.hairlineWidth },
  panelHeader: { flexDirection: "row", gap: 6, alignItems: "center", minHeight: 44 },
  input: { flex: 1, borderRadius: 8, minHeight: 42, borderWidth: 1, paddingHorizontal: 8, marginVertical: 4 },
  feedback: { paddingVertical: 6, fontSize: 12 },
  hits: { maxHeight: 184 },
  hit: { minHeight: 44, flexDirection: "row", gap: 7, alignItems: "center", borderBottomWidth: StyleSheet.hairlineWidth },
  edge: { alignItems: "center", justifyContent: "center", minHeight: 1 },
});
