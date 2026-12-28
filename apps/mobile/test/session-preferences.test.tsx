import React from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import TestRenderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionTargetIdentity } from "@maestro-mobile/shared";
import { anchorForGeneration, SessionPreferencesProvider, useSessionPreferences } from "../src/session-preferences";

vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: vi.fn(), setItem: vi.fn() } }));

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const disk = new Map<string, string>();
const getItem = vi.mocked(AsyncStorage.getItem);
const setItem = vi.mocked(AsyncStorage.setItem);
const mounted = new Set<ReactTestRenderer>();
const defaultHost = { hostUrl: "ws://host:4739/ws/", token: "private-pairing-token" };
const target: SessionTargetIdentity = { sessionId: "session", endpointId: "desktop", normalizedCwd: "/work", processGeneration: "process-1" };
const anchor = { index: 4, generation: "file-1", itemId: "msg-4" };

beforeEach(() => {
  disk.clear();
  getItem.mockReset().mockImplementation(async (key) => disk.get(key) ?? null);
  setItem.mockReset().mockImplementation(async (key, value) => { disk.set(key, value); });
});

afterEach(async () => {
  await act(async () => { for (const renderer of mounted) renderer.unmount(); });
  mounted.clear();
});

async function mount(host?: { hostUrl: string; token?: string }) {
  let value!: ReturnType<typeof useSessionPreferences>;
  function Probe() {
    value = useSessionPreferences();
    return null;
  }
  const tree = (next?: typeof host) => next ? <SessionPreferencesProvider {...next}><Probe /></SessionPreferencesProvider> : <Probe />;
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = TestRenderer.create(tree(host)); });
  mounted.add(renderer);
  return {
    get prefs() { return value; },
    async switchHost(next: typeof host) {
      await act(async () => { renderer.update(tree(next)); });
    },
    async unmount() {
      await act(async () => { renderer.unmount(); });
      mounted.delete(renderer);
    },
  };
}

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

describe("session preferences", () => {
  it("provides safe defaults without a Provider and never persists a credential-bearing URL", async () => {
    const screen = await mount();
    expect(screen.prefs.prefs).toEqual({ compact: false, sort: "recent", collapseThinking: true });
    expect(screen.prefs.getSession(target)).toEqual({});
    expect(screen.prefs.getProject(target.normalizedCwd)).toEqual({});
    expect(screen.prefs.isUnread({ target, messageCount: 2 })).toBe(false);
    screen.prefs.updateSession(target, { pinned: true });
    await screen.switchHost({ hostUrl: "ws://host/ws?token=embedded-credential" });
    screen.prefs.updatePrefs({ compact: true });
    await screen.switchHost({ hostUrl: "ws://account:password@host/ws" });
    screen.prefs.updateProject("/work", { collapsed: true });
    expect(getItem).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
  });

  it("round-trips only bounded metadata and isolates projects and every exact target component", async () => {
    const screen = await mount(defaultHost);
    expect(screen.prefs.ready).toBe(true);
    const extendedAnchor = { ...anchor, text: "private response", responseKey: "private answer key" };
    const partial = {
      pinned: true, archived: true, muted: true, manualUnread: true, alias: "  Local alias  ",
      lastViewedAt: 1_001, readAnchor: extendedAnchor, bookmarks: [extendedAnchor], transcript: "private chat transcript",
    };
    await act(async () => {
      screen.prefs.updateSession(target, partial);
      screen.prefs.updateProject("/work", { pinned: true, collapsed: true, muted: true });
      screen.prefs.updatePrefs({ compact: true, sort: "active", collapseThinking: false });
      screen.prefs.updateSession(undefined, { alias: "No exact target" });
    });
    await screen.unmount();
    const raw = JSON.stringify([...disk]);
    for (const secret of [defaultHost.token, "private response", "private answer key", "private chat transcript", "No exact target"]) {
      expect(raw).not.toContain(secret);
    }
    const restored = await mount({ ...defaultHost, hostUrl: " ws://host:4739/ws " });
    expect(restored.prefs.prefs).toEqual({ compact: true, sort: "active", collapseThinking: false });
    expect(restored.prefs.getSession(target)).toMatchObject({
      pinned: true, archived: true, muted: true, manualUnread: true, alias: "Local alias", lastViewedAt: 1_001,
      readAnchor: anchor, bookmarks: [anchor],
    });
    expect(restored.prefs.getProject("/work")).toEqual({ pinned: true, collapsed: true, muted: true });
    expect(restored.prefs.getProject("/other/work")).toEqual({});
    for (const other of [
      { ...target, sessionId: "other" },
      { ...target, endpointId: "sibling" },
      { ...target, processGeneration: "process-2" },
      { ...target, normalizedCwd: "/other/work" },
    ]) expect(restored.prefs.getSession(other)).toEqual({});
    expect(restored.prefs.isUnread({ messageCount: 9 })).toBe(false);
    await act(async () => {
      restored.prefs.updateSession(target, { alias: undefined });
      restored.prefs.updateProject("/work", { muted: undefined });
      restored.prefs.updatePrefs({ compact: undefined });
    });
    expect(restored.prefs.getSession(target)).toMatchObject({ pinned: true, alias: undefined });
    expect(restored.prefs.getProject("/work").muted).toBeUndefined();
    expect(restored.prefs.prefs.compact).toBe(false);
  });

  it("merges pre-load edits without showing the departed Host's preferences on a slow restore", async () => {
    const first = await mount(defaultHost);
    await act(async () => { first.prefs.updateSession(target, { pinned: true, alias: "old" }); });
    await first.unmount();

    const read = gate();
    getItem.mockImplementationOnce(async (key) => {
      await read.promise;
      return disk.get(key) ?? null;
    });
    const screen = await mount(defaultHost);
    try {
      expect(screen.prefs.ready).toBe(false);
      await act(async () => { screen.prefs.updateSession(target, { alias: "edited while loading" }); });
      await screen.switchHost({ ...defaultHost, hostUrl: "ws://other:4739/ws" });
      expect(screen.prefs.ready).toBe(true);
      expect(screen.prefs.getSession(target)).toEqual({});
      await act(async () => { read.open(); });
      expect(screen.prefs.getSession(target)).toEqual({});
      await screen.switchHost(defaultHost);
      expect(screen.prefs.getSession(target)).toMatchObject({ pinned: true, alias: "edited while loading" });
    } finally {
      await act(async () => { read.open(); });
    }
  });

  it("serializes writes per Host identity across rapid switches and token changes", async () => {
    const a = await mount(defaultHost);
    const firstWrite = gate();
    setItem.mockImplementationOnce(async (key, value) => {
      await firstWrite.promise;
      disk.set(key, value);
    });
    try {
      await act(async () => { a.prefs.updateSession(target, { alias: "first" }); });
      await act(async () => {
        a.prefs.updateSession(target, { pinned: true });
        a.prefs.updateSession(target, { alias: "latest" });
      });
      expect(setItem).toHaveBeenCalledTimes(1);
      const tokenB = { ...defaultHost, token: "distinct-token" };
      await a.switchHost(tokenB);
      expect(a.prefs.getSession(target)).toEqual({});
      await act(async () => { a.prefs.updateSession(target, { alias: "token B" }); });
      await a.switchHost(defaultHost);
      expect(a.prefs.getSession(target)).toMatchObject({ pinned: true, alias: "latest" });
      await act(async () => { firstWrite.open(); });
      expect(setItem).toHaveBeenCalledTimes(3);
      await a.unmount();
      const restoredA = await mount(defaultHost);
      const restoredB = await mount(tokenB);
      expect(restoredA.prefs.getSession(target)).toMatchObject({ pinned: true, alias: "latest" });
      expect(restoredB.prefs.getSession(target)).toMatchObject({ alias: "token B", pinned: undefined });
      expect(disk.size).toBe(2);
    } finally {
      await act(async () => { firstWrite.open(); });
    }
  });

  it("records off-tail anchors without marking read, and ignores anchors from old generations", async () => {
    const screen = await mount(defaultHost);
    const summary = { target, messageCount: 7, updatedAt: "2026-01-01T00:00:00.000Z" };
    await act(async () => {
      screen.prefs.updateProject("/work", { muted: true });
      screen.prefs.updateSession(target, { manualUnread: true, archived: true, muted: true, bookmarks: [anchor] });
      screen.prefs.markRead(target, { atTail: false, messageCount: 7, anchor });
    });
    expect(screen.prefs.getSession(target)).toMatchObject({ manualUnread: true, readAnchor: anchor });
    expect(screen.prefs.getSession(target).readProgress).toBeUndefined();
    expect(screen.prefs.isUnread({ ...summary, messageCount: 0 })).toBe(true);
    await act(async () => {
      screen.prefs.markRead(target, { atTail: true, messageCount: -1 });
      screen.prefs.markRead(target, { atTail: true, messageCount: 7, anchor: { ...anchor, index: -1 } });
    });
    expect(screen.prefs.isUnread(summary)).toBe(true);
    await act(async () => { screen.prefs.markRead(target, { atTail: true, messageCount: 7, updatedAt: summary.updatedAt, anchor }); });
    expect(screen.prefs.isUnread(summary)).toBe(false);
    expect(screen.prefs.isUnread({ ...summary, messageCount: 8 })).toBe(true);
    const statusOnly = { ...summary, updatedAt: "2026-01-02T00:00:00.000Z" };
    expect(screen.prefs.isUnread(statusOnly)).toBe(false);
    expect(screen.prefs.getSession(target).manualUnread).toBeUndefined();
    expect(screen.prefs.getSession(target).readProgress).toMatchObject({ messageCount: 7, generation: anchor.generation, updatedAt: summary.updatedAt });
    expect(screen.prefs.getSession(target, "file-2").readAnchor).toBeUndefined();
    expect(screen.prefs.getSession(target, "file-2").bookmarks).toEqual([]);
    expect(screen.prefs.getSession(target, "file-2").readProgress).toBeUndefined();
    expect(anchorForGeneration(anchor, undefined)).toBeUndefined();
    expect(anchorForGeneration(anchor, anchor.generation)).toBe(anchor);
    await act(async () => { screen.prefs.markRead(target, { atTail: true, messageCount: 2, anchor: { index: 1, generation: "file-1" } }); });
    expect(screen.prefs.getSession(target).readProgress?.messageCount).toBe(7);
    expect(screen.prefs.getSession(target).readAnchor).toEqual(anchor);
    await act(async () => { screen.prefs.markRead(target, { atTail: true, messageCount: 2, anchor: { index: 1, generation: "file-2" } }); });
    expect(screen.prefs.getSession(target).readProgress).toMatchObject({ messageCount: 2, generation: "file-2" });
    expect(screen.prefs.isUnread({ ...summary, messageCount: 3 })).toBe(true);
    await screen.unmount();
    const restored = await mount(defaultHost);
    expect(restored.prefs.getSession(target, "file-2").readProgress).toMatchObject({ messageCount: 2, generation: "file-2" });
    expect(restored.prefs.isUnread({ ...summary, messageCount: 2 })).toBe(false);
  });

  it("rejects old schemas and malformed records and survives storage errors", async () => {
    const screen = await mount(defaultHost);
    await act(async () => { screen.prefs.updateSession(target, { pinned: true }); });
    await screen.unmount();
    const [key, raw] = [...disk][0];
    const payload = JSON.parse(raw);
    disk.set(key, JSON.stringify({ ...payload, schemaVersion: 99 }));
    const stale = await mount(defaultHost);
    expect(stale.prefs.ready).toBe(true);
    expect(stale.prefs.getSession(target)).toEqual({});
    await stale.unmount();
    disk.set(key, JSON.stringify({ ...payload, sessions: [[payload.sessions[0][0], {
      alias: "x".repeat(1_000), pinned: "yes", readAnchor: { index: -1, generation: "g" },
      bookmarks: Array.from({ length: 60 }, (_, index) => ({ index, generation: "g" })),
    }]] }));
    const cleaned = await mount(defaultHost);
    expect(cleaned.prefs.getSession(target).alias?.length).toBe(120);
    expect(cleaned.prefs.getSession(target).pinned).toBeUndefined();
    expect(cleaned.prefs.getSession(target).readAnchor).toBeUndefined();
    expect(cleaned.prefs.getSession(target).bookmarks?.length).toBeLessThan(60);
    setItem.mockRejectedValueOnce(new Error("disk full"));
    await act(async () => { cleaned.prefs.updateSession(target, { pinned: true }); });
    expect(cleaned.prefs.getSession(target).pinned).toBe(true);
    await act(async () => { cleaned.prefs.updateSession(target, { muted: true }); });
    await cleaned.unmount();
    const final = await mount(defaultHost);
    expect(final.prefs.getSession(target)).toMatchObject({ pinned: true, muted: true });
  });

  it("serves 5,000 exact rows locally and bounds passive reading metadata and writes", async () => {
    const screen = await mount(defaultHost);
    const rows = Array.from({ length: 5_000 }, (_, index) => ({ ...target, sessionId: `session-${index}` }));
    const hoveredAt = 1_000;
    await act(async () => {
      screen.prefs.updateSession(target, { pinned: true });
      for (const row of rows) screen.prefs.updateSession(row, { lastViewedAt: hoveredAt });
    });
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(getItem).toHaveBeenCalledTimes(1);
    const countOfRetainedRows = rows.filter((row) => screen.prefs.getSession(row).lastViewedAt === hoveredAt).length;
    expect(countOfRetainedRows).toBeGreaterThan(0);
    expect(countOfRetainedRows).toBeLessThan(rows.length);
    expect(screen.prefs.getSession(rows[0])).toEqual({});
    expect(screen.prefs.getSession(rows[4_999]).lastViewedAt).toBe(hoveredAt);
    expect(screen.prefs.getSession(target).pinned).toBe(true);
    const [raw] = [...disk.values()];
    expect(JSON.parse(raw).sessions).toHaveLength(countOfRetainedRows + 1);
    expect(rows.every((row) => screen.prefs.isUnread({ target: row, messageCount: 1 }))).toBe(true);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(getItem).toHaveBeenCalledTimes(1);
  });
});
