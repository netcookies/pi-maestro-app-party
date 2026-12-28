import React, { memo, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { FlatList, Modal, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import * as Clipboard from "expo-clipboard";
import type { TimelineItem } from "@maestro-mobile/shared";
import type { MessageAnchor } from "@maestro-mobile/mobile-sdk/protocol";
import { useTheme, MIUIX_RADIUS, MIUIX_SPACE, MIUIX_TYPE } from "../theme";
import { useI18n } from "../i18n";
import { readerStrings } from "../reader-strings";
import { isTimelineFailure, type TimelineRow } from "../timeline-rows";
import { matchesReaderAnchor } from "../session-detail-state";
import { ReaderExpansion, useReaderExpansion } from "../reader-expansion";
import type { ReaderToolLoader } from "../use-session-reader";
import { isSystemContinuationPrompt } from "../notice";
import { collectImagePaths } from "../tool-images";
import { splitImageSegments } from "../image-paths";
import { hapticImpactMedium, hapticNotificationSuccess } from "../utils/haptics";
import { InlineImage } from "./InlineImage";
import { ChatMarkdown } from "./chat/ChatMarkdown";
import { CollapsibleTool } from "./CollapsibleTool";
import { SessionErrorBlock } from "./SessionErrorBlock";
import { LineIcon } from "./LineIcon";

interface Interactions {
  expansion: ReaderExpansion;
  bookmarks: readonly MessageAnchor[];
  bookmarkEnabled: boolean;
  onBookmark: (anchor: MessageAnchor) => void;
  loadBody?: ReaderToolLoader;
}

const Bookmark = memo(function Bookmark({ anchor, marked, onBookmark }: { anchor: MessageAnchor; marked: boolean; onBookmark: Interactions["onBookmark"] }) {
  const { theme } = useTheme();
  const { lang } = useI18n();
  const words = readerStrings(lang);
  return (
    <TouchableOpacity onPress={() => onBookmark(anchor)} accessibilityRole="button" accessibilityLabel={marked ? words.removeBookmark : words.addBookmark}
      accessibilityState={{ selected: marked }} style={styles.iconButton}>
      <Text style={{ color: marked ? theme.accent : theme.muted, fontSize: 17 }}>{marked ? "★" : "☆"}</Text>
    </TouchableOpacity>
  );
});

function bookmarkFor(item: TimelineItem, controls: Interactions) {
  const anchor = item.anchor;
  return controls.bookmarkEnabled && anchor ? (
    <Bookmark anchor={anchor} marked={controls.bookmarks.some((value) => matchesReaderAnchor(value, anchor))} onBookmark={controls.onBookmark} />
  ) : null;
}

const Tool = memo(function Tool({ item, expansion, bookmarks, bookmarkEnabled, onBookmark, loadBody }: Interactions & { item: TimelineItem }) {
  const key = `tool:${item.id}`;
  const expanded = useReaderExpansion(expansion, key);
  const images = collectImagePaths(item);
  return (
    <View>
      <CollapsibleTool toolName={item.toolName ?? "tool"} text={item.text} isError={isTimelineFailure(item)}
        anchor={item.bodyAnchor ?? item.anchor} bodyTruncated={item.bodyTruncated} loadBody={loadBody}
        expanded={expanded} onExpandedChange={(value) => expansion.set(key, value)} />
      {images.map((path, index) => <InlineImage key={`${index}:${path}`} path={path} />)}
      {bookmarkFor(item, { expansion, bookmarks, bookmarkEnabled, onBookmark, loadBody })}
    </View>
  );
});

function Group({ row, ...controls }: Interactions & { row: Extract<TimelineRow, { type: "tool_group" }> }) {
  const { theme } = useTheme();
  const { t } = useI18n();
  const [details, setDetails] = useState(false);
  const keys = row.items.map((item) => `group:${item.id}`);
  const get = () => keys.some((key) => controls.expansion.get(key));
  const expanded = useSyncExternalStore(controls.expansion.subscribe, get, get);
  const color = row.status === "failed" ? theme.error : theme.text;
  const status = row.status === "failed" ? t.statusFailed : row.status === "running" ? t.statusRunning
    : row.status === "completed" ? t.statusCompleted : t.statusPending;
  const title = t.toolCalls(row.invocationCount);
  return (
    <View style={[styles.toolGroup, { backgroundColor: theme.cardBg, borderColor: row.status === "failed" ? theme.error : theme.border }]}>
      <TouchableOpacity onPress={() => expanded ? controls.expansion.clear(keys) : controls.expansion.set(keys[0]!, true)}
        accessibilityRole="button" accessibilityLabel={`${title}, ${status}`} accessibilityState={{ expanded }} style={styles.groupHeader}>
        <Text style={{ flex: 1, color, fontWeight: "700" }}>{title}</Text>
        <Text style={{ color: theme.muted }}>{status} · {expanded ? t.collapse : t.expand}</Text>
      </TouchableOpacity>
      {expanded && !details && row.items.slice(0, 5).map((item) => <Tool key={item.id} {...controls} item={item} />)}
      {expanded && row.items.length > 5 ? (
        <TouchableOpacity onPress={() => setDetails(true)} accessibilityRole="button" accessibilityLabel={t.viewAllCalls(row.items.length)} style={styles.groupHeader}>
          <Text style={{ color: theme.accent }}>{t.viewAllCalls(row.items.length)}</Text>
        </TouchableOpacity>
      ) : null}
      {details ? (
        <Modal visible animationType="slide" onRequestClose={() => setDetails(false)}>
          <View style={{ flex: 1, paddingTop: 52, backgroundColor: theme.bg }}>
            <View style={styles.groupHeader}>
              <Text style={{ flex: 1, color: theme.text, fontWeight: "700" }}>{title}</Text>
              <TouchableOpacity onPress={() => setDetails(false)} accessibilityRole="button" accessibilityLabel={t.closeToolDetails} style={styles.iconButton}>
                <Text style={{ color: theme.accent }}>{t.close}</Text>
              </TouchableOpacity>
            </View>
            <FlatList data={row.items} keyExtractor={(item) => item.id} renderItem={({ item }) => <Tool {...controls} item={item} />} contentContainerStyle={{ padding: 12 }} />
          </View>
        </Modal>
      ) : null}
    </View>
  );
}

const NOTICE_ICON = { peer: "←", teammate: "●", background: "▶", loop: "⟳", system: "◆" };

function Notice({ item, expansion }: { item: TimelineItem; expansion: ReaderExpansion }) {
  const { theme } = useTheme();
  const { t } = useI18n();
  const kind = item.kind === "notice" ? item.noticeKind ?? "system" : "system";
  const forced = kind === "peer" || kind === "system";
  const key = `notice:${item.id}`;
  const open = useReaderExpansion(expansion, key, forced);
  const collapsible = !forced && item.text.length > 80;
  return (
    <View style={[styles.toolGroup, { backgroundColor: theme.cardBg, borderColor: theme.border }]}>
      <TouchableOpacity disabled={!collapsible} onPress={() => expansion.set(key, !open)} accessibilityRole={collapsible ? "button" : "none"}
        accessibilityState={collapsible ? { expanded: open } : undefined} accessibilityLabel={`${t.noticeLabel}${item.noticeSource ? ` · ${item.noticeSource}` : ""}`} style={styles.groupHeader}>
        <Text style={{ flex: 1, color: kind === "peer" ? theme.accent : theme.muted, fontWeight: "700" }} numberOfLines={1}>
          {NOTICE_ICON[kind as keyof typeof NOTICE_ICON] ?? NOTICE_ICON.system} {t.noticeLabel}{item.noticeSource ? ` · ${item.noticeSource}` : ""}
        </Text>
        {collapsible && <Text style={{ color: theme.muted }}>{open ? "▾" : "▸"}</Text>}
      </TouchableOpacity>
      <Text style={{ color: theme.text, lineHeight: 18, paddingHorizontal: 6 }} numberOfLines={open ? undefined : 2}>{item.text}</Text>
    </View>
  );
}

function Thinking({ item, expansion, collapse }: { item: TimelineItem; expansion: ReaderExpansion; collapse: boolean }) {
  const { theme } = useTheme();
  const { t, lang } = useI18n();
  const words = readerStrings(lang);
  const key = `thinking:${item.id}`;
  const expanded = useReaderExpansion(expansion, key, !collapse);
  return (
    <>
      <TouchableOpacity accessibilityRole="button" accessibilityLabel={words.thinking} accessibilityState={{ expanded }}
        onPress={() => expansion.set(key, !expanded)} style={styles.groupHeader}>
        <Text style={{ color: theme.warning, flex: 1, fontWeight: "600" }}>{words.thinking}</Text>
        <Text style={{ color: theme.muted }}>{expanded ? t.collapse : t.expand}</Text>
      </TouchableOpacity>
      {expanded && <Text selectable style={[styles.text, { color: theme.text }]}>{item.text}</Text>}
    </>
  );
}

function Message({ item, streaming, onSelect, bookmark }: { item: TimelineItem; streaming: boolean; onSelect: (text: string) => void; bookmark: React.ReactNode }) {
  const { theme } = useTheme();
  const { t, lang } = useI18n();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; if (timer.current) clearTimeout(timer.current); }; }, []);
  const assistant = item.kind === "assistant";
  const user = item.kind === "user";
  const images = item.images ?? [];
  const text = images.length > 0 ? item.text.replace(/\n?\[🖼 \d+ 张图片\]$/, "") : item.text;
  const segments = splitImageSegments(text);
  const body = (bodyText: string, key?: number) => assistant ? (
    <ChatMarkdown key={key} content={bodyText} streaming={streaming} />
  ) : (
    <Text key={key} style={[styles.text, { color: user ? theme.userText : theme.text }]} selectable>{bodyText}</Text>
  );
  const copy = async () => {
    if (!text) return;
    try {
      await Clipboard.setStringAsync(text);
      if (!mounted.current) return;
      void hapticNotificationSuccess();
      setCopied(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1500);
    } catch { /* 系统剪贴板不可用时不伪造成功反馈 */ }
  };
  return (
    <>
      <TouchableOpacity activeOpacity={0.88} delayLongPress={300} onLongPress={() => { void hapticImpactMedium(); onSelect(text); }}>
        {images.map((path, index) => <InlineImage key={`provided-${index}`} path={path} />)}
        {segments.some((segment) => segment.type === "image") ? segments.map((segment, index) => segment.type === "image"
          ? <InlineImage key={`embedded-${index}`} path={segment.path} /> : body(segment.text, index)) : body(text)}
      </TouchableOpacity>
      {assistant || bookmark ? (
        <View style={styles.actions}>
          {bookmark}
          {assistant && <TouchableOpacity onPress={() => void copy()} accessibilityRole="button" accessibilityLabel={t.labelFastCopy} style={styles.iconButton}>
            <LineIcon name={copied ? "check" : "copy"} size={14} color={copied ? theme.success : theme.muted} />
            {copied && <Text style={{ fontSize: 11, color: theme.success }}>{readerStrings(lang).copied}</Text>}
          </TouchableOpacity>}
        </View>
      ) : null}
    </>
  );
}

export const ReaderTimelineRow = memo(function ReaderTimelineRow({ row, highlight, streaming, collapseThinking, onSelect, ...controls }: Interactions & {
  row: TimelineRow; highlight: boolean; streaming: boolean; collapseThinking: boolean; onSelect: (text: string) => void;
}) {
  const { theme } = useTheme();
  const highlightStyle = highlight ? { borderWidth: 2, borderColor: theme.accent, padding: 3 } : undefined;
  if (row.type === "tool_group") return <View style={[styles.wide, highlightStyle]}><Group {...controls} row={row} /></View>;
  const { item } = row;
  const bookmark = item.kind === "tool" && !item.error ? null : bookmarkFor(item, controls);
  if (item.error || (item.kind !== "tool" && isTimelineFailure(item))) {
    return <View style={[styles.wide, highlightStyle]}><SessionErrorBlock error={item.error} fallbackText={item.text} />{bookmark}</View>;
  }
  if (item.kind === "tool") return <View style={[styles.wide, highlightStyle]}><Tool {...controls} item={item} /></View>;
  if (item.kind === "notice" || (item.kind === "user" && isSystemContinuationPrompt(item.text))) {
    return <View style={[styles.wide, highlightStyle]}><Notice item={item} expansion={controls.expansion} />{bookmark}</View>;
  }
  const user = item.kind === "user";
  return (
    <View style={[styles.wide, styles.message, user && styles.user, { backgroundColor: user ? theme.userBubble : theme.agentBubble, borderColor: theme.border }, highlightStyle]}>
      {item.kind === "thinking" ? (
        <><Thinking item={item} expansion={controls.expansion} collapse={collapseThinking} />{bookmark}</>
      ) : <Message item={item} streaming={streaming} onSelect={onSelect} bookmark={bookmark} />}
    </View>
  );
});

const styles = StyleSheet.create({
  wide: { alignSelf: "flex-start", width: "90%", maxWidth: "90%", minWidth: 0, marginBottom: MIUIX_SPACE.md, borderRadius: MIUIX_RADIUS.md },
  message: { padding: MIUIX_SPACE.md, borderWidth: 1 },
  user: { alignSelf: "flex-end", width: "auto", maxWidth: "85%" },
  text: { fontSize: MIUIX_TYPE.body1, lineHeight: 24 },
  actions: { flexDirection: "row", justifyContent: "flex-end", alignItems: "center" },
  iconButton: { flexDirection: "row", justifyContent: "center", alignItems: "center", alignSelf: "flex-end", gap: 4, minWidth: 44, minHeight: 44, paddingHorizontal: 4 },
  toolGroup: { borderWidth: 1, borderRadius: MIUIX_RADIUS.md, padding: 8 },
  groupHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, minHeight: 44, paddingHorizontal: 6 },
});
