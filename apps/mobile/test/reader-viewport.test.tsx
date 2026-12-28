import React from "react";
import TestRenderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LayoutChangeEvent, NativeScrollEvent, NativeSyntheticEvent, ViewToken } from "react-native";
import type { TimelineRow } from "../src/timeline-rows";
import { useReaderViewport } from "../src/use-reader-viewport";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const mounted: ReactTestRenderer[] = [];
const rows: TimelineRow[] = [0, 1, 2, 3].map((index) => ({ type: "item", item: {
  id: `item-${index}`, anchor: { index, generation: "file", itemId: `item-${index}` }, kind: "user", createdAt: "", text: "variable height",
} }));
const tokens = (...indices: number[]): ViewToken<TimelineRow>[] => indices.map((index) => ({ index, key: `item-${index}`, item: rows[index]!, isViewable: true }));
const scroll = (offset: number, content = 1_000, viewport = 400) => ({ nativeEvent: {
  contentOffset: { x: 0, y: offset }, contentSize: { width: 350, height: content }, layoutMeasurement: { width: 350, height: viewport },
} } as NativeSyntheticEvent<NativeScrollEvent>);

type Input = Parameters<typeof useReaderViewport>[0];

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(callback, 16));
  vi.stubGlobal("cancelAnimationFrame", (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle));
});
afterEach(async () => {
  await act(async () => { mounted.splice(0).forEach((renderer) => renderer.unmount()); });
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function mount(patch: Partial<Input> = {}) {
  const callbacks = { persist: vi.fn(), page: vi.fn(), setMode: vi.fn(), recordVisible: vi.fn(), onExactScrollFailed: vi.fn() };
  const native = { scrollToOffset: vi.fn(), scrollToIndex: vi.fn(), scrollToEnd: vi.fn() };
  let input: Input = {
    scope: "target", rows, mode: "follow", tailRequest: 0, enabled: true, currentEnd: true, canMarkTail: true,
    hasEarlier: true, hasLater: false, paging: false, messageCount: 4, generation: "file",
    tailAnchor: { generation: "file", index: 3, itemId: "item-3" }, bottomTolerance: 80, pageThreshold: 40,
    ...callbacks, ...patch,
  };
  let viewport!: ReturnType<typeof useReaderViewport>;
  function Probe({ input }: { input: Input }) {
    viewport = useReaderViewport(input);
    viewport.listRef.current = native as typeof viewport.listRef.current;
    return null;
  }
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = TestRenderer.create(<Probe input={input} />); });
  mounted.push(renderer);
  return {
    callbacks, native,
    get viewport() { return viewport; },
    async update(next: Partial<Input>) {
      input = { ...input, ...next };
      await act(async () => { renderer.update(<Probe input={input} />); });
    },
  };
}

describe("reader viewport with per-cell measurements", () => {
  it("follows layout growth while following, but reads only after the physical tail and last row are both seen", async () => {
    const view = await mount();
    const list = view.viewport;
    act(() => { list.onContentSizeChange(350, 1_000); vi.advanceTimersByTime(20); });
    expect(view.native.scrollToEnd).toHaveBeenCalledTimes(1);
    act(() => list.onScroll(scroll(600)));
    expect(view.callbacks.persist).not.toHaveBeenCalled();
    act(() => { list.onScroll(scroll(555)); list.onViewableItemsChanged({ viewableItems: tokens(3) }); });
    expect(view.callbacks.persist).not.toHaveBeenCalled();
    act(() => list.onScroll(scroll(600)));
    expect(view.callbacks.persist).toHaveBeenCalledExactlyOnceWith({ generation: "file", index: 3, itemId: "item-3" }, true);
    act(() => list.onScroll(scroll(600)));
    expect(view.callbacks.persist).toHaveBeenCalledTimes(1);
  });

  it.each(["open", "latest"] as const)("%s follows the measured scroll end including bottom padding", async (action) => {
    const view = await mount(action === "open" ? {} : { mode: "reading", currentEnd: false });
    const content = 1_200, viewport = 400, padding = 120;
    const atOffset = (offset: number) => view.viewport.onScroll(scroll(offset, content, viewport));
    // RN 0.79's scrollToEnd excludes content-container bottom padding; the last row can still be visible there.
    view.native.scrollToEnd.mockImplementation(() => atOffset(content - viewport - padding));
    view.native.scrollToOffset.mockImplementation(({ offset }: { offset: number }) => atOffset(offset));
    act(() => {
      view.viewport.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 350, height: viewport } } } as LayoutChangeEvent);
      view.viewport.onContentSizeChange(350, content);
      view.viewport.onViewableItemsChanged({ viewableItems: tokens(3) });
    });
    expect(view.callbacks.persist).not.toHaveBeenCalled();
    if (action === "latest") await view.update({ mode: "follow", currentEnd: true, tailRequest: 1 });
    act(() => { vi.advanceTimersByTime(20); });
    expect(view.native.scrollToOffset).toHaveBeenCalledExactlyOnceWith({ offset: content - viewport, animated: false });
    expect(view.callbacks.persist).toHaveBeenCalledExactlyOnceWith({ generation: "file", index: 3, itemId: "item-3" }, true);
  });

  it("keeps the stable visible row while reading, persists an anchor without marking read, and pages once per drag", async () => {
    const view = await mount({ mode: "reading", currentEnd: false });
    const list = view.viewport;
    expect(list.maintainVisibleContentPosition).toBeDefined();
    act(() => {
      list.onViewableItemsChanged({ viewableItems: tokens(1, 2) });
      list.onContentSizeChange(350, 1_350);
      vi.advanceTimersByTime(250);
    });
    expect(view.native.scrollToEnd).not.toHaveBeenCalled();
    expect(view.native.scrollToOffset).not.toHaveBeenCalled();
    expect(view.callbacks.persist).toHaveBeenCalledExactlyOnceWith({ generation: "file", index: 1, itemId: "item-1" }, false);
    act(() => {
      list.onScrollBeginDrag();
      list.onScroll(scroll(20));
      list.onScroll(scroll(10));
      list.onScrollEndDrag(scroll(0));
    });
    expect(view.callbacks.page).toHaveBeenCalledExactlyOnceWith("before");
  });

  it("seeds a deep location at the exact row and keeps it while a variable-height image or tool grows", async () => {
    const view = await mount({ mode: "reading", currentEnd: false });
    await view.update({ location: { scope: "target", serial: 7, itemId: "item-2" } });
    expect(view.viewport.listKey).toContain(":7");
    expect(view.viewport.initialScrollIndex).toBe(2);
    act(() => { view.viewport.onScrollToIndexFailed({ index: 2 }); vi.advanceTimersByTime(20); });
    expect(view.native.scrollToIndex).toHaveBeenCalledExactlyOnceWith({ index: 2, animated: false });
    act(() => { view.viewport.onViewableItemsChanged({ viewableItems: tokens(2) }); view.viewport.onContentSizeChange(350, 2_800); vi.advanceTimersByTime(2_000); });
    expect(view.native.scrollToOffset).not.toHaveBeenCalled();
    expect(view.callbacks.onExactScrollFailed).not.toHaveBeenCalled();
    expect(view.callbacks.recordVisible).toHaveBeenLastCalledWith("item-2", { generation: "file", index: 2, itemId: "item-2" });
  });

  it("does not preserve an unread claim after exiting or change mode for an ordinary height event", async () => {
    const view = await mount({ enabled: false, mode: "reading", currentEnd: true });
    act(() => { view.viewport.onViewableItemsChanged({ viewableItems: tokens(3) }); view.viewport.onScroll(scroll(600)); });
    expect(view.callbacks.persist).not.toHaveBeenCalled();
    await view.update({ enabled: true, canMarkTail: false });
    act(() => { view.viewport.onContentSizeChange(350, 900); view.viewport.onScroll(scroll(500, 900)); });
    expect(view.callbacks.setMode).not.toHaveBeenCalled();
    expect(view.callbacks.persist.mock.calls.some((call) => call[1] === true)).toBe(false);
  });
});
