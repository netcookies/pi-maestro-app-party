import { describe, it, expect, vi, beforeEach } from "vitest";
import type { NotificationResponse } from "expo-notifications";

const mocks = vi.hoisted(() => ({
  storage: new Map<string, string>(),
  nativeState: { currentState: "active" },
  platform: { OS: "ios" },
  schedule: vi.fn(async (_notification: unknown) => "notification"),
  setCategory: vi.fn(async (_id: string, _actions: unknown) => ({})),
  setChannel: vi.fn(async (_id: string, _channel: unknown) => ({})),
  lastResponse: vi.fn(async (): Promise<NotificationResponse | null> => null),
  clearResponse: vi.fn(async () => {}),
  onResponse: vi.fn((_listener: (response: NotificationResponse) => void) => ({ remove: vi.fn() })),
}));

vi.mock("react-native", () => ({ AppState: mocks.nativeState, Platform: mocks.platform }));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async (key: string) => mocks.storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { mocks.storage.set(key, value); }),
  },
}));
vi.mock("expo-notifications", () => ({
  setNotificationHandler: vi.fn(),
  getPermissionsAsync: vi.fn(async () => ({ granted: true })),
  requestPermissionsAsync: vi.fn(async () => ({ granted: true })),
  scheduleNotificationAsync: mocks.schedule,
  setNotificationCategoryAsync: mocks.setCategory,
  setNotificationChannelAsync: mocks.setChannel,
  getLastNotificationResponseAsync: mocks.lastResponse,
  clearLastNotificationResponseAsync: mocks.clearResponse,
  addNotificationResponseReceivedListener: mocks.onResponse,
  DEFAULT_ACTION_IDENTIFIER: "default-action",
  IosAuthorizationStatus: { PROVISIONAL: 3 },
  AndroidNotificationPriority: { DEFAULT: "default", HIGH: "high" },
  AndroidImportance: { DEFAULT: 3, HIGH: 4 },
  AndroidNotificationVisibility: { PRIVATE: 0 },
}));
vi.mock("../src/utils/haptics", () => ({ hapticNotificationSuccess: vi.fn(), hapticImpactMedium: vi.fn() }));

import {
  deliverInboxNotification, getNotificationSettings, initNotificationService, onInAppBanner, readInboxNotificationResponse,
  setActiveViewingSession, setNotificationSettings, subscribeInboxNotificationResponses, INBOX_UNLOCK_ACTION,
} from "../src/notifications";
import { inboxNotificationPointer } from "../src/notification-inbox";

const pointer = inboxNotificationPointer("inbox-abc-1");
const options = {
  banner: { id: pointer.ticket, type: "ask" as const, title: "private prompt", body: "private input", pointer },
  targetKey: "exact-target-a",
  priority: "high" as const,
  systemTitle: "Maestro · Decision inbox",
  systemBody: "Open the app for details.",
  unlockLabel: "Unlock to reply",
  channels: { high: "Decision and failure alerts", normal: "Completion and waiting alerts" },
  stillCurrent: () => true,
  canReply: () => true,
};

function response(data: unknown, actionIdentifier = "default-action", extras: Partial<NotificationResponse> = {}): NotificationResponse {
  return {
    actionIdentifier,
    notification: { date: Date.now(), request: {
      identifier: pointer.ticket,
      content: { data, categoryIdentifier: "MAESTRO_INBOX_PLAIN_TEXT" },
    } },
    ...extras,
  } as NotificationResponse;
}

beforeEach(() => {
  mocks.schedule.mockClear();
  mocks.platform.OS = "ios";
  mocks.nativeState.currentState = "active";
  setActiveViewingSession(null);
});

describe("安全通知服务", () => {
  it("只在已解锁的应用内显示正文，OS 通知只含匿名票与通用文案", async () => {
    const banner = vi.fn();
    const unsubscribe = onInAppBanner(banner);
    await deliverInboxNotification(options);
    unsubscribe();
    expect(banner).toHaveBeenCalledExactlyOnceWith(options.banner);
    const scheduled = mocks.schedule.mock.calls[0][0];
    expect(JSON.stringify(scheduled)).not.toMatch(/private|exact-target/);
    expect(scheduled).toMatchObject({ identifier: pointer.ticket, content: { data: pointer, priority: "high", categoryIdentifier: "MAESTRO_INBOX_PLAIN_TEXT" } });
    expect(mocks.setCategory).toHaveBeenCalledWith("MAESTRO_INBOX_PLAIN_TEXT", [{
      identifier: INBOX_UNLOCK_ACTION,
      buttonTitle: "Unlock to reply",
      options: { isAuthenticationRequired: true, opensAppToForeground: true },
    }]);
  });

  it("旧单参详情或同 sessionId sibling 不误抑制，精确目标前台不重复提醒", async () => {
    const banner = vi.fn();
    const unsubscribe = onInAppBanner(banner);
    setActiveViewingSession("session");
    await deliverInboxNotification(options);
    setActiveViewingSession("session", "other-endpoint");
    await deliverInboxNotification(options);
    setActiveViewingSession("session", options.targetKey);
    await deliverInboxNotification(options);
    expect(banner).toHaveBeenCalledTimes(2);
    expect(mocks.schedule).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it("Android 和未声明快捷资格不得注册回复类别，异步权限检查后复验生命周期", async () => {
    mocks.platform.OS = "android";
    await deliverInboxNotification(options);
    expect(mocks.schedule.mock.calls[0][0]).not.toMatchObject({ content: { categoryIdentifier: expect.any(String) } });
    expect(mocks.setChannel).toHaveBeenCalledWith("maestro-inbox-high", { name: options.channels.high, importance: 4, lockscreenVisibility: 0 });
    expect(mocks.schedule.mock.calls[0][0]).toMatchObject({ trigger: { channelId: "maestro-inbox-high" } });
    mocks.platform.OS = "ios";
    await deliverInboxNotification({ ...options, canReply: () => false });
    expect(mocks.schedule.mock.calls[1][0]).not.toMatchObject({ content: { categoryIdentifier: expect.any(String) } });
    const stillCurrent = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    await deliverInboxNotification({ ...options, stillCurrent });
    expect(mocks.schedule).toHaveBeenCalledTimes(2);
  });

  it("支持系统实时与冷启动点击，拒绝旧文本响应、未知操作与不匹配票", async () => {
    expect(readInboxNotificationResponse(response(pointer, INBOX_UNLOCK_ACTION), true)).toEqual({ pointer, action: "unlock", liveResponse: true });
    expect(readInboxNotificationResponse(response(pointer, INBOX_UNLOCK_ACTION, { userText: "saved response" }), true)).toBeUndefined();
    expect(readInboxNotificationResponse(response({ ...pointer, ticket: "inbox-wrong-1" }), true)).toBeUndefined();
    expect(readInboxNotificationResponse(response(pointer, "approve"), true)).toBeUndefined();
    expect(readInboxNotificationResponse(response({ type: "ask", sessionId: "old" }), false)).toEqual({ action: "open", liveResponse: false });
    mocks.lastResponse.mockResolvedValueOnce(response(pointer));
    const listener = vi.fn();
    const unsubscribe = subscribeInboxNotificationResponses(listener);
    await Promise.resolve();
    expect(listener).toHaveBeenCalledWith({ pointer, action: "open", liveResponse: false }, pointer.ticket);
    mocks.onResponse.mock.lastCall?.[0](response(pointer, INBOX_UNLOCK_ACTION));
    expect(listener).toHaveBeenCalledWith({ pointer, action: "unlock", liveResponse: true }, pointer.ticket);
    expect(mocks.clearResponse).toHaveBeenCalled();
    unsubscribe();
  });

  it("沿用旧偏好键，并只持久化开关布尔值", async () => {
    mocks.storage.set("maestro-mobile.notif-ask-enabled", "false");
    await initNotificationService();
    expect(getNotificationSettings()).toMatchObject({ ready: true, askEnabled: false, settledEnabled: true });
    await setNotificationSettings({ failureEnabled: false, quietDesktop: false, askEnabled: true });
    expect([...mocks.storage.values()]).toEqual(["true", "false", "false"]);
  });
});