import React, { useEffect, useState } from "react";
import { BackHandler, KeyboardAvoidingView, Platform, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme, MIUIX_RADIUS, MIUIX_SPACE, MIUIX_TYPE } from "../theme";
import { useI18n } from "../i18n";
import { inboxStrings } from "../inbox-strings";
import { MAX_QUICK_REPLY_LENGTH } from "../notification-inbox";

/** 解锁只打开输入卡；发送必须是应用前台的独立用户操作。草稿只活在这个组件里。 */
export function InboxQuickReply({ title, question, close, details, send }: {
  title?: string;
  question?: string;
  close(): void;
  details(): void;
  send(text: string): void;
}) {
  const { theme } = useTheme();
  const { lang, t } = useI18n();
  const copy = inboxStrings[lang];
  const insets = useSafeAreaInsets();
  const [text, setText] = useState("");
  useEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => { close(); return true; });
    return () => subscription.remove();
  }, [close]);
  const disabled = !text.trim();
  return (
    <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined}
      style={[styles.overlay, { paddingTop: insets.top + MIUIX_SPACE.md, paddingBottom: insets.bottom + MIUIX_SPACE.md,
        backgroundColor: theme.windowDimming ?? "rgba(0,0,0,0.5)" }]}
      accessibilityViewIsModal onAccessibilityEscape={close}>
      <View style={[styles.card, { backgroundColor: theme.cardBg, borderColor: theme.border }]}>
        <Text accessibilityRole="header" style={[styles.title, { color: theme.text }]}>{copy.quickReply}</Text>
        {title ? <Text style={{ color: theme.text }} numberOfLines={2}>{title}</Text> : null}
        {question ? <Text style={{ color: theme.muted }} numberOfLines={3}>{question}</Text> : null}
        <Text style={[styles.caption, { color: theme.muted }]}>{copy.quickReplyHint}</Text>
        <TextInput style={[styles.input, { color: theme.text, backgroundColor: theme.inputBg, borderColor: theme.border }]}
          accessibilityLabel={copy.quickReplyPlaceholder} placeholder={copy.quickReplyPlaceholder} placeholderTextColor={theme.muted}
          value={text} onChangeText={setText} autoCapitalize="none" autoCorrect={false} spellCheck={false} autoComplete="off"
          importantForAutofill="no" maxLength={MAX_QUICK_REPLY_LENGTH} multiline />
        <View style={styles.actions}>
          <Pressable accessibilityRole="button" onPress={close} style={styles.button}>
            <Text style={{ color: theme.muted }}>{t.cancel}</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={details} style={styles.button}>
            <Text style={{ color: theme.accent }}>{copy.openDetails}</Text>
          </Pressable>
          <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled}
            onPress={() => send(text)} style={[styles.button, { backgroundColor: theme.buttonPrimary, opacity: disabled ? 0.5 : 1 }]}>
            <Text style={styles.send}>{copy.sendReply}</Text>
          </Pressable>
        </View>
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  overlay: { ...StyleSheet.absoluteFillObject, zIndex: 10_000, elevation: 12, justifyContent: "center", alignItems: "center", paddingHorizontal: MIUIX_SPACE.lg },
  card: { width: "100%", maxWidth: 440, gap: MIUIX_SPACE.sm, borderWidth: 1, borderRadius: MIUIX_RADIUS.lg, padding: MIUIX_SPACE.lg },
  title: { fontSize: MIUIX_TYPE.body2, fontWeight: "700" },
  caption: { fontSize: MIUIX_TYPE.footnote2 },
  input: { minHeight: 64, borderWidth: 1, borderRadius: MIUIX_RADIUS.sm, padding: MIUIX_SPACE.sm, textAlignVertical: "top" },
  actions: { flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", alignItems: "center", gap: MIUIX_SPACE.xs },
  button: { minHeight: 44, borderRadius: MIUIX_RADIUS.sm, alignItems: "center", justifyContent: "center", paddingHorizontal: MIUIX_SPACE.sm },
  send: { color: "#fff", fontWeight: "700" },
});
