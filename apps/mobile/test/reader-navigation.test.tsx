import React from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import TestRenderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionTargetIdentity, TimelineItem } from "@maestro-mobile/shared";
import { sessionTargetKey, type HistoryMatches, type MessageAnchor, type SessionWindow } from "@maestro-mobile/mobile-sdk/protocol";
import { SessionPreferencesProvider } from "../src/session-preferences";
import { useSessionReader, type SessionReaderInput } from "../src/use-session-reader";

vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: vi.fn(), setItem: vi.fn() } }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const mounted: ReactTestRenderer[] = [];
const target: SessionTargetIdentity = { sessionId: "s", endpointId: "live", normalizedCwd: "/work", processGeneration: "runtime" };
const anchor = (index: number, generation = "file") => ({ generation, index, itemId: `row-${index}` });
const item = (index: number, kind: TimelineItem["kind"] = "user", generation = "file"): TimelineItem => ({
  id: `row-${index}`, anchor: anchor(index, generation), kind, text: `question ${index}`, createdAt: "",
});
const page = (start: number, end: number, items: TimelineItem[] = [], generation = "file", totalEntries = 1_000): SessionWindow => ({
  generation, start, end, totalEntries, items,
});
const near = page(600, 1_000, [item(600), item(650), item(999, "assistant")]);

beforeEach(() => {
  vi.mocked(AsyncStorage.getItem).mockReset().mockResolvedValue(null);
  vi.mocked(AsyncStorage.setItem).mockReset().mockResolvedValue(undefined);
});

afterEach(async () => { await act(async () => { mounted.splice(0).forEach((renderer) => renderer.unmount()); }); });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve };
}

async function mount(extra: Partial<SessionReaderInput> = {}) {
  const api = {
    readSessionWindow: vi.fn<SessionReaderInput["readSessionWindow"]>(),
    applySessionWindow: vi.fn<SessionReaderInput["applySessionWindow"]>(),
    searchMessages: vi.fn<SessionReaderInput["searchMessages"]>(),
    readToolBody: vi.fn<SessionReaderInput["readToolBody"]>(),
    setSessionReader: vi.fn<SessionReaderInput["setSessionReader"]>(),
    reloadSnapshot: vi.fn<SessionReaderInput["reloadSnapshot"]>().mockResolvedValue(),
    loadLegacyBefore: vi.fn<SessionReaderInput["loadLegacyBefore"]>().mockResolvedValue(null),
    searchLegacy: vi.fn<SessionReaderInput["searchLegacy"]>().mockResolvedValue({ matches: [{ index: 23, text: "legacy preview" }] }),
  };
  let input: SessionReaderInput = {
    scope: "reader", connectionGeneration: 1, target, focused: true, connected: true, hydrated: true, supportsWindows: true,
    window: { mode: "follow", page: near, items: near.items }, liveItems: near.items, legacyHasMore: true, messageCount: 1_000,
    ...api, ...extra,
  };
  let reader!: ReturnType<typeof useSessionReader>;
  function Probe(props: { value: SessionReaderInput }) { reader = useSessionReader(props.value); return null; }
  const tree = () => <SessionPreferencesProvider hostUrl="ws://host/ws" token="reader-test"><Probe value={input} /></SessionPreferencesProvider>;
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = TestRenderer.create(tree()); });
  mounted.push(renderer);
  return {
    api,
    get reader() { return reader; },
    async patch(partial: Partial<SessionReaderInput>) {
      input = { ...input, ...partial };
      await act(async () => { renderer.update(tree()); });
    },
  };
}

describe("mounted session reader navigation", () => {
  it("promotes a small recovery tail to the bounded latest 400 window", async () => {
    const read = vi.fn<SessionReaderInput["readSessionWindow"]>().mockResolvedValue(near);
    const recovery = page(920, 1_000, [item(999)]);
    const view = await mount({ readSessionWindow: read, window: { mode: "follow", page: recovery, items: recovery.items } });
    expect(read).toHaveBeenCalledWith(target, { direction: "latest", limit: 400 }, expect.any(AbortSignal));
    expect(view.api.applySessionWindow).toHaveBeenCalledWith(target, near, "latest", { connectionGeneration: 1 });
  });

  it("restores a saved exact position but does not mark the session read on opening", async () => {
    vi.mocked(AsyncStorage.getItem).mockResolvedValue(JSON.stringify({ schemaVersion: 1, sessions: [[sessionTargetKey(target), { readAnchor: anchor(75), manualUnread: true }]] }));
    const restored = page(0, 300, [item(71), item(75)]);
    const read = vi.fn<SessionReaderInput["readSessionWindow"]>().mockResolvedValue(restored);
    const view = await mount({ readSessionWindow: read });
    expect(read).toHaveBeenCalledWith(target, { direction: "around", limit: 500, anchor: anchor(75) }, expect.any(AbortSignal));
    expect(view.api.applySessionWindow).toHaveBeenCalledWith(target, restored, "around", { connectionGeneration: 1, anchor: anchor(75) });
    expect(view.reader.location).toMatchObject({ itemId: "row-75", anchor: anchor(75) });
    expect(view.reader.preferences.getSession(target)).toMatchObject({ manualUnread: true, readAnchor: anchor(75) });
    expect(view.reader.preferences.getSession(target).readProgress).toBeUndefined();
  });

  it("restores the saved exact reading position after releasing the window on blur", async () => {
    const view = await mount();
    const restored = page(0, 400, [item(70), item(75)]);
    await view.patch({ window: { mode: "reading", page: restored, items: restored.items } });
    await act(async () => view.reader.preferences.markRead(target, { anchor: anchor(75), atTail: false, messageCount: 1_000 }));
    // The model picker blurs the same screen and the reducer releases its reading page.
    await view.patch({ focused: false });
    expect(view.api.setSessionReader).toHaveBeenLastCalledWith(null, "follow");
    await view.patch({ window: { mode: "follow", page: near, items: near.items } });
    view.api.readSessionWindow.mockResolvedValue(restored);
    await view.patch({ focused: true });
    expect(view.api.readSessionWindow).toHaveBeenCalledExactlyOnceWith(target, { direction: "around", limit: 500, anchor: anchor(75) }, expect.any(AbortSignal));
    expect(view.api.applySessionWindow).toHaveBeenCalledExactlyOnceWith(target, restored, "around", { connectionGeneration: 1, anchor: anchor(75) });
    expect(view.reader.location).toMatchObject({ itemId: "row-75", anchor: anchor(75) });
    expect(view.reader.local.readProgress).toBeUndefined();
  });

  it("does not revive cancelled window or search busy state when focus returns", async () => {
    const view = await mount();
    const oldPage = deferred<SessionWindow>();
    const oldSearch = deferred<HistoryMatches>();
    view.api.readSessionWindow.mockReturnValueOnce(oldPage.promise);
    view.api.searchMessages.mockReturnValueOnce(oldSearch.promise);
    await act(async () => { void view.reader.jumpTo(anchor(42)); view.reader.openPanel("questions"); });
    const windowSignal = view.api.readSessionWindow.mock.lastCall?.[2];
    const searchSignal = view.api.searchMessages.mock.lastCall?.[2];
    expect(view.reader.windowPending).toBe("around");
    expect(view.reader.results.status).toBe("pending");

    await view.patch({ focused: false });
    expect(windowSignal?.aborted).toBe(true);
    expect(searchSignal?.aborted).toBe(true);
    await view.patch({ focused: true });
    expect({ window: view.reader.windowPending, search: view.reader.results.status }).toEqual({ window: undefined, search: "idle" });
    await act(async () => {
      oldPage.resolve(page(0, 400, [item(42)]));
      oldSearch.resolve({ matches: [{ target, anchor: anchor(42), text: "old", kind: "user" }] });
    });
    expect(view.api.applySessionWindow).not.toHaveBeenCalled();
    expect(view.reader.results.hits).toEqual([]);
  });

  it("rejects stale requests across supersession, file generation changes and reconnect", async () => {
    const view = await mount();
    const stale = deferred<SessionWindow>();
    const changed = deferred<SessionWindow>();
    const offline = deferred<SessionWindow>();
    view.api.readSessionWindow.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(page(0, 400, [item(60)]));
    await act(async () => { void view.reader.jumpTo(anchor(50)); });
    const signal = view.api.readSessionWindow.mock.calls[0]?.[2];
    await act(async () => { await view.reader.jumpTo(anchor(60)); });
    expect(signal?.aborted).toBe(true);
    await act(async () => { stale.resolve(page(0, 400, [item(50)])); });
    expect(view.api.applySessionWindow.mock.calls.map((call) => call[1].items[0]?.id)).toEqual(["row-60"]);

    view.api.readSessionWindow.mockReturnValueOnce(changed.promise);
    await act(async () => { void view.reader.jumpTo(anchor(61)); });
    await view.patch({ window: { mode: "follow", page: page(600, 1_000, [], "file-2"), items: [] } });
    await act(async () => { changed.resolve(page(0, 400, [item(61)])); });
    expect(view.reader.location).toBeUndefined();
    expect(view.api.applySessionWindow).toHaveBeenCalledTimes(1);

    view.api.readSessionWindow.mockReturnValueOnce(offline.promise);
    await act(async () => { void view.reader.jumpTo(anchor(62, "file-2")); });
    const offlineSignal = view.api.readSessionWindow.mock.lastCall?.[2];
    await view.patch({ connected: false, connectionGeneration: 2, hydrated: false });
    await act(async () => { offline.resolve(page(0, 400, [item(62, "user", "file-2")], "file-2")); });
    expect(offlineSignal?.aborted).toBe(true);
    expect(view.api.applySessionWindow).toHaveBeenCalledTimes(1);
  });

  it("uses a raw edge and scans across empty pages to navigate to the exact previous turn", async () => {
    const view = await mount({ window: { mode: "reading", page: near, items: [item(999, "assistant")] } });
    view.api.readSessionWindow
      .mockResolvedValueOnce(page(400, 600))
      .mockResolvedValueOnce(page(200, 400, [item(247), item(399, "assistant")]))
      .mockResolvedValueOnce(page(0, 400, [item(247)]));
    await act(async () => { await view.reader.moveTurn("before"); });
    expect(view.api.readSessionWindow.mock.calls.map((call) => call[1])).toEqual([
      { direction: "before", limit: 200, anchor: { generation: "file", index: 600 } },
      { direction: "before", limit: 200, anchor: { generation: "file", index: 400 } },
      { direction: "around", limit: 500, anchor: anchor(247) },
    ]);
    expect(view.api.applySessionWindow).toHaveBeenCalledTimes(1);
    expect(view.reader.location?.itemId).toBe("row-247");
  });

  it("fills a 600-entry reading range without exceeding the 500-entry wire limit or losing the exact anchor", async () => {
    const view = await mount();
    const primary = page(250, 750, Array.from({ length: 500 }, (_, index) => item(index + 250)));
    const continuation = page(750, 850, Array.from({ length: 100 }, (_, index) => item(index + 750)));
    view.api.readSessionWindow.mockResolvedValueOnce(primary).mockResolvedValueOnce(continuation);
    await act(async () => { await view.reader.jumpTo(anchor(500)); });
    expect(view.api.readSessionWindow.mock.calls.map((call) => call[1])).toEqual([
      { direction: "around", limit: 500, anchor: anchor(500) },
      { direction: "after", limit: 100, anchor: { generation: "file", index: 749 } },
    ]);
    expect(view.api.applySessionWindow).toHaveBeenCalledExactlyOnceWith(target, {
      generation: "file", start: 250, end: 850, totalEntries: 1_000, items: [...primary.items, ...continuation.items],
    }, "around", { connectionGeneration: 1, anchor: anchor(500) });
    expect(view.reader.location).toMatchObject({ itemId: "row-500", anchor: anchor(500) });
  });

  it("paginates the question directory on the exact target and deduplicates repeated hits", async () => {
    const view = await mount();
    const hit = (index: number) => ({ target, anchor: anchor(index), text: `Q ${index}`, kind: "user" });
    view.api.searchMessages.mockResolvedValueOnce({ matches: [hit(1)], nextCursor: "next" }).mockResolvedValueOnce({ matches: [hit(1), hit(90)] });
    await act(async () => view.reader.openPanel("questions"));
    expect(view.api.searchMessages).toHaveBeenCalledWith(target, { keyword: "", questionsOnly: true }, expect.any(AbortSignal));
    await act(async () => { await view.reader.moreResults(); });
    expect(view.api.searchMessages).toHaveBeenLastCalledWith(target, { keyword: "", questionsOnly: true, cursor: "next" }, expect.any(AbortSignal));
    expect(view.reader.results.hits.map((result) => result.index)).toEqual([1, 90]);
    view.api.readSessionWindow.mockResolvedValue(page(0, 400, [item(90)]));
    await act(async () => { await view.reader.jumpTo(view.reader.results.hits[1]!.anchor!); });
    expect(view.reader.panel).toBeNull();
    expect(view.reader.location?.itemId).toBe("row-90");
  });

  it("drops a slow keyword response after query edits and rejects a non-matching result anchor", async () => {
    const view = await mount();
    const stale = deferred<HistoryMatches>();
    view.api.searchMessages.mockReturnValueOnce(stale.promise).mockResolvedValueOnce({ matches: [{ target, anchor: anchor(42), text: "new", kind: "user" }] });
    await act(async () => { view.reader.openPanel("search"); view.reader.changeKeyword("old"); });
    await act(async () => { void view.reader.search(); });
    await act(async () => view.reader.changeKeyword("new"));
    await act(async () => { await view.reader.search(); });
    await act(async () => stale.resolve({ matches: [{ target, anchor: anchor(80), text: "old", kind: "user" }] }));
    expect(view.reader.results.hits.map((hit) => hit.text)).toEqual(["new"]);
    view.api.readSessionWindow.mockResolvedValue(page(0, 400, [{ ...item(42), id: "different", anchor: { ...anchor(42), itemId: "different" } }]));
    await act(async () => { await view.reader.jumpTo(anchor(42)); });
    expect(view.reader.notice).toBe("historyChanged");
    expect(view.api.applySessionWindow).not.toHaveBeenCalled();
  });

  it("supports legacy read-only previews and reload without treating a legacy index as a location", async () => {
    const view = await mount({ supportsWindows: false, window: { mode: "follow", items: near.items } });
    await act(async () => { view.reader.openPanel("search"); view.reader.changeKeyword("search"); });
    await act(async () => { await view.reader.search(); });
    expect(view.reader.results.error).toBe("exactUnavailable");
    expect(view.reader.results.hits[0]?.anchor).toBeUndefined();
    await act(async () => { await view.reader.jumpTo(anchor(23)); await view.reader.goLatest(); });
    expect(view.api.readSessionWindow).not.toHaveBeenCalled();
    expect(view.api.reloadSnapshot).toHaveBeenCalledOnce();
    expect(view.reader.location).toBeUndefined();
  });

  it("fetches newer rows from an old tail boundary when messages arrived while reading", async () => {
    const view = await mount({ knownTailEnd: 1_000 });
    await act(async () => view.reader.setMode("reading"));
    const newer = item(1_000, "assistant");
    await view.patch({ messageCount: 1_001, window: { mode: "reading", page: near, items: near.items }, liveItems: [...near.items, newer] });
    expect(view.reader.hasLater).toBe(true);
    const after = page(1_000, 1_001, [newer], "file", 1_001);
    view.api.readSessionWindow.mockResolvedValue(after);
    await act(async () => { await view.reader.edge("after"); });
    expect(view.api.readSessionWindow).toHaveBeenCalledExactlyOnceWith(target, { direction: "after", limit: 200, anchor: { generation: "file", index: 999 } }, expect.any(AbortSignal));
    expect(view.api.applySessionWindow).toHaveBeenCalledWith(target, after, "after", { connectionGeneration: 1, anchor: { generation: "file", index: 999 } });
    await view.patch({ window: { mode: "reading", page: { ...near, end: 1_001, totalEntries: 1_001 }, items: [...near.items, newer] } });
    expect(view.reader.checkedNewTail).toBe(true);
    expect(view.reader.hasLater).toBe(false);
  });

  it("coalesces persisted tail probes without refreshing on every text delta", async () => {
    vi.useFakeTimers();
    try {
      const available = { ...item(1_000), id: "tail-assistant-1", anchor: undefined };
      const view = await mount({ streaming: true, liveItems: [...near.items, available] });
      await act(async () => { vi.advanceTimersByTime(400); });
      expect(view.api.reloadSnapshot).not.toHaveBeenCalled();
      await view.patch({ streaming: false });
      await view.patch({ liveItems: [...near.items, { ...available, text: "stream final" }] });
      await act(async () => { vi.advanceTimersByTime(400); });
      expect(view.api.reloadSnapshot).toHaveBeenCalledTimes(1);
      await view.patch({ liveItems: [...near.items, { ...available, text: "new text only" }] });
      await act(async () => { vi.advanceTimersByTime(400); });
      expect(view.api.reloadSnapshot).toHaveBeenCalledTimes(1);
      await view.patch({ unverifiedReplaySeq: 90 });
      await act(async () => { vi.advanceTimersByTime(400); });
      expect(view.api.reloadSnapshot).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("loads a live tool body without treating its temporary address as a bookmark or accepting it after reconnect", async () => {
    const view = await mount({ window: { mode: "follow", items: [] } });
    const liveBody = { generation: "live:host-instance", index: 90, itemId: "tail-tool-1" };
    const output = deferred<{ text: string }>();
    view.api.readToolBody.mockReturnValueOnce(output.promise);
    const result = view.reader.toolLoader!(liveBody, 0);
    const expected = expect(result).rejects.toThrow("history_changed");
    expect(view.api.readToolBody).toHaveBeenCalledExactlyOnceWith(target, liveBody, 0, undefined);
    await act(async () => view.reader.toggleBookmark(liveBody));
    expect(view.reader.bookmarks).toEqual([]);
    await view.patch({ connected: false, connectionGeneration: 2 });
    output.resolve({ text: "not current" });
    await expected;
  });

  it("persists bookmark metadata, ignores stale generations, and counts messages since entering reading", async () => {
    const view = await mount();
    await act(async () => { view.reader.toggleBookmark(anchor(650)); view.reader.setMode("reading"); });
    expect(view.reader.bookmarks).toEqual([anchor(650)]);
    await view.patch({
      window: { mode: "reading", page: near, items: near.items },
      liveItems: [...near.items, { ...item(1_000), anchor: undefined }, { ...item(1_001, "tool"), anchor: undefined }],
    });
    expect(view.reader.newCount).toBe(1);
    await view.patch({ messageCount: 1_015 });
    expect(view.reader.newCount).toBe(15);
    await act(async () => view.reader.toggleBookmark(anchor(650)));
    expect(view.reader.bookmarks).toEqual([]);
    await act(async () => view.reader.toggleBookmark(anchor(650)));
    await view.patch({ window: { mode: "follow", page: page(600, 1_000, [], "file-2"), items: [] } });
    expect(view.reader.bookmarks).toEqual([]);
    expect(view.reader.newCount).toBe(0);
    expect(JSON.stringify(vi.mocked(AsyncStorage.setItem).mock.calls)).not.toContain("question 650");
  });
});
