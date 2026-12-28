import { describe, expect, it } from "vitest";
import { sessionTargetKey, type NotificationRecord, type SessionTargetIdentity } from "@maestro-mobile/shared";
import { createInitialState } from "../src/app-state";
import { getInboxTargets, inboxItemFromRecord, inboxRequestKey, INBOX_LONG_WAIT_MS, projectInboxPending } from "../src/dashboard-logic";
import {
  acceptNotificationPage, EMPTY_NOTIFICATION_ARCHIVE, getQuickReplyTicket, inboxNotificationPointer, inboxRoute,
  isQuickReplyCurrent, mergeInboxRecords, readInboxNotificationPointer, recordForPointer, shouldAlertInbox,
} from "../src/notification-inbox";
import type { DialogEntry } from "../src/extension-ui-queue";
import type { PlanEntry } from "../src/plan-queue";

const target: SessionTargetIdentity = { sessionId: "s", endpointId: "a", normalizedCwd: "/work/a", processGeneration: "p" };
const sibling: SessionTargetIdentity = { ...target, endpointId: "b" };
const now = Date.parse("2026-11-01T00:00:00Z");
const settings = { askEnabled: true, settledEnabled: true, failureEnabled: true, waitEnabled: true, quietDesktop: true };

function record(overrides: Partial<NotificationRecord> = {}): NotificationRecord {
  return { type: "notification_event", eventId: "private-event-id", dedupeKey: "private-dedupe-key", seq: 2, instanceId: "de17f713-74df-481d-a224-11efe7a708a1",
    kind: "ask_pending", sessionId: "s", target, requestId: "ask", occurredAt: new Date(now).toISOString(), title: "Ask title", body: "Ask body", ...overrides };
}

function dialog(overrides: Partial<DialogEntry> = {}): DialogEntry {
  return { status: "pending", receivedAt: now, target, request: { id: "ask", sessionId: "s", method: "input", quickReply: "plain_text" }, ...overrides };
}

function plan(): PlanEntry {
  return { status: "pending", receivedAt: now - 1000, target, sessionId: "s", request: {
    type: "desktop_plan_request", requestId: "plan", sessionId: "s", kind: "review", operationId: 1, cwd: "/work/a",
    mode: "dev", markdown: "Plan", revision: 1, pathLabel: "Plan title", availableActions: [], decisionDocuments: [], drafts: [],
  } };
}

describe("决策收件箱投影", () => {
  it("精确目标分离并以等待时长和优先级排序，不复活历史请求", () => {
    const state = createInitialState();
    state.dialogs = [dialog(), dialog({ target: sibling, receivedAt: now - INBOX_LONG_WAIT_MS }), dialog({
      request: { ...dialog().request, id: "expired", timeout: 50 }, receivedAt: now - 50,
    })];
    state.planRequests = [plan()];
    const targets = getInboxTargets(state);
    const items = projectInboxPending(state, targets, [record({ requestId: "old" })], now);
    expect(items.map((item) => [item.kind, item.target?.endpointId, item.priority])).toEqual([
      ["ask", "b", "urgent"], ["planReview", "a", "high"], ["ask", "a", "high"],
    ]);
    expect(items[0].longWaiting).toBe(true);
    expect(items.some((item) => item.requestId === "expired" || item.requestId === "old")).toBe(false);
  });

  it("同一计划的 Refine 卡替代而非重复计数；Refine 终态还原仍待决策的计划", () => {
    const state = createInitialState();
    state.planRequests = [plan()];
    const targets = getInboxTargets(state, target);
    const live = { kind: "live" as const, snapshot: {
      type: "plan_refine_snapshot" as const, planRequestId: "plan", refineSessionId: "refine", operationId: 1, revision: 1,
      sequence: 1, highWaterSequence: 1, status: "ready" as const, currentRole: "reviewer" as const,
      markdown: "Draft", currentModel: "", turns: [], modelOptions: [], availableActions: [],
    }, expectedSequence: 2, turns: [], actionResults: new Map() };
    const [item] = projectInboxPending(state, targets, [], now, live, target);
    expect(item).toMatchObject({ kind: "refine", requestId: "plan", key: inboxRequestKey("planReview", "s", target, "plan") });
    expect(projectInboxPending(state, targets, [], now, { ...live, terminal: "applied" }, target)).toMatchObject([{ kind: "planReview" }]);
  });
});

describe("通知历史与授权边界", () => {
  it("只推进 Host 游标，应用实例变更/缺口，实时与补拉合并去重", () => {
    const first = acceptNotificationPage(EMPTY_NOTIFICATION_ARCHIVE, { instanceId: "de17f713-74df-481d-a224-11efe7a708a1", through: 8, hasMore: true, gap: false, events: [record()] });
    const live = record({ seq: 14, eventId: "second", dedupeKey: "second" });
    expect(mergeInboxRecords([live, record()], first.events)).toMatchObject([{ seq: 14 }, { seq: 2 }]);
    expect(first.through).toBe(8);
    const second = acceptNotificationPage(first, { instanceId: "de17f713-74df-481d-a224-11efe7a708a1", through: 20, hasMore: false, gap: false, events: [live] });
    expect(second.events.map((entry) => entry.seq)).toEqual([14, 2]);
    expect(acceptNotificationPage(second, { instanceId: "replacement", gap: true, hasMore: false, through: 1, events: [] }))
      .toMatchObject({ instanceId: "replacement", through: 1, gap: true, events: [] });
    expect(() => acceptNotificationPage(first, { instanceId: "de17f713-74df-481d-a224-11efe7a708a1", through: 8, hasMore: true, gap: false, events: [] })).toThrow("stalled");
  });

  it("系统点击只存匿名票和实例序号", () => {
    const item = record();
    const pointer = inboxNotificationPointer("inbox-f0-1", item);
    expect(readInboxNotificationPointer(pointer)).toEqual({ inboxVersion: 1, ticket: "inbox-f0-1", seq: 2, instanceId: "de17f713-74df-481d-a224-11efe7a708a1" });
    expect(JSON.stringify(pointer)).not.toMatch(/private|ask|work|endpoint/);
    expect(inboxNotificationPointer("inbox-f0-1", record({ instanceId: "123-123456789" }))).toEqual({ inboxVersion: 1, ticket: "inbox-f0-1" });
    expect(recordForPointer({ instanceId: "other-instance", events: [item] }, pointer)).toBeUndefined();
    expect(recordForPointer({ instanceId: "de17f713-74df-481d-a224-11efe7a708a1", events: [item] }, pointer)).toEqual(item);
  });

  it("原请求消失时不降级到同一目标的另一个请求，或同 ID 的 sibling 请求", () => {
    const state = createInitialState();
    state.dialogs = [dialog({ request: { ...dialog().request, id: "next-ask" } }), dialog({ target: sibling })];
    const targets = getInboxTargets(state);
    const original = inboxItemFromRecord(record(), targets)!;
    const pending = projectInboxPending(state, targets, [], now);
    expect(inboxRoute(original, targets, pending, now)).toBeUndefined();
  });

  it("只路由仍有效的精确请求；历史通知已到期或缺少 requestId 时不打开默认交互", () => {
    const state = createInitialState();
    state.dialogs = [dialog()];
    const targets = getInboxTargets(state);
    const pending = projectInboxPending(state, targets, [], now);
    expect(inboxRoute(inboxItemFromRecord(record(), targets)!, targets, pending, now)?.params).toEqual({
      id: "s", targetKey: sessionTargetKey(target), from: "workbench", requestId: "ask",
    });
    expect(inboxRoute(inboxItemFromRecord(record({ deadlineAt: now }), targets)!, targets, pending, now)).toBeUndefined();
    expect(inboxRoute(inboxItemFromRecord(record({ requestId: undefined }), targets)!, targets, pending, now)).toBeUndefined();
  });

  it("只接受当前精确目标的可信、非授权单纯文字输入；过期/实例切换立即失效", () => {
    const entry = dialog({ request: { ...dialog().request, timeout: 50 } });
    const ticket = getQuickReplyTicket(record({ deadlineAt: now + 40 }), [entry], 1, now)!;
    expect(ticket.requestId).toBe("ask");
    expect(isQuickReplyCurrent(ticket, [entry], 1, now + 39)).toBe(true);
    expect(isQuickReplyCurrent(ticket, [entry], 1, now + 40)).toBe(false);
    expect(isQuickReplyCurrent(ticket, [entry], 2, now)).toBe(false);
    expect(isQuickReplyCurrent(ticket, [{ ...entry, status: "answered" }], 1, now)).toBe(false);
    expect(isQuickReplyCurrent(ticket, [{ ...entry, request: { ...entry.request } }], 1, now)).toBe(false);
    expect(getQuickReplyTicket(record(), [dialog({ target: sibling })], 1, now)).toBeUndefined();
    for (const request of [
      { ...entry.request, quickReply: undefined, title: "ordinary text" },
      { ...entry.request, method: "confirm" as const },
      { ...entry.request, questions: [] }, { ...entry.request, options: [] },
    ]) expect(getQuickReplyTicket(record(), [dialog({ request })], 1, now)).toBeUndefined();
  });

  it("静音和真实近时桌面输入只影响提醒，失败、决策和高优先级完成不误抑制", () => {
    const item = inboxItemFromRecord(record({ kind: "agent_settled" }), new Map())!;
    const desktop = { now, desktopInputAt: new Date(now - 1000).toISOString(), muted: false };
    expect(shouldAlertInbox(item, settings, desktop)).toBe(false);
    expect(shouldAlertInbox(item, settings, { ...desktop, desktopInputAt: undefined })).toBe(true);
    expect(shouldAlertInbox(item, settings, { ...desktop, desktopInputAt: new Date(now + 1000).toISOString() })).toBe(true);
    expect(shouldAlertInbox({ ...item, priority: "high" }, settings, desktop)).toBe(true);
    expect(shouldAlertInbox({ ...item, kind: "failure" }, settings, desktop)).toBe(true);
    expect(shouldAlertInbox({ ...item, kind: "ask" }, settings, { ...desktop, muted: true })).toBe(false);
    expect(shouldAlertInbox({ ...item, kind: "planConfirm" }, { ...settings, askEnabled: false }, desktop)).toBe(false);
  });
});
