import { describe, expect, it } from "vitest";
import { sessionTargetKey, type HistoryHit, type HostSessionSummary } from "@maestro-mobile/shared";
import { MAX_SESSION_LIST_ROWS, mergeHostSessionPage } from "../src/host-session-pagination";
import { buildSessionListRows, inSessionListView, lastSessionInteraction, pendingSessionKeys, sessionPreview, type SessionListRow } from "../src/session-list-model";
import { appendMessageSearchPage, emptyMessageSearch, MAX_MESSAGE_SEARCH_HITS } from "../src/session-message-search";
import type { SessionLocalPreferences, SessionPreferences } from "../src/session-preferences";

const legacyDate = "2026-01-08T00:00:00.000Z";
const noPrefs = { getSession: () => ({}), getProject: () => ({}), isUnread: () => false } satisfies Pick<SessionPreferences, "getSession" | "getProject" | "isUnread">;

function row(id: string, cwd = "/work", endpointId = id): HostSessionSummary {
  const target = { sessionId: id, endpointId, normalizedCwd: cwd, processGeneration: "generation" };
  return { id, sessionId: id, endpointId, cwd, path: `${cwd}/${id}`, cwdName: "work", title: id, target, runtimeStatus: "idle", messageCount: 0, updatedAt: legacyDate };
}

function ids(rows: SessionListRow[]): string[] {
  return rows.flatMap((item) => item.type === "session" ? [item.session.endpointId] : []);
}

function hit(session: HostSessionSummary, index = 0, generation = "file"): HistoryHit {
  return { target: session.target!, anchor: { generation, index, itemId: `msg-${index}` }, kind: "user", text: `message ${index}` };
}

describe("session list projection", () => {
  it("uses the latest human interaction instead of runtime noise, with safe legacy timestamps and bounded preview", () => {
    const early = "2026-01-01T00:00:00.000Z";
    const middle = "2026-01-04T00:00:00.000Z";
    const newer = "2026-01-05T00:00:00.000Z";
    const a = { ...row("a"), lastUserMessageAt: early, desktopInputAt: middle, createdAt: newer };
    const b = { ...row("b"), lastUserMessageAt: newer, desktopInputAt: "invalid", createdAt: early, runtimeStatus: "running" as const };
    expect(lastSessionInteraction(a)).toBe(middle);
    expect(lastSessionInteraction(b)).toBe(newer);
    expect(lastSessionInteraction({ ...a, lastUserMessageAt: "invalid", desktopInputAt: undefined })).toBe(legacyDate);
    expect(lastSessionInteraction({ ...row("invalid"), updatedAt: "invalid" })).toBeUndefined();
    expect(ids(buildSessionListRows([a, b], noPrefs, new Set(), "recent"))).toEqual(["b", "a"]);
    expect(ids(buildSessionListRows([a, b], noPrefs, new Set(), "created"))).toEqual(["a", "b"]);
    expect(ids(buildSessionListRows([a, b], noPrefs, new Set(), "active"))).toEqual(["b", "a"]);
    expect(ids(buildSessionListRows([a, b], { ...noPrefs, getSession: (target) => target?.sessionId === a.sessionId ? { lastViewedAt: 100 } : {} }, new Set(), "lastViewed"))).toEqual(["a", "b"]);
    expect(sessionPreview(`one\n two  ${"c".repeat(400)}`)).toMatch(/^one two c/);
    expect(sessionPreview("c".repeat(400))).toHaveLength(256);
  });

  it("protects pending exact targets but never guesses a missing target for a sibling or reuses its preferences", () => {
    const pending = row("same", "/work", "pending");
    const other = row("same", "/work", "other");
    const legacy = { ...row("same", "/work", "legacy"), target: undefined };
    const prefMap = new Map<string, SessionLocalPreferences>([
      [sessionTargetKey(pending.target!), { archived: true, muted: true }], [sessionTargetKey(other.target!), { archived: true }],
    ]);
    const prefs = { ...noPrefs,
      getSession: (target: HostSessionSummary["target"]) => target ? prefMap.get(sessionTargetKey(target)) ?? {} : {},
      getProject: () => ({ collapsed: true }),
    };
    const pendingKeys = pendingSessionKeys([{ status: "pending", target: pending.target }, { status: "cancelled", target: other.target }, { status: "pending" }]);
    expect(inSessionListView(pending, "all", prefs, pendingKeys)).toBe(true);
    expect(inSessionListView(other, "all", prefs, pendingKeys)).toBe(false);
    expect(inSessionListView(other, "archived", prefs, pendingKeys)).toBe(true);
    expect(inSessionListView(legacy, "archived", prefs, pendingKeys)).toBe(false);
    expect(ids(buildSessionListRows([other, legacy, pending], prefs, pendingKeys, "recent"))).toEqual(["pending"]);
  });

  it("keeps 5,000 exact rows flat and bounded, with a pinned row from the last page ranked first", () => {
    const first = Array.from({ length: MAX_SESSION_LIST_ROWS - 1 }, (_, i) => row(`id-${i}`, `/work/${i % 50}`));
    const latePin = row("late-pin", "/work/49");
    const limit = mergeHostSessionPage(first, { sessions: [latePin, row("overflow")], observedAt: legacyDate, hasMore: true, nextCursor: "ignored" }, false, MAX_SESSION_LIST_ROWS);
    expect(limit).toMatchObject({ hasMore: false, limited: true, nextCursor: undefined });
    expect(limit.sessions).toHaveLength(5_000);
    const view = buildSessionListRows(limit.sessions, {
      ...noPrefs, getSession: (target) => ({ pinned: target?.sessionId === latePin.sessionId }),
    }, new Set(), "recent");
    expect(view).toHaveLength(5_050);
    expect(view[0]).toMatchObject({ type: "group", cwd: latePin.cwd });
    expect(view[1]).toMatchObject({ type: "session", session: latePin });
    expect(new Set(view.map((item) => item.key)).size).toBe(view.length);
    expect(mergeHostSessionPage([], { sessions: limit.sessions, observedAt: legacyDate }, true, MAX_SESSION_LIST_ROWS).limited).toBeUndefined();
  });
});

describe("project history search pages", () => {
  it("preserves exact anchors across same-ID targets, rejects foreign or missing targets, and checks cursor progress", () => {
    const a = hit(row("same", "/work", "endpoint-a"));
    const b = hit(row("same", "/work", "endpoint-b"));
    const stale = hit(row("same", "/other", "endpoint-a"));
    const missing = { ...a, target: undefined } as unknown as HistoryHit;
    const first = appendMessageSearchPage(emptyMessageSearch(), { matches: [], nextCursor: "a" }, "/work");
    const next = appendMessageSearchPage(first, { matches: [a, b, missing, stale, a], nextCursor: "b" }, "/work");
    expect(next.hits).toEqual([a, b]);
    expect(next.cursor).toBe("b");
    expect(() => appendMessageSearchPage(next, { matches: [], nextCursor: "a" }, "/work")).toThrow("pagination_stalled");
  });

  it("reports a partial result instead of exhausting the Host when the hit cap is reached", () => {
    const exact = row("same");
    const result = appendMessageSearchPage(emptyMessageSearch(), {
      matches: Array.from({ length: MAX_MESSAGE_SEARCH_HITS + 1 }, (_, i) => hit(exact, i)), nextCursor: "more",
    }, "/work");
    expect(result).toMatchObject({ limited: true, cursor: undefined });
    expect(result.hits).toHaveLength(MAX_MESSAGE_SEARCH_HITS);
    expect(result.hits.at(-1)?.anchor.index).toBe(MAX_MESSAGE_SEARCH_HITS - 1);
  });
});
