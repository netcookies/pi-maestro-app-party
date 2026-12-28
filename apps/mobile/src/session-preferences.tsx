import React, { createContext, useCallback, useContext, useMemo, useSyncExternalStore } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { sessionTargetKey, type HostSessionSummary, type SessionTargetIdentity } from "@maestro-mobile/shared";
import { isSessionTargetIdentity, type MessageAnchor } from "@maestro-mobile/mobile-sdk/protocol";
import { startupCacheIdentity } from "./mobile-startup-cache";

export type { MessageAnchor } from "@maestro-mobile/mobile-sdk/protocol";

export type SessionSort = "recent" | "created" | "active" | "name" | "lastViewed" | "unread";

export interface SessionViewPreferences {
  readonly compact: boolean;
  readonly sort: SessionSort;
  readonly collapseThinking: boolean;
}

export interface SessionReadProgress {
  readonly messageCount: number;
  readonly updatedAt?: string;
  readonly generation?: string;
}

export interface SessionLocalPreferences {
  readonly pinned?: boolean;
  readonly alias?: string;
  readonly archived?: boolean;
  readonly muted?: boolean;
  readonly manualUnread?: boolean;
  readonly lastViewedAt?: number;
  readonly readAnchor?: MessageAnchor;
  readonly bookmarks?: readonly MessageAnchor[];
  readonly readProgress?: SessionReadProgress;
}

export interface ProjectLocalPreferences {
  readonly pinned?: boolean;
  readonly collapsed?: boolean;
  readonly muted?: boolean;
}

export interface MarkReadProgress extends Pick<SessionReadProgress, "messageCount" | "updatedAt"> {
  /** 只有用户实际看到最新尾部时才为 true，打开详情页不算。 */
  readonly atTail: boolean;
  readonly anchor?: MessageAnchor;
}

type Target = SessionTargetIdentity | null | undefined;
type Cwd = string | null | undefined;
type UnreadSummary = Pick<HostSessionSummary, "target" | "messageCount">;

export interface SessionPreferences {
  readonly ready: boolean;
  readonly prefs: SessionViewPreferences;
  /** 传入当前窗口代次时，过滤已失效的消息位置。 */
  getSession(target: Target, generation?: string): SessionLocalPreferences;
  getProject(cwd: Cwd): ProjectLocalPreferences;
  updateSession(target: Target, partial: Partial<SessionLocalPreferences>): void;
  updateProject(cwd: Cwd, partial: Partial<ProjectLocalPreferences>): void;
  updatePrefs(partial: Partial<SessionViewPreferences>): void;
  isUnread(summary: UnreadSummary): boolean;
  markRead(target: Target, progress: MarkReadProgress): void;
}

const STORAGE_SCHEMA_VERSION = 1;
// 只保存各 Host 的稀疏偏好，不维护第二份会话索引。为 Android AsyncStorage
// 的单行上限留出余量，兼容路径和别名里的多字节字符。
const MAX_SNAPSHOT_CHARS = 300_000;
const MAX_SESSION_ENTRIES = 1_024;
const MAX_PROJECT_ENTRIES = 128;
const MAX_BOOKMARKS = 24;
const MAX_KEY_LENGTH = 2_048;

const EMPTY_SESSION: SessionLocalPreferences = Object.freeze({});
const EMPTY_PROJECT: ProjectLocalPreferences = Object.freeze({});
const DEFAULT_PREFS: SessionViewPreferences = Object.freeze({ compact: false, sort: "recent", collapseThinking: true });
const EMPTY_CONTEXT: SessionPreferences = {
  ready: false,
  prefs: DEFAULT_PREFS,
  getSession: () => EMPTY_SESSION,
  getProject: () => EMPTY_PROJECT,
  isUnread: () => false,
  updateSession: () => {},
  updateProject: () => {},
  updatePrefs: () => {},
  markRead: () => {},
};
const PreferencesContext = createContext<SessionPreferences>(EMPTY_CONTEXT);

interface Data {
  prefs: SessionViewPreferences;
  sessions: ReadonlyMap<string, SessionLocalPreferences>;
  projects: ReadonlyMap<string, ProjectLocalPreferences>;
}
interface Snapshot extends Data {
  ready: boolean;
}
const EMPTY_DATA: Data = { prefs: DEFAULT_PREFS, sessions: new Map(), projects: new Map() };
const LOADING: Snapshot = { ...EMPTY_DATA, ready: false };

type Change = (data: Data) => Data;
interface Scope {
  snapshot: Snapshot;
  listeners: Set<() => void>;
  beforeLoad: Change[];
  dirty: boolean;
  writing: boolean;
}
const scopes = new Map<string, Scope>();

function scopeKey(hostUrl: string, token?: string): string | undefined {
  const identity = startupCacheIdentity(hostUrl, token);
  // 配对凭证单独传递。不保存可能带凭证的 URL，也不为尚未选定的 Host 创建共享域。
  if (!/^wss?:\/\/[^/?#@\\\s]+(?:\/[^?#\\\s]*)?$/i.test(identity.hostUrl) || identity.hostUrl.length > MAX_KEY_LENGTH) return;
  return `maestro-mobile.session-preferences:${JSON.stringify([identity.hostUrl, identity.tokenFingerprint])}`;
}

function targetKey(target: Target): string | undefined {
  if (!isSessionTargetIdentity(target)) return;
  return boundedString(sessionTargetKey(target), MAX_KEY_LENGTH);
}

function projectKey(cwd: Cwd): string | undefined {
  // 使用 Host 提供的规范化 cwd，不用项目短名称。
  return boundedString(cwd, MAX_KEY_LENGTH);
}

function boundedString(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;
}

function nonnegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function bool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function cleanAnchor(value: unknown): MessageAnchor | undefined {
  const fields = record(value);
  const index = nonnegativeInteger(fields.index);
  const generation = boundedString(fields.generation, 128);
  const itemId = boundedString(fields.itemId, 256);
  if (index === undefined || !generation || (fields.itemId !== undefined && !itemId)) return;
  return itemId ? { index, generation, itemId } : { index, generation };
}

/** Host 切换消息文件代次后，不再使用旧索引。 */
export function anchorForGeneration(anchor: MessageAnchor | undefined, generation: string | undefined): MessageAnchor | undefined {
  return anchor?.generation === generation ? anchor : undefined;
}

function cleanBookmarks(value: unknown): readonly MessageAnchor[] | undefined {
  if (!Array.isArray(value)) return;
  const anchors = new Map<string, MessageAnchor>();
  for (const item of value.slice(-MAX_BOOKMARKS)) {
    const anchor = cleanAnchor(item);
    if (anchor) anchors.set(JSON.stringify([anchor.generation, anchor.index]), anchor);
  }
  return anchors.size ? [...anchors.values()] : undefined;
}

function cleanProgress(value: unknown): SessionReadProgress | undefined {
  const { messageCount, updatedAt, generation } = record(value);
  const count = nonnegativeInteger(messageCount);
  if (count === undefined) return;
  const at = boundedString(updatedAt, 64);
  return {
    messageCount: count,
    updatedAt: at && Number.isFinite(Date.parse(at)) ? at : undefined,
    generation: boundedString(generation, 128),
  };
}

function cleanSession(value: unknown): SessionLocalPreferences {
  const fields = record(value);
  return {
    pinned: bool(fields.pinned),
    alias: typeof fields.alias === "string" ? fields.alias.trim().slice(0, 120) || undefined : undefined,
    archived: bool(fields.archived),
    muted: bool(fields.muted),
    manualUnread: bool(fields.manualUnread),
    lastViewedAt: nonnegativeInteger(fields.lastViewedAt),
    readAnchor: cleanAnchor(fields.readAnchor),
    bookmarks: cleanBookmarks(fields.bookmarks),
    readProgress: cleanProgress(fields.readProgress),
  };
}

function cleanProject(value: unknown): ProjectLocalPreferences {
  const { pinned, collapsed, muted } = record(value);
  return { pinned: bool(pinned), collapsed: bool(collapsed), muted: bool(muted) };
}

function cleanPrefs(value: unknown): SessionViewPreferences {
  const { compact, sort, collapseThinking } = record(value);
  return {
    compact: bool(compact) ?? DEFAULT_PREFS.compact,
    sort: sort === "active" || sort === "created" || sort === "name" || sort === "lastViewed" || sort === "unread" ? sort : DEFAULT_PREFS.sort,
    collapseThinking: bool(collapseThinking) ?? DEFAULT_PREFS.collapseThinking,
  };
}

/** 仅保留声明过的字段；显式 undefined 用于重置偏好。 */
function cleanPatch<T extends object>(partial: Partial<T>, cleaned: T): Partial<T> {
  return Object.fromEntries(Object.entries(cleaned).filter(([key]) => Object.hasOwn(partial, key))) as Partial<T>;
}

function isStoredTargetKey(value: unknown): value is string {
  if (typeof value !== "string" || !boundedString(value, MAX_KEY_LENGTH)) return false;
  try {
    const fields: unknown = JSON.parse(value);
    return Array.isArray(fields) && fields.length === 4
      && fields.every((field: unknown) => typeof field === "string" && field.length > 0)
      && JSON.stringify(fields) === value;
  } catch {
    return false;
  }
}

function readEntries<V extends object>(
  raw: unknown, limit: number, validKey: (key: unknown) => key is string, clean: (value: unknown) => V,
): ReadonlyMap<string, V> {
  const entries = new Map<string, V>();
  if (Array.isArray(raw)) {
    for (const row of raw.slice(-limit)) {
      if (!Array.isArray(row) || row.length !== 2 || !validKey(row[0])) continue;
      const value = clean(row[1]);
      if (Object.values(value).some((field) => field !== undefined)) entries.set(row[0], value);
    }
  }
  return entries;
}

async function load(key: string): Promise<Data> {
  try {
    const raw = await AsyncStorage.getItem(key);
    if (!raw || raw.length > MAX_SNAPSHOT_CHARS) return EMPTY_DATA;
    const fields = record(JSON.parse(raw));
    if (fields.schemaVersion !== STORAGE_SCHEMA_VERSION) return EMPTY_DATA;
    return {
      prefs: cleanPrefs(fields.prefs),
      sessions: readEntries(fields.sessions, MAX_SESSION_ENTRIES, isStoredTargetKey, cleanSession),
      projects: readEntries(fields.projects, MAX_PROJECT_ENTRIES, (cwd): cwd is string => typeof cwd === "string" && Boolean(projectKey(cwd)), cleanProject),
    };
  } catch {
    return EMPTY_DATA;
  }
}

function entriesJson<V>(entries: ReadonlyMap<string, V>, maxChars: number): string {
  const chunks: string[] = [];
  let length = 2; // 数组括号
  for (const entry of [...entries].reverse()) {
    const json = JSON.stringify(entry);
    const cost = json.length + (chunks.length ? 1 : 0);
    if (length + cost > maxChars) continue;
    length += cost;
    chunks.push(json);
  }
  return `[${chunks.reverse().join(",")}]`;
}

function serialize(data: Data): string {
  const projects = entriesJson(data.projects, MAX_SNAPSHOT_CHARS / 5);
  const prefix = `{"schemaVersion":${STORAGE_SCHEMA_VERSION},"prefs":${JSON.stringify(data.prefs)},"projects":${projects},"sessions":`;
  return `${prefix}${entriesJson(data.sessions, MAX_SNAPSHOT_CHARS - prefix.length - 1)}}`;
}

function release(key: string, scope: Scope): void {
  if (scope.snapshot.ready && !scope.writing && scope.listeners.size === 0 && scopes.get(key) === scope) scopes.delete(key);
}

function publish(scope: Scope, data: Data): void {
  scope.snapshot = { ...data, ready: true };
  for (const notify of scope.listeners) notify();
}

function persist(key: string, scope: Scope): void {
  scope.dirty = true;
  if (scope.writing) return;
  scope.writing = true;
  // 切换 Host 不打断旧 Host 的写入。每个 Host 保留自己的队列并合并待写快照。
  void Promise.resolve().then(async () => {
    while (scope.dirty) {
      scope.dirty = false;
      try {
        await AsyncStorage.setItem(key, serialize(scope.snapshot));
      } catch {
        // 存储失败不影响内存偏好，下次实际变更时再写。
      }
    }
    scope.writing = false;
    release(key, scope);
  });
}

function scopeFor(key: string): Scope {
  const existing = scopes.get(key);
  if (existing) return existing;
  const scope: Scope = { snapshot: LOADING, listeners: new Set(), beforeLoad: [], dirty: false, writing: false };
  scopes.set(key, scope);
  void load(key).then((saved) => {
    const merged = scope.beforeLoad.reduce((current, change) => change(current), saved);
    scope.beforeLoad = [];
    // 先安排落盘，再通知订阅者，避免通知期间的卸载提前释放该写入域。
    if (merged !== saved) persist(key, scope);
    publish(scope, merged);
    release(key, scope);
  });
  return scope;
}

function changeScope(key: string, change: Change): void {
  const scope = scopeFor(key);
  const current = scope.snapshot;
  if (!current.ready) {
    scope.beforeLoad.push(change);
    return;
  }
  const next = change(current);
  if (next !== current) {
    persist(key, scope);
    publish(scope, next);
  }
}

function mergeEntry<V extends object>(entries: ReadonlyMap<string, V>, key: string, value: V, limit: number, retain?: (value: V) => boolean): ReadonlyMap<string, V> {
  const next = Object.values(value).some((field) => field !== undefined) ? value : undefined;
  if (JSON.stringify(next) === JSON.stringify(entries.get(key))) return entries;
  const copy = new Map(entries);
  copy.delete(key);
  if (next) copy.set(key, next);
  if (copy.size > limit) {
    // 优先淘汰被动阅读记录，尽量保留显式置顶、别名和书签等。
    let oldest = copy.keys().next().value!;
    if (retain) {
      for (const [id, fields] of copy) {
        if (id !== key && !retain(fields)) { oldest = id; break; }
      }
    }
    copy.delete(oldest);
  }
  return copy;
}

function changeSession(data: Data, key: string, value: SessionLocalPreferences): Data {
  const sessions = mergeEntry(data.sessions, key, value, MAX_SESSION_ENTRIES,
    (entry) => Boolean(entry.pinned || entry.alias || entry.archived || entry.muted || entry.manualUnread || entry.bookmarks?.length));
  return sessions === data.sessions ? data : { ...data, sessions };
}

function forGeneration(value: SessionLocalPreferences, generation?: string): SessionLocalPreferences {
  if (generation === undefined) return value;
  const readAnchor = anchorForGeneration(value.readAnchor, generation);
  const bookmarks = value.bookmarks?.every((bookmark) => bookmark.generation === generation)
    ? value.bookmarks : value.bookmarks?.filter((bookmark) => bookmark.generation === generation);
  const readProgress = value.readProgress?.generation !== undefined && value.readProgress.generation !== generation ? undefined : value.readProgress;
  return readAnchor === value.readAnchor && bookmarks === value.bookmarks && readProgress === value.readProgress
    ? value : { ...value, readAnchor, bookmarks, readProgress };
}

export function SessionPreferencesProvider({ hostUrl, token, children }: { hostUrl: string; token?: string; children: React.ReactNode }) {
  const key = scopeKey(hostUrl, token);
  const subscribe = useCallback((notify: () => void) => {
    if (!key) return () => {};
    const scope = scopeFor(key);
    scope.listeners.add(notify);
    return () => {
      scope.listeners.delete(notify);
      release(key, scope);
    };
  }, [key]);
  const getSnapshot = useCallback(() => key ? scopes.get(key)?.snapshot ?? LOADING : LOADING, [key]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const actions = useMemo<Pick<SessionPreferences, "updateSession" | "updateProject" | "updatePrefs" | "markRead">>(() => ({
    updateSession(target, partial) {
      const id = targetKey(target);
      if (!key || !id) return;
      const patch = cleanPatch(partial, cleanSession(partial));
      changeScope(key, (data) => changeSession(data, id, { ...data.sessions.get(id), ...patch }));
    },
    updateProject(cwd, partial) {
      const id = projectKey(cwd);
      if (!key || !id) return;
      const patch = cleanPatch(partial, cleanProject(partial));
      changeScope(key, (data) => {
        const projects = mergeEntry(data.projects, id, { ...data.projects.get(id), ...patch }, MAX_PROJECT_ENTRIES);
        return projects === data.projects ? data : { ...data, projects };
      });
    },
    updatePrefs(partial) {
      if (!key) return;
      const patch = cleanPatch(partial, cleanPrefs(partial));
      changeScope(key, (data) => {
        const prefs = { ...data.prefs, ...patch };
        return prefs.compact === data.prefs.compact && prefs.sort === data.prefs.sort && prefs.collapseThinking === data.prefs.collapseThinking
          ? data : { ...data, prefs };
      });
    },
    markRead(target, progress) {
      const id = targetKey(target);
      if (!key || !id) return;
      const readAnchor = cleanAnchor(progress.anchor);
      if (progress.anchor !== undefined && !readAnchor) return;
      const readProgress = progress.atTail === true
        ? cleanProgress({ messageCount: progress.messageCount, updatedAt: progress.updatedAt, generation: readAnchor?.generation })
        : undefined;
      changeScope(key, (data) => {
        const previous = data.sessions.get(id);
        const oldRead = previous?.readProgress;
        const newGeneration = oldRead?.generation && readProgress?.generation && oldRead.generation !== readProgress.generation;
        if (readProgress && oldRead && !newGeneration && readProgress.messageCount < oldRead.messageCount) return data;
        return changeSession(data, id, {
          ...previous,
          ...(readAnchor ? { readAnchor } : {}),
          ...(readProgress ? { readProgress: { ...readProgress, generation: readProgress.generation ?? oldRead?.generation }, manualUnread: undefined } : {}),
        });
      });
    },
  }), [key]);
  const value = useMemo<SessionPreferences>(() => {
    if (!key) return EMPTY_CONTEXT;
    return {
      ...actions,
      ready: snapshot.ready,
      prefs: snapshot.prefs,
      getSession(target, generation) {
        const id = targetKey(target);
        return id ? forGeneration(snapshot.sessions.get(id) ?? EMPTY_SESSION, generation) : EMPTY_SESSION;
      },
      getProject(cwd) {
        const id = projectKey(cwd);
        return (id && snapshot.projects.get(id)) || EMPTY_PROJECT;
      },
      isUnread(summary) {
        const id = targetKey(summary.target);
        if (!id || !snapshot.ready) return false;
        const local = snapshot.sessions.get(id);
        // 状态切换也会改活动时间。只凭消息增长或手动标记判定未读，不受归档和静音影响。
        return local?.manualUnread === true || (nonnegativeInteger(summary.messageCount) ?? 0) > (local?.readProgress?.messageCount ?? 0);
      },
    };
  }, [actions, key, snapshot]);
  return <PreferencesContext.Provider value={value}>{children}</PreferencesContext.Provider>;
}

export function useSessionPreferences(): SessionPreferences {
  return useContext(PreferencesContext);
}
