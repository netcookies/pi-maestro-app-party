import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Notifications from "expo-notifications";
import { AppState, Platform } from "react-native";
import { useEffect, useSyncExternalStore } from "react";
import { hapticNotificationSuccess, hapticImpactMedium } from "./utils/haptics";
import type { InboxKind, InboxPriority } from "./dashboard-logic";
import { readInboxNotificationPointer, type InboxNotificationPointer, type NotificationSettings } from "./notification-inbox";

const PREF_KEYS = {
  askEnabled: "maestro-mobile.notif-ask-enabled",
  settledEnabled: "maestro-mobile.notif-settled-enabled",
  failureEnabled: "maestro-mobile.notif-failure-enabled",
  waitEnabled: "maestro-mobile.notif-wait-enabled",
  quietDesktop: "maestro-mobile.notif-quiet-desktop",
} satisfies Record<keyof NotificationSettings, string>;
const PREF_NAMES = Object.keys(PREF_KEYS) as Array<keyof NotificationSettings>;

// 前台使用应用内横幅，避免同一条通知同时显示两层。
try {
  Notifications.setNotificationHandler({
    handleNotification: async () => {
      const background = AppState.currentState !== "active";
      return { shouldShowAlert: background, shouldPlaySound: background, shouldSetBadge: false };
    },
  });
} catch { /* 平台不支持时仅保留应用内收件箱 */ }

let settings: NotificationSettings & { ready: boolean } = {
  askEnabled: true, settledEnabled: true, failureEnabled: true, waitEnabled: true, quietDesktop: true, ready: false,
};
let loading: Promise<void> | undefined;
let writes = Promise.resolve();
const changed = new Set<keyof NotificationSettings>();
const listeners = new Set<() => void>();

function publishSettings(next: typeof settings) {
  settings = next;
  for (const notify of listeners) notify();
}

function subscribeSettings(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}

export function getNotificationSettings() {
  return settings;
}

export function useNotificationSettings() {
  useEffect(() => { void initNotificationService(); }, []);
  return useSyncExternalStore(subscribeSettings, getNotificationSettings, getNotificationSettings);
}

export function initNotificationService(): Promise<void> {
  loading ??= Promise.all(PREF_NAMES.map(async (name) => {
    const raw = await AsyncStorage.getItem(PREF_KEYS[name]).catch(() => null);
    return { name, value: raw === "true" ? true : raw === "false" ? false : undefined };
  })).then((saved) => {
    const next = { ...settings, ready: true };
    for (const { name, value } of saved) if (value !== undefined && !changed.has(name)) next[name] = value;
    publishSettings(next);
  });
  return loading;
}

export function setNotificationSettings(patch: Partial<NotificationSettings>): Promise<void> {
  const next = { ...settings };
  const updates = PREF_NAMES.flatMap((name) => {
    const value = patch[name];
    if (typeof value !== "boolean") return [];
    changed.add(name);
    next[name] = value;
    return [{ name, value }];
  });
  publishSettings(next);
  writes = writes.then(async () => {
    for (const { name, value } of updates) await AsyncStorage.setItem(PREF_KEYS[name], String(value)).catch(() => {});
  });
  return writes;
}

type SystemPermissions = Awaited<ReturnType<typeof Notifications.getPermissionsAsync>>;
function mayNotify(settings: SystemPermissions): boolean {
  return settings.granted || settings.ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL;
}

export async function getSystemNotificationPermissionStatus(): Promise<boolean> {
  try { return mayNotify(await Notifications.getPermissionsAsync()); } catch { return false; }
}

interface AndroidInboxChannelNames { high: string; normal: string }
const androidChannels = {
  high: { id: "maestro-inbox-high", name: undefined as string | undefined },
  normal: { id: "maestro-inbox-routine", name: undefined as string | undefined },
};

async function prepareAndroidChannel(level: keyof AndroidInboxChannelNames, names?: AndroidInboxChannelNames): Promise<string | undefined> {
  if (Platform.OS !== "android" || !names) return;
  const channel = androidChannels[level];
  if (channel.name === names[level]) return channel.id;
  try {
    await Notifications.setNotificationChannelAsync(channel.id, {
      name: names[level],
      importance: level === "high" ? Notifications.AndroidImportance.HIGH : Notifications.AndroidImportance.DEFAULT,
      lockscreenVisibility: Notifications.AndroidNotificationVisibility.PRIVATE,
    });
    channel.name = names[level];
    return channel.id;
  } catch { /* 无系统渠道 API 时保留 Expo 的即时通知路径 */ }
}

export async function requestSystemNotificationPermissions(channels?: AndroidInboxChannelNames): Promise<boolean> {
  try {
    // Android 13 的系统提示要求已有通知渠道；显式开启时创建。
    await Promise.all([prepareAndroidChannel("high", channels), prepareAndroidChannel("normal", channels)]);
    if (mayNotify(await Notifications.getPermissionsAsync())) return true;
    return mayNotify(await Notifications.requestPermissionsAsync({ ios: { allowAlert: true, allowSound: true } }));
  } catch { return false; }
}

export const INBOX_UNLOCK_ACTION = "MAESTRO_INBOX_UNLOCK";
const INBOX_REPLY_CATEGORY = "MAESTRO_INBOX_PLAIN_TEXT";
let category: { title: string; registered: Promise<boolean> } | undefined;

function prepareUnlockCategory(title: string): Promise<boolean> {
  // 当前 Expo Android 端不实现认证选项，故不注册快捷输入；始终进详情。
  if (Platform.OS !== "ios") return Promise.resolve(false);
  if (category?.title !== title) {
    const registered = Promise.resolve().then(async () => {
      await Notifications.setNotificationCategoryAsync(INBOX_REPLY_CATEGORY, [{
        identifier: INBOX_UNLOCK_ACTION,
        buttonTitle: title,
        // 不使用系统 textInput：锁屏不接收回复文本，解锁进入应用后才由用户填写与发送。
        options: { isAuthenticationRequired: true, opensAppToForeground: true },
      }]);
      return true;
    }).catch(() => false);
    category = { title, registered };
  }
  return category.registered;
}

export function supportsAuthenticatedQuickReply(): boolean {
  return Platform.OS === "ios";
}

export interface InboxNotificationIntent {
  action: "open" | "unlock";
  pointer?: InboxNotificationPointer;
  /** 仅当系统实时回调此操作时允许打开快捷回复；冷启动的保存记录只有导航能力。 */
  liveResponse: boolean;
}

export function readInboxNotificationResponse(response: Notifications.NotificationResponse, liveResponse: boolean): InboxNotificationIntent | undefined {
  const { request } = response.notification;
  const { data } = request.content;
  const categoryIdentifier = "categoryIdentifier" in request.content ? request.content.categoryIdentifier : undefined;
  if (response.actionIdentifier === INBOX_UNLOCK_ACTION) {
    const pointer = readInboxNotificationPointer(data);
    if (!pointer || request.identifier !== pointer.ticket || categoryIdentifier !== INBOX_REPLY_CATEGORY
      || !supportsAuthenticatedQuickReply() || response.userText !== undefined) return;
    return { action: "unlock", pointer, liveResponse };
  }
  if (response.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER || response.userText !== undefined) return;
  const pointer = readInboxNotificationPointer(data);
  if (pointer && request.identifier === pointer.ticket) return { action: "open", pointer, liveResponse };
  // 旧版本此前仅写入 sessionId，缺少 Host/精确目标边界，只允许回工作台。
  if (typeof data?.sessionId === "string" && (data.type === "ask" || data.type === "settled" || data.type === "plan_pending"
    || data.type === "plan_review_pending" || data.type === "plan_confirm_pending")) return { action: "open", liveResponse };
}

export function subscribeInboxNotificationResponses(listener: (intent: InboxNotificationIntent, identifier: string) => void): () => void {
  let closed = false;
  const consume = (response: Notifications.NotificationResponse | null, live: boolean) => {
    if (closed || !response) return;
    const intent = readInboxNotificationResponse(response, live);
    if (!intent) return;
    listener(intent, response.notification.request.identifier);
    void Notifications.clearLastNotificationResponseAsync().catch(() => {});
  };
  const subscription = Notifications.addNotificationResponseReceivedListener((response) => consume(response, true));
  void Notifications.getLastNotificationResponseAsync().then((response) => consume(response, false)).catch(() => {});
  return () => { closed = true; subscription.remove(); };
}

let activeTargetKey: string | undefined;

/** 旧详情页传单一 sessionId 时不进行猜测，避免把另一个端点的提醒静音。 */
export function setActiveViewingSession(sessionId: string | null, targetKey?: string) {
  activeTargetKey = sessionId ? targetKey : undefined;
}

export interface InAppBannerPayload {
  id: string;
  type: "ask" | "settled" | "error" | "wait";
  kind?: InboxKind;
  title: string;
  body: string;
  pointer?: InboxNotificationPointer;
}

type BannerListener = (banner: InAppBannerPayload | null) => void;
const bannerListeners = new Set<BannerListener>();

export function onInAppBanner(listener: BannerListener): () => void {
  bannerListeners.add(listener);
  return () => { bannerListeners.delete(listener); };
}

export function emitInAppBanner(payload: InAppBannerPayload | null) {
  for (const fn of bannerListeners) {
    try { fn(payload); } catch { /* 单一订阅者失败不影响系统通知 */ }
  }
}

export function emitInAppError(message: string): void {
  if (AppState.currentState !== "active") return;
  emitInAppBanner({ id: `error-${Date.now()}`, type: "error", title: "", body: message.slice(0, 240) });
}

export async function deliverInboxNotification({ banner, targetKey, priority, systemTitle, systemBody, unlockLabel, channels, stillCurrent, canReply }: {
  banner: InAppBannerPayload & { pointer: InboxNotificationPointer };
  targetKey: string;
  priority: InboxPriority;
  systemTitle: string;
  systemBody: string;
  unlockLabel: string;
  channels: AndroidInboxChannelNames;
  stillCurrent(): boolean;
  canReply(): boolean;
}): Promise<void> {
  if (!stillCurrent()) return;
  const foreground = AppState.currentState === "active";
  if (foreground) {
    void (banner.type === "settled" ? hapticNotificationSuccess() : hapticImpactMedium());
    if (targetKey !== activeTargetKey) emitInAppBanner(banner);
    else return;
  }
  if (!(await getSystemNotificationPermissionStatus()) || !stillCurrent()) return;
  const channelId = await prepareAndroidChannel(priority === "normal" ? "normal" : "high", channels);
  const unlocked = canReply() && await prepareUnlockCategory(unlockLabel);
  if (!stillCurrent()) return;
  try {
    await Notifications.scheduleNotificationAsync({
      identifier: banner.pointer.ticket,
      content: {
        title: systemTitle, body: systemBody, data: { ...banner.pointer }, sound: true,
        priority: priority === "normal" ? Notifications.AndroidNotificationPriority.DEFAULT : Notifications.AndroidNotificationPriority.HIGH,
        ...(unlocked && canReply() ? { categoryIdentifier: INBOX_REPLY_CATEGORY } : {}),
      },
      trigger: channelId ? { channelId } : null,
    });
  } catch { /* 系统通知不可用不会影响收件箱记录 */ }
}
