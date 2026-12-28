import React, { useCallback, useEffect, useRef, useState } from "react";
import { Animated, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme, hexToRgba, MIUIX_RADIUS, MIUIX_SPACE, MIUIX_TYPE } from "../theme";
import { useI18n } from "../i18n";
import { inboxStrings } from "../inbox-strings";
import { useDecisionInbox } from "../decision-inbox";
import { onInAppBanner, type InAppBannerPayload } from "../notifications";
import { LineIcon } from "./LineIcon";

export function InAppNotificationBanner() {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const { lang, t } = useI18n();
  const copy = inboxStrings[lang];
  const { openBanner } = useDecisionInbox();
  const [banner, setBanner] = useState<InAppBannerPayload | null>(null);
  const opacity = useRef(new Animated.Value(0)).current;
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const dismiss = useCallback(() => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
    opacity.stopAnimation();
    setBanner(null);
  }, [opacity]);

  useEffect(() => {
    const unsubscribe = onInAppBanner((payload) => {
      dismiss();
      if (!payload) return;
      setBanner(payload);
      opacity.setValue(0);
      Animated.timing(opacity, { toValue: 1, duration: 170, useNativeDriver: true }).start();
      hideTimer.current = setTimeout(dismiss, 5500);
    });
    return () => {
      unsubscribe();
      if (hideTimer.current) clearTimeout(hideTimer.current);
      opacity.stopAnimation();
    };
  }, [dismiss, opacity]);

  if (!banner) return null;
  const label = banner.kind ? copy.kind[banner.kind] : t.connectionError;
  const tone = banner.type === "error" ? theme.error : banner.type === "settled" ? theme.success
    : banner.type === "wait" ? theme.warning : theme.accent;
  const title = banner.title || label;
  const { pointer } = banner;
  return (
    <Animated.View style={[styles.wrapper, { top: insets.top + MIUIX_SPACE.xs, opacity }]} pointerEvents="box-none">
      <View style={[styles.card, { backgroundColor: theme.cardBg, borderColor: tone }]}>
        <Pressable style={styles.content} disabled={!pointer} accessibilityLiveRegion="polite"
          accessibilityRole={pointer ? "button" : "text"} accessibilityLabel={`${label}. ${title}. ${banner.body}`}
          accessibilityHint={pointer ? copy.openDetails : undefined}
          onPress={() => { dismiss(); if (pointer) openBanner(pointer); }}>
          <View style={styles.heading}>
            <Text style={[styles.badge, { color: tone, backgroundColor: hexToRgba(tone, 0.14) }]}>{label}</Text>
            {title !== label ? <Text style={[styles.title, { color: theme.text }]} numberOfLines={1}>{title}</Text> : null}
          </View>
          {banner.body ? <Text style={[styles.body, { color: theme.muted }]} numberOfLines={2}>{banner.body}</Text> : null}
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={copy.closeBanner} onPress={dismiss} style={styles.close}>
          <LineIcon name="x" size={18} color={theme.muted} />
        </Pressable>
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  wrapper: { position: "absolute", left: MIUIX_SPACE.lg, right: MIUIX_SPACE.lg, zIndex: 9_999 },
  card: { flexDirection: "row", alignItems: "center", borderRadius: MIUIX_RADIUS.lg, borderWidth: 1, shadowColor: "#000",
    shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.14, shadowRadius: 12, elevation: 8 },
  content: { flex: 1, minWidth: 0, minHeight: 44, justifyContent: "center", padding: MIUIX_SPACE.md },
  heading: { flexDirection: "row", alignItems: "center", gap: MIUIX_SPACE.xs },
  badge: { paddingHorizontal: MIUIX_SPACE.xs, paddingVertical: 2, borderRadius: MIUIX_RADIUS.sm, fontSize: MIUIX_TYPE.footnote2, fontWeight: "700" },
  title: { flex: 1, fontSize: MIUIX_TYPE.body2, fontWeight: "700" },
  body: { marginTop: MIUIX_SPACE.xs, fontSize: MIUIX_TYPE.footnote1 },
  close: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
});
