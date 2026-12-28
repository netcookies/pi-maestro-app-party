/** 工具卡默认只展示预览；长输出以有界页读取，折叠或换文件时取消请求。 */
import React, { memo, useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Modal, ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import type { MessageAnchor, ToolBodyPage } from "@maestro-mobile/mobile-sdk/protocol";
import { useTheme } from "../theme";
import { useI18n } from "../i18n";
import { readerStrings } from "../reader-strings";
import { ReaderRequestGate, readerAnchorKey, readerFault, type ReaderFault } from "../session-detail-state";
import type { ReaderToolLoader } from "../use-session-reader";

interface Props {
  toolName: string;
  text: string;
  isError?: boolean;
  summary?: string;
  anchor?: MessageAnchor;
  bodyTruncated?: boolean;
  loadBody?: ReaderToolLoader;
  expanded?: boolean;
  onExpandedChange?(value: boolean): void;
}

const PREVIEW_LEN = 80;
const PAGE_SIZE = 24 * 1024;
const MAX_OFFSETS = 64;

export function localToolBodyPage(text: string, offset: number): ToolBodyPage {
  let end = Math.min(text.length, offset + PAGE_SIZE);
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!) && /[\uDC00-\uDFFF]/.test(text[end]!)) end--;
  return { text: text.slice(offset, end), ...(end < text.length ? { nextOffset: end } : {}) };
}

interface BodyState {
  identity: string;
  offset: number;
  previous: number[];
  page?: ToolBodyPage;
  loading?: boolean;
  error?: ReaderFault;
  retry?: { offset: number; previous: number[] };
}

export const CollapsibleTool = memo(function CollapsibleTool({ toolName, text, isError, summary, anchor, bodyTruncated, loadBody, expanded: controlled, onExpandedChange }: Props) {
  const { theme } = useTheme();
  const { t, lang } = useI18n();
  const words = readerStrings(lang);
  const [internalExpanded, setInternalExpanded] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [state, setState] = useState<BodyState>();
  const gate = useRef(new ReaderRequestGate()).current;
  const expanded = controlled ?? internalExpanded;
  const identity = anchor ? readerAnchorKey(anchor) : "";
  const current = useRef({ anchor, identity, loadBody, expanded });
  current.current = { anchor, identity, loadBody, expanded };
  const body = state?.identity === identity ? state : undefined;
  const preview = summary ?? text.slice(0, 512).replace(/\s+/g, " ").slice(0, PREVIEW_LEN);
  const isLong = bodyTruncated || text.length > PREVIEW_LEN;
  const offset = body?.offset ?? 0;
  const previous = body?.previous ?? [];
  const page = !expanded ? undefined : bodyTruncated ? body?.page : localToolBodyPage(text, offset);

  const load = useCallback(async (next: number, path: number[]) => {
    const start = current.current;
    if (!start.expanded || !start.anchor?.itemId || !start.loadBody) return;
    const ticket = gate.begin();
    const active = () => ticket.isCurrent() && current.current.identity === start.identity
      && current.current.loadBody === start.loadBody && current.current.expanded;
    setState((old) => ({ ...(old?.identity === start.identity ? old : { offset: 0, previous: [] }), identity: start.identity, loading: true, error: undefined, retry: undefined }));
    try {
      const page = await start.loadBody(start.anchor, next, ticket.signal);
      if (!active()) return;
      if (page.nextOffset !== undefined && page.nextOffset !== next + page.text.length) throw new Error("Invalid tool page");
      setState({ identity: start.identity, offset: next, previous: path.slice(-MAX_OFFSETS), page });
    } catch (error) {
      if (active()) setState((old) => ({ ...old!, loading: false, error: readerFault(error), retry: { offset: next, previous: path } }));
    } finally {
      ticket.finish();
    }
  }, [gate]);

  useEffect(() => {
    setState(undefined);
    if (expanded && bodyTruncated && loadBody) void load(0, []);
    return () => gate.cancel();
  }, [expanded, bodyTruncated, identity, loadBody, load, gate]);

  const toggleExpanded = () => {
    if (expanded) setFullscreen(false);
    if (controlled === undefined) setInternalExpanded(!expanded);
    onExpandedChange?.(!expanded);
  };

  const go = (position: number, path: number[]) => {
    if (bodyTruncated) void load(position, path);
    else setState({ identity, offset: position, previous: path.slice(-MAX_OFFSETS) });
  };

  const pager = (label: string, onPress: () => void) => (
    <TouchableOpacity key={label} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled: body?.loading }} disabled={body?.loading} onPress={onPress} style={styles.button}>
      <Text style={{ color: theme.accent }}>{label}</Text>
    </TouchableOpacity>
  );

  const renderBody = (full: boolean) => (
    <>
      <ScrollView key={`page-${offset}`} style={full ? styles.fsScroll : [styles.bodyScroll, { backgroundColor: theme.cardInner ?? theme.inputBg }]} contentContainerStyle={styles.bodyContent} nestedScrollEnabled>
        <Text style={[styles.bodyText, { color: theme.toolOutput }]} selectable>{page?.text ?? text}</Text>
      </ScrollView>
      {body?.loading ? <ActivityIndicator size="small" color={theme.accent} accessibilityLabel={words.loading} /> : null}
      {body?.error || (bodyTruncated && (!loadBody || !anchor?.itemId)) ? (
        <Text style={{ color: theme.error, paddingTop: 6 }} accessibilityLiveRegion="polite">{words[body?.error ?? "exactUnavailable"]}</Text>
      ) : null}
      {(page?.nextOffset !== undefined || offset > 0 || body?.retry) && (
        <View style={styles.pager}>
          {offset > 0 && <Text style={{ color: theme.muted }}>{words.toolPage(offset)}</Text>}
          {offset > 0 && previous[0] !== 0 ? pager(words.toolFirst, () => go(0, [])) : null}
          {previous.length > 0 ? pager(words.toolPrevious, () => go(previous[previous.length - 1]!, previous.slice(0, -1))) : null}
          {page?.nextOffset !== undefined ? pager(words.toolNext, () => go(page.nextOffset!, [...previous, offset])) : null}
          {body?.retry ? pager(words.retry, () => go(body.retry!.offset, body.retry!.previous)) : null}
        </View>
      )}
    </>
  );

  return (
    <View style={[styles.card, { backgroundColor: theme.cardBg, borderColor: isError ? theme.error : theme.border }]}>
      <TouchableOpacity onPress={toggleExpanded} activeOpacity={0.7} accessibilityRole="button"
        accessibilityLabel={`${isError ? t.error : t.tool} ${toolName}, ${expanded ? t.collapse : t.expand}`} accessibilityState={{ expanded }}>
        <View style={styles.header}>
          <Text style={{ color: isError ? theme.error : theme.accent }}>{isError ? t.error : t.tool}</Text>
          <Text style={[styles.name, { color: theme.toolTitle }]} numberOfLines={1}>{toolName}</Text>
          {bodyTruncated && !page && <Text style={{ color: theme.muted }}>{words.toolPreview}</Text>}
          <Text style={{ color: theme.muted }}>{expanded ? "▾" : "▸"}</Text>
        </View>
        {!expanded && <Text style={[styles.preview, { color: theme.toolOutput }]} numberOfLines={2}>{preview}</Text>}
      </TouchableOpacity>
      {expanded && !fullscreen ? (
        <View style={styles.body}>
          {renderBody(false)}
          {isLong ? pager(t.toolOutputFullscreen, () => setFullscreen(true)) : null}
        </View>
      ) : null}
      {expanded && fullscreen ? (
        <Modal visible animationType="fade" onRequestClose={() => setFullscreen(false)}>
          <View style={[styles.fsRoot, { backgroundColor: theme.bg }]}>
            <View style={[styles.fsHeader, { backgroundColor: theme.headerBg, borderBottomColor: theme.border }]}>
              <Text style={[styles.name, { color: theme.text }]}>{isError ? t.error : t.tool} {toolName}</Text>
              {pager(t.close, () => setFullscreen(false))}
            </View>
            {renderBody(true)}
          </View>
        </Modal>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  card: { borderRadius: 8, borderWidth: 1, padding: 10, marginVertical: 4 },
  header: { flexDirection: "row", alignItems: "center", gap: 8 },
  name: { flex: 1, fontSize: 13, fontWeight: "700" },
  preview: { fontSize: 11, marginTop: 6, lineHeight: 16 },
  body: { marginTop: 8 },
  bodyScroll: { maxHeight: 280, borderRadius: 8 },
  bodyContent: { padding: 8 },
  bodyText: { fontSize: 12, lineHeight: 17, fontFamily: "monospace" },
  pager: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 4 },
  button: { minHeight: 44, justifyContent: "center", paddingHorizontal: 6 },
  fsRoot: { flex: 1, paddingBottom: 20 },
  fsHeader: { flexDirection: "row", alignItems: "center", gap: 12, paddingTop: 52, paddingHorizontal: 16, paddingBottom: 6, borderBottomWidth: 1 },
  fsScroll: { flex: 1 },
});
