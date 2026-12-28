import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { FlatList, LayoutChangeEvent, NativeScrollEvent, NativeSyntheticEvent, ViewToken } from "react-native";
import type { MessageAnchor } from "@maestro-mobile/mobile-sdk/protocol";
import { isObservedReaderTail, readerAnchorKey, shouldFollowBottomAfterViewportResize } from "./session-detail-state";
import { timelineRowContains, timelineRowKey, type TimelineRow } from "./timeline-rows";
import type { ReaderLocation, ReaderMode } from "./use-session-reader";

const VIEWABILITY = { viewAreaCoveragePercentThreshold: 1 };
const MAINTAIN_VISIBLE = { minIndexForVisible: 1 };
const MAX_MEASURE_RETRIES = 3;

interface ViewportInput {
  scope: string;
  rows: TimelineRow[];
  mode: ReaderMode;
  location?: ReaderLocation;
  tailRequest: number;
  enabled: boolean;
  currentEnd: boolean;
  canMarkTail: boolean;
  hasEarlier: boolean;
  hasLater: boolean;
  paging: boolean;
  messageCount: number;
  tailAnchor?: MessageAnchor;
  generation?: string;
  bottomTolerance: number;
  pageThreshold: number;
  setMode: (mode: ReaderMode) => void;
  page: (direction: "before" | "after") => void;
  recordVisible: (itemId: string | undefined, anchor: MessageAnchor | undefined) => void;
  persist: (anchor: MessageAnchor | undefined, atTail: boolean) => void;
  onExactScrollFailed: () => void;
}

function firstItem(row: TimelineRow) {
  return row.type === "item" ? row.item : row.items[0];
}

export function useReaderViewport(input: ViewportInput) {
  const listRef = useRef<FlatList<TimelineRow>>(null);
  const live = useRef(input);
  live.current = input;
  const scopeRef = useRef(input.scope);
  const following = useRef(input.mode === "follow");
  const visible = useRef<TimelineRow[]>([]);
  const metrics = useRef({ offset: 0, content: 0, viewport: 0 });
  const frame = useRef<number | undefined>(undefined);
  const measureFrame = useRef<number | undefined>(undefined);
  const exactDeadline = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const dragging = useRef(false);
  const pagedThisGesture = useRef(false);
  const lastRead = useRef<string | undefined>(undefined);
  const lastSaved = useRef<string | undefined>(undefined);
  const scheduledRead = useRef<{ save: () => void; timer: ReturnType<typeof setTimeout> } | undefined>(undefined);
  const seenLocation = useRef<ReaderLocation | undefined>(undefined);
  const exact = useRef<{ serial: number; key: string; index: number; attempts: number } | undefined>(undefined);
  const [seed, setSeed] = useState<{ scope: string; serial: number; index: number }>();

  const flushPosition = useCallback(() => {
    const next = scheduledRead.current;
    scheduledRead.current = undefined;
    if (next) {
      clearTimeout(next.timer);
      next.save();
    }
  }, []);

  const keepLatestVisible = useCallback(() => {
    if (frame.current !== undefined || !live.current.enabled || !following.current || exact.current || dragging.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = undefined;
      if (!live.current.enabled || !following.current || exact.current || dragging.current) return;
      const { content, viewport } = metrics.current;
      // VirtualizedList.scrollToEnd 只估算末行和 footer，未计入容器底部留白。
      if (content > 0 && viewport > 0) {
        listRef.current?.scrollToOffset({ offset: Math.max(0, content - viewport), animated: false });
      } else {
        listRef.current?.scrollToEnd({ animated: false });
      }
    });
  }, []);

  const observe = useCallback(() => {
    const value = live.current;
    const last = value.rows[value.rows.length - 1];
    const near = visible.current;
    const tailItem = last?.type === "tool_group" ? last.items[last.items.length - 1] : last?.item;
    const lastVisible = Boolean(last && near.some((row) => timelineRowKey(row) === timelineRowKey(last)
      && (row.type === "tool_group" ? row.items[row.items.length - 1] : row.item)?.anchor?.generation === tailItem?.anchor?.generation));
    const atTail = isObservedReaderTail({ ...metrics.current, currentEnd: value.currentEnd, lastVisible });
    // 稳定的第一个可见原始条目；组内长正文打开后仍保留组的位置。
    const leading = near.map(firstItem).find((item) => item?.anchor?.generation === value.generation) ?? (near[0] ? firstItem(near[0]) : undefined);
    const visibleAnchor = leading?.anchor?.generation === value.generation ? leading?.anchor : undefined;
    value.recordVisible(atTail ? tailItem?.id : leading?.id, atTail ? value.tailAnchor : visibleAnchor);
    if (!value.enabled || exact.current) return;

    if (atTail && value.canMarkTail) {
      const fingerprint = JSON.stringify([value.scope, value.messageCount, last && timelineRowKey(last), value.tailAnchor && readerAnchorKey(value.tailAnchor)]);
      if (lastRead.current !== fingerprint) {
        // 此时不能再落盘之前排队的旧位置。
        if (scheduledRead.current) clearTimeout(scheduledRead.current.timer);
        scheduledRead.current = undefined;
        lastRead.current = fingerprint;
        lastSaved.current = value.tailAnchor && readerAnchorKey(value.tailAnchor);
        value.persist(value.tailAnchor, true);
      }
    } else if (!following.current && visibleAnchor) {
      const anchor = visibleAnchor;
      const fingerprint = readerAnchorKey(anchor);
      if (lastSaved.current === fingerprint) return;
      if (scheduledRead.current) clearTimeout(scheduledRead.current.timer);
      const save = () => {
        lastRead.current = undefined;
        lastSaved.current = fingerprint;
        value.persist(anchor, false);
      };
      scheduledRead.current = { save, timer: setTimeout(flushPosition, 220) };
    }
  }, [flushPosition]);

  useLayoutEffect(() => {
    if (scopeRef.current !== input.scope) {
      flushPosition();
      scopeRef.current = input.scope;
      visible.current = [];
      metrics.current = { offset: 0, content: 0, viewport: 0 };
      lastRead.current = undefined;
      lastSaved.current = undefined;
      seenLocation.current = undefined;
      exact.current = undefined;
      dragging.current = false;
    }
    if (!input.enabled) flushPosition();
  }, [input.enabled, input.scope, flushPosition]);

  useLayoutEffect(() => () => {
    flushPosition();
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    if (measureFrame.current !== undefined) cancelAnimationFrame(measureFrame.current);
    if (exactDeadline.current !== undefined) clearTimeout(exactDeadline.current);
  }, [flushPosition]);

  useLayoutEffect(() => { observe(); }, [input.enabled, input.currentEnd, input.canMarkTail, observe]);

  useLayoutEffect(() => {
    following.current = input.mode === "follow";
    if (following.current) {
      exact.current = undefined;
      dragging.current = false;
      keepLatestVisible();
    }
  }, [input.enabled, input.mode, input.scope, input.tailRequest, keepLatestVisible]);

  useLayoutEffect(() => {
    const location = input.location;
    if (!location || seenLocation.current === location) return;
    const index = input.rows.findIndex((row) => timelineRowContains(row, location.itemId));
    if (index < 0) return; // 查询结果和 reducer 提交可能分属两次渲染。
    const key = timelineRowKey(input.rows[index]!);
    seenLocation.current = location;
    const pending = { serial: location.serial, key, index, attempts: 0 };
    exact.current = pending;
    if (exactDeadline.current !== undefined) clearTimeout(exactDeadline.current);
    exactDeadline.current = setTimeout(() => {
      if (exact.current !== pending) return;
      exact.current = undefined;
      live.current.onExactScrollFailed();
    }, 1800);
    following.current = false;
    dragging.current = false;
    visible.current = [];
    // 从目标索引开始虚拟化，而不是用内容高度比例猜测目标。量测后才认定跳转成功。
    setSeed({ scope: input.scope, serial: location.serial, index });
  }, [input.location, input.rows, input.scope]);

  const onViewableItemsChanged = useCallback(({ viewableItems }: { viewableItems: ViewToken<TimelineRow>[] }) => {
    visible.current = viewableItems.filter((token) => token.isViewable).sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((token) => token.item);
    if (exact.current && visible.current.some((row) => timelineRowKey(row) === exact.current?.key)) exact.current = undefined;
    observe();
  }, [observe]);

  const onScrollToIndexFailed = useCallback(({ index }: { index: number }) => {
    const pending = exact.current;
    if (!pending || pending.index !== index || measureFrame.current !== undefined) return;
    if (pending.attempts++ >= MAX_MEASURE_RETRIES) {
      exact.current = undefined;
      live.current.onExactScrollFailed();
      return;
    }
    // 初始虚拟化区已包含目标。等它完成量测，只重试同一稳定行，不换算猜测偏移。
    measureFrame.current = requestAnimationFrame(() => {
      measureFrame.current = undefined;
      const latestIndex = live.current.rows.findIndex((row) => timelineRowKey(row) === pending.key);
      if (exact.current === pending && latestIndex >= 0) {
        pending.index = latestIndex;
        listRef.current?.scrollToIndex({ index: latestIndex, animated: false });
      }
    });
  }, []);

  const onLayout = useCallback((event: LayoutChangeEvent) => {
    const next = event.nativeEvent.layout.height;
    const previous = metrics.current.viewport;
    metrics.current.viewport = next;
    if (previous === 0 || shouldFollowBottomAfterViewportResize(previous, next, following.current)) keepLatestVisible();
    observe();
  }, [keepLatestVisible, observe]);

  const onContentSizeChange = useCallback((_width: number, height: number) => {
    metrics.current.content = height;
    if (following.current) keepLatestVisible();
    // 首次 layout 和键盘/图片/折叠变化只能影响几何，不切换阅读模式。
    observe();
  }, [keepLatestVisible, observe]);

  const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const native = event.nativeEvent;
    metrics.current = { offset: native.contentOffset.y, content: native.contentSize.height, viewport: native.layoutMeasurement.height };
    const { offset, content, viewport } = metrics.current;
    const gap = Math.max(0, content - viewport) - offset;
    const value = live.current;
    if (dragging.current && value.enabled) {
      if (following.current && gap > value.bottomTolerance) {
        following.current = false;
        value.setMode("reading");
      } else if (!following.current && gap <= 2 && value.currentEnd && !value.hasLater && !value.paging) {
        following.current = true;
        value.setMode("follow");
      }
      if (!following.current && !value.paging && !pagedThisGesture.current) {
        const direction = offset <= value.pageThreshold && value.hasEarlier ? "before"
          : gap <= value.pageThreshold && value.hasLater ? "after" : undefined;
        if (direction) {
          pagedThisGesture.current = true;
          value.page(direction);
        }
      }
    }
    observe();
  }, [observe]);

  const onScrollBeginDrag = useCallback(() => {
    dragging.current = true;
    pagedThisGesture.current = false;
    exact.current = undefined;
  }, []);
  const onScrollEndDrag = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    onScroll(event);
    dragging.current = false;
    flushPosition();
  }, [flushPosition, onScroll]);
  const onMomentumScrollBegin = useCallback(() => { dragging.current = true; }, []);
  const onMomentumScrollEnd = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    onScroll(event);
    dragging.current = false;
    flushPosition();
    if (following.current) keepLatestVisible();
  }, [flushPosition, keepLatestVisible, onScroll]);

  return {
    listRef,
    listKey: `${input.scope}:${seed?.scope === input.scope ? seed.serial : 0}`,
    initialScrollIndex: seed?.scope === input.scope ? seed.index : undefined,
    // 阅读中用原生可见位置维护，而不是按整表高度差补偿。目标换页通过独立测量定位。
    maintainVisibleContentPosition: input.mode === "reading" ? MAINTAIN_VISIBLE : undefined,
    viewabilityConfig: VIEWABILITY,
    onViewableItemsChanged, onScrollToIndexFailed, onLayout, onContentSizeChange, onScroll,
    onScrollBeginDrag, onScrollEndDrag, onMomentumScrollBegin, onMomentumScrollEnd,
  };
}
