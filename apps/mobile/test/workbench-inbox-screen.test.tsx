import React, { type ReactElement } from "react";
import TestRenderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState } from "../src/app-state";
import type { InboxItem } from "../src/dashboard-logic";
import { DICTIONARIES } from "../src/i18n";
import { inboxStrings } from "../src/inbox-strings";

vi.mock("react-native", () => ({
  Text: "Text", View: "View", TouchableOpacity: "TouchableOpacity",
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  SectionList: ({ sections, ListHeaderComponent, ListEmptyComponent, ListFooterComponent, renderSectionHeader, renderItem }: {
    sections: { key: string; data: InboxItem[] }[];
    ListHeaderComponent: ReactElement;
    ListEmptyComponent: ReactElement;
    ListFooterComponent: ReactElement;
    renderSectionHeader: (args: { section: unknown }) => ReactElement;
    renderItem: (args: { item: InboxItem }) => ReactElement;
  }) => <>{ListHeaderComponent}{sections.length === 0 ? ListEmptyComponent : sections.map((section) => (
    <React.Fragment key={section.key}>
      {renderSectionHeader({ section })}
      {section.data.map((item) => <React.Fragment key={item.key}>{renderItem({ item })}</React.Fragment>)}
    </React.Fragment>
  ))}{ListFooterComponent}</>,
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: "SafeAreaView" }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));
vi.mock("../src/theme", () => ({
  useTheme: () => ({ theme: {} }), hexToRgba: () => "#000000",
  MIUIX_RADIUS: {}, MIUIX_SPACE: {}, MIUIX_TYPE: {},
}));
vi.mock("../src/components/LineIcon", () => ({ LineIcon: "LineIcon" }));
vi.mock("../src/components/PulsingDot", () => ({ PulsingDot: "PulsingDot" }));
vi.mock("../src/components/SpringCard", () => ({ SpringCard: "SpringCard" }));
vi.mock("../src/i18n", async (original) => {
  const real = await original<typeof import("../src/i18n")>();
  return { ...real, useI18n: () => ({ lang: "en", t: real.DICTIONARIES.en }) };
});
vi.mock("../src/store", () => ({ useHost: () => host }));
vi.mock("../src/decision-inbox", () => ({ useDecisionInbox: () => inbox }));
vi.mock("expo-router", () => ({ useRouter: () => ({ push }) }));

import DashboardScreen from "../app/(tabs)/index";

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const copy = inboxStrings.en;
const push = vi.fn();
const selectTab = vi.fn();
function dashboardState(): Pick<AppState,
  "sessions" | "activeSessionTargets" | "hostSessionUsage" | "hostSessionList" | "hostSessionListFresh" | "monitor" | "maestro"
  | "dialogs" | "planRequests" | "sessionExecutionSummaries" | "workspaceWindowProjections" | "sessionAlerts"> {
  return {
    sessions: new Map(), activeSessionTargets: new Map(), hostSessionUsage: new Map(), dialogs: [], planRequests: [],
    sessionExecutionSummaries: new Map(), workspaceWindowProjections: new Map(), sessionAlerts: new Map(),
    monitor: null, maestro: null, hostSessionListFresh: true, hostSessionList: { sessions: [], observedAt: new Date().toISOString() },
  };
}
const host = {
  state: dashboardState(), isConnected: true, connectionState: "connected", hostUrl: "ws://host.invalid",
  fetchSessionUsage: vi.fn(async () => null), activate: vi.fn(), connect: vi.fn(),
};
const inbox = {
  pending: [] as InboxItem[], processed: [] as InboxItem[], history: [] as InboxItem[],
  historyStatus: "idle", historyGap: false, historyHasMore: false, notice: null as string | null,
  loadHistory: vi.fn(), openItem: vi.fn(), markReviewed: vi.fn(), clearNotice: vi.fn(),
};
const ask: InboxItem = {
  key: "ask-1", kind: "ask", priority: "urgent", longWaiting: true, requestId: "request-1",
  title: "Destination?", body: "Which branch should be used?", canOpen: true,
  cwd: "/a/project", projectLabel: "project",
};
let screen: ReactTestRenderer | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  host.state = dashboardState();
  host.connectionState = "connected";
  host.isConnected = true;
  Object.assign(inbox, { pending: [], processed: [], history: [], historyStatus: "idle", historyGap: false, historyHasMore: false, notice: null });
});
afterEach(async () => { await act(async () => screen?.unmount()); screen = undefined; });

async function render(active = true) {
  await act(async () => {
    const tree = <DashboardScreen active={active} onSelectTab={selectTab} />;
    if (screen) screen.update(tree);
    else screen = TestRenderer.create(tree);
  });
}
function texts() {
  return screen!.root.findAll((node) => String(node.type) === "Text").map((node) => node.children.join(""));
}
async function press(label: string) {
  const button = screen!.root.find((node) => node.props.onPress && (node.props.accessibilityLabel === label
    || node.findAll((child) => String(child.type) === "Text" && child.children.join("") === label).length > 0));
  expect(button.props.disabled).not.toBe(true);
  await act(async () => { button.props.onPress(); });
}

describe("Workbench decision inbox", () => {
  it("keeps each project's pending order, delegates exact-item opens and separates completion review", async () => {
    const completion: InboxItem = {
      key: "done", kind: "complete", priority: "normal", title: "Review the result", body: "Task finished",
      cwd: "/a/project", projectLabel: "project", longWaiting: false, canOpen: true, reviewable: true,
    };
    inbox.pending = [
      { ...ask, at: Date.now() - 12 * 60_000 },
      { ...ask, key: "other", title: "Other project", cwd: "/b/project", canOpen: false },
      completion,
    ];
    inbox.processed = [{ ...completion, title: "Reviewed" }];
    await render();
    const text = texts();
    expect(text).toContain(copy.inboxTitle);
    expect(text).toContain(copy.priority.urgent);
    expect(text).toContain(copy.waitingLong);
    expect(text).toContain(copy.since(12));
    expect(text).toContain(ask.body);
    expect(text).toEqual(expect.arrayContaining(["/a/project", "/b/project"]));
    expect(text.filter((line) => line === "/a/project")).toHaveLength(1);
    expect(text.indexOf("Destination?")).toBeLessThan(text.indexOf("Review the result"));
    expect(text.indexOf("Review the result")).toBeLessThan(text.indexOf("Other project"));
    expect(text).not.toContain("Reviewed");
    const unavailable = screen!.root.find((node) => node.props.disabled && node.findAll(
      (child) => String(child.type) === "Text" && child.children.join("") === "Other project").length > 0);
    expect(unavailable.props.onPress).toBeUndefined();
    await press("Destination?");
    expect(inbox.openItem).toHaveBeenCalledExactlyOnceWith(inbox.pending[0]);
    expect(inbox.markReviewed).not.toHaveBeenCalled();
    await press(copy.markReviewed);
    expect(inbox.markReviewed).toHaveBeenCalledExactlyOnceWith(completion);
    expect(push).not.toHaveBeenCalled();
    await press(copy.processed);
    expect(texts()).toContain("Reviewed");
    expect(texts()).not.toContain(copy.markReviewed);
    expect(texts()).not.toContain(ask.body);
  });

  it("loads history only on an active page and keeps local records through gaps, retries, and legacy Hosts", async () => {
    inbox.history = [{ ...ask, title: "Local record" }];
    await render(false);
    await press(copy.history);
    expect(inbox.loadHistory).not.toHaveBeenCalled();
    await render();
    expect(inbox.loadHistory).toHaveBeenCalledTimes(1);
    inbox.historyStatus = "loading";
    await render();
    expect(texts()).toContain(copy.loadingHistory);
    inbox.historyStatus = "error";
    inbox.historyGap = true;
    await render();
    expect(texts()).toEqual(expect.arrayContaining([copy.historyError, copy.historyGap, "Local record"]));
    await press(copy.retryHistory);
    inbox.historyStatus = "ready";
    inbox.historyHasMore = true;
    await render();
    await press(copy.loadMoreHistory);
    expect(inbox.loadHistory).toHaveBeenCalledTimes(3);
    inbox.historyStatus = "unsupported";
    await render();
    expect(texts()).toContain(copy.legacyHistory);
    expect(texts()).not.toContain(copy.loadMoreHistory);
  });

  it("distinguishes disconnected, waiting for live data, and confirmed empty states", async () => {
    host.isConnected = false;
    host.connectionState = "reconnecting";
    await render();
    expect(texts()).not.toContain(copy.emptyPending);
    await press(DICTIONARIES.en.heroTitle);
    expect(selectTab).toHaveBeenCalledWith(3);
    await press(copy.retryConnection);
    expect(host.activate).toHaveBeenCalledOnce();
    host.isConnected = true;
    host.connectionState = "connected";
    host.state.hostSessionListFresh = false;
    await render();
    expect(texts()).toContain(copy.awaitingLive);
    expect(texts()).not.toContain(copy.emptyPending);
    host.state.hostSessionListFresh = true;
    inbox.notice = copy.unavailable;
    await render();
    expect(texts()).toContain(copy.emptyPending);
    await press(DICTIONARIES.en.close);
    expect(inbox.clearNotice).toHaveBeenCalledOnce();
    await press(copy.processed);
    expect(texts()).toContain(copy.emptyProcessed);
  });

  it("keeps the Current usage activation and tab bridge and renders real Todo and Goal projections", async () => {
    const target = { sessionId: "s", endpointId: "e", normalizedCwd: "/a", processGeneration: "g" };
    const key = JSON.stringify(Object.values(target));
    host.state.sessions.set("s", {
      id: "s", title: "session", cwd: "/a", runState: "idle", messageCount: 0, pendingMessageCount: 0,
      updatedAt: new Date().toISOString(), presentation: {
        revision: 1, role: "session", visibility: "session_list",
        control: { mode: "readonly", canPrompt: false, canSteer: false, canFollowUp: false, canAbort: false, canAnswerAsk: false, canPlan: false },
      },
    });
    host.state.activeSessionTargets.set("s", key);
    host.state.sessionExecutionSummaries.set(key, {
      target, revision: 1, backgroundJobs: [], todos: [], todoCounts: { done: 3, total: 7 }, goal: { status: "active", text: "Ship the feature" },
      teammate: { running: 0, total: 0, agents: [] },
    });
    await render(false);
    expect(host.fetchSessionUsage).not.toHaveBeenCalled();
    await render();
    expect(host.fetchSessionUsage).toHaveBeenCalledExactlyOnceWith("s");
    expect(texts()).toEqual(expect.arrayContaining([DICTIONARIES.en.heroTitle, "3 / 7", copy.goals, "Ship the feature"]));
    await press(DICTIONARIES.en.heroTitle);
    expect(selectTab).toHaveBeenCalledWith(0);
    expect(push).not.toHaveBeenCalled();
  });
});
