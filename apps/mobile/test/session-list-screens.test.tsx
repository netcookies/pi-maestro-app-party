import React, { type ReactElement } from "react";
import TestRenderer, { act, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostSessionListOptions } from "@maestro-mobile/mobile-sdk";
import { sessionTargetKey, type HostSessionList, type HostSessionSummary, type WorkspaceWindowProjection } from "@maestro-mobile/shared";
import type { HistoryHit, HistoryMatches, HistorySearch, SessionTargetIdentity } from "@maestro-mobile/shared";
import type { AppState } from "../src/app-state";
import { DICTIONARIES, I18nProvider } from "../src/i18n";
import { SessionPreferencesProvider } from "../src/session-preferences";
import { sessionListStrings } from "../src/session-list-strings";
import { MAX_AUTO_EMPTY_SESSION_PAGES } from "../src/host-session-pagination";
import { MAX_AUTO_EMPTY_MESSAGE_PAGES } from "../src/session-message-search";

// 挂载真实屏幕与 Hook，只替换原生组件、Host 与路由。
vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator", KeyboardAvoidingView: "KeyboardAvoidingView", Modal: "Modal",
  Text: "Text", TextInput: "TextInput", TouchableOpacity: "TouchableOpacity", View: "View",
  FlatList: ({ data, keyExtractor, renderItem, ListHeaderComponent, ListEmptyComponent, ListFooterComponent, ...props }: {
    data: unknown[];
    keyExtractor: (row: unknown) => string;
    renderItem: (info: { item: unknown }) => ReactElement;
    ListHeaderComponent?: ReactElement;
    ListEmptyComponent?: ReactElement;
    ListFooterComponent?: ReactElement;
  }) => React.createElement("FlatList", props,
    ListHeaderComponent,
    data.length ? data.map((item) => <React.Fragment key={keyExtractor(item)}>{renderItem({ item })}</React.Fragment>) : ListEmptyComponent,
    ListFooterComponent),
  NativeModules: {}, Platform: { OS: "ios" },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: "SafeAreaView" }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {
  getItem: async (key: string) => key.startsWith("maestro-mobile.session-preferences:") ? disk.get(key) ?? null : "en",
  setItem: async (key: string, value: string) => { disk.set(key, value); },
} }));
vi.mock("../src/theme", () => ({
  useTheme: () => ({ theme: new Proxy({}, { get: () => "#000000" }) }),
  MIUIX_RADIUS: {}, MIUIX_SPACE: {}, MIUIX_TYPE: {},
}));
vi.mock("../src/components/LineIcon", () => ({ LineIcon: "LineIcon" }));
vi.mock("../src/components/PulsingDot", () => ({ PulsingDot: "PulsingDot" }));
vi.mock("../src/components/HostSessionCard", () => ({ HostSessionCard: "HostSessionCard" }));
vi.mock("../src/store", () => ({ useHost: () => host }));
vi.mock("expo-router", () => ({ useRouter: () => ({ push }) }));

import HostSessionsScreen from "../app/(tabs)/host-sessions";
import MonitorScreen from "../app/(tabs)/monitor";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const t = DICTIONARIES.en;
const s = sessionListStrings.en;
const disk = new Map<string, string>();
const observedAt = "2026-01-01T00:00:00.000Z";
const listHostSessions = vi.fn<(options: HostSessionListOptions) => Promise<HostSessionList>>();
const searchMessages = vi.fn<(source: string | SessionTargetIdentity, query: HistorySearch, signal?: AbortSignal) => Promise<HistoryMatches>>();
const push = vi.fn();
const loadSessionHistory = vi.fn(() => new Promise<never>(() => {}));
const renderers: ReactTestRenderer[] = [];
const host = {
  state: {} as Pick<AppState, "connectionGeneration" | "hostSessionList" | "hostSessionListFresh" | "workspaceWindowProjections" | "executionProjectionsLoaded" | "sessionSummaryPatches" | "dialogs" | "planRequests">,
  hostUrl: "ws://host:4739/ws",
  isConnected: true, connectionState: "connected", supportsHerdrLaunch: false, supportsSessionWindows: false, listHostSessions, loadSessionHistory, searchMessages,
};

beforeEach(() => {
  disk.clear();
  host.isConnected = true;
  host.connectionState = "connected";
  host.supportsSessionWindows = false;
  host.state = {
    connectionGeneration: 1, hostSessionList: null, hostSessionListFresh: false,
    workspaceWindowProjections: new Map(), executionProjectionsLoaded: false, sessionSummaryPatches: new Map(), dialogs: [], planRequests: [],
  };
  listHostSessions.mockReset();
  searchMessages.mockReset();
  loadSessionHistory.mockClear();
  push.mockReset();
});

afterEach(async () => {
  await act(async () => { renderers.splice(0).forEach((renderer) => renderer.unmount()); });
  vi.useRealTimers();
});

function row(sessionId: string, runtimeStatus: HostSessionSummary["runtimeStatus"] = "idle", role: "session" | "monitor" = "session", endpointId = `${sessionId}-endpoint`): HostSessionSummary {
  const target = { sessionId, endpointId, normalizedCwd: "/work", processGeneration: "g1" };
  return {
    id: sessionId, sessionId, endpointId, target, targetKey: sessionTargetKey(target), runtimeStatus,
    title: sessionId, cwd: "/work", cwdName: "work", path: `/work/${sessionId}.jsonl`, updatedAt: observedAt, messageCount: 0,
    presentation: {
      role, visibility: role === "monitor" ? "monitor_tab" : "session_list", revision: 1,
      control: { mode: "readonly", canPrompt: false, canSteer: false, canFollowUp: false, canAbort: false, canAnswerAsk: false, canPlan: false },
    },
  };
}

function page(sessions: HostSessionSummary[], nextCursor?: string): HostSessionList {
  return { sessions, observedAt, ...(nextCursor ? { nextCursor, hasMore: true } : {}) };
}

function pendingPage() {
  let resolve!: (list: HostSessionList) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<HostSessionList>((success, fail) => { resolve = success; reject = fail; });
  return { promise, resolve, reject };
}

function withProviders(screen: ReactElement) {
  return <I18nProvider><SessionPreferencesProvider hostUrl={host.hostUrl}>{screen}</SessionPreferencesProvider></I18nProvider>;
}

async function mount(screen: ReactElement) {
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = TestRenderer.create(withProviders(screen)); });
  renderers.push(renderer);
  return renderer;
}

async function update(renderer: ReactTestRenderer, screen: ReactElement) {
  await act(async () => { renderer.update(withProviders(screen)); });
}

function nodes(renderer: ReactTestRenderer, type: string): ReactTestInstance[] {
  return renderer.root.findAll((node) => node.type === type);
}

function cards(renderer: ReactTestRenderer): HostSessionSummary[] {
  return nodes(renderer, "HostSessionCard").map((node) => node.props.session);
}

function text(renderer: ReactTestRenderer): string[] {
  return nodes(renderer, "Text").map((node) => node.children.join(""));
}

async function press(renderer: ReactTestRenderer, label: string) {
  const buttons = nodes(renderer, "TouchableOpacity");
  const button = buttons.find((node) => node.props.accessibilityLabel === label)
    ?? buttons.find((node) => node.findAll((child) => child.type === "Text" && child.children.join("") === label).length > 0);
  expect(button, `missing button ${label}`).toBeDefined();
  await act(async () => { button!.props.onPress(); });
}

function pressSession(renderer: ReactTestRenderer, index = 0) {
  const card = nodes(renderer, "HostSessionCard")[index];
  expect(card.props.opening).toBe(false);
  return act(async () => { card.props.onPress(); });
}

function endReached(renderer: ReactTestRenderer) {
  return act(async () => { nodes(renderer, "FlatList")[0].props.onEndReached(); });
}

function workspaceProjection(session: HostSessionSummary): WorkspaceWindowProjection {
  return {
    schemaVersion: 1, source: "workspace", scope: "workspace", target: { workspaceId: "work" },
    epoch: "workspace-generation", revision: 1, snapshot: true, observedAt,
    data: { windows: [{
      sessionId: session.sessionId, endpointId: session.endpointId, target: session.target, runtimeStatus: session.runtimeStatus,
      identity: { workspaceId: "work", ownerId: "owner", ownerNonce: "nonce", endpointId: "owner-endpoint" },
      status: "idle", lifecycle: "settled", workStatus: "idle", todos: [], attention: [], facets: [], presentation: session.presentation,
    }] },
  };
}

describe("scoped session list screens", () => {
  it("reuses only fresh default Current, keeps its pages, and fetches All independently", async () => {
    const first = row("current", "sleeping");
    const second = row("next");
    const history = row("archive", "history");
    const monitor = row("monitor", "idle", "monitor");
    host.state.hostSessionList = page([first, history, monitor], "current-next");
    host.state.hostSessionListFresh = true;
    listHostSessions.mockResolvedValueOnce(page([second])).mockResolvedValueOnce(page([history, monitor]));
    const renderer = await mount(<HostSessionsScreen />);
    expect(cards(renderer)).toEqual([first]);
    expect(listHostSessions).not.toHaveBeenCalled();

    await endReached(renderer);
    expect(listHostSessions).toHaveBeenNthCalledWith(1, { scope: "current", limit: 30, cursor: "current-next" });
    expect(cards(renderer)).toEqual([first, second]);
    host.state.hostSessionList = page([first]);
    await update(renderer, <HostSessionsScreen />);
    expect(cards(renderer)).toEqual([first, second]);

    await press(renderer, t.filterAll);
    expect(listHostSessions).toHaveBeenNthCalledWith(2, { limit: 30 });
    expect(cards(renderer)).toEqual([history]);
    await press(renderer, t.filterCurrent);
    expect(cards(renderer)).toEqual([first, second]);
    expect(listHostSessions).toHaveBeenCalledTimes(2);
  });

  it("starts cold Current with the bootstrap parameters, navigates from a fresh result synchronously, and ignores its late request", async () => {
    const pending = pendingPage();
    const first = { ...row("fresh"), model: "provider/model" };
    listHostSessions.mockReturnValueOnce(pending.promise);
    const renderer = await mount(<HostSessionsScreen />);
    expect(listHostSessions).toHaveBeenCalledExactlyOnceWith({ scope: "current", limit: 100 });
    expect(text(renderer)).toContain(t.loadingSessions);

    host.state.hostSessionList = page([first]);
    host.state.hostSessionListFresh = true;
    await update(renderer, <HostSessionsScreen />);
    await pressSession(renderer);
    expect(push).toHaveBeenCalledExactlyOnceWith({
      pathname: "/session", params: { id: first.sessionId, targetKey: first.targetKey, from: "sessions", model: first.model },
    });
    expect(loadSessionHistory).not.toHaveBeenCalled();

    await act(async () => { pending.resolve(page([row("late")])); });
    expect(cards(renderer)).toEqual([first]);
    expect(listHostSessions).toHaveBeenCalledTimes(1);
  });

  it("shows cache without authorizing it, fences an old connection, and recovers on explicit retry", async () => {
    const cached = row("cached");
    const fresh = row("new-live");
    const disconnectedRequest = pendingPage();
    host.state.hostSessionList = page([cached]);
    host.isConnected = false;
    host.connectionState = "reconnecting";
    listHostSessions.mockReturnValueOnce(disconnectedRequest.promise).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(page([fresh]));
    const renderer = await mount(<HostSessionsScreen />);
    expect(cards(renderer)).toEqual([cached]);
    await pressSession(renderer);
    expect(push).not.toHaveBeenCalled();
    expect(listHostSessions).not.toHaveBeenCalled();

    host.isConnected = true;
    host.connectionState = "connected";
    await update(renderer, <HostSessionsScreen />);
    await pressSession(renderer);
    expect(push).not.toHaveBeenCalled();
    expect(listHostSessions).toHaveBeenCalledExactlyOnceWith({ scope: "current", limit: 100 });

    host.state.connectionGeneration += 1;
    await update(renderer, <HostSessionsScreen />);
    await act(async () => { disconnectedRequest.resolve(page([row("old-live")])); });
    expect(cards(renderer)).toEqual([cached]);
    expect(text(renderer)).toContain(t.connectionError);
    await press(renderer, t.retry);
    expect(cards(renderer)).toEqual([fresh]);
    await pressSession(renderer);
    expect(push).toHaveBeenCalledWith({ pathname: "/session", params: { id: fresh.sessionId, targetKey: fresh.targetKey, from: "sessions" } });
    expect(listHostSessions.mock.calls.map(([options]) => options)).toEqual(Array(3).fill({ scope: "current", limit: 100 }));
  });

  it("does not apply an old All failure to Current or reuse its in-flight placeholder on reentry", async () => {
    const pending = pendingPage();
    const current = row("current");
    const archive = row("archive", "history");
    host.state.hostSessionList = page([current]);
    host.state.hostSessionListFresh = true;
    listHostSessions.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(page([archive]));
    const renderer = await mount(<HostSessionsScreen />);
    await press(renderer, t.filterAll);
    expect(cards(renderer)).toEqual([]);
    await press(renderer, t.filterCurrent);
    await act(async () => { pending.reject(new Error("late All")); });
    expect(cards(renderer)).toEqual([current]);
    expect(text(renderer)).not.toContain(t.connectionError);
    await press(renderer, t.filterAll);
    expect(cards(renderer)).toEqual([archive]);
    expect(listHostSessions.mock.calls).toEqual([[{ limit: 30 }], [{ limit: 30 }]]);
  });

  it("advances past a legacy Current page with only historical rows", async () => {
    const current = row("current");
    host.state.hostSessionList = page([row("old", "history")], "legacy-cursor");
    host.state.hostSessionListFresh = true;
    listHostSessions.mockResolvedValueOnce(page([current, row("other-old", "history")]));
    const renderer = await mount(<HostSessionsScreen />);
    expect(listHostSessions).toHaveBeenCalledExactlyOnceWith({ scope: "current", limit: 30, cursor: "legacy-cursor" });
    expect(cards(renderer)).toEqual([current]);
  });

  it("scopes debounced search and project filters without accepting stale filter errors", async () => {
    vi.useFakeTimers();
    const needle = row("needle");
    const initial = row("current");
    const oldSearch = pendingPage();
    host.state.hostSessionList = page([initial]);
    host.state.hostSessionListFresh = true;
    listHostSessions.mockReturnValueOnce(oldSearch.promise).mockResolvedValueOnce(page([needle])).mockResolvedValueOnce(page([needle]));
    const renderer = await mount(<HostSessionsScreen />);
    await press(renderer, t.searchPlaceholder);
    const changeSearch = async (query: string) => {
      await act(async () => { nodes(renderer, "TextInput")[0].props.onChangeText(query); });
      await act(async () => { vi.advanceTimersByTime(250); });
    };
    await changeSearch(" old ");
    await changeSearch(" needle ");
    await act(async () => { oldSearch.reject(new Error("stale search")); });
    expect(cards(renderer)).toEqual([needle]);
    expect(text(renderer)).not.toContain(t.connectionError);
    await press(renderer, t.filterSessions);
    await press(renderer, "/work");
    await press(renderer, t.apply);
    expect(listHostSessions.mock.calls).toEqual([
      [{ scope: "current", limit: 100, query: "old" }],
      [{ scope: "current", limit: 100, query: "needle" }],
      [{ scope: "current", limit: 100, query: "needle", cwd: "/work" }],
    ]);
  });

  it("only scans Monitor when active, resumes a legacy cursor, and opens the exact row without history fetch", async () => {
    const legacy = pendingPage();
    const live = row("monitor", "idle", "monitor");
    const withoutTarget = { ...row("legacy-monitor", "idle", "monitor"), target: undefined };
    listHostSessions.mockResolvedValueOnce(page([row("history", "history")], "mixed-next"))
      .mockReturnValueOnce(legacy.promise).mockResolvedValueOnce(page([row("ordinary"), withoutTarget, live]));
    const renderer = await mount(<MonitorScreen active={false} />);
    expect(listHostSessions).not.toHaveBeenCalled();
    await update(renderer, <MonitorScreen />);
    expect(listHostSessions.mock.calls).toEqual([[{ scope: "monitor", limit: 100 }], [{ scope: "monitor", limit: 100, cursor: "mixed-next" }]]);
    await update(renderer, <MonitorScreen active={false} />);
    await act(async () => { legacy.resolve(page([row("hidden-next")], "never-requested")); });
    expect(listHostSessions).toHaveBeenCalledTimes(2);
    await update(renderer, <MonitorScreen />);
    expect(listHostSessions).toHaveBeenNthCalledWith(3, { scope: "monitor", limit: 100, cursor: "mixed-next" });
    expect(cards(renderer)).toEqual([withoutTarget, live]);
    await pressSession(renderer);
    expect(push).not.toHaveBeenCalled();
    await pressSession(renderer, 1);
    expect(push).toHaveBeenCalledExactlyOnceWith({ pathname: "/session", params: { id: live.sessionId, targetKey: live.targetKey, from: "monitor" } });
    expect(loadSessionHistory).not.toHaveBeenCalled();
  });

  it("allows manual refresh even after a legacy Monitor list was empty", async () => {
    const monitored = row("monitor", "idle", "monitor");
    listHostSessions.mockResolvedValueOnce(page([])).mockResolvedValueOnce(page([monitored]));
    const renderer = await mount(<MonitorScreen />);
    expect(text(renderer)).toContain(t.noMonitorSessions);
    await act(async () => { nodes(renderer, "FlatList")[0].props.onRefresh(); });
    expect(cards(renderer)).toEqual([monitored]);
    expect(listHostSessions.mock.calls).toEqual(Array(2).fill([{ scope: "monitor", limit: 100 }]));
  });

  it("keeps a Monitor page on failure and retries the cursor without a request loop", async () => {
    const first = row("first", "idle", "monitor");
    const second = row("second", "idle", "monitor");
    listHostSessions.mockResolvedValueOnce(page([first], "cycle"))
      .mockResolvedValueOnce(page([second], "cycle")).mockResolvedValueOnce(page([second]));
    const renderer = await mount(<MonitorScreen />);
    expect(text(renderer)).toContain(t.connectionError);
    expect(cards(renderer)).toEqual([first]);
    expect(listHostSessions).toHaveBeenCalledTimes(2);
    await press(renderer, t.retry);
    expect(listHostSessions).toHaveBeenNthCalledWith(3, { scope: "monitor", limit: 100, cursor: "cycle" });
    expect(cards(renderer)).toEqual([first, second]);
    expect(text(renderer)).not.toContain(t.connectionError);
    expect(listHostSessions).toHaveBeenCalledTimes(3);
  });

  it("applies same-generation exact patches and removes an invalid target even from a delayed page", async () => {
    const removed = row("same", "idle", "session", "endpoint-a");
    const sibling = row("same", "idle", "session", "endpoint-b");
    const unknown = row("unknown", "idle", "monitor");
    const pending = pendingPage();
    host.state.hostSessionList = page([removed, sibling], "next");
    host.state.hostSessionListFresh = true;
    listHostSessions.mockReturnValueOnce(pending.promise);
    const renderer = await mount(<HostSessionsScreen />);
    await endReached(renderer);
    host.state.sessionSummaryPatches = new Map([
      [removed.targetKey!, { target: removed.target!, revision: 4, patch: { reset: true, runtimeStatus: "sleeping" } }],
      [sibling.targetKey!, { target: sibling.target!, revision: 3, patch: { runtimeStatus: "running", messageCount: 7 } }],
      [unknown.targetKey!, { target: unknown.target!, revision: 2, patch: { messageCount: 9 } }],
    ]);
    await update(renderer, <HostSessionsScreen />);
    expect(cards(renderer)).toEqual([{ ...sibling, runtimeStatus: "running", messageCount: 7, summaryRevision: 3 }]);
    await act(async () => { pending.resolve(page([removed, sibling])); });
    expect(cards(renderer)).toEqual([{ ...sibling, runtimeStatus: "running", messageCount: 7, summaryRevision: 3 }]);
    expect(listHostSessions).toHaveBeenCalledExactlyOnceWith({ scope: "current", limit: 30, cursor: "next" });
  });

  it("revalidates a startup list if a role moved before Current was visited", async () => {
    const moving = row("moving");
    host.state.hostSessionList = page([moving]);
    host.state.hostSessionListFresh = true;
    host.state.executionProjectionsLoaded = true;
    host.state.workspaceWindowProjections = new Map([["work", workspaceProjection(moving)]]);
    const pending = pendingPage();
    listHostSessions.mockReturnValueOnce(pending.promise);
    const renderer = await mount(<HostSessionsScreen active={false} />);
    const monitor = row("moving", "idle", "monitor");
    host.state.workspaceWindowProjections = new Map([["work", workspaceProjection(monitor)]]);
    await update(renderer, <HostSessionsScreen active={false} />);
    expect(listHostSessions).not.toHaveBeenCalled();
    await update(renderer, <HostSessionsScreen />);
    expect(listHostSessions).toHaveBeenCalledExactlyOnceWith({ scope: "current", limit: 100 });
    await pressSession(renderer);
    expect(push).not.toHaveBeenCalled();
    await act(async () => { pending.resolve(page([])); });
    expect(cards(renderer)).toEqual([]);
  });

  it("refreshes Current on a role move, not on unrelated Monitor telemetry or initial projection hydration", async () => {
    const moving = row("moving");
    const monitorOnly = row("monitor", "idle", "monitor");
    host.state.hostSessionList = page([moving]);
    host.state.hostSessionListFresh = true;
    listHostSessions.mockResolvedValueOnce(page([]));
    const renderer = await mount(<HostSessionsScreen />);
    const initialProjection = workspaceProjection(moving);
    host.state.workspaceWindowProjections = new Map([["work", initialProjection]]);
    host.state.executionProjectionsLoaded = true;
    await update(renderer, <HostSessionsScreen />);
    host.state.workspaceWindowProjections = new Map([["monitor-owner", workspaceProjection(monitorOnly)], ["work", initialProjection]]);
    await update(renderer, <HostSessionsScreen />);
    expect(listHostSessions).not.toHaveBeenCalled();

    const monitorPresentation = { ...monitorOnly.presentation!, revision: 2 };
    host.state.workspaceWindowProjections = new Map([["work", workspaceProjection({ ...moving, presentation: monitorPresentation })]]);
    await update(renderer, <HostSessionsScreen />);
    expect(listHostSessions).toHaveBeenCalledExactlyOnceWith({ scope: "current", limit: 100 });
    expect(cards(renderer)).toEqual([]);
  });
});

function seed(sessions: HostSessionSummary[], nextCursor?: string) {
  host.state.hostSessionList = page(sessions, nextCursor);
  host.state.hostSessionListFresh = true;
}

function findCard(renderer: ReactTestRenderer, session: HostSessionSummary) {
  return nodes(renderer, "HostSessionCard").find((node) => node.props.session.endpointId === session.endpointId)!;
}

async function input(renderer: ReactTestRenderer, label: string, value: string) {
  const field = nodes(renderer, "TextInput").find((node) => node.props.accessibilityLabel === label);
  expect(field, `missing text input ${label}`).toBeDefined();
  await act(async () => { field!.props.onChangeText(value); });
}

function historyHit(session: HostSessionSummary, index: number, text: string): HistoryHit {
  return { target: session.target!, anchor: { generation: "file-g", index, itemId: `msg-${index}` }, kind: "assistant", text };
}

function withCwd(session: HostSessionSummary, cwd: string): HostSessionSummary {
  const target = { ...session.target!, normalizedCwd: cwd };
  return { ...session, cwd, target, targetKey: sessionTargetKey(target) };
}

describe("session list management", () => {
  it("pins and aliases exact siblings, marks unread without changing read progress, remembers density and project collapse", async () => {
    const first = row("same", "idle", "session", "endpoint-a");
    const sibling = row("same", "idle", "session", "endpoint-b");
    const lead = withCwd(row("newer"), "/other/work");
    seed([lead, first, sibling]);
    listHostSessions.mockResolvedValue(page([lead, first, sibling]));
    const renderer = await mount(<HostSessionsScreen />);

    await act(async () => { findCard(renderer, sibling).props.controls.onOptions(); });
    await press(renderer, s.alias);
    await input(renderer, s.alias, "  Sprint note  ");
    await press(renderer, t.apply);
    expect(findCard(renderer, sibling).props.item.title).toBe("Sprint note");
    expect(findCard(renderer, first).props.item.title).toBe(first.title);
    await act(async () => { findCard(renderer, sibling).props.controls.onPin(); });
    expect(cards(renderer)).toEqual([sibling, first, lead]);
    await act(async () => { findCard(renderer, sibling).props.controls.onOptions(); });
    await press(renderer, s.markUnread);
    await press(renderer, s.unread);
    expect(cards(renderer)).toEqual([sibling]);
    await pressSession(renderer);
    expect(findCard(renderer, sibling).props.item.local.lastViewedAt).toEqual(expect.any(Number));
    expect(findCard(renderer, sibling).props.item.local.readProgress).toBeUndefined();
    expect(findCard(renderer, sibling).props.item.unread).toBe(true);

    await press(renderer, t.filterCurrent);
    await press(renderer, `${s.projectOptions}: /other/work`);
    await press(renderer, s.pinProject);
    expect(cards(renderer)).toEqual([lead, sibling, first]);
    await press(renderer, `${s.collapse}: /other/work`);
    expect(cards(renderer)).toEqual([sibling, first]);
    await press(renderer, t.filterSessions);
    await press(renderer, s.compact);
    await press(renderer, s.sorting.lastViewed);
    await press(renderer, t.apply);
    expect(findCard(renderer, sibling).props.compact).toBe(true);

    await act(async () => { renderer.unmount(); });
    renderers.splice(renderers.indexOf(renderer), 1);
    const restored = await mount(<HostSessionsScreen />);
    expect(cards(restored)).toEqual([sibling, first]);
    expect(findCard(restored, sibling).props.item.title).toBe("Sprint note");
    expect(findCard(restored, sibling).props.compact).toBe(true);
    await press(restored, `${s.expand}: /other/work`);
    expect(cards(restored)).toEqual([lead, sibling, first]);
  });

  it("archives and mutes locally without hiding an exact pending decision even in a collapsed project, and undoes archive", async () => {
    const decision = row("same", "idle", "session", "decision");
    const sibling = row("same", "idle", "session", "sibling");
    const review = row("review");
    seed([sibling, decision, review]);
    host.state.dialogs = [{ status: "pending", receivedAt: 1, target: decision.target, request: { id: "ask", sessionId: decision.id, method: "confirm" } }];
    host.state.planRequests = [{
      status: "pending", receivedAt: 1, target: review.target!, sessionId: review.sessionId,
      request: { type: "desktop_plan_request", requestId: "plan", kind: "review", cwd: review.cwd, sessionId: review.sessionId, operationId: 1,
        mode: "plan", markdown: "Plan", revision: 1, pathLabel: "Plan", availableActions: [], decisionDocuments: [], drafts: [] },
    }];
    listHostSessions.mockResolvedValue(page([sibling, decision, review]));
    const renderer = await mount(<HostSessionsScreen />);
    await act(async () => { findCard(renderer, decision).props.controls.onArchive(); });
    expect(cards(renderer)).toEqual([decision, review, sibling]);
    await act(async () => { findCard(renderer, review).props.controls.onArchive(); });
    await act(async () => { findCard(renderer, decision).props.controls.onOptions(); });
    await press(renderer, s.muteSession);
    await press(renderer, `${s.projectOptions}: /work`);
    await press(renderer, s.muteProject);
    await press(renderer, `${s.collapse}: /work`);
    expect(cards(renderer)).toEqual([decision, review]);
    expect(findCard(renderer, decision).props.item).toMatchObject({ pending: true, muted: true, local: { archived: true, muted: true } });
    expect(findCard(renderer, review).props.item).toMatchObject({ pending: true, muted: true, local: { archived: true } });
    expect(host.state.dialogs[0]!.status).toBe("pending");
    expect(host.state.planRequests[0]!.status).toBe("pending");

    await press(renderer, `${s.expand}: /work`);
    host.state.dialogs = [];
    host.state.planRequests = [];
    await update(renderer, <HostSessionsScreen />);
    expect(cards(renderer)).toEqual([sibling]);
    await press(renderer, s.archived);
    expect(cards(renderer)).toEqual([decision, review]);
    await press(renderer, s.undo);
    expect(cards(renderer)).toEqual([decision]);
    await act(async () => { findCard(renderer, decision).props.controls.onOptions(); });
    await press(renderer, s.restoreSession);
    expect(text(renderer)).toContain(s.noArchived);
    await press(renderer, t.filterCurrent);
    expect(cards(renderer)).toEqual([sibling, decision, review]);
    expect(listHostSessions).toHaveBeenCalledExactlyOnceWith({ limit: 30 });
    expect(push).not.toHaveBeenCalled();
  });

  it("advances a sparse local view only a bounded number of empty pages at a time, with no false empty state", async () => {
    seed([]);
    for (let i = 0; i <= MAX_AUTO_EMPTY_SESSION_PAGES; i++) {
      listHostSessions.mockResolvedValueOnce(page([row(`read-${i}`)], `page-${i}`));
    }
    const unread = { ...row("later"), messageCount: 1, lastMessage: "Latest preview" };
    listHostSessions.mockResolvedValueOnce(page([unread]));
    const renderer = await mount(<HostSessionsScreen />);
    await press(renderer, s.unread);
    expect(cards(renderer)).toEqual([]);
    expect(listHostSessions).toHaveBeenCalledTimes(MAX_AUTO_EMPTY_SESSION_PAGES + 1);
    expect(text(renderer)).not.toContain(s.noUnread);
    await press(renderer, s.moreSessions);
    expect(listHostSessions).toHaveBeenLastCalledWith({ limit: 30, cursor: `page-${MAX_AUTO_EMPTY_SESSION_PAGES}` });
    expect(cards(renderer)).toEqual([unread]);
  });

  it("finds an archived session on a later page and applies its pin across pages when restored", async () => {
    const late = row("later");
    const ordinary = row("ordinary");
    seed([late]);
    listHostSessions.mockResolvedValueOnce(page([ordinary], "continue")).mockResolvedValueOnce(page([late]));
    const renderer = await mount(<HostSessionsScreen />);
    await act(async () => { findCard(renderer, late).props.controls.onPin(); });
    await act(async () => { findCard(renderer, late).props.controls.onArchive(); });
    await press(renderer, t.filterAll);
    expect(cards(renderer)).toEqual([ordinary]);
    await press(renderer, s.archived);
    expect(cards(renderer)).toEqual([late]);
    expect(listHostSessions).toHaveBeenLastCalledWith({ limit: 30, cursor: "continue" });
    await press(renderer, s.undo);
    await press(renderer, t.filterAll);
    expect(cards(renderer)).toEqual([late, ordinary]);
    expect(listHostSessions).toHaveBeenCalledTimes(2);
  });

  it("does not expose project message search on a legacy Host or infer a target from an old card", async () => {
    const legacy = { ...row("legacy"), target: undefined };
    seed([legacy]);
    const renderer = await mount(<HostSessionsScreen />);
    expect(nodes(renderer, "TouchableOpacity").some((node) => node.props.accessibilityLabel === s.searchMessages)).toBe(false);
    expect(findCard(renderer, legacy).props.controls).toBeUndefined();
    await pressSession(renderer);
    expect(push).not.toHaveBeenCalled();
    expect(searchMessages).not.toHaveBeenCalled();
  });
});

describe("session list full-text search", () => {
  it("requires a known project, advances empty results, and routes exact sibling hits using their unchanged anchors", async () => {
    const first = row("same", "idle", "session", "first-endpoint");
    const sibling = row("same", "idle", "session", "second-endpoint");
    seed([first, withCwd(row("other"), "/other")]);
    host.supportsSessionWindows = true;
    const hit1 = historyHit(first, 7, "First snippet");
    const hit2 = historyHit(sibling, 7, "Second snippet");
    searchMessages.mockResolvedValueOnce({ matches: [], nextCursor: "scan" })
      .mockResolvedValueOnce({ matches: [hit1], nextCursor: "more" })
      .mockResolvedValueOnce({ matches: [hit1, hit2] });
    const renderer = await mount(<HostSessionsScreen />);
    await press(renderer, s.searchMessages);
    await input(renderer, s.messageKeyword, "  needle  ");
    await press(renderer, s.searchButton);
    expect(searchMessages).not.toHaveBeenCalled();
    await press(renderer, s.chooseProject);
    await press(renderer, "/work");
    await press(renderer, s.searchButton);
    const signal = searchMessages.mock.calls[0]![2];
    expect(searchMessages.mock.calls).toEqual([
      ["/work", { keyword: "needle" }, signal], ["/work", { keyword: "needle", cursor: "scan" }, signal],
    ]);
    expect(text(renderer)).toContain(hit1.text);
    await press(renderer, s.moreMessageHits);
    expect(searchMessages).toHaveBeenLastCalledWith("/work", { keyword: "needle", cursor: "more" }, expect.any(AbortSignal));
    expect(text(renderer).filter((value) => value === hit1.text)).toHaveLength(1);
    await press(renderer, hit2.text);
    expect(push).toHaveBeenCalledExactlyOnceWith({ pathname: "/session", params: {
      id: sibling.sessionId, targetKey: sibling.targetKey, anchor: JSON.stringify(hit2.anchor), from: "sessions",
    } });
    expect(loadSessionHistory).not.toHaveBeenCalled();
  });

  it("does not replace a changed keyword's results with a late reply from its cancelled request", async () => {
    const project = row("project");
    seed([project]);
    host.supportsSessionWindows = true;
    let resolve!: (value: HistoryMatches) => void;
    searchMessages.mockReturnValueOnce(new Promise((done) => { resolve = done; }))
      .mockResolvedValueOnce({ matches: [historyHit(project, 2, "New hit")] });
    const renderer = await mount(<HostSessionsScreen />);
    await press(renderer, s.searchMessages);
    await input(renderer, s.messageKeyword, "old keyword");
    await press(renderer, s.searchButton);
    const firstSignal = searchMessages.mock.calls[0]![2]!;
    await input(renderer, s.messageKeyword, "new keyword");
    expect(firstSignal.aborted).toBe(true);
    await press(renderer, s.searchButton);
    await act(async () => { resolve({ matches: [historyHit(project, 1, "Old hit")] }); });
    expect(text(renderer)).toContain("New hit");
    expect(text(renderer)).not.toContain("Old hit");
    expect(searchMessages).toHaveBeenLastCalledWith("/work", { keyword: "new keyword" }, expect.any(AbortSignal));
  });

  it("honors the empty-search budget and aborts in-flight work when the connection generation changes", async () => {
    const session = row("one");
    seed([session]);
    host.supportsSessionWindows = true;
    for (let i = 0; i < MAX_AUTO_EMPTY_MESSAGE_PAGES; i++) {
      searchMessages.mockResolvedValueOnce({ matches: [], nextCursor: `scan-${i}` });
    }
    let resolve!: (result: HistoryMatches) => void;
    searchMessages.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    const renderer = await mount(<HostSessionsScreen />);
    await press(renderer, s.searchMessages);
    await input(renderer, s.messageKeyword, "needle");
    await press(renderer, s.searchButton);
    expect(searchMessages).toHaveBeenCalledTimes(MAX_AUTO_EMPTY_MESSAGE_PAGES);
    expect(text(renderer)).not.toContain(s.noMessageHits);
    await press(renderer, s.moreMessageHits);
    const signal = searchMessages.mock.calls.at(-1)![2]!;
    expect(signal.aborted).toBe(false);
    host.state.connectionGeneration++;
    await update(renderer, <HostSessionsScreen />);
    expect(signal.aborted).toBe(true);
    await act(async () => { resolve({ matches: [historyHit(session, 0, "Stale hit")] }); });
    expect(text(renderer)).not.toContain("Stale hit");
    expect(push).not.toHaveBeenCalled();
  });
});
