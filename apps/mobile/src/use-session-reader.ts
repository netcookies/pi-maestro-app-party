import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { SessionTargetIdentity, TimelineItem } from "@maestro-mobile/shared";
import { sessionTargetKey, type HistoryHit, type HistoryMatches, type HistorySearch, type MessageAnchor, type SessionWindow, type ToolBodyPage, type WindowQuery } from "@maestro-mobile/mobile-sdk/protocol";
import {
  FOLLOW_WINDOW_SIZE, MAX_BOOKMARKS, MAX_READER_HITS, MAX_WINDOW_REQUEST, READING_WINDOW_SIZE, WINDOW_STEP, ReaderRequestGate, countNewReaderMessages, edgeReaderQuery, findReaderItem,
  matchesReaderAnchor, parseReaderAnchor, readerAnchorKey, readerAroundExtension, readerFault, validReaderPage, type ReaderFault,
} from "./session-detail-state";
import { useSessionPreferences } from "./session-preferences";
import { isSystemContinuationPrompt } from "./notice";
import { isDialogueItem, type TimelineFilter } from "./timeline-rows";

export type ReaderMode = "follow" | "reading";
export type ReaderPanel = "search" | "questions" | "bookmarks";
export type ReaderNotice = ReaderFault | "atFirstTurn" | "atLastTurn";
export interface ReaderLocation { scope: string; serial: number; itemId: string; anchor?: MessageAnchor }
export interface ReaderWindow { mode: ReaderMode; page?: Omit<SessionWindow, "items">; items: readonly TimelineItem[] }
export type ReaderToolLoader = (anchor: MessageAnchor, offset: number, signal?: AbortSignal) => Promise<ToolBodyPage>;

export interface SessionReaderInput {
  scope: string;
  connectionGeneration: number;
  target?: SessionTargetIdentity;
  focused: boolean;
  connected: boolean;
  hydrated: boolean;
  supportsWindows: boolean;
  window?: ReaderWindow;
  liveItems: readonly TimelineItem[];
  legacyHasMore: boolean;
  messageCount: number;
  streaming?: boolean;
  unverifiedReplaySeq?: number;
  knownTailEnd?: number;
  routeAnchor?: string;
  readSessionWindow(target: SessionTargetIdentity, query: WindowQuery, signal?: AbortSignal): Promise<SessionWindow>;
  applySessionWindow(target: SessionTargetIdentity, page: SessionWindow, direction: WindowQuery["direction"], fence?: { anchor?: MessageAnchor; connectionGeneration: number }): void;
  searchMessages(target: SessionTargetIdentity, query: HistorySearch, signal?: AbortSignal): Promise<HistoryMatches>;
  readToolBody(target: SessionTargetIdentity, anchor: MessageAnchor, offset: number, signal?: AbortSignal): Promise<ToolBodyPage>;
  setSessionReader(target: SessionTargetIdentity | null, mode: ReaderMode): void;
  reloadSnapshot(signal?: AbortSignal): Promise<void>;
  loadLegacyBefore(): Promise<unknown>;
  searchLegacy(keyword: string): Promise<{ matches: { index: number; text: string }[] }>;
}

export interface ReaderHit { key: string; index: number; text: string; anchor?: MessageAnchor }
export interface ReaderResults {
  serial: string;
  status: "idle" | "pending" | "done" | "error";
  hits: readonly ReaderHit[];
  nextCursor?: string;
  error?: ReaderFault;
}

const EMPTY_RESULTS: ReaderResults = { serial: "", status: "idle", hits: [] };
const EMPTY_BOOKMARKS: readonly MessageAnchor[] = [];
const latestQuery: WindowQuery = { direction: "latest", limit: FOLLOW_WINDOW_SIZE };
const isQuestion = (item: TimelineItem) => item.kind === "user" && !isSystemContinuationPrompt(item.text);

function readerHits(hits: readonly HistoryHit[], target: SessionTargetIdentity, generation?: string): ReaderHit[] {
  const key = sessionTargetKey(target);
  return hits.filter((hit) => sessionTargetKey(hit.target) === key && (!generation || hit.anchor.generation === generation))
    .map((hit) => ({ key: readerAnchorKey(hit.anchor), index: hit.anchor.index, text: hit.text, anchor: hit.anchor }));
}

function mergeHits(current: readonly ReaderHit[], fresh: readonly ReaderHit[]): ReaderHit[] {
  return [...new Map([...current, ...fresh].map((hit) => [hit.key, hit])).values()].slice(-MAX_READER_HITS);
}

interface WindowJob {
  target: SessionTargetIdentity;
  signal: AbortSignal;
  active: () => boolean;
  read: (query: WindowQuery) => Promise<SessionWindow | undefined>;
  apply: (page: SessionWindow, direction: WindowQuery["direction"], anchor?: MessageAnchor) => boolean;
}

async function readAround(job: WindowJob, anchor: MessageAnchor): Promise<SessionWindow | undefined> {
  const page = await job.read({ direction: "around", limit: MAX_WINDOW_REQUEST, anchor });
  if (!page) return;
  const extension = readerAroundExtension(page, anchor);
  if (!extension) return page;
  // 单帧最多 500 个原始记录；用同代次相邻分页补到阅读预算，且只提交一次。
  try {
    const next = await job.read(extension);
    if (!next) return job.active() ? page : undefined;
    if (page.items.length + next.items.length > READING_WINDOW_SIZE + WINDOW_STEP) return page;
    const totalEntries = Math.max(page.totalEntries, next.totalEntries);
    return extension.direction === "before"
      ? { ...page, start: next.start, totalEntries, items: [...next.items, ...page.items] }
      : { ...page, end: next.end, totalEntries, items: [...page.items, ...next.items] };
  } catch (error) {
    if (readerFault(error) === "historyChanged") throw error;
    // 补页受字节预算或网络限制时，主页面中的精确命中仍可用。
    return job.active() ? page : undefined;
  }
}

export function useSessionReader(input: SessionReaderInput) {
  const targetKey = input.target && sessionTargetKey(input.target);
  const fence = JSON.stringify([input.scope, input.connectionGeneration, targetKey, input.focused, input.connected]);
  const windowGeneration = input.window?.page?.generation;
  const searchFence = JSON.stringify([fence, windowGeneration, input.supportsWindows]);
  const current = useRef({ input, fence, searchFence, windowGeneration });
  current.current = { input, fence, searchFence, windowGeneration };
  const preferences = useSessionPreferences();
  const local = preferences.getSession(input.target, windowGeneration);
  const localRef = useRef(local);
  localRef.current = local;
  const prefsRef = useRef(preferences);
  prefsRef.current = preferences;
  const bookmarks = local.bookmarks ?? EMPTY_BOOKMARKS;

  const windowGate = useRef(new ReaderRequestGate()).current;
  const searchGate = useRef(new ReaderRequestGate()).current;
  const [panelState, setPanelState] = useState<{ scope: string; panel: ReaderPanel | null }>();
  const panel = panelState?.scope === input.scope ? panelState.panel : null;
  const [keywordState, setKeyword] = useState<{ scope: string; value: string }>();
  const keyword = keywordState?.scope === input.scope ? keywordState.value : "";
  const [searchResult, setSearchResult] = useState<ReaderResults>(EMPTY_RESULTS);
  const results = searchResult.serial.startsWith(`${searchFence}:`) ? searchResult : EMPTY_RESULTS;
  const [noticeState, setNoticeState] = useState<{ fence: string; value: ReaderNotice }>();
  const [pending, setPending] = useState<{ fence: string; kind: string }>();
  const [filterState, setFilterState] = useState<{ scope: string; value: TimelineFilter }>();
  const filter = filterState?.scope === input.scope ? filterState.value : "all";
  const [locationState, setLocation] = useState<ReaderLocation>();
  const locationSerial = useRef(0);
  const location = locationState?.scope === input.scope
    && (!locationState.anchor || !windowGeneration || locationState.anchor.generation === windowGeneration) ? locationState : undefined;
  const mode = input.window?.mode ?? "follow";
  const observed = useRef<{ scope: string; anchor?: MessageAnchor; itemId?: string }>({ scope: input.scope });
  const baseline = useRef<{ scope: string; count: number; liveItems: readonly TimelineItem[]; appended: number; knownEnd?: number } | undefined>(undefined);
  const [appendCount, setAppendCount] = useState(0);
  const activeRegistration = useRef(false);
  const initialized = useRef<string | undefined>(undefined);
  const [tailRequest, setTailRequest] = useState(0);
  const newCount = mode === "reading" && baseline.current?.scope === input.scope ? Math.max(appendCount, input.messageCount - baseline.current.count) : 0;
  const checkedNewTail = input.window?.page !== undefined && baseline.current?.knownEnd !== undefined
    && input.window.page.end > baseline.current.knownEnd && input.window.page.end === input.window.page.totalEntries
    && input.window.items[input.window.items.length - 1]?.id === input.liveItems[input.liveItems.length - 1]?.id;
  const mayHaveNewer = useCallback(() => {
    const value = current.current.input;
    const start = baseline.current;
    if (start?.scope !== value.scope || (!start.appended && value.messageCount <= start.count)) return false;
    const window = value.window;
    return !window?.page || start.knownEnd === undefined || window.page.end <= start.knownEnd
      || window.items[window.items.length - 1]?.id !== value.liveItems[value.liveItems.length - 1]?.id;
  }, []);
  const probedTail = useRef<string | undefined>(undefined);
  const liveTail = input.liveItems[input.liveItems.length - 1];
  const unanchoredId = !liveTail?.anchor && (liveTail?.id.startsWith("tail-") || liveTail?.id.startsWith("replay-")) ? liveTail.id : undefined;
  const snapshotRevision = input.unverifiedReplaySeq;
  const tailProbeKey = JSON.stringify([fence, windowGeneration, snapshotRevision, unanchoredId]);
  const shouldProbeTail = snapshotRevision !== undefined || Boolean(unanchoredId && !input.streaming);

  const setFilter = useCallback((value: TimelineFilter) => setFilterState({ scope: current.current.input.scope, value }), []);
  const notify = useCallback((value: ReaderNotice) => setNoticeState({ fence: current.current.fence, value }), []);
  const dismissNotice = useCallback(() => setNoticeState(undefined), []);

  // Exact target 不变时快照对象可换引用；不因此释放阅读窗口。
  useLayoutEffect(() => {
    const { input: value } = current.current;
    if (!value.focused || !value.target) return;
    activeRegistration.current = true;
    value.setSessionReader(value.target, "follow");
    return () => {
      activeRegistration.current = false;
      value.setSessionReader(null, "follow");
    };
  }, [targetKey, input.focused, input.scope, input.connectionGeneration]);

  useLayoutEffect(() => {
    // 同一屏幕重获焦点时 fence 可以回到原值；取消传输之外也要清掉该次打开的状态。
    initialized.current = undefined;
    setPending(undefined);
    if (!input.focused) setLocation(undefined);
    return () => windowGate.cancel();
  }, [fence, input.focused, windowGate]);
  useLayoutEffect(() => {
    setSearchResult((previous) => previous.status === "pending" ? EMPTY_RESULTS : previous);
    return () => searchGate.cancel();
  }, [searchFence, searchGate]);

  useEffect(() => {
    if (!input.focused || !input.connected || !input.hydrated || !input.supportsWindows || !windowGeneration
      || !shouldProbeTail || probedTail.current === tailProbeKey) return;
    const controller = new AbortController();
    // 实时尾部完成或收到无代次重放时补查，不为 token delta 拉快照。
    const timer = setTimeout(() => {
      if (current.current.fence !== fence) return;
      probedTail.current = tailProbeKey;
      void current.current.input.reloadSnapshot(controller.signal).catch(() => { /* 主动重载控件仍可用 */ });
    }, 350);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [fence, input.focused, input.connected, input.hydrated, input.supportsWindows, shouldProbeTail, tailProbeKey, windowGeneration]);

  useEffect(() => {
    if (!input.focused || !input.hydrated || !input.target || !preferences.ready) return;
    prefsRef.current.updateSession(input.target, { lastViewedAt: Date.now() });
  }, [input.scope, input.focused, input.hydrated, targetKey, preferences.ready]);

  useLayoutEffect(() => {
    if (mode === "follow" && input.hydrated) {
      baseline.current = undefined;
      setAppendCount(0);
      return;
    }
    const start = baseline.current;
    if (!input.hydrated || start?.scope !== input.scope || start.liveItems === input.liveItems) return;
    start.appended += countNewReaderMessages(start.liveItems, input.liveItems);
    start.liveItems = input.liveItems;
    setAppendCount(start.appended);
  }, [mode, input.hydrated, input.liveItems, input.scope]);

  const beginReading = useCallback(() => {
    const { input: value } = current.current;
    if (baseline.current?.scope !== value.scope) {
      baseline.current = { scope: value.scope, count: value.messageCount, liveItems: value.liveItems, appended: 0, knownEnd: value.knownTailEnd };
      setAppendCount(0);
    }
  }, []);

  const setMode = useCallback((next: ReaderMode) => {
    const { input: value } = current.current;
    if (!value.target || !value.hydrated || !activeRegistration.current) return;
    if (next === "reading") beginReading();
    value.setSessionReader(value.target, next);
  }, [beginReading]);

  const announceLocation = useCallback((item: TimelineItem, anchor?: MessageAnchor) => {
    const { input: value } = current.current;
    if (filter === "important" || !isDialogueItem(item)) setFilter("all");
    setPanelState({ scope: value.scope, panel: null });
    setLocation({ scope: value.scope, serial: ++locationSerial.current, itemId: item.id, anchor });
    observed.current = { scope: value.scope, itemId: item.id, anchor };
    beginReading();
  }, [beginReading, filter, setFilter]);

  const runWindow = useCallback(async (kind: string, operation: (job: WindowJob) => Promise<void>) => {
    const start = current.current;
    const { target, hydrated, focused, connected } = start.input;
    if (!target || !hydrated || !focused || !connected || !activeRegistration.current) return;
    const ticket = windowGate.begin();
    const active = () => ticket.isCurrent() && current.current.fence === start.fence && activeRegistration.current;
    setPending({ fence: start.fence, kind });
    dismissNotice();
    try {
      await operation({
        target,
        signal: ticket.signal,
        active,
        async read(query) {
          const page = await start.input.readSessionWindow(target, query, ticket.signal);
          if (!active()) return;
          const now = current.current.windowGeneration;
          if (now !== start.windowGeneration && now !== page.generation) return;
          if (!validReaderPage(page, query)) throw new Error("history_changed");
          return page;
        },
        apply(page, direction, anchor) {
          const now = current.current.windowGeneration;
          if (!active() || (now !== start.windowGeneration && now !== page.generation)) return false;
          current.current.input.applySessionWindow(target, page, direction, { anchor, connectionGeneration: start.input.connectionGeneration });
          return true;
        },
      });
    } catch (error) {
      if (active()) notify(readerFault(error));
    } finally {
      if (active()) setPending(undefined);
      ticket.finish();
    }
  }, [windowGate, dismissNotice, notify]);

  const jumpTo = useCallback(async (anchor: MessageAnchor): Promise<boolean> => {
    const { input: value, windowGeneration: generation } = current.current;
    if (!value.supportsWindows) { notify("exactUnavailable"); return false; }
    if (generation && anchor.generation !== generation) { notify("historyChanged"); return false; }
    let applied = false;
    await runWindow("around", async (job) => {
      const page = await readAround(job, anchor);
      if (!page) return;
      const item = findReaderItem(page.items, anchor);
      if (!item) { notify("historyChanged"); return; }
      if (!job.apply(page, "around", anchor)) return;
      announceLocation(item, item.anchor);
      applied = true;
    });
    return applied;
  }, [announceLocation, notify, runWindow]);

  const jumpToLoaded = useCallback((item: TimelineItem) => {
    const { input: value } = current.current;
    if ((value.window?.items ?? value.liveItems).some((candidate) => candidate.id === item.id)) {
      windowGate.cancel();
      setPending(undefined);
      dismissNotice();
      setMode("reading");
      announceLocation(item, item.anchor);
    } else if (item.anchor) {
      void jumpTo(item.anchor);
    } else {
      notify("exactUnavailable");
    }
  }, [announceLocation, dismissNotice, jumpTo, notify, setMode, windowGate]);

  const goLatest = useCallback(async () => {
    await runWindow("latest", async (job) => {
      if (current.current.input.supportsWindows && current.current.windowGeneration) {
        const page = await job.read(latestQuery);
        if (!page || !job.apply(page, "latest")) return;
      } else {
        // 无文件或旧 Host 使用完整的旧恢复路径，而非猜测索引。
        await current.current.input.reloadSnapshot(job.signal);
        if (!job.active()) return;
        setMode("follow");
      }
      setLocation(undefined);
      setTailRequest((value) => value + 1);
    });
  }, [runWindow, setMode]);

  const edge = useCallback(async (direction: "before" | "after") => {
    await runWindow(direction, async (job) => {
      const { input: value } = current.current;
      const query = edgeReaderQuery(value.window?.page, direction, mayHaveNewer());
      if (query && value.supportsWindows) {
        const page = await job.read(query);
        if (!page) return;
        setMode("reading");
        job.apply(page, direction, query.anchor);
      } else if (direction === "before" && value.legacyHasMore && !value.window?.page) {
        setMode("reading");
        await value.loadLegacyBefore();
      }
    });
  }, [mayHaveNewer, runWindow, setMode]);

  const moveTurn = useCallback(async (direction: "before" | "after") => {
    const { input: value } = current.current;
    const items = value.window?.items ?? value.liveItems;
    const position = observed.current.scope === value.scope ? observed.current : undefined;
    const observedIndex = position ? items.findIndex((item) => item.id === position.itemId
      || (position.anchor && matchesReaderAnchor(item.anchor, position.anchor))) : -1;
    const start = observedIndex >= 0 ? observedIndex : items.length;
    const item = (direction === "before" ? items.slice(0, start).reverse() : items.slice(start + 1)).find(isQuestion);
    if (item) { jumpToLoaded(item); return; }
    if (!value.supportsWindows || !value.window?.page) { notify("exactUnavailable"); return; }
    await runWindow("turn", async (job) => {
      let bounds: Omit<SessionWindow, "items"> = value.window!.page!;
      let query = edgeReaderQuery(bounds, direction, mayHaveNewer());
      // 可能连续数页只有工具或不可见记录；逐页扫描、随时可取消，不把扫描结果放进内存窗口。
      while (query && job.active()) {
        const page = await job.read(query);
        if (!page) return;
        const found = (direction === "before" ? [...page.items].reverse() : page.items).find(isQuestion);
        if (found?.anchor) {
          const around = await readAround(job, found.anchor);
          if (!around || !job.apply(around, "around", found.anchor)) return;
          announceLocation(found, found.anchor);
          return;
        }
        bounds = page;
        query = edgeReaderQuery(bounds, direction);
      }
      if (job.active()) notify(direction === "before" ? "atFirstTurn" : "atLastTurn");
    });
  }, [announceLocation, jumpToLoaded, mayHaveNewer, notify, runWindow]);

  const cancelNavigation = useCallback(() => {
    windowGate.cancel();
    setPending(undefined);
  }, [windowGate]);

  const consumedRoute = useRef<string | undefined>(undefined);
  const routeKey = JSON.stringify([input.scope, input.routeAnchor]);
  const initKey = JSON.stringify([fence, input.routeAnchor]);
  const routeRequested = Boolean(input.routeAnchor) && consumedRoute.current !== routeKey;
  const savedAnchor = local.readAnchor;
  const lastAnchored = (input.window?.items ?? input.liveItems).findLast((item) => item.anchor)?.anchor;
  const restoreSaved = savedAnchor && windowGeneration === savedAnchor.generation
    && !(matchesReaderAnchor(lastAnchored, savedAnchor) && local.readProgress?.messageCount === input.messageCount);
  const waitingForRestore = input.focused && initialized.current !== initKey && input.supportsWindows && Boolean(routeRequested || restoreSaved);
  useEffect(() => {
    if (!input.focused || !input.connected || !input.hydrated || !input.target || (!routeRequested && !preferences.ready)) return;
    if (initialized.current === initKey) return;
    initialized.current = initKey;
    const routeAnchor = routeRequested ? parseReaderAnchor(input.routeAnchor) : undefined;
    if (routeRequested) {
      if (!routeAnchor || !input.supportsWindows || (windowGeneration && windowGeneration !== routeAnchor.generation)) {
        consumedRoute.current = routeKey;
        notify(!input.supportsWindows || !routeAnchor ? "exactUnavailable" : "historyChanged");
      } else {
        // 断线取消不消费导航意图；恢复连接后可按同一精确锚点重试。
        void jumpTo(routeAnchor).then((applied) => { if (applied && current.current.fence === fence) consumedRoute.current = routeKey; });
      }
      return;
    }
    if (input.supportsWindows && restoreSaved && savedAnchor) { void jumpTo(savedAnchor); return; }
    const page = input.window?.page;
    if (input.supportsWindows && page && page.start > 0 && page.end - page.start < FOLLOW_WINDOW_SIZE) {
      void runWindow("initial", async (job) => {
        const latest = await job.read(latestQuery);
        if (latest) job.apply(latest, "latest");
      });
    }
  }, [fence, initKey, input, jumpTo, notify, preferences.ready, restoreSaved, routeKey, routeRequested, runWindow, savedAnchor, windowGeneration]);

  const queryPanel = useCallback(async (kind: "search" | "questions", text: string, cursor?: string, earlier: readonly ReaderHit[] = []) => {
    const start = current.current;
    const value = start.input;
    const search = kind === "questions" ? "" : text.trim();
    if (!value.target || !value.connected || !value.hydrated || (kind === "search" && !search)) return;
    const serial = `${start.searchFence}:${JSON.stringify([kind, search])}`;
    const ticket = searchGate.begin();
    const active = () => ticket.isCurrent() && current.current.searchFence === start.searchFence;
    setSearchResult({ serial, status: "pending", hits: earlier });
    try {
      if (!value.supportsWindows) {
        const legacy = kind === "search" ? await value.searchLegacy(search) : undefined;
        if (!active()) return;
        setSearchResult({ serial, status: "done", error: "exactUnavailable", hits: legacy?.matches.map((hit, i) => ({ ...hit, key: `legacy:${hit.index}:${i}` })) ?? [] });
        return;
      }
      const response = await value.searchMessages(value.target, { keyword: search, ...(kind === "questions" ? { questionsOnly: true } : {}), ...(cursor ? { cursor } : {}) }, ticket.signal);
      if (!active()) return;
      const hits = readerHits(response.matches, value.target, start.windowGeneration);
      if (response.matches.length > 0 && hits.length === 0) {
        setSearchResult({ serial, status: "error", hits: [], error: "historyChanged" });
        return;
      }
      setSearchResult({ serial, status: "done", hits: mergeHits(earlier, hits), nextCursor: response.nextCursor });
    } catch (error) {
      if (active()) {
        const fault = readerFault(error);
        setSearchResult({ serial, status: "error", hits: fault === "historyChanged" ? [] : earlier, error: fault, nextCursor: fault === "historyChanged" ? undefined : cursor });
      }
    } finally {
      ticket.finish();
    }
  }, [searchGate]);

  const openPanel = (next: ReaderPanel) => {
    searchGate.cancel();
    setSearchResult(EMPTY_RESULTS);
    setPanelState({ scope: input.scope, panel: panel === next ? null : next });
    if (panel !== next && next === "questions") void queryPanel("questions", "");
  };
  const closePanel = () => {
    searchGate.cancel();
    setPanelState({ scope: input.scope, panel: null });
  };
  const changeKeyword = (text: string) => {
    searchGate.cancel();
    setSearchResult(EMPTY_RESULTS);
    setKeyword({ scope: input.scope, value: text });
  };

  const toggleBookmark = useCallback((anchor: MessageAnchor) => {
    const { input: value, windowGeneration: generation } = current.current;
    const prefs = prefsRef.current;
    if (!value.target || !prefs.ready || generation !== anchor.generation) return;
    const latest = prefs.getSession(value.target, generation).bookmarks ?? EMPTY_BOOKMARKS;
    const isBookmarked = latest.some((candidate) => matchesReaderAnchor(candidate, anchor));
    prefs.updateSession(value.target, { bookmarks: isBookmarked ? latest.filter((candidate) => !matchesReaderAnchor(candidate, anchor)) : [...latest, anchor].slice(-MAX_BOOKMARKS) });
  }, []);

  const toolLoader = useCallback<ReaderToolLoader>(async (anchor, offset, signal) => {
    const start = current.current;
    const value = start.input;
    if (!value.target || !value.connected || !value.focused || !value.supportsWindows) throw new Error("Unavailable");
    // 实时正文的临时地址不能进入书签，但可在同一条连接向 Host 读取。
    const liveBody = anchor.generation.startsWith("live:");
    if (!liveBody && anchor.generation !== start.windowGeneration) throw new Error("history_changed");
    const result = await value.readToolBody(value.target, anchor, offset, signal);
    if (signal?.aborted || current.current.fence !== start.fence || (!liveBody && current.current.windowGeneration !== anchor.generation)) {
      throw new Error("history_changed");
    }
    return result;
  }, []);

  const recordVisible = useCallback((itemId: string | undefined, anchor: MessageAnchor | undefined) => {
    observed.current = { scope: current.current.input.scope, itemId, anchor };
  }, []);

  return {
    mode, filter, setFilter, panel, openPanel, closePanel, keyword, changeKeyword, results,
    search: () => queryPanel("search", keyword),
    moreResults: () => panel && panel !== "bookmarks" ? queryPanel(panel, keyword, results.nextCursor, results.nextCursor ? results.hits : undefined) : undefined,
    windowPending: pending?.fence === fence ? pending.kind : undefined,
    cancelNavigation, notice: noticeState?.fence === fence ? noticeState.value : undefined, dismissNotice, notify,
    jumpTo, jumpToLoaded, location, tailRequest, goLatest, edge, moveTurn, recordVisible, setMode, waitingForRestore,
    hasEarlier: Boolean(input.supportsWindows && input.window?.page ? edgeReaderQuery(input.window.page, "before") : input.legacyHasMore),
    hasLater: Boolean(input.supportsWindows && edgeReaderQuery(input.window?.page, "after", newCount > 0 && !checkedNewTail)),
    bookmarks, toggleBookmark, preferences, local,
    bookmarkEnabled: preferences.ready && input.supportsWindows && Boolean(windowGeneration),
    toggleThinking: () => preferences.updatePrefs({ collapseThinking: !preferences.prefs.collapseThinking }),
    toolLoader: input.supportsWindows && input.connected && input.focused ? toolLoader : undefined,
    newCount, checkedNewTail,
  };
}
