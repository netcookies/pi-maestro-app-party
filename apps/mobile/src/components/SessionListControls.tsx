import React, { useMemo } from "react";
import { FlatList, KeyboardAvoidingView, Modal, Platform, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { useI18n } from "../i18n";
import { sessionListStrings } from "../session-list-strings";
import type { SessionSort } from "../session-preferences";
import { MIUIX_RADIUS, MIUIX_SPACE, MIUIX_TYPE, useTheme } from "../theme";
import { LineIcon } from "./LineIcon";

export function SessionListSheet({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  const { theme } = useTheme();
  const { t } = useI18n();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  return (
    <Modal visible transparent animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={styles.backdrop}>
        <View style={styles.sheet} accessibilityViewIsModal>
          <View style={styles.heading}>
            <Text style={styles.title} accessibilityRole="header" numberOfLines={2}>{title}</Text>
            <TouchableOpacity style={styles.close} onPress={onClose} accessibilityRole="button" accessibilityLabel={t.close}>
              <LineIcon name="x" size={18} color={theme.muted} />
            </TouchableOpacity>
          </View>
          {children}
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

export function SessionListAction({ label, onPress, selected, disabled, primary }: {
  label: string; onPress: () => void; selected?: boolean; disabled?: boolean; primary?: boolean;
}) {
  const { theme } = useTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  return (
    <TouchableOpacity accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected, disabled }}
      disabled={disabled} onPress={onPress} style={[styles.action, selected && { borderColor: theme.accent },
        primary && styles.primary, disabled && { opacity: 0.55 }]}>
      <Text style={[styles.label, primary && { color: "#fff" }]} numberOfLines={2} ellipsizeMode="middle">{label}</Text>
      {selected ? <LineIcon name="check" size={16} color={theme.accent} /> : null}
    </TouchableOpacity>
  );
}

const SORTS: readonly SessionSort[] = ["recent", "created", "active", "name", "lastViewed", "unread"];

export function SessionListFilterSheet({ projects, draft, setDraft, compact, sort, preferencesReady, onDensity, onSort, onClose, onApply }: {
  projects: readonly string[];
  draft: readonly string[];
  setDraft: (value: string[]) => void;
  compact: boolean;
  sort: SessionSort;
  preferencesReady: boolean;
  onDensity: (compact: boolean) => void;
  onSort: (sort: SessionSort) => void;
  onClose: () => void;
  onApply: () => void;
}) {
  const { theme } = useTheme();
  const { t, lang } = useI18n();
  const s = sessionListStrings[lang];
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const selected = useMemo(() => new Set(draft), [draft]);
  return (
    <SessionListSheet title={t.filterSessions} onClose={onClose}>
      <FlatList data={projects} keyExtractor={(cwd) => cwd} keyboardShouldPersistTaps="handled" style={styles.options}
        ListHeaderComponent={(
          <>
            {preferencesReady && (
              <>
                <Text style={styles.sectionLabel}>{s.density}</Text>
                <View style={styles.inline}>
                  <SessionListAction label={s.detailed} selected={!compact} onPress={() => onDensity(false)} />
                  <SessionListAction label={s.compact} selected={compact} onPress={() => onDensity(true)} />
                </View>
                <Text style={styles.sectionLabel}>{s.sort}</Text>
                <View style={styles.inline}>
                  {SORTS.map((key) => <SessionListAction key={key} label={s.sorting[key]} selected={sort === key} onPress={() => onSort(key)} />)}
                </View>
              </>
            )}
            <Text style={styles.sectionLabel}>{t.filterProjects}</Text>
            <SessionListAction label={t.allProjects} selected={draft.length === 0} onPress={() => setDraft([])} />
          </>
        )}
        renderItem={({ item }) => <SessionListAction label={item} selected={selected.has(item)}
          onPress={() => setDraft(selected.has(item) ? draft.filter((cwd) => cwd !== item) : [...draft, item])} />}
      />
      <SessionListAction label={t.apply} primary onPress={onApply} />
    </SessionListSheet>
  );
}

function makeStyles(theme: ReturnType<typeof useTheme>["theme"]) {
  return StyleSheet.create({
    backdrop: { flex: 1, justifyContent: "flex-end", backgroundColor: theme.windowDimming ?? "rgba(0,0,0,0.35)" },
    sheet: { borderTopLeftRadius: MIUIX_RADIUS.xl, borderTopRightRadius: MIUIX_RADIUS.xl, padding: MIUIX_SPACE.lg, maxHeight: "80%", backgroundColor: theme.cardBg },
    heading: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: MIUIX_SPACE.sm },
    title: { flex: 1, color: theme.text, fontWeight: "700", fontSize: MIUIX_TYPE.main },
    close: { width: 44, minHeight: 44, alignItems: "center", justifyContent: "center" },
    sectionLabel: { color: theme.muted, fontWeight: "600", fontSize: MIUIX_TYPE.footnote1, marginBottom: MIUIX_SPACE.xs },
    options: { flexGrow: 0 },
    inline: { flexDirection: "row", flexWrap: "wrap", gap: MIUIX_SPACE.xs },
    action: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: MIUIX_SPACE.sm, borderWidth: 1, borderColor: theme.border, borderRadius: MIUIX_RADIUS.md, paddingHorizontal: MIUIX_SPACE.md, minHeight: 44, marginBottom: MIUIX_SPACE.xs },
    primary: { backgroundColor: theme.buttonPrimary, borderColor: theme.buttonPrimary },
    label: { color: theme.text, fontSize: MIUIX_TYPE.footnote1, flexShrink: 1 },
  });
}
