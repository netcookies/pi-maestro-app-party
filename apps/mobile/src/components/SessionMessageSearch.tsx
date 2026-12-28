import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, FlatList, StyleSheet, Text, TextInput, TouchableOpacity, View } from "react-native";
import type { HistoryHit, HistoryMatches, HistorySearch, SessionTargetIdentity } from "@maestro-mobile/shared";
import { useI18n } from "../i18n";
import { sessionListStrings } from "../session-list-strings";
import { appendMessageSearchPage, emptyMessageSearch, isProjectMessageHit, MAX_AUTO_EMPTY_MESSAGE_PAGES, messageHitKey, type MessageSearchProgress } from "../session-message-search";
import { MIUIX_RADIUS, MIUIX_SPACE, MIUIX_TYPE, useTheme } from "../theme";
import { SessionListAction, SessionListSheet } from "./SessionListControls";

export function SessionMessageSearch({ projects, initialProject, searchMessages, onHit, onClose }: {
  projects: readonly string[];
  initialProject?: string;
  searchMessages: (source: SessionTargetIdentity | string, search: HistorySearch, signal?: AbortSignal) => Promise<HistoryMatches>;
  onHit: (hit: HistoryHit) => void;
  onClose: () => void;
}) {
  const { theme } = useTheme();
  const { t, lang } = useI18n();
  const s = sessionListStrings[lang];
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const [project, setProject] = useState(() => initialProject && projects.includes(initialProject) ? initialProject : projects.length === 1 ? projects[0] : undefined);
  const [choosing, setChoosing] = useState(false);
  const [input, setInput] = useState("");
  const [progress, setProgress] = useState<MessageSearchProgress>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const flight = useRef<AbortController>(undefined);
  const mounted = useRef(false);
  const keyword = input.trim();
  const cancel = useCallback(() => {
    flight.current?.abort();
    flight.current = undefined;
  }, []);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; cancel(); };
  }, [cancel]);

  const invalidate = () => {
    cancel();
    setProgress(undefined);
    setBusy(false);
    setFailed(false);
  };

  const run = async (continueFrom?: MessageSearchProgress) => {
    if (!mounted.current || flight.current || !project || !keyword) return;
    const operation = new AbortController();
    flight.current = operation;
    const current = () => flight.current === operation && !operation.signal.aborted;
    let result = continueFrom ?? emptyMessageSearch();
    setProgress(result);
    setBusy(true);
    setFailed(false);
    try {
      // Host 一页可以只有游标而没有命中；适量自动推进，避免长历史连续搜索占用连接。
      for (let i = 0; i < MAX_AUTO_EMPTY_MESSAGE_PAGES; i++) {
        const response = await searchMessages(project, { keyword, ...(result.cursor ? { cursor: result.cursor } : {}) }, operation.signal);
        if (!current()) return;
        const next = appendMessageSearchPage(result, response, project);
        const found = next.hits.length > result.hits.length;
        result = next;
        if (found || !result.cursor) break;
      }
      if (current()) setProgress(result);
    } catch {
      if (current()) { setProgress(result); setFailed(true); }
    } finally {
      if (current()) { flight.current = undefined; setBusy(false); }
    }
  };

  return (
    <SessionListSheet title={s.searchMessages} onClose={() => { cancel(); onClose(); }}>
      {choosing ? (
        <FlatList data={projects} keyExtractor={(cwd) => cwd} keyboardShouldPersistTaps="handled" style={styles.results}
          ListEmptyComponent={<Text style={styles.helper}>{s.noSearchProjects}</Text>}
          renderItem={({ item }) => (
            <SessionListAction label={item} selected={item === project} onPress={() => {
              if (item !== project) { invalidate(); setProject(item); }
              setChoosing(false);
            }} />
          )}
        />
      ) : (
        <>
          <SessionListAction label={project || s.chooseProject} disabled={!projects.length} onPress={() => setChoosing(true)} />
          <TextInput style={styles.input} accessibilityLabel={s.messageKeyword} placeholder={s.messageKeyword} placeholderTextColor={theme.muted}
            value={input} maxLength={500} onChangeText={(value) => { invalidate(); setInput(value); }}
            autoCapitalize="none" autoCorrect={false} returnKeyType="search" onSubmitEditing={() => void run()} />
          <SessionListAction label={s.searchButton} primary disabled={!project || !keyword || busy} onPress={() => void run()} />
          <FlatList data={progress?.hits ?? []} keyExtractor={messageHitKey} keyboardShouldPersistTaps="handled" style={styles.results}
            renderItem={({ item }) => (
              <TouchableOpacity style={styles.hit} accessibilityRole="button" onPress={() => {
                if (mounted.current && project && isProjectMessageHit(item, project)) onHit(item);
              }}>
                <Text style={styles.hitTarget} numberOfLines={1} ellipsizeMode="middle">{item.target.sessionId} · {item.target.endpointId}</Text>
                <Text style={styles.snippet} numberOfLines={3}>{item.text}</Text>
                <Text style={styles.hitTarget} numberOfLines={1}>{s.messageNumber} {item.anchor.index + 1}</Text>
              </TouchableOpacity>
            )}
            ListEmptyComponent={!progress ? (
              <Text style={styles.helper}>{projects.length ? s.searchPrompt : s.noSearchProjects}</Text>
            ) : !busy && !failed && !progress.cursor && !progress.limited ? <Text style={styles.helper}>{s.noMessageHits}</Text> : null}
            ListFooterComponent={busy ? (
              <View style={styles.loading}><ActivityIndicator color={theme.accent} /><Text style={styles.helper} accessibilityLiveRegion="polite">{s.searchingMessages}</Text></View>
            ) : failed ? (
              <View>
                <Text style={styles.error} accessibilityLiveRegion="polite">{s.messageSearchFailed}</Text>
                <SessionListAction label={t.retry} onPress={() => void run(progress)} />
                {progress?.cursor ? <SessionListAction label={s.restartSearch} onPress={() => void run()} /> : null}
              </View>
            ) : progress?.limited ? <Text style={styles.helper}>{s.messageSearchLimit}</Text> : progress?.cursor ? (
              <View>
                <Text style={styles.helper}>{s.partialMessageHits}</Text>
                <SessionListAction label={s.moreMessageHits} onPress={() => void run(progress)} />
              </View>
            ) : null}
          />
        </>
      )}
    </SessionListSheet>
  );
}

function makeStyles(theme: ReturnType<typeof useTheme>["theme"]) {
  return StyleSheet.create({
    input: { minHeight: 44, paddingHorizontal: MIUIX_SPACE.md, marginBottom: MIUIX_SPACE.sm, borderRadius: MIUIX_RADIUS.md, backgroundColor: theme.inputBg, color: theme.text, fontSize: MIUIX_TYPE.body2 },
    results: { flexGrow: 0 },
    hit: { padding: MIUIX_SPACE.md, backgroundColor: theme.inputBg, borderRadius: MIUIX_RADIUS.md, marginBottom: MIUIX_SPACE.sm, gap: MIUIX_SPACE.xs },
    hitTarget: { color: theme.muted, fontSize: MIUIX_TYPE.footnote2, fontFamily: "monospace" },
    snippet: { color: theme.text, fontSize: MIUIX_TYPE.body2 },
    helper: { color: theme.muted, paddingVertical: MIUIX_SPACE.sm, fontSize: MIUIX_TYPE.footnote1 },
    error: { color: theme.error, paddingVertical: MIUIX_SPACE.sm, fontSize: MIUIX_TYPE.footnote1 },
    loading: { flexDirection: "row", alignItems: "center", gap: MIUIX_SPACE.sm },
  });
}
