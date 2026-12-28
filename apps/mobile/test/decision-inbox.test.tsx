import React from "react";
import TestRenderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionTargetKey, type NotificationHistory, type NotificationRecord, type SessionState, type SessionTargetIdentity } from "@maestro-mobile/shared";
import type { HostStoreValue } from "../src/store";
import type { DialogEntry } from "../src/extension-ui-queue";
import type { InboxNotificationIntent } from "../src/notifications";
import type { InboxNotificationPointer } from "../src/notification-inbox";
import { createInitialState, reduceEvent } from "../src/app-state";

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const mock = vi.hoisted(() => ({
  host: null as unknown as HostStoreValue,
  appState: { currentState: "active", addEventListener: vi.fn((_event: string, _listener: (state: string) => void) => ({ remove() {} })) },
  router: { push: vi.fn(), navigate: vi.fn() },
  getHistory: vi.fn<HostStoreValue["getNotificationHistory"]>(),
  answer: vi.fn<HostStoreValue["answerDialog"]>(() => true),
  delivery: vi.fn((_options: { banner: { pointer: InboxNotificationPointer; type: string; body: string }; stillCurrent(): boolean; canReply(): boolean }) => Promise.resolve()),
  response: undefined as ((intent: InboxNotificationIntent, id: string) => void) | undefined,
  muteSession: false,
  projectMute: false,
}));

vi.mock("react-native", () => ({ AppState: mock.appState }));
vi.mock("expo-router", () => ({ useRouter: () => mock.router, useRootNavigationState: () => ({ key: "root" }) }));
vi.mock("../src/store", () => ({ useHost: () => mock.host }));
vi.mock("../src/i18n", () => ({ useI18n: () => ({ lang: "en" }) }));
vi.mock("../src/session-preferences", () => {
  const prefs = { ready: true, getSession: () => ({ muted: mock.muteSession, archived: true }), getProject: () => ({ muted: mock.projectMute }) };
  return { useSessionPreferences: () => prefs };
});
vi.mock("../src/notifications", () => {
  const settings = { ready: true, askEnabled: true, settledEnabled: true, failureEnabled: true, waitEnabled: true, quietDesktop: true };
  return {
    useNotificationSettings: () => settings, getNotificationSettings: () => settings,
    deliverInboxNotification: mock.delivery, emitInAppBanner: vi.fn(), supportsAuthenticatedQuickReply: () => true,
    subscribeInboxNotificationResponses: (listen: typeof mock.response) => { mock.response = listen; return () => { mock.response = undefined; }; },
  };
});
vi.mock("../src/components/InboxQuickReply", () => ({ InboxQuickReply: () => null }));

import { InboxQuickReply } from "../src/components/InboxQuickReply";
import { DecisionInboxProvider, useDecisionInbox } from "../src/decision-inbox";
import { inboxNotificationPointer } from "../src/notification-inbox";

const target: SessionTargetIdentity = { sessionId: "session", endpointId: "endpoint", normalizedCwd: "/work", processGeneration: "process" };
const sibling: SessionTargetIdentity = { ...target, endpointId: "sibling" };
const trees: ReactTestRenderer[] = [];
const sampleTime = Date.parse("2026-11-01T00:00:00Z");
const hostInstance = "de17f713-74df-481d-a224-11efe7a708a1";
const saved = (events: NotificationRecord[] = [], fields: Partial<NotificationHistory> = {}): NotificationHistory => ({
  instanceId: hostInstance, through: 100, gap: false, events, hasMore: false, ...fields,
});

function wire(overrides: Partial<NotificationRecord> = {}): NotificationRecord {
  return { type: "notification_event", eventId: "event-a", dedupeKey: "event-a", seq: 15, instanceId: hostInstance, target,
    sessionId: target.sessionId, requestId: "req", kind: "ask_pending", occurredAt: new Date(Date.now()).toISOString(),
    title: "Question", body: "Private context", ...overrides };
}
function dialog(overrides: Partial<DialogEntry> = {}): DialogEntry {
  return { status: "pending", target, receivedAt: Date.now(), request: { id: "req", sessionId: target.sessionId, method: "input", quickReply: "plain_text" }, ...overrides };
}
function host(args: Partial<HostStoreValue> = {}) {
  const state = createInitialState();
  return { state: { ...state, hostSessionListFresh: true, connectionGeneration: 1,
    hostSessionList: { observedAt: new Date(Date.now()).toISOString(), sessions: [target, sibling].map((identity) => ({
      id: identity.sessionId, target: identity, sessionId: identity.sessionId, endpointId: identity.endpointId,
      cwd: identity.normalizedCwd, cwdName: "work", path: "", title: "Session", runtimeStatus: "idle", messageCount: 1, updatedAt: "",
    })) } }, hostUrl: "ws://host-a/ws", token: "a", notificationEvents: [],
    connectionState: "connected", supportsNotificationHistory: true, isConnected: true,
    getNotificationHistory: mock.getHistory, answerDialog: mock.answer, ...args,
  } as HostStoreValue;
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(sampleTime);
  mock.getHistory.mockReset().mockResolvedValue(saved());
  mock.answer.mockClear();
  mock.delivery.mockClear();
  mock.router.push.mockClear();
  mock.router.navigate.mockClear();
  mock.appState.currentState = "active";
  mock.appState.addEventListener.mockClear();
  mock.muteSession = false;
  mock.projectMute = false;
  mock.host = host();
});
afterEach(async () => {
  await act(async () => { for (const renderer of trees.splice(0)) renderer.unmount(); });
  vi.useRealTimers();
});

async function mount() {
  let value!: ReturnType<typeof useDecisionInbox>;
  function Probe() { value = useDecisionInbox(); return null; }
  const tree = () => <DecisionInboxProvider><Probe /></DecisionInboxProvider>;
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = TestRenderer.create(tree()); });
  trees.push(renderer);
  return {
    get inbox() { return value; },
    get composer() { return renderer.root.findAllByType(InboxQuickReply).at(0); },
    async update(next: Partial<HostStoreValue>) { mock.host = { ...mock.host, ...next }; await act(async () => { renderer.update(tree()); }); },
  };
}

function livePointer(call = 0): InboxNotificationPointer {
  return mock.delivery.mock.calls[call][0].banner.pointer;
}

async function respond(action: InboxNotificationIntent["action"], pointer: InboxNotificationPointer, liveResponse = true) {
  await act(async () => { mock.response?.({ action, pointer, liveResponse }, pointer.ticket); });
}

function outcome(kind: "agent_settled" | "session_error", seq: number, overrides: Partial<NotificationRecord> = {}) {
  const eventId = kind === "session_error" ? `${hostInstance}:${seq - 1}:session_error` : `outcome-${seq}`;
  return wire({ kind, seq, eventId, dedupeKey: eventId, requestId: undefined, ...overrides });
}

async function enterAppState(state: string) {
  mock.appState.currentState = state;
  await act(async () => { mock.appState.addEventListener.mock.lastCall?.[1](state); });
}

describe("DecisionInboxProvider", () => {
  it("冷历史点击回收件箱提示已处理，不打开同一目标的新 Ask", async () => {
    const old = wire({ requestId: "resolved-request" });
    mock.getHistory.mockResolvedValue(saved([old]));
    mock.host.state.dialogs = [dialog()];
    const app = await mount();
    expect(app.inbox.history).toHaveLength(1);
    expect(app.inbox.pending).toMatchObject([{ requestId: "req" }]);
    expect(mock.delivery).not.toHaveBeenCalled();
    await respond("unlock", inboxNotificationPointer("inbox-ab-1", old), false);
    expect(app.composer).toBeUndefined();
    expect(mock.router.push).not.toHaveBeenCalled();
    expect(mock.router.navigate).toHaveBeenCalledExactlyOnceWith({ pathname: "/", params: { tab: "workbench" } });
    expect(app.inbox.notice).toMatch(/already been handled/i);
    expect(mock.getHistory.mock.calls[1].slice(0, 2)).toEqual([old.seq - 1, old.instanceId]);
    expect(mock.answer).not.toHaveBeenCalled();
    await act(async () => app.inbox.clearNotice());
    expect(app.inbox.notice).toBeNull();
  });

  it("实时横幅、系统通知和已处理卡都不会将已清除请求的点击降级到后继 Ask", async () => {
    const app = await mount();
    await app.update({ notificationEvents: [wire()], state: { ...mock.host.state, dialogs: [dialog()] } });
    const pointer = livePointer();
    await app.update({ state: { ...mock.host.state, dialogs: [dialog({ request: { ...dialog().request, id: "next" } })] } });
    expect(app.inbox.processed).toMatchObject([{ requestId: "req" }]);
    await act(async () => app.inbox.openBanner(pointer));
    await respond("unlock", pointer);
    await act(async () => app.inbox.openItem(app.inbox.processed[0]));
    expect(mock.router.push).not.toHaveBeenCalled();
    expect(app.inbox.notice).toMatch(/already been handled/i);
    expect(app.inbox.pending).toMatchObject([{ requestId: "next" }]);
    expect(app.composer).toBeUndefined();
    expect(mock.answer).not.toHaveBeenCalled();
  });

  it("冷启动序号相同但 Host 实例已更换时只回工作台", async () => {
    const old = wire();
    const app = await mount();
    const other = "de17f713-74df-481d-a224-11efe7a708a2";
    mock.getHistory.mockResolvedValueOnce(saved([wire({ instanceId: other, target: sibling })], { instanceId: other }));
    await respond("open", inboxNotificationPointer("inbox-ab-2", old), false);
    expect(mock.router.push).not.toHaveBeenCalled();
    expect(mock.router.navigate).toHaveBeenCalledExactlyOnceWith({ pathname: "/", params: { tab: "workbench" } });
    expect(mock.answer).not.toHaveBeenCalled();
  });

  it("并发补拉单飞；保留游标、重连恢复并丢弃晚到的旧 Host 结果", async () => {
    let resolve!: (page: NotificationHistory) => void;
    mock.getHistory.mockImplementationOnce(() => new Promise((accept) => { resolve = accept; }));
    const app = await mount();
    await act(async () => { app.inbox.loadHistory(); app.inbox.loadHistory(); });
    expect(mock.getHistory).toHaveBeenCalledTimes(1);
    const oldSignal = mock.getHistory.mock.calls[0][2];
    const newer = wire({ instanceId: "de17f713-74df-481d-a224-11efe7a708a2", eventId: "event-b", requestId: undefined });
    mock.getHistory.mockResolvedValueOnce(saved([newer], { instanceId: "de17f713-74df-481d-a224-11efe7a708a2", through: 30 }));
    await app.update({ hostUrl: "ws://host-b/ws", token: "b", state: { ...mock.host.state, connectionGeneration: 2 } });
    expect(oldSignal?.aborted).toBe(true);
    await act(async () => { resolve(saved([wire()])); });
    expect(app.inbox.history.map((item) => item.key)).toEqual([JSON.stringify(["de17f713-74df-481d-a224-11efe7a708a2", "event-b"])]);
    mock.getHistory.mockResolvedValueOnce(saved([], { instanceId: "de17f713-74df-481d-a224-11efe7a708a2", through: 31 }));
    await app.update({ isConnected: false, connectionState: "reconnecting" });
    await app.update({ isConnected: true, connectionState: "connected", state: { ...mock.host.state, connectionGeneration: 3 } });
    expect(mock.getHistory.mock.lastCall?.slice(0, 2)).toEqual([30, "de17f713-74df-481d-a224-11efe7a708a2"]);
    expect(mock.answer).not.toHaveBeenCalled();
  });

  it("只在实时解锁且可信 Ask 仍待处理时允许前台手动回复；重复操作仅受理一次", async () => {
    const app = await mount();
    const ask = dialog();
    await app.update({ notificationEvents: [wire()], state: { ...mock.host.state, dialogs: [ask] } });
    expect(mock.delivery).toHaveBeenCalledTimes(1);
    expect(mock.delivery.mock.calls[0][0].canReply()).toBe(true);
    const pointer = livePointer();
    await respond("unlock", pointer);
    expect(mock.answer).not.toHaveBeenCalled();
    const send = app.composer?.props.send;
    expect(send).toBeTypeOf("function");
    await act(async () => { send("first answer"); send("duplicate answer"); });
    expect(mock.answer).toHaveBeenCalledExactlyOnceWith("req", "first answer", { target, connectionGeneration: 1, receivedAt: ask.receivedAt });
    await respond("unlock", pointer);
    expect(app.composer).toBeUndefined();
    expect(mock.answer).toHaveBeenCalledTimes(1);
  });

  it("并发通知回复只使用当前前台输入卡和其精确请求", async () => {
    const app = await mount();
    const first = dialog();
    const second = dialog({ request: { ...first.request, id: "req-2" }, target: sibling });
    await app.update({ notificationEvents: [wire(), wire({ seq: 16, eventId: "event-b", dedupeKey: "event-b", requestId: "req-2", target: sibling })],
      state: { ...mock.host.state, dialogs: [first, second] } });
    await respond("unlock", livePointer(0));
    const oldSend = app.composer?.props.send;
    expect(oldSend).toBeTypeOf("function");
    await respond("unlock", livePointer(1));
    const send = app.composer?.props.send;
    expect(send).toBeTypeOf("function");
    await act(async () => { oldSend("first reply from dismissed card"); send("second reply"); });
    expect(mock.answer).toHaveBeenCalledExactlyOnceWith("req-2", "second reply", { target: sibling, connectionGeneration: 1, receivedAt: second.receivedAt });
  });

  it("快速回复在过期、切换 Host 或同 ID sibling 替换后不会发送", async () => {
    const app = await mount();
    const ask = dialog({ request: { ...dialog().request, timeout: 1000 } });
    await app.update({ notificationEvents: [wire()], state: { ...mock.host.state, dialogs: [ask] } });
    await respond("unlock", livePointer());
    const send = app.composer?.props.send;
    expect(send).toBeTypeOf("function");
    vi.setSystemTime(sampleTime + 1000);
    await app.update({ state: { ...mock.host.state, dialogs: [dialog({ target: sibling })] } });
    await act(async () => { send("stale response"); });
    expect(mock.answer).not.toHaveBeenCalled();
    await app.update({ hostUrl: "ws://new-host/ws", token: "new", state: { ...mock.host.state, connectionGeneration: 2 } });
    expect(app.composer).toBeUndefined();
  });

  it("旧 Host 保留待办并对新 Ask 提醒，没有历史 RPC/快捷输入；已处理不声称审批成功", async () => {
    mock.host = host({ supportsNotificationHistory: false });
    const app = await mount();
    await app.update({ state: { ...mock.host.state, dialogs: [dialog({ request: { id: "old", sessionId: "session", method: "input" } })] } });
    expect(app.inbox.historyStatus).toBe("unsupported");
    expect(mock.getHistory).not.toHaveBeenCalled();
    expect(mock.delivery).toHaveBeenCalledTimes(1);
    expect(mock.delivery.mock.calls[0][0].canReply()).toBe(false);
    expect(app.inbox.pending).toMatchObject([{ requestId: "old", kind: "ask" }]);
    await respond("open", livePointer());
    expect(mock.router.push).toHaveBeenCalledExactlyOnceWith({ pathname: "/session", params: {
      id: "session", targetKey: sessionTargetKey(target), requestId: "old", from: "workbench",
    } });
    await app.update({ state: { ...mock.host.state, dialogs: [] } });
    expect(app.inbox.processed).toMatchObject([{ requestId: "old", kind: "ask" }]);
    expect(mock.answer).not.toHaveBeenCalled();
  });

  it("同目标失败不被其后到达的 completion 遮住；同 ID sibling 的完成不受影响", async () => {
    const app = await mount();
    const failure = outcome("session_error", 20, { body: "Provider aborted this turn" });
    const complete = outcome("agent_settled", 21, { occurredAt: new Date(sampleTime + 100).toISOString() });
    const siblingComplete = outcome("agent_settled", 22, { target: sibling });
    await app.update({ notificationEvents: [failure] });
    await app.update({ notificationEvents: [failure, complete, siblingComplete] });
    expect(app.inbox.pending).toMatchObject([{ kind: "failure", target, body: failure.body, reviewable: true }, { kind: "complete", target: sibling }]);
    expect(mock.delivery.mock.calls.map(([{ banner }]) => banner.type)).toEqual(["error", "settled"]);
    await act(async () => app.inbox.markReviewed(app.inbox.pending[0]));
    expect(app.inbox.pending).toMatchObject([{ kind: "complete", target: sibling }]);
    expect(app.inbox.processed).toMatchObject([{ kind: "failure", body: failure.body, reviewable: false }]);

    const targetKey = sessionTargetKey(target);
    vi.setSystemTime(sampleTime + 1_000);
    await app.update({ state: { ...mock.host.state, sessionSummaryPatches: new Map([[targetKey,
      { target, revision: 1, patch: { runtimeStatus: "running", activeSince: new Date(Date.now()).toISOString() } },
    ]]) } });
    vi.setSystemTime(sampleTime + 2_000);
    const nextCompletion = outcome("agent_settled", 23);
    await app.update({ notificationEvents: [failure, complete, siblingComplete, nextCompletion],
      state: { ...mock.host.state, sessionSummaryPatches: new Map([[targetKey,
        { target, revision: 2, patch: { runtimeStatus: "idle", activeSince: null } },
      ]]) } });
    expect(app.inbox.pending.map(({ kind, target }) => [kind, target])).toEqual([["complete", sibling], ["complete", target]]);
    expect(mock.delivery.mock.calls.map(([{ banner }]) => banner.type)).toEqual(["error", "settled", "settled"]);
    const delivery = mock.delivery.mock.lastCall![0];
    expect(delivery.stillCurrent()).toBe(true);

    const lateFailure = outcome("session_error", 25, { body: "Model response failed" });
    await app.update({ notificationEvents: [failure, complete, siblingComplete, nextCompletion, lateFailure] });
    expect(delivery.stillCurrent()).toBe(false);
    expect(app.inbox.pending).toMatchObject([{ kind: "failure", target, body: lateFailure.body }, { kind: "complete", target: sibling }]);
  });

  it("原生会话错误胜过 completion，可标记查阅；通知补到和同实例重连、热重入后不复活", async () => {
    const app = await mount();
    const failure = outcome("session_error", 101, { body: "Provider quota exceeded" });
    const complete = outcome("agent_settled", 102);
    const failedState = reduceEvent(mock.host.state, { type: "session_error", seq: 100,
      sessionId: target.sessionId, target, error: { code: "provider_error", message: failure.body, source: "provider" } });
    await app.update({ state: failedState, notificationEvents: [complete] });
    expect(app.inbox.pending).toMatchObject([{ kind: "failure", body: failure.body, reviewable: true }]);
    await act(async () => app.inbox.markReviewed(app.inbox.pending[0]));
    expect(app.inbox.pending).toEqual([]);
    expect(mock.delivery).not.toHaveBeenCalled();
    const reconnected = { ...failedState, connectionGeneration: 2, sessionAlerts: new Map(), targetedTimelines: new Map() };
    await app.update({ isConnected: false, connectionState: "reconnecting", notificationEvents: [], state: reconnected });
    mock.getHistory.mockResolvedValueOnce(saved([failure, complete], { through: 102 }));
    await app.update({ isConnected: true, connectionState: "connected" });
    await enterAppState("background");
    mock.getHistory.mockResolvedValueOnce(saved([], { through: 102 }));
    await enterAppState("active");
    expect(app.inbox.history).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "failure", body: failure.body })]));
    expect(app.inbox.pending).toEqual([]);
    expect(app.inbox.processed).toMatchObject([{ kind: "failure", body: failure.body, reviewable: false }]);

    vi.setSystemTime(sampleTime + 1_000);
    await app.update({ notificationEvents: [outcome("session_error", 104, { body: failure.body })] });
    expect(app.inbox.pending).toMatchObject([{ kind: "failure", body: failure.body, reviewable: true }]);
  });

  it("旧 Host 的 streaming → idle 不证明完成，不生成待验收或完成提醒", async () => {
    const key = sessionTargetKey(target);
    const streaming: SessionState = { id: target.sessionId, cwd: target.normalizedCwd, title: "Session", runState: "streaming",
      messageCount: 0, pendingMessageCount: 0, updatedAt: new Date(sampleTime - 100).toISOString() };
    mock.host = host({ supportsNotificationHistory: false });
    mock.host.state.targetedSessions = new Map([[key, streaming]]);
    const app = await mount();
    await app.update({ state: { ...mock.host.state,
      targetedSessions: new Map([[key, { ...streaming, runState: "idle", updatedAt: new Date(sampleTime).toISOString() }]]) } });
    expect(app.inbox.pending).toEqual([]);
    expect(app.inbox.history).toEqual([]);
    expect(mock.delivery).not.toHaveBeenCalled();
  });

  it("项目静音只抑制提醒，仍显示待验收与通知历史，并可手动标记查阅", async () => {
    const app = await mount();
    mock.projectMute = true;
    await app.update({ notificationEvents: [wire({ kind: "agent_settled", requestId: undefined })] });
    expect(mock.delivery).not.toHaveBeenCalled();
    expect(app.inbox.pending).toMatchObject([{ kind: "complete", reviewable: true }]);
    await act(async () => { app.inbox.markReviewed(app.inbox.pending[0]); });
    expect(app.inbox.pending).toEqual([]);
    expect(app.inbox.processed).toMatchObject([{ kind: "complete", reviewable: false }]);
    expect(app.inbox.history).toHaveLength(1);
  });
});
