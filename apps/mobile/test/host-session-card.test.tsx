import React from "react";
import TestRenderer, { act, type ReactElement, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostSessionSummary } from "@maestro-mobile/shared";
import { I18nProvider } from "../src/i18n";
import type { SessionListItem } from "../src/session-list-model";
import { sessionListStrings } from "../src/session-list-strings";

vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator", Text: "Text", View: "View", TouchableOpacity: "TouchableOpacity",
  NativeModules: {}, Platform: { OS: "ios" }, StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: async () => "en" } }));
vi.mock("../src/theme", () => ({ useTheme: () => ({ theme: {} }), MIUIX_RADIUS: {}, MIUIX_SPACE: {}, MIUIX_TYPE: {} }));
vi.mock("../src/components/LineIcon", () => ({ LineIcon: "LineIcon" }));
vi.mock("../src/components/PulsingDot", () => ({ PulsingDot: "PulsingDot" }));
vi.mock("../src/components/SpringCard", () => ({ SpringCard: "SpringCard" }));
const close = vi.fn();
vi.mock("react-native-gesture-handler/ReanimatedSwipeable", () => ({
  default: ({ children, renderRightActions }: { children: ReactElement; renderRightActions: (a: unknown, b: unknown, methods: { close: () => void }) => ReactElement }) =>
    React.createElement("Swipeable", {}, children, renderRightActions(null, null, { close })),
}));

import { HostSessionCard } from "../src/components/HostSessionCard";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const s = sessionListStrings.en;
const target = { sessionId: "id", endpointId: "desktop", normalizedCwd: "/work", processGeneration: "p1" };
const summary: HostSessionSummary = {
  id: target.sessionId, sessionId: target.sessionId, endpointId: target.endpointId, target, cwd: "/work", path: "/work/s.jsonl",
  cwdName: "work", title: "Session", runtimeStatus: "idle", updatedAt: "2026-01-01T00:00:00.000Z", messageCount: 3,
  lastMessage: "Latest\n message",
};
const item: SessionListItem = { session: summary, type: "session", key: "exact", target, title: "Alias", local: { pinned: true }, unread: true, pending: false, muted: false };
let renderer: ReactTestRenderer | undefined;
afterEach(async () => {
  await act(async () => { renderer?.unmount(); });
  renderer = undefined;
  close.mockClear();
});

describe("HostSessionCard native surface", () => {
  it("renders a compact preview with both long-press and accessible options, and left-swipe actions remain local callbacks", async () => {
    const onPress = vi.fn();
    const onOptions = vi.fn();
    const onPin = vi.fn();
    const onArchive = vi.fn();
    await act(async () => {
      renderer = TestRenderer.create(<I18nProvider><HostSessionCard session={summary} item={item} compact opening={false}
        onPress={onPress} controls={{ onOptions, onPin, onArchive }} /></I18nProvider>);
    });
    const root = renderer!.root;
    const pressable = root.find((node) => node.type === "SpringCard");
    expect(pressable.props.accessibilityLabel).toContain("Alias");
    expect(pressable.props.accessibilityLabel).toContain(s.unread);
    expect(root.find((node) => node.type === "Text" && node.children.join("") === "Latest message").props.numberOfLines).toBe(1);
    await act(async () => { pressable.props.onLongPress(); });
    const button = (label: string) => root.find((node) => node.type === "TouchableOpacity" && node.props.accessibilityLabel === label);
    await act(async () => { button(`${s.sessionOptions}: Alias`).props.onPress(); });
    await act(async () => { button(s.unpinSession).props.onPress(); button(s.archiveSession).props.onPress(); });
    expect(onOptions).toHaveBeenCalledTimes(2);
    expect(onPin).toHaveBeenCalledTimes(1);
    expect(onArchive).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(2);
    expect(onPress).not.toHaveBeenCalled();
  });
});
