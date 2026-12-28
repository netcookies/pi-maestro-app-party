import {
  isMessageAnchor,
  type MessageAnchor,
  type SessionWindow,
  type TimelineItem,
  type WindowQuery,
} from "@maestro-mobile/mobile-sdk/protocol";
import type { AppState, SessionReaderEvent, SessionWindowEvent } from "./app-state";

export type SessionPage = Omit<SessionWindow, "items">;
export type SessionReaderMode = "follow" | "reading";
export interface SessionReaderWindow {
  mode: SessionReaderMode;
  page?: SessionPage;
  items: TimelineItem[];
}
export interface SessionFileWindow {
  generation: string;
  livePage?: SessionPage;
  /** 无代次重放可能改变文件；即使没有更新可见行，打开的详情也向 Host 复核。 */
  unverifiedReplaySeq?: number;
  retired: readonly string[];
}

export const MAX_LIVE_TIMELINE_ITEMS = 400;
export const MAX_READING_TIMELINE_ITEMS = 600;
export const MAX_INACTIVE_TIMELINE_KEYS = 8;
const MAX_RETIRED_FILE_GENERATIONS = 4;
const EMPTY: TimelineItem[] = [];

type Direction = WindowQuery["direction"];

function anchorKey(item: TimelineItem): string | undefined {
  const anchor = item.anchor;
  return anchor && JSON.stringify([anchor.generation, anchor.index, anchor.itemId ?? item.id]);
}

function sameAnchor(a: MessageAnchor, b: MessageAnchor, aId: string, bId: string): boolean {
  return a.generation === b.generation && a.index === b.index && (a.itemId ?? aId) === (b.itemId ?? bId);
}

function matchesRow(previous: TimelineItem, incoming: TimelineItem): boolean {
  return previous.anchor && incoming.anchor
    ? sameAnchor(previous.anchor, incoming.anchor, previous.id, incoming.id)
    : previous.id === incoming.id;
}

function indexRows<T>(items: TimelineItem[], value: (item: TimelineItem, index: number) => T) {
  const byId = new Map<string, T>();
  const byAnchor = new Map<string, T>();
  items.forEach((item, i) => {
    const entry = value(item, i);
    byId.set(item.id, entry);
    const anchor = anchorKey(item);
    if (anchor !== undefined) byAnchor.set(anchor, entry);
  });
  return (item: TimelineItem) => byId.get(item.id) ?? byAnchor.get(anchorKey(item) ?? "");
}

/** 同一原始序位可以产出正文和多个工具行；只按稳定行 ID 或完整锚点去重。 */
function rowSet() {
  const ids = new Set<string>();
  const anchors = new Set<string>();
  return (item: TimelineItem) => {
    const anchor = anchorKey(item);
    if (ids.has(item.id) || (anchor !== undefined && anchors.has(anchor))) return false;
    ids.add(item.id);
    if (anchor !== undefined) anchors.add(anchor);
    return true;
  };
}

function distinctRows(items: TimelineItem[]): TimelineItem[] {
  const add = rowSet();
  let next: TimelineItem[] | undefined;
  items.forEach((item, i) => {
    if (!add(item)) next ??= items.slice(0, i);
    else next?.push(item);
  });
  return next ?? items;
}

/** 已定位行按序位排列；未定位推送可以夹在同序位的两行之间。 */
function dropPartialRecord(items: TimelineItem[], boundary?: MessageAnchor): TimelineItem[] {
  if (!boundary || items.find(({ anchor }) => anchor)?.anchor?.index !== boundary.index) return items;
  return items.filter(({ anchor }) => anchor?.generation !== boundary.generation || anchor.index !== boundary.index);
}

function recentRows(items: TimelineItem[], limit: number, accepted: (item: TimelineItem) => boolean = () => true) {
  const add = rowSet();
  const rows: TimelineItem[] = [];
  let dropped: TimelineItem | undefined;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (!accepted(item) || !add(item)) continue;
    if (rows.length === limit) { dropped = item; break; }
    rows.push(item);
  }
  return { items: dropPartialRecord(rows.reverse(), dropped?.anchor), dropped };
}

function sameRows(a: TimelineItem[], b: TimelineItem[]): boolean {
  return a === b || (a.length === b.length && a.every((item, i) => item === b[i]));
}

function withPreviewLimit(text: string, end: number): string {
  if (text.length <= end) return text;
  const high = text.charCodeAt(end - 1), low = text.charCodeAt(end);
  return text.slice(0, high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff ? end - 1 : end);
}

function sameValue(a: unknown, b: unknown, depth = 0): boolean {
  if (a === b) return true;
  if (depth >= 12 || !a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const x = a as Record<string, unknown>, y = b as Record<string, unknown>;
  const keys = Object.keys(x);
  return keys.length === Object.keys(y).length && keys.every((key) => Object.hasOwn(y, key) && sameValue(x[key], y[key], depth + 1));
}

/** 实时补丁不一定带文件元信息。保留已验证的锚点和截断预览，不把完整工具正文塞回列表。 */
function mergeRow(previous: TimelineItem, incoming: TimelineItem, keepId = false): TimelineItem {
  if (previous === incoming) return previous;
  const compatible = matchesRow(previous, incoming);
  const anchor = compatible && previous.anchor && (!incoming.anchor
    || incoming.anchor.itemId === previous.anchor.itemId) ? previous.anchor : incoming.anchor;
  const bodyTruncated = incoming.bodyTruncated ?? (compatible ? previous.bodyTruncated : undefined);
  const text = incoming.bodyTruncated === undefined && bodyTruncated && incoming.kind === "tool"
    ? withPreviewLimit(incoming.text, previous.text.length) : incoming.text;
  const id = keepId ? previous.id : incoming.id;
  if (previous.id === id && previous.text === text && previous.anchor === anchor && previous.bodyTruncated === bodyTruncated
    && (Object.keys(previous) as (keyof TimelineItem)[]).every((key) => previous[key] === undefined
      || Object.hasOwn(incoming, key) || key === "anchor" || key === "bodyTruncated")
    && (Object.keys(incoming) as (keyof TimelineItem)[]).every((key) => key === "anchor" || key === "bodyTruncated"
      || key === "text" || key === "id" || sameValue(previous[key], incoming[key]))) return previous;
  return incoming.id === id && incoming.anchor === anchor && incoming.bodyTruncated === bodyTruncated && incoming.text === text
    ? incoming : { ...incoming, id, text, anchor, bodyTruncated };
}

function terminalTool(item: TimelineItem): boolean {
  return item.kind === "tool" && (item.status === "completed" || item.status === "failed");
}

function keepLiveRow(current: TimelineItem, authoritative: TimelineItem): TimelineItem {
  // 较慢的窗口答复不能回滚实时内容；同一工具调用的终态也不能被 running 覆盖。
  if (terminalTool(authoritative) && !terminalTool(current)) return mergeRow(current, authoritative, true);
  return current.anchor && (current.anchor.itemId !== undefined || authoritative.anchor?.itemId === undefined)
    && (current.bodyTruncated !== undefined || authoritative.bodyTruncated === undefined)
    ? current : mergeRow(authoritative, current);
}

function mergeReplayRow(current: TimelineItem, replayed: TimelineItem): TimelineItem {
  return terminalTool(current) && replayed.status === "running" ? keepLiveRow(current, replayed) : mergeRow(current, replayed, true);
}

function withoutKey<T>(map: Map<string, T>, key: string): Map<string, T> {
  if (!map.has(key)) return map;
  const next = new Map(map);
  next.delete(key);
  return next;
}

function withKey<T>(map: Map<string, T>, key: string, value: T): Map<string, T> {
  return map.get(key) === value ? map : new Map(map).set(key, value);
}

function followWindow(items: TimelineItem[], page?: SessionPage): SessionReaderWindow {
  return page ? { mode: "follow", page, items } : { mode: "follow", items };
}

/** 实际显示的目标单独固定；列表的默认端点不能让迟到的页面成为当前阅读页。 */
function publish(
  state: AppState, key: string, live: TimelineItem[], view: SessionReaderWindow, file?: SessionFileWindow,
): AppState {
  let targetedTimelines = withKey(state.targetedTimelines, key, live);
  let sessionWindows = withKey(state.sessionWindows, key, view);
  let sessionFileWindows = file ? withKey(state.sessionFileWindows, key, file) : state.sessionFileWindows;
  let sessionHistory = state.sessionHistory;
  if (sessionWindows.size > MAX_INACTIVE_TIMELINE_KEYS + Number(state.activeSessionReaderKey !== null)) {
    const oldest = [...sessionWindows.keys()].find((candidate) => candidate !== state.activeSessionReaderKey)!;
    // 驱逐历史加载标记，重新打开时必须回 Host 恢复，不能把空缓存当成已加载。
    sessionWindows = withoutKey(sessionWindows, oldest);
    targetedTimelines = withoutKey(targetedTimelines, oldest);
    sessionFileWindows = withoutKey(sessionFileWindows, oldest);
    sessionHistory = withoutKey(sessionHistory, oldest);
  }
  return targetedTimelines === state.targetedTimelines && sessionWindows === state.sessionWindows
    && sessionFileWindows === state.sessionFileWindows && sessionHistory === state.sessionHistory
    ? state : { ...state, targetedTimelines, sessionWindows, sessionFileWindows, sessionHistory };
}

export function setSessionReader(state: AppState, key: string | null, mode: SessionReaderEvent["mode"]): AppState {
  const oldKey = state.activeSessionReaderKey;
  if (oldKey === key && (key === null || state.sessionWindows.get(key)?.mode === mode)) return state;
  let sessionWindows = state.sessionWindows;
  let sessionHistory = state.sessionHistory;
  if (oldKey !== null && (oldKey !== key || mode === "follow")) {
    const old = sessionWindows.get(oldKey);
    if (old) {
      sessionWindows = new Map(sessionWindows);
      sessionWindows.delete(oldKey);
      sessionWindows.set(oldKey, followWindow(state.targetedTimelines.get(oldKey) ?? EMPTY, state.sessionFileWindows.get(oldKey)?.livePage));
    }
    // 旧协议在 Host 维护一次翻页游标；放弃阅读页后须重载快照以重新建立游标。
    if (sessionHistory.get(oldKey)?.legacyPaged) sessionHistory = withoutKey(sessionHistory, oldKey);
  }
  const next = { ...state, activeSessionReaderKey: key, sessionWindows, sessionHistory };
  if (key === null) {
    if (sessionWindows.size <= MAX_INACTIVE_TIMELINE_KEYS || oldKey === null) return next;
    return publish(next, oldKey, state.targetedTimelines.get(oldKey) ?? EMPTY, sessionWindows.get(oldKey)!);
  }
  const live = state.targetedTimelines.get(key) ?? EMPTY;
  const file = state.sessionFileWindows.get(key);
  const view = sessionWindows.get(key) ?? followWindow(live, file?.livePage);
  return publish(next, key, live, view.mode === mode ? view : { ...view, mode }, file);
}

function pageOf({ generation, start, end, totalEntries }: SessionPage): SessionPage {
  return { generation, start, end, totalEntries };
}

export function acceptsSessionPage(state: AppState, key: string, page: SessionPage, items: TimelineItem[]): boolean {
  if (typeof page.generation !== "string" || !page.generation || page.generation.length > 128
    || ![page.start, page.end, page.totalEntries].every(Number.isSafeInteger)
    || page.start < 0 || page.end < page.start || page.totalEntries < page.end
    || state.sessionFileWindows.get(key)?.retired.includes(page.generation)) return false;
  let previousIndex = page.start;
  return items.every(({ anchor }) => {
    if (!isMessageAnchor(anchor) || anchor.generation !== page.generation
      || anchor.index < previousIndex || anchor.index >= page.end) return false;
    previousIndex = anchor.index;
    return true;
  });
}

function advancePageStart(page: SessionPage | undefined, dropped: TimelineItem[]): SessionPage | undefined {
  if (!page) return page;
  let start = page.start;
  for (const { anchor } of dropped) {
    if (anchor?.generation === page.generation && anchor.index < page.end) start = Math.max(start, anchor.index + 1);
  }
  return start === page.start ? page : { ...page, start };
}

function clipLiveTail(items: TimelineItem[], page: SessionPage | undefined) {
  const cut = items.length - MAX_LIVE_TIMELINE_ITEMS;
  if (cut <= 0) return { items, page };
  const dropped = items.slice(0, cut);
  return {
    // 整组从尾窗移出，before 才能从新边界取回同一原始记录的所有行。
    items: dropPartialRecord(items.slice(cut), dropped.findLast(({ anchor }) => anchor)?.anchor),
    page: advancePageStart(page, dropped),
  };
}

function position(item: TimelineItem | undefined): number {
  return item?.anchor?.index ?? Infinity;
}

function orderAnchored(items: TimelineItem[], unanchoredLast = false): TimelineItem[] {
  let last = -1;
  for (const item of items) {
    if (!item.anchor && !unanchoredLast) continue;
    const index = position(item);
    if (index < last) {
      if (unanchoredLast) return items.slice().sort((a, b) => position(a) - position(b));
      // 没有锚点的行只沿用稳定 ID 重叠提供的顺序，不由 seq、文本或时间推算序位。
      const anchored = items.filter((row) => row.anchor).sort((a, b) => position(a) - position(b));
      let i = 0;
      return items.map((row) => row.anchor ? anchored[i++] : row);
    }
    last = index;
  }
  return items;
}

/** 将重叠的重放插入它命中的位置，而不是把迟到的旧尾页无条件接在最新推送后。 */
function mergeLiveTail(current: TimelineItem[], incoming: TimelineItem[], retainDisjoint: boolean, preferCurrent = false): TimelineItem[] {
  const at = indexRows(current, (_item, index) => index);
  const indexOf = (item: TimelineItem) => {
    const i = at(item);
    return i !== undefined && matchesRow(current[i], item) ? i : undefined;
  };
  if (!retainDisjoint && !incoming.some((item) => indexOf(item) !== undefined)) return incoming;
  const add = rowSet();
  const rows: TimelineItem[] = [];
  const append = (item: TimelineItem) => { if (add(item)) rows.push(item); };
  let cursor = 0;
  for (const item of incoming) {
    const i = indexOf(item);
    if (i === undefined) {
      append(item);
    } else {
      while (cursor < i) append(current[cursor++]);
      if (i >= cursor) cursor = i + 1;
      append(preferCurrent ? keepLiveRow(current[i], item) : mergeReplayRow(current[i], item));
    }
  }
  while (cursor < current.length) append(current[cursor++]);
  return orderAnchored(rows);
}

function updateVisible(current: TimelineItem[], incoming: TimelineItem[]): TimelineItem[] {
  const find = indexRows(incoming, (item) => item);
  let next: TimelineItem[] | undefined;
  current.forEach((row, i) => {
    const item = find(row);
    if (!item || !matchesRow(row, item)) return;
    const updated = mergeReplayRow(row, item);
    if (updated !== row) (next ??= current.slice())[i] = updated;
  });
  return next ?? current;
}

function publishTail(state: AppState, key: string, items: TimelineItem[], file: SessionFileWindow | undefined,
  updateReading: (items: TimelineItem[]) => TimelineItem[], forceFollow = false, hydrateReading = false): AppState {
  const current = state.targetedTimelines.get(key);
  const live = current && sameRows(items, current) ? current : items;
  const view = state.sessionWindows.get(key);
  if (!forceFollow && view?.mode === "reading" && (!hydrateReading || view.page || view.items.length > 0)) {
    const updated = updateReading(view.items);
    return publish(state, key, live, updated === view.items ? view : { ...view, items: updated }, file);
  }
  const page = file?.livePage;
  const mode = !forceFollow && view?.mode === "reading" ? "reading" : "follow";
  return publish(state, key, live, view?.mode === mode && view.items === live && view.page === page
    ? view : { ...followWindow(live, page), mode }, file);
}

/** 文件尾观察行的 ID 只在 watcher 中有效；不把它当文件位置。
 * 新增的已定位记录按顺序一对一取代确实相同的临时回显，不能合并会话内同文案的两条消息。
 */
function replacePersistedTailEchoes(current: TimelineItem[], incoming: TimelineItem[], firstCoveredIndex: number): TimelineItem[] {
  if (!current.some((item) => !item.anchor && item.id.startsWith("tail-"))) return current;
  const key = (item: TimelineItem): string | undefined => {
    if (item.kind === "tool" && item.toolCallId && /^(?:tail|replay)-tool-/.test(item.id)) return JSON.stringify(["toolResult", item.toolCallId, item.toolName]);
    if (!item.createdAt || item.bodyTruncated) return undefined;
    return JSON.stringify([item.createdAt, item.kind, item.text, item.images, item.toolName, item.noticeKind, item.noticeSource, item.isError ?? false]);
  };
  const counts = new Map<string, number>();
  for (const item of incoming) {
    if (!item.anchor || item.anchor.index < firstCoveredIndex) continue;
    const token = key(item);
    if (token !== undefined) counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  if (!counts.size) return current;
  return current.filter((item) => {
    if (item.anchor || !item.id.startsWith("tail-")) return true;
    const token = key(item);
    const count = token === undefined ? 0 : counts.get(token) ?? 0;
    if (!count) return true;
    counts.set(token!, count - 1);
    return false;
  });
}

export function loadLivePage(state: AppState, key: string, input: SessionPage, items: TimelineItem[], snapshot: boolean): AppState {
  const previous = state.sessionFileWindows.get(key);
  const changed = previous !== undefined && previous.generation !== input.generation;
  const known = changed ? undefined : previous?.livePage;
  const contiguous = known && known.start <= input.end && input.start <= known.end;
  const end = contiguous ? Math.max(known.end, input.end) : input.end;
  const rawStart = Math.max(end - MAX_LIVE_TIMELINE_ITEMS, contiguous ? Math.min(known.start, input.start) : input.start);
  const projected = recentRows(items, MAX_LIVE_TIMELINE_ITEMS, ({ anchor }) => anchor!.index >= rawStart);
  const incoming = projected.items;
  const uncut = { ...pageOf(input), start: rawStart, end, totalEntries: Math.max(known?.totalEntries ?? 0, input.totalEntries) };
  const bounds = projected.dropped ? advancePageStart(uncut, [projected.dropped])! : uncut;
  const stale = known && input.totalEntries < known.totalEntries && !contiguous;
  if (stale) return snapshot ? state : setSessionReader(state, key, "follow");
  const current = changed ? EMPTY : (state.targetedTimelines.get(key) ?? EMPTY).filter(({ anchor }) =>
    !anchor || (anchor.generation === input.generation && anchor.index >= bounds.start));
  // 首个权威页也能取代已覆盖的 watcher 回显；下一次只消费原水位之后新增的记录。
  const combined = mergeLiveTail(replacePersistedTailEchoes(current, incoming, known?.end ?? input.start), incoming, true, !snapshot);
  const { items: clipped, page: clippedPage } = clipLiveTail(combined, bounds);
  const livePage = clippedPage!;
  const samePage = known && known.start === livePage.start && known.end === livePage.end && known.totalEntries === livePage.totalEntries;
  const file = !changed && previous?.livePage && samePage ? previous : {
    generation: input.generation,
    livePage: samePage ? known : livePage,
    retired: changed ? [...previous.retired, previous.generation].slice(-MAX_RETIRED_FILE_GENERATIONS) : previous?.retired ?? [],
  };
  return publishTail(state, key, clipped, file,
    (visible) => updateVisible(visible, incoming), changed || !snapshot, snapshot && !state.sessionHistory.has(key));
}

export function replaceTimeline(state: AppState, sessionId: string, key: string | undefined, items: TimelineItem[], replay: boolean): AppState {
  if (key === undefined) {
    const next = recentRows(items, MAX_READING_TIMELINE_ITEMS).items;
    return publishLegacy(state, sessionId, next);
  }
  const file = state.sessionFileWindows.get(key);
  const current = state.targetedTimelines.get(key) ?? EMPTY;
  const page = file?.livePage;
  const incoming = recentRows(items, MAX_LIVE_TIMELINE_ITEMS, ({ anchor }) => !anchor || !file || anchor.generation === file.generation).items;
  const liveIncoming = incoming.filter(({ anchor }) => !anchor || !page || anchor.index >= page.start);
  const joined = replay || file ? mergeLiveTail(current, liveIncoming, file !== undefined) : liveIncoming;
  const { items: clipped, page: livePage } = clipLiveTail(joined, page);
  return publishTail(state, key, clipped,
    file && livePage !== page ? { ...file, livePage } : file, (visible) => updateVisible(visible, incoming),
    !replay && !file && state.sessionHistory.get(key)?.legacyPaged === true, !replay && !state.sessionHistory.has(key));
}

/** 只在用户翻页时改变阅读区间。空白原始记录仍属于 Host 返回的区间，不以渲染行数推算。 */
function clipReading(items: TimelineItem[], page: SessionPage, direction: Exclude<Direction, "latest">, focus?: MessageAnchor) {
  const limit = MAX_READING_TIMELINE_ITEMS;
  if (items.length <= limit) return { page, items };
  const index = direction === "around" && focus ? items.findIndex((item) => item.anchor?.index === focus.index
    && (focus.itemId === undefined || (item.anchor.itemId ?? item.id) === focus.itemId)) : -1;
  let first = direction === "before" ? 0 : direction === "after" ? items.length - limit
    : Math.max(0, Math.min(items.length - limit, (index < 0 ? Math.floor(items.length / 2) : index) - Math.floor(limit / 2)));
  let last = first + limit;
  const firstOrdinal = position(items[first]), lastOrdinal = position(items[last - 1]);
  // 优先保留完整的同序位行组；只有单序位过密或命中就在裁剪边缘时才保留部分行。
  if (first > 0 && firstOrdinal !== Infinity && firstOrdinal === position(items[first - 1])) {
    let beyond = first + 1;
    while (beyond < last && position(items[beyond]) === firstOrdinal) beyond++;
    if (beyond < last && (index < first || index >= beyond)) first = beyond;
  }
  if (last < items.length && lastOrdinal !== Infinity && lastOrdinal === position(items[last])) {
    let before = last - 1;
    while (before > first && position(items[before - 1]) === lastOrdinal) before--;
    if (before > first && (index < before || index >= last)) last = before;
  }
  const droppedBefore = position(items[first - 1]), droppedAfter = position(items[last]);
  const start = first === 0 ? page.start : Math.min(page.end, droppedBefore === Infinity ? page.end
    : Math.max(page.start, droppedBefore + (droppedBefore === position(items[first]) ? 0 : 1)));
  const end = droppedAfter === Infinity ? page.end : Math.min(page.end, droppedAfter + (droppedAfter === position(items[last - 1]) ? 1 : 0));
  return { items: items.slice(first, last), page: { ...page, start, end: Math.max(start, end) } };
}

function extendReading(view: SessionReaderWindow & { page: SessionPage }, input: SessionWindow, direction: "before" | "after") {
  const old = view.page;
  const before = direction === "before";
  if (old.generation !== input.generation || (before
    ? input.start > old.start || input.end < old.start || input.end > old.end
    : input.end < old.end || input.start > old.end || input.start < old.start)) return undefined;
  const start = before ? input.start : Math.max(old.start, input.end - MAX_READING_TIMELINE_ITEMS);
  const end = before ? Math.min(old.end, start + MAX_READING_TIMELINE_ITEMS) : input.end;
  const page = { ...old, start, end, totalEntries: Math.max(old.totalEntries, input.totalEntries) };
  const current = indexRows(view.items, (item) => item);
  const overlay = new Map<TimelineItem, TimelineItem>();
  for (const item of input.items) {
    const match = current(item);
    if (match && matchesRow(match, item)) overlay.set(match, keepLiveRow(match, item));
  }
  const oldRows = orderAnchored(overlay.size ? view.items.map((item) => overlay.get(item) ?? item) : view.items, true);
  const left = before ? oldRows : input.items;
  const right = before ? input.items : oldRows;
  const step = before ? 1 : -1;
  const add = rowSet();
  const rows: TimelineItem[] = [];
  let l = before ? 0 : left.length - 1, r = before ? 0 : right.length - 1;
  while ((left[l] || right[r]) && rows.length <= MAX_READING_TIMELINE_ITEMS) {
    const useLeft = !right[r] || (!!left[l] && (before ? position(left[l]) <= position(right[r]) : position(left[l]) >= position(right[r])));
    const raw = useLeft ? left[l] : right[r];
    if (useLeft) l += step;
    else r += step;
    const match = current(raw);
    const row = match ? overlay.get(match) ?? raw : raw;
    const ordinal = position(row);
    if ((ordinal === Infinity ? end === old.end : ordinal >= start && ordinal < end) && add(row)) rows.push(row);
  }
  return clipReading(before ? rows : rows.reverse(), page, direction);
}

export function loadSessionWindow(state: AppState, key: string, event: SessionWindowEvent): AppState {
  const { page, direction, anchor } = event;
  if (state.activeSessionReaderKey !== key || !acceptsSessionPage(state, key, page, page.items)
    || (anchor && anchor.generation !== page.generation)) return state;
  if (direction === "latest") return loadLivePage(state, key, page, page.items, false);
  const file = state.sessionFileWindows.get(key);
  if (file && file.generation !== page.generation) return state;
  const view = state.sessionWindows.get(key);
  const live = state.targetedTimelines.get(key) ?? EMPTY;
  const next = direction === "around" ? clipReading(distinctRows(page.items), pageOf(page), direction, anchor)
    : view?.page ? extendReading({ ...view, page: view.page }, page, direction) : undefined;
  if (!next) return state;
  const visible = direction === "around" ? updateVisible(next.items, live) : next.items;
  if (view?.mode === "reading" && view.page?.generation === next.page.generation && view.page.start === next.page.start
    && view.page.end === next.page.end && view.page.totalEntries === next.page.totalEntries && sameRows(view.items, visible)) return state;
  return publish(state, key, live, { page: next.page, items: visible, mode: "reading" },
    file ?? { generation: page.generation, retired: [] });
}

function publishLegacy(state: AppState, sessionId: string, items: TimelineItem[]): AppState {
  const current = state.timelines.get(sessionId);
  if (current && sameRows(items, current)) return state;
  const timelines = new Map(state.timelines).set(sessionId, items);
  if (timelines.size > MAX_INACTIVE_TIMELINE_KEYS) timelines.delete(timelines.keys().next().value!);
  return { ...state, timelines };
}

function prependRows(current: TimelineItem[], older: TimelineItem[]): TimelineItem[] {
  const find = indexRows(current, (item) => item);
  const add = rowSet();
  const fresh: TimelineItem[] = [];
  for (const item of older) {
    if (!find(item) && add(item)) fresh.push(item);
    if (fresh.length >= MAX_READING_TIMELINE_ITEMS) break;
  }
  if (fresh.length === 0) return current;
  return fresh.concat(current.slice(0, MAX_READING_TIMELINE_ITEMS - fresh.length));
}

export function prependLegacyHistory(state: AppState, sessionId: string, key: string | undefined,
  items: TimelineItem[], hasMore?: boolean): AppState {
  if (key === undefined) return publishLegacy(state, sessionId, prependRows(state.timelines.get(sessionId) ?? EMPTY, items));
  if (state.sessionFileWindows.has(key)) return state;
  const live = state.targetedTimelines.get(key) ?? EMPTY;
  const view = state.sessionWindows.get(key);
  const current = state.sessionHistory.get(key);
  if (state.activeSessionReaderKey !== key) {
    const sessionHistory = items.length > 0 ? withoutKey(state.sessionHistory, key)
      : current && hasMore !== undefined && hasMore !== current.hasMore
        ? withKey(state.sessionHistory, key, { ...current, hasMore }) : state.sessionHistory;
    return sessionHistory === state.sessionHistory ? state : { ...state, sessionHistory };
  }
  const visible = prependRows(view?.items ?? live, items);
  const next = visible === view?.items && view.mode === "reading" ? state
    : publish(state, key, live, { mode: "reading", items: visible });
  return current && (!current.legacyPaged || (hasMore !== undefined && hasMore !== current.hasMore))
    ? { ...next, sessionHistory: withKey(next.sessionHistory, key, { ...current, hasMore: hasMore ?? current.hasMore, legacyPaged: true }) } : next;
}

function updateRow(items: TimelineItem[], index: number, item: TimelineItem): TimelineItem[] {
  if (items[index] === item) return items;
  const next = items.slice();
  next[index] = item;
  return next;
}

export function applyTimelineItem(state: AppState, sessionId: string, key: string | undefined, item: TimelineItem): AppState {
  const live = (key === undefined ? state.timelines.get(sessionId) : state.targetedTimelines.get(key)) ?? EMPTY;
  const file = key === undefined ? undefined : state.sessionFileWindows.get(key);
  if (item.anchor && file && item.anchor.generation !== file.generation) return state;
  const view = key === undefined ? undefined : state.sessionWindows.get(key);
  const reading = view?.mode === "reading" ? view.items : undefined;
  const index = live.findLastIndex((row) => row.id === item.id || matchesRow(row, item));
  if (index >= 0 && !matchesRow(live[index], item)) return state;
  const readingIndex = reading === live ? index : reading?.findLastIndex((row) => matchesRow(row, item)) ?? -1;
  const visible = reading?.[readingIndex];
  const merged = index >= 0 ? mergeRow(live[index], item, true) : visible ? mergeRow(visible, item, true) : item;
  const limit = key === undefined ? MAX_READING_TIMELINE_ITEMS : MAX_LIVE_TIMELINE_ITEMS;
  let next = live;
  let livePage = file?.livePage;
  if (index >= 0) next = updateRow(live, index, merged);
  else if (!merged.anchor || (livePage ? merged.anchor.index >= livePage.start : !visible?.anchor)) {
    const later = merged.anchor ? live.findIndex((row) => row.anchor?.generation === merged.anchor!.generation
      && row.anchor.index > merged.anchor!.index) : -1;
    const insert = later < 0 ? live.length : later;
    const cut = live.length === limit ? 1 : 0;
    if (insert >= cut) {
      const legacyCut = key === undefined ? cut : 0;
      next = live.slice(legacyCut);
      next.splice(insert - legacyCut, 0, merged);
      if (cut && key !== undefined) ({ items: next, page: livePage } = clipLiveTail(next, livePage));
    }
  }
  if (key === undefined) return next === live ? state : publishLegacy(state, sessionId, next);
  return publishTail(state, key, next, file && livePage !== file.livePage ? { ...file, livePage } : file,
    (rows) => reading === live && index >= 0 ? next
      : visible ? updateRow(rows, readingIndex, visible === live[index] ? merged : mergeRow(visible, item, true)) : rows);
}

export function applyTimelineDeltas(state: AppState, sessionId: string, key: string | undefined, deltas: ReadonlyMap<string, string>): AppState {
  const live = (key === undefined ? state.timelines.get(sessionId) : state.targetedTimelines.get(key)) ?? EMPTY;
  const view = key === undefined ? undefined : state.sessionWindows.get(key);
  const reading = view?.mode === "reading" ? view.items : undefined;
  const shared = reading && reading !== live ? new Map<TimelineItem, TimelineItem>() : undefined;
  const apply = (rows: TimelineItem[]): TimelineItem[] => {
    let next: TimelineItem[] | undefined;
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      const delta = deltas.get(row.id);
      if (!delta || (row.kind === "tool" && row.bodyTruncated)) continue;
      const existing = shared?.get(row);
      const updated = existing ?? { ...row, text: row.text + delta };
      if (!existing) shared?.set(row, updated);
      (next ??= rows.slice())[i] = updated;
    }
    return next ?? rows;
  };
  const next = apply(live);
  if (key === undefined) return next === live ? state : publishLegacy(state, sessionId, next);
  const visible = reading === live ? next : reading ? apply(reading) : undefined;
  if (next === live && visible === reading) return state;
  return publishTail(state, key, next, state.sessionFileWindows.get(key), (items) => visible ?? items);
}
