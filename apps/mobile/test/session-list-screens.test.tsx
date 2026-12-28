import React, { type ReactElement } from "react";
import TestRenderer, { act, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostSessionListOptions } from "@maestro-mobile/mobile-sdk";
import { sessionTargetKey, type HostSessionList, type HostSessionSummary, type WorkspaceWindowProjection } from "@maestro-mobile/shared";
import type { AppState } from "../src/app-state";
import { DICTIONARIES, I18nProvider } from "../src/i18n";

// Render the actual screens and hooks; only native primitives, the Host, and routing are adapters.
vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator", KeyboardAvoidingView: "KeyboardAvoidingView", Modal: "Modal",
  Text: "Text", TextInput: "TextInput", TouchableOpacity: "TouchableOpacity", View: "View",
  FlatList: ({ data, keyExtractor, renderItem, ListEmptyComponent, ListFooterComponent, ...props }: {
    data: unknown[];
    keyExtractor: (row: unknown) => string;
    renderItem: (info: { item: unknown }) => ReactElement;
    ListEmptyComponent?: ReactElement;
    ListFooterComponent?: ReactElement;
  }) => React.createElement("FlatList", props,
    data.length ? data.map((item) => <React.Fragment key={keyExtractor(item)}>{renderItem({ item })}</React.Fragment>) : ListEmptyComponent,
    ListFooterComponent),
  NativeModules: {}, Platform: { OS: "ios" },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: "SafeAreaView" }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: async () => "en" } }));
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
const observedAt = "2026-01-01T00:00:00.000Z";
const listHostSessions = vi.fn<(options: HostSessionListOptions) => Promise<HostSessionList>>();
const push = vi.fn();
const loadSessionHistory = vi.fn(() => new Promise<never>(() => {}));
const renderers: ReactTestRenderer[] = [];
const host = {
  state: {} as Pick<AppState, "connectionGeneration" | "hostSessionList" | "hostSessionListFresh" | "workspaceWindowProjections" | "executionProjectionsLoaded" | "sessionSummaryPatches">,
  isConnected: true, connectionState: "connected", supportsHerdrLaunch: false, listHostSessions, loadSessionHistory,
};

beforeEach(() => {
  host.isConnected = true;
  host.connectionState = "connected";
  host.state = {
    connectionGeneration: 1, hostSessionList: null, hostSessionListFresh: false,
    workspaceWindowProjections: new Map(), executionProjectionsLoaded: false, sessionSummaryPatches: new Map(),
  };
  listHostSessions.mockReset();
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

async function mount(screen: ReactElement) {
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = TestRenderer.create(<I18nProvider>{screen}</I18nProvider>); });
  renderers.push(renderer);
  return renderer;
}

async function update(renderer: ReactTestRenderer, screen: ReactElement) {
  await act(async () => { renderer.update(<I18nProvider>{screen}</I18nProvider>); });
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
  const button = nodes(renderer, "TouchableOpacity").find((node) => node.props.accessibilityLabel === label
    || node.findAll((child) => child.type === "Text" && child.children.join("") === label).length > 0);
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
