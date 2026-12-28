import { describe, expect, it, beforeEach } from "vitest";
import {
  createInitialState,
  reduceEvent,
  createAppActions,
  MAX_SESSION_SUMMARY_PATCHES,
  type AppState,
} from "../src/app-state.js";
import { ExtensionUiQueue } from "../src/extension-ui-queue.js";
import { sessionTargetKey } from "@maestro-mobile/shared";
import type { HostEvent, SessionState, TimelineItem, MaestroState, MonitorWindowSummary } from "@maestro-mobile/shared";

describe("AppState reducer", () => {
  it("H4: __event_batch folds events in order with single state transition", () => {
    let state = createInitialState();
    const mkTimeline = (id: string, text: string): TimelineItem => ({ id, kind: "assistant", text, createdAt: "" });
    const sessionId = "s1";
    const batch = {
      type: "__event_batch" as const,
      events: [
        { type: "session_updated", session: { id: sessionId, title: "t", status: "running" } as unknown as SessionState },
        { type: "timeline_item", sessionId, item: mkTimeline("a1", "hel") },
        { type: "timeline_delta", sessionId, itemId: "a1", delta: "lo world" },
        { type: "timeline_item", sessionId, item: mkTimeline("a2", "second") },
      ] as unknown as HostEvent[],
    };
    const before = state;
    state = reduceEvent(state, batch as never);
    // 单次状态更新（返回新对象，且结果与逐个 dispatch 相同）
    expect(state).not.toBe(before);
    const items = state.timelines.get(sessionId);
    expect(items?.length).toBe(2);
    expect(items?.[0].text).toBe("hello world"); // delta 折叠生效（顺序保持）
    expect(items?.[1].text).toBe("second");
  });

  it("clears local interaction projections on reconnect reset", () => {
    const queue = new ExtensionUiQueue();
    const deps = { dialogQueue: queue };
    let state = createInitialState();
    state = reduceEvent(state, {
      type: "extension_ui_request",
      sessionId: "s1",
      request: { id: "ask-1", sessionId: "s1", method: "input" },
      seq: 1,
    }, deps);
    expect(state.dialogs).toHaveLength(1);
    state = reduceEvent(state, { type: "__connection_reset" }, deps);
    expect(state.dialogs).toHaveLength(0);
    expect(queue.count).toBe(0);
  });

  it("hydrates a replayed Desktop Ask after reconnect reset with its exact target", () => {
    const target = { sessionId: "ask-replay", endpointId: "desktop-a", normalizedCwd: "/work/app", processGeneration: "generation-a" };
    const request = {
      id: JSON.stringify([target.sessionId, target.endpointId, target.normalizedCwd, target.processGeneration, "raw-request-id"]),
      sessionId: target.sessionId,
      method: "editor" as const,
      title: "Ask",
      questions: [{ question: "Continue?" }],
    };
    const queue = new ExtensionUiQueue();
    const deps = { dialogQueue: queue };
    let state = reduceEvent(createInitialState(), {
      type: "extension_ui_request",
      sessionId: target.sessionId,
      target,
      request,
      seq: 10,
    }, deps);
    expect(state.dialogs).toHaveLength(1);

    state = reduceEvent(state, { type: "__connection_reset", connectionGeneration: 1 }, deps);
    expect(queue.count).toBe(0);
    expect(state.dialogs).toHaveLength(0);

    state = reduceEvent(state, {
      type: "extension_ui_request",
      sessionId: target.sessionId,
      target,
      request,
      seq: 11,
    }, deps);
    expect(state.dialogs).toHaveLength(1);
    expect(state.dialogs[0]).toMatchObject({ request, target, status: "pending" });
  });

  it("creates initial state", () => {
    const state = createInitialState();
    expect(state.connectionStatus).toBe("disconnected");
    expect(state.sessions.size).toBe(0);
    expect(state.maestro).toBeNull();
    expect(state.dialogs).toEqual([]);
  });

  it("replaces projection maps from a complete cold-start snapshot", () => {
    const target = { workspaceId: "workspace-a", ownerId: "owner", ownerNonce: "nonce", endpointId: "session" };
    const workspace = (workspaceId: string, windows: MonitorWindowSummary[]) => ({
      schemaVersion: 1 as const, source: "workspace" as const, scope: "workspace" as const,
      target: { workspaceId }, epoch: "epoch", revision: 1, observedAt: "", snapshot: true as const,
      data: { windows },
    });
    const window = { sessionId: "s", endpointId: "e", runtimeStatus: "idle" as const, identity: target, status: "idle", lifecycle: "settled", workStatus: "idle", todos: [], attention: [], facets: [] };
    let state = createInitialState();
    state = reduceEvent(state, { type: "workspace_window_projection_updated", projection: workspace("workspace-a", [window]), seq: 1 });
    state = reduceEvent(state, { type: "__execution_projections_load", projections: [workspace("workspace-b", [])], revision: 1, connectionGeneration: state.connectionGeneration });
    expect(state.workspaceWindowProjections.has(JSON.stringify(["workspace", "workspace-a"]))).toBe(false);
    expect(state.workspaceWindowProjections.has(JSON.stringify(["workspace", "workspace-b"]))).toBe(true);
  });

  it("ignores an older projection snapshot revision", () => {
    const projection = {
      schemaVersion: 1 as const, source: "workspace" as const, scope: "workspace" as const,
      target: { workspaceId: "workspace" }, epoch: "epoch", revision: 2, observedAt: "", snapshot: true as const,
      data: { windows: [] },
    };
    let state = createInitialState();
    state = reduceEvent(state, { type: "__execution_projections_load", projections: [projection], revision: 2, connectionGeneration: state.connectionGeneration });
    const stale = { ...projection, revision: 1 };
    state = reduceEvent(state, { type: "__execution_projections_load", projections: [stale], revision: 1, connectionGeneration: state.connectionGeneration });
    expect(state.workspaceWindowProjections.get(JSON.stringify(["workspace", "workspace"]))?.revision).toBe(2);
  });
  it("uses startup cache for display only and discards stale connection pages", () => {
    const target = { sessionId: "cold", endpointId: "desktop", normalizedCwd: "/work", processGeneration: "g1" };
    const event = {
      type: "__host_session_list_load" as const, connectionGeneration: 0,
      list: { observedAt: "", sessions: [{ id: "cold", ...target, target, runtimeStatus: "idle" as const, cwd: "/work", cwdName: "work", path: "", title: "Cold", messageCount: 2, updatedAt: "" }] },
    };
    const cached = reduceEvent(createInitialState(), { ...event, cached: true });
    expect(cached.hostSessionList?.sessions).toHaveLength(1);
    expect(cached.hostSessionListFresh).toBe(false);
    expect(cached.activeSessionTargets.size).toBe(0);
    expect(cached.targetedSessions.size).toBe(0);
    const fresh = reduceEvent(cached, event);
    expect(fresh.hostSessionListFresh).toBe(true);
    expect(fresh.activeSessionTargets.get("cold")).toBe(sessionTargetKey(target));
    const reset = reduceEvent(fresh, { type: "__connection_reset", connectionGeneration: 1 });
    expect(reduceEvent(reset, event)).toBe(reset);
    expect(reset.hostSessionListFresh).toBe(false);
  });

  it("does not mistake a live item for a hydrated page or lose a history detail to the current bootstrap", () => {
    const target = { sessionId: "s1", endpointId: "history", normalizedCwd: "/work", processGeneration: "persisted" };
    const key = sessionTargetKey(target);
    const live = reduceEvent(createInitialState(), {
      type: "timeline_item", sessionId: "s1", target, item: { id: "m1", kind: "user", text: "hello", createdAt: "" }, seq: 1,
    });
    expect(live.sessionHistory.has(key)).toBe(false);
    const snapshot = reduceEvent(live, {
      type: "__snapshot_load", target, items: [], hasMoreHistory: true,
      session: { id: "s1", cwd: "/work", title: "test", sessionFile: "/s1.jsonl", updatedAt: "", messageCount: 1, pendingMessageCount: 0, runState: "idle" },
    });
    const boot = reduceEvent(snapshot, { type: "__host_session_list_load", list: { sessions: [], observedAt: "" }, connectionGeneration: 0 });
    expect(boot.targetedSessions.get(key)?.sessionFile).toBe("/s1.jsonl");
    expect(boot.sessionHistory.get(key)).toEqual({ target, hasMore: true });
    const lastPage = reduceEvent(boot, { type: "__history_prepend", sessionId: "s1", target, items: [], hasMore: false, seq: 0 });
    expect(lastPage.sessionHistory.get(key)?.hasMore).toBe(false);
    const replay = reduceEvent(lastPage, { type: "timeline_snapshot", sessionId: "s1", target, items: [], seq: 2 });
    expect(replay.sessionHistory.get(key)?.hasMore).toBe(true);
    expect(reduceEvent(lastPage, { type: "__connection_reset" }).sessionHistory.size).toBe(0);
  });

  it("loads cold-start session summaries with exact target selection", () => {
    const target = { sessionId: "cold", endpointId: "desktop", normalizedCwd: "/work", processGeneration: "g1" };
    const state = reduceEvent(createInitialState(), {
      type: "__host_session_list_load",
      list: { observedAt: "", sessions: [{ id: "cold", sessionId: "cold", endpointId: "desktop", target, targetKey: JSON.stringify(["cold", "desktop", "/work", "g1"]), runtimeStatus: "idle", cwd: "/work", cwdName: "work", path: "", title: "Cold", messageCount: 2, updatedAt: "2026-09-04T08:00:00.000Z", lastActivityAt: "2026-09-05T08:00:00.000Z" }] },
      connectionGeneration: 0,
    });
    expect(state.sessions.has("cold")).toBe(true);
    expect(state.sessions.get("cold")?.updatedAt).toBe("2026-09-05T08:00:00.000Z");
    expect(state.activeSessionTargets.get("cold")).toBe(JSON.stringify(["cold", "desktop", "/work", "g1"]));
  });

  it("replaces session list snapshots without allowing a sibling to overwrite the active session", () => {
    const firstTarget = { sessionId: "sibling", endpointId: "desktop-a", normalizedCwd: "/work", processGeneration: "a" };
    const secondTarget = { ...firstTarget, endpointId: "desktop-b", processGeneration: "b" };
    const makeSummary = (target: typeof firstTarget) => ({
      id: target.sessionId, sessionId: target.sessionId, endpointId: target.endpointId, target,
      targetKey: sessionTargetKey(target), runtimeStatus: "idle" as const, cwd: "/work", cwdName: "work",
      path: "", title: target.endpointId, messageCount: 1, updatedAt: "",
    });
    const event = (sessions: ReturnType<typeof makeSummary>[]) => ({
      type: "__host_session_list_load" as const,
      list: { observedAt: "", sessions },
      connectionGeneration: 0,
    });
    let state = reduceEvent(createInitialState(), event([makeSummary(firstTarget), makeSummary(secondTarget)]));
    expect(state.targetedSessions.size).toBe(2);
    expect(state.activeSessionTargets.get("sibling")).toBe(sessionTargetKey(firstTarget));
    expect(state.sessions.get("sibling")?.title).toBe("desktop-a");
    state = reduceEvent(state, event([]));
    expect(state.sessions.size).toBe(0);
    expect(state.targetedSessions.size).toBe(0);
    expect(state.activeSessionTargets.size).toBe(0);
  });
  it("rejects a stale projection snapshot from a prior connection generation", () => {
    const state = createInitialState();
    const projection = {
      schemaVersion: 1 as const, source: "workspace" as const, scope: "workspace" as const,
      target: { workspaceId: "workspace" }, epoch: "epoch", revision: 1, observedAt: "", snapshot: true as const,
      data: { windows: [] },
    };
    const reset = reduceEvent(state, { type: "__connection_reset", connectionGeneration: 1 });
    const stale = reduceEvent(reset, { type: "__execution_projections_load", projections: [projection], revision: 1, connectionGeneration: 0 });
    expect(stale.workspaceWindowProjections.size).toBe(0);
  });

  it("stores independent execution projections by exact target and orders by epoch/revision", () => {
    const target = { workspaceId: "ws-1", ownerId: "owner-1", ownerNonce: "nonce-1", endpointId: "sess-1" };
    const projection = (epoch: string, revision: number, subject: string) => ({
      schemaVersion: 1 as const,
      source: "todo" as const,
      scope: "owner" as const,
      target,
      epoch,
      revision,
      observedAt: "2026-01-01T00:00:00.000Z",
      snapshot: true as const,
      data: { items: [{ id: "todo-1", subject, status: "pending", updatedAt: revision }] },
    });
    let state = createInitialState();
    state = reduceEvent(state, { type: "todo_projection_updated", projection: projection("nonce-1", 2, "new"), seq: 1 });
    state = reduceEvent(state, { type: "todo_projection_updated", projection: projection("nonce-1", 1, "stale"), seq: 2 });
    expect([...state.todoProjections.values()][0]?.data.items[0]?.subject).toBe("new");
    state = reduceEvent(state, { type: "todo_projection_updated", projection: projection("nonce-2", 1, "restarted"), seq: 3 });
    expect([...state.todoProjections.values()][0]?.data.items[0]?.subject).toBe("restarted");
  });
  it("stores authoritative execution summaries by exact target and ignores stale revisions", () => {
    const first = { sessionId: "execution", endpointId: "endpoint-a", normalizedCwd: "/work", processGeneration: "generation-1" };
    const sibling = { ...first, endpointId: "endpoint-b", processGeneration: "generation-2" };
    const summary = (target: typeof first, revision: number, workspaceId: string) => ({
      target, revision, todos: [], teammate: { running: 0, total: 0, agents: [] },
      workspace: { workspaceId }, backgroundJobs: [],
    });
    let state = createInitialState();
    state = reduceEvent(state, { type: "session_execution_updated", summary: summary(first, 2, "first"), seq: 1 });
    state = reduceEvent(state, { type: "session_execution_updated", summary: summary(sibling, 1, "sibling"), seq: 1 });
    state = reduceEvent(state, { type: "session_execution_updated", summary: summary(first, 1, "stale"), seq: 2 });
    expect(state.sessionExecutionSummaries.get(JSON.stringify([first.sessionId, first.endpointId, first.normalizedCwd, first.processGeneration]))?.workspace?.workspaceId).toBe("first");
    expect(state.sessionExecutionSummaries.get(JSON.stringify([sibling.sessionId, sibling.endpointId, sibling.normalizedCwd, sibling.processGeneration]))?.workspace?.workspaceId).toBe("sibling");
  });

  it("retains more than 256 active exact-target execution summaries", () => {
    let state = createInitialState();
    for (let index = 0; index < 260; index += 1) {
      const target = { sessionId: `many-${index}`, endpointId: `endpoint-${index}`, normalizedCwd: "/work", processGeneration: `generation-${index}` };
      state = reduceEvent(state, { type: "session_execution_updated", summary: { target, revision: index + 1, todos: [], teammate: { running: 0, total: 0, agents: [] }, backgroundJobs: [] }, seq: index + 1 });
    }
    expect(state.sessionExecutionSummaries.size).toBe(260);
    expect(state.sessionExecutionRevisions.size).toBe(260);
  });

  it("rejects fractional execution revisions", () => {
    const target = { sessionId: "fractional", endpointId: "endpoint-a", normalizedCwd: "/work", processGeneration: "generation-1" };
    const summary = { target, revision: 1.5, todos: [], teammate: { running: 0, total: 0, agents: [] }, backgroundJobs: [] };
    const state = reduceEvent(createInitialState(), { type: "session_execution_updated", summary, seq: 1 } as never);
    expect(state.sessionExecutionSummaries.size).toBe(0);
    expect(state.sessionExecutionRevisions.size).toBe(0);
  });

  it("clears an exact execution target on reset while retaining its revision watermark", () => {
    const target = { sessionId: "reset-execution", endpointId: "endpoint-a", normalizedCwd: "/work", processGeneration: "generation-1" };
    const summary = { target, revision: 4, todos: [], teammate: { running: 0, total: 0, agents: [] }, backgroundJobs: [] };
    let state = createInitialState();
    state = reduceEvent(state, { type: "session_execution_updated", summary, seq: 1 });
    state = reduceEvent(state, { type: "session_execution_updated", summary: { ...summary, revision: 5 }, reset: true, seq: 2 });
    state = reduceEvent(state, { type: "session_execution_updated", summary: { ...summary, revision: 4, todos: [{ id: "stale", subject: "stale", status: "pending", updatedAt: 1 }] }, seq: 3 });
    expect(state.sessionExecutionSummaries.has(JSON.stringify([target.sessionId, target.endpointId, target.normalizedCwd, target.processGeneration]))).toBe(false);
  });

  it("fails closed without an exact session target and selects only the current target", async () => {
    const { selectExecutionSummaryForSession } = await import("../src/session-execution");
    const first = { sessionId: "execution-select", endpointId: "endpoint-a", normalizedCwd: "/work", processGeneration: "generation-1" };
    const sibling = { ...first, endpointId: "endpoint-b", processGeneration: "generation-2" };
    const summary = { target: first, revision: 1, todos: [], teammate: { running: 0, total: 0, agents: [] }, backgroundJobs: [] };
    let state = createInitialState();
    expect(selectExecutionSummaryForSession(state, JSON.stringify([first.sessionId, first.endpointId, first.normalizedCwd, first.processGeneration]))).toBeUndefined();
    state = reduceEvent(state, { type: "session_execution_updated", summary, seq: 1 });
    expect(selectExecutionSummaryForSession(state, JSON.stringify([sibling.sessionId, sibling.endpointId, sibling.normalizedCwd, sibling.processGeneration]))).toBeUndefined();
    expect(selectExecutionSummaryForSession(state, JSON.stringify([first.sessionId, first.endpointId, first.normalizedCwd, first.processGeneration]))).toBe(summary);
  });

  it("routes a targeted session_error into only that session timeline", () => {
    const target = { sessionId: "error-session", endpointId: "desktop-a", normalizedCwd: "/work", processGeneration: "g1" };
    const sibling = { ...target, endpointId: "desktop-b", processGeneration: "g2" };
    let state = createInitialState();
    state = reduceEvent(state, {
      type: "session_error",
      sessionId: target.sessionId,
      target,
      error: { source: "provider", code: "bad_response_status_code", message: "openai_error", httpStatus: 400 },
      seq: 9,
    });
    const key = JSON.stringify([target.sessionId, target.endpointId, target.normalizedCwd, target.processGeneration]);
    const siblingKey = JSON.stringify([sibling.sessionId, sibling.endpointId, sibling.normalizedCwd, sibling.processGeneration]);
    expect(state.targetedTimelines.get(key)?.[0]).toMatchObject({ error: { httpStatus: 400 }, status: "failed" });
    expect(state.sessionAlerts.get(key)).toEqual({ code: "bad_response_status_code", message: "openai_error" });
    expect(state.targetedTimelines.has(siblingKey)).toBe(false);
  });

  it("clears a live session alert after a later successful assistant item", () => {
    const target = { sessionId: "alert-session", endpointId: "desktop", normalizedCwd: "/work", processGeneration: "g1" };
    const key = JSON.stringify([target.sessionId, target.endpointId, target.normalizedCwd, target.processGeneration]);
    let state = reduceEvent(createInitialState(), {
      type: "session_error",
      sessionId: target.sessionId,
      target,
      error: { source: "provider", code: "provider_error", message: "failed" },
      seq: 1,
    });
    state = reduceEvent(state, {
      type: "timeline_item",
      sessionId: target.sessionId,
      target,
      item: { id: "assistant-ok", kind: "assistant", text: "恢复成功", createdAt: "", status: "completed" },
      seq: 2,
    });
    expect(state.sessionAlerts.has(key)).toBe(false);
  });

  it("does not create a live alert from a historical timeline snapshot", () => {
    const target = { sessionId: "history-session", endpointId: "desktop", normalizedCwd: "/work", processGeneration: "g1" };
    const key = JSON.stringify([target.sessionId, target.endpointId, target.normalizedCwd, target.processGeneration]);
    const state = reduceEvent(createInitialState(), {
      type: "timeline_snapshot",
      sessionId: target.sessionId,
      target,
      items: [{ id: "old-error", kind: "assistant", text: "旧错误", createdAt: "", isError: true, status: "failed" }],
      seq: 1,
    });
    expect(state.sessionAlerts.has(key)).toBe(false);
    expect(state.targetedTimelines.get(key)).toHaveLength(1);
  });

  it("handles host_status event", () => {
    const state = reduceEvent(createInitialState(), {
      type: "host_status",
      status: "connected",
      seq: 1,
    });
    expect(state.connectionStatus).toBe("connected");
  });

  it("handles session_updated event", () => {
    const session: SessionState = {
      id: "s1", cwd: "/test", title: "Test", runState: "idle",
      messageCount: 0, pendingMessageCount: 0, updatedAt: "",
    };
    const state = reduceEvent(createInitialState(), {
      type: "session_updated", session, seq: 1,
    });
    expect(state.sessions.get("s1")?.title).toBe("Test");
  });

  it("bounds retained exact-target summary patches", () => {
    let state = createInitialState();
    for (let index = 0; index < MAX_SESSION_SUMMARY_PATCHES + 4; index += 1) {
      const target = { sessionId: `s-${index}`, endpointId: "desktop", normalizedCwd: "/work", processGeneration: `g-${index}` };
      state = reduceEvent(state, {
        type: "session_summary_updated",
        target,
        patch: { runtimeStatus: "idle" },
        revision: index + 1,
        seq: index + 1,
      });
    }
    expect(state.sessionSummaryPatches.size).toBe(MAX_SESSION_SUMMARY_PATCHES);
  });

  it("clears control for a closed target while keeping its last visible history", () => {
    const target = { sessionId: "closed", endpointId: "desktop", normalizedCwd: "/work", processGeneration: "g1" };
    const key = sessionTargetKey(target);
    const state = reduceEvent(createInitialState(), {
      type: "__snapshot_load", target, items: [{ id: "1", kind: "user", text: "visible", createdAt: "" }],
      session: { id: target.sessionId, title: "closed", cwd: "/work", messageCount: 1, pendingMessageCount: 0, updatedAt: "", runState: "idle",
        presentation: { role: "session", visibility: "session_list", revision: 1, control: {
          mode: "desktop_plugin", canPrompt: true, canAbort: true, canSteer: false, canFollowUp: false, canAnswerAsk: true,
        } } },
    });
    const closed = reduceEvent(state, { type: "session_summary_updated", target, patch: { reset: true, runtimeStatus: "sleeping" }, revision: 2, seq: 2 });
    expect(closed.targetedSessions.get(key)?.presentation).toBeUndefined();
    expect(closed.targetedTimelines.get(key)?.[0]?.text).toBe("visible");
  });

  it("starts a fresh summary patch epoch on reset", () => {
    const target = { sessionId: "reset-session", endpointId: "desktop", normalizedCwd: "/work", processGeneration: "g1" };
    let state = reduceEvent(createInitialState(), {
      type: "session_summary_updated",
      target,
      patch: {
        runtimeStatus: "running",
        messageCount: 9,
        usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, totalTokens: 18, cost: 0.2 },
        context: { tokens: 18, contextWindow: 100, percent: 18 },
      },
      revision: 1,
      seq: 1,
    });
    state = reduceEvent(state, {
      type: "session_summary_updated",
      target,
      patch: { reset: true, runtimeStatus: "sleeping", activeSince: null },
      revision: 2,
      seq: 2,
    });

    expect(state.sessionSummaryPatches.get(JSON.stringify(["reset-session", "desktop", "/work", "g1"]))?.patch).toEqual({
      reset: true,
      runtimeStatus: "sleeping",
      activeSince: null,
    });
  });

  it("projects exact-target runtime summaries into the active session detail", () => {
    const target = { sessionId: "summary-session", endpointId: "desktop", normalizedCwd: "/work", processGeneration: "g1" };
    const base: SessionState = {
      id: target.sessionId, cwd: target.normalizedCwd, title: "Summary", runState: "idle",
      messageCount: 1, pendingMessageCount: 0, updatedAt: "2026-01-01T00:00:00.000Z",
    };
    let state = reduceEvent(createInitialState(), { type: "__snapshot_load", session: base, items: [], seq: 0, target });
    state = reduceEvent(state, {
      type: "session_summary_updated",
      target,
      patch: {
        runtimeStatus: "running",
        messageCount: 2,
        lastActivityAt: "2026-01-01T00:00:01.000Z",
        usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, totalTokens: 18, cost: 0.2 },
        context: { tokens: 18, contextWindow: 100, percent: 18 },
      },
      revision: 1,
      seq: 1,
    });
    const key = JSON.stringify([target.sessionId, target.endpointId, target.normalizedCwd, target.processGeneration]);
    expect(state.targetedSessions.get(key)).toMatchObject({ runState: "streaming", messageCount: 2, updatedAt: "2026-01-01T00:00:01.000Z" });
    expect(state.hostSessionUsage.get(key)).toMatchObject({ entries: 1, totalTokens: 18, cost: 0.2 });

    state = reduceEvent(state, {
      type: "session_summary_updated",
      target,
      patch: { runtimeStatus: "idle" },
      revision: 2,
      seq: 2,
    });
    expect(state.targetedSessions.get(key)?.runState).toBe("idle");

    state = reduceEvent(state, {
      type: "session_summary_updated",
      target,
      patch: { reset: true, runtimeStatus: "idle" },
      revision: 3,
      seq: 3,
    });
    expect(state.targetedSessions.get(key)).toMatchObject({ runState: "idle", messageCount: 2 });
    expect(state.hostSessionUsage.has(key)).toBe(false);
  });

  it("does not clone a sibling session when an unloaded exact target emits a summary", () => {
    const loaded = { sessionId: "summary-sibling", endpointId: "desktop-1", normalizedCwd: "/work", processGeneration: "g1" };
    const sibling = { ...loaded, endpointId: "desktop-2", processGeneration: "g2" };
    const base: SessionState = {
      id: loaded.sessionId, cwd: loaded.normalizedCwd, title: "Loaded", runState: "idle",
      messageCount: 4, pendingMessageCount: 0, updatedAt: "2026-01-01T00:00:00.000Z",
    };
    let state = reduceEvent(createInitialState(), { type: "__snapshot_load", session: base, items: [], seq: 0, target: loaded });
    state = reduceEvent(state, {
      type: "session_summary_updated",
      target: sibling,
      patch: { runtimeStatus: "running", messageCount: 9 },
      revision: 1,
      seq: 1,
    });
    expect(state.targetedSessions.has(JSON.stringify([sibling.sessionId, sibling.endpointId, sibling.normalizedCwd, sibling.processGeneration]))).toBe(false);
    expect(state.sessions.get(loaded.sessionId)?.messageCount).toBe(4);
  });

  it("keeps targeted timelines separate for sibling endpoints", () => {
    const first = { sessionId: "same", endpointId: "desktop-1", normalizedCwd: "/work", processGeneration: "g1" };
    const second = { ...first, endpointId: "desktop-2", processGeneration: "g2" };
    let state = createInitialState();
    state = reduceEvent(state, { type: "timeline_item", sessionId: "same", target: first, item: { id: "item", kind: "assistant", text: "first", createdAt: "" }, seq: 2 });
    state = reduceEvent(state, { type: "timeline_item", sessionId: "same", target: second, item: { id: "item", kind: "assistant", text: "second", createdAt: "" }, seq: 1 });
    state = reduceEvent(state, { type: "timeline_delta", sessionId: "same", target: first, itemId: "item", delta: " updated", seq: 3 });
    expect([...state.targetedTimelines.values()].map((items) => items[0]?.text).sort()).toEqual(["first updated", "second"]);
  });

  it("replaces only the exact target timeline after a readerless replay", () => {
    const first = { sessionId: "replay", endpointId: "desktop-1", normalizedCwd: "/work", processGeneration: "g1" };
    const second = { ...first, endpointId: "desktop-2", processGeneration: "g2" };
    let state = reduceEvent(createInitialState(), {
      type: "timeline_item", sessionId: first.sessionId, target: first,
      item: { id: "old", kind: "assistant", text: "old", createdAt: "" }, seq: 1,
    });
    state = reduceEvent(state, {
      type: "timeline_item", sessionId: second.sessionId, target: second,
      item: { id: "sibling", kind: "assistant", text: "sibling", createdAt: "" }, seq: 1,
    });
    state = reduceEvent(state, {
      type: "timeline_snapshot", sessionId: first.sessionId, target: first,
      items: [{ id: "new", kind: "assistant", text: "new", createdAt: "" }], seq: 2,
    });
    expect(state.targetedTimelines.get(JSON.stringify([first.sessionId, first.endpointId, first.normalizedCwd, first.processGeneration]))?.map((item) => item.text)).toEqual(["new"]);
    expect(state.targetedTimelines.get(JSON.stringify([second.sessionId, second.endpointId, second.normalizedCwd, second.processGeneration]))?.map((item) => item.text)).toEqual(["sibling"]);
  });

  it("projects an SDK snapshot transaction before its live replay", () => {
    const target = { sessionId: "same", endpointId: "desktop-1", normalizedCwd: "/work", processGeneration: "g1" };
    const session: SessionState = { id: "same", cwd: "/work", title: "snapshot", runState: "idle", messageCount: 0, pendingMessageCount: 0, updatedAt: "" };
    const state = reduceEvent(createInitialState(), {
      type: "__snapshot_transaction",
      snapshot: { type: "__snapshot_load", session, items: [{ id: "item", kind: "assistant", text: "Hello", createdAt: "" }], target },
      events: [{ type: "timeline_delta", sessionId: "same", target, itemId: "item", delta: " world", seq: 10 }],
    });
    expect(state.targetedTimelines.get(JSON.stringify(["same", "desktop-1", "/work", "g1"]))?.[0].text).toBe("Hello world");
  });

  it("keeps targeted session updates separate for sibling endpoints", () => {
    const first = { sessionId: "same", endpointId: "desktop-1", normalizedCwd: "/work", processGeneration: "g1" };
    const second = { ...first, endpointId: "desktop-2", processGeneration: "g2" };
    const base: SessionState = { id: "same", cwd: "/work", title: "first", runState: "idle", messageCount: 0, pendingMessageCount: 0, updatedAt: "" };
    let state = reduceEvent(createInitialState(), { type: "__snapshot_load", session: base, items: [], seq: 0, target: first });
    state = reduceEvent(state, { type: "session_updated", session: { ...base, title: "second" }, target: second, seq: 1 });
    expect(state.sessions.get("same")?.title).toBe("first");
    expect(state.targetedSessions.get(JSON.stringify(["same", "desktop-2", "/work", "g2"]))?.title).toBe("second");
  });

  it("uses the latest server thinkingLevel for local and reconnect snapshots", () => {
    const base: SessionState = {
      id: "thinking-session", cwd: "/work", title: "Thinking", runState: "idle",
      messageCount: 0, pendingMessageCount: 0, updatedAt: "2026-01-01T00:00:00.000Z", thinkingLevel: "low",
    };
    let state = reduceEvent(createInitialState(), { type: "session_updated", session: base, seq: 1 });
    expect(state.sessions.get(base.id)?.thinkingLevel).toBe("low");

    state = reduceEvent(state, {
      type: "session_updated",
      session: { ...base, thinkingLevel: "high", updatedAt: "2026-01-01T00:00:01.000Z" },
      seq: 2,
    });
    expect(state.sessions.get(base.id)?.thinkingLevel).toBe("high");

    state = reduceEvent(state, {
      type: "session_updated",
      session: { ...base, thinkingLevel: "minimal", updatedAt: "2026-01-01T00:00:02.000Z" },
      seq: 3,
    });
    expect(state.sessions.get(base.id)?.thinkingLevel).toBe("minimal");
  });

  it("patches exact-target summary events without merging sibling endpoints", () => {
    const first = { sessionId: "same", endpointId: "desktop-1", normalizedCwd: "/work/app", processGeneration: "g1" };
    const second = { ...first, endpointId: "desktop-2", processGeneration: "g2" };
    let state = reduceEvent(createInitialState(), {
      type: "session_summary_updated", target: first,
      patch: { runtimeStatus: "running", activeSince: "2026-01-01T00:00:00.000Z", lastActivityAt: "2026-01-01T00:00:01.000Z", messageCount: 2 },
      revision: 4, seq: 1,
    });
    state = reduceEvent(state, {
      type: "session_summary_updated", target: second,
      patch: { runtimeStatus: "idle", lastActivityAt: "2026-01-01T00:00:02.000Z" },
      revision: 5, seq: 2,
    });
    expect(state.sessionSummaryPatches.size).toBe(2);
    expect([...state.sessionSummaryPatches.values()][0].patch.runtimeStatus).toBe("running");
    expect([...state.sessionSummaryPatches.values()][1].patch.runtimeStatus).toBe("idle");
    expect(state.revision).toBe(5);
    state = reduceEvent(state, {
      type: "session_summary_updated", target: first,
      patch: { messageCount: 3 }, revision: 6, seq: 3,
    });
    expect(state.sessionSummaryPatches.get(JSON.stringify(["same", "desktop-1", "/work/app", "g1"]))?.patch).toMatchObject({ runtimeStatus: "running", messageCount: 3 });
    state = reduceEvent(state, {
      type: "session_summary_updated", target: first,
      patch: { runtimeStatus: "idle" }, revision: 3, seq: 4,
    });
    expect(state.sessionSummaryPatches.get(JSON.stringify(["same", "desktop-1", "/work/app", "g1"]))?.patch.runtimeStatus).toBe("running");
  });

  it("projects local bootstrap data without manufacturing Host wire events", () => {
    const maestro: MaestroState = { schedules: [], observedAt: "" };
    const state = reduceEvent(createInitialState(), { type: "__maestro_load", state: maestro });
    expect(state.maestro).toBe(maestro);
  });

  it("keeps app revision monotonic and rejects stale server presentation updates", () => {
    const presentation = (revision: number) => ({
      role: "session" as const, visibility: "session_list" as const,
      control: { mode: "readonly" as const, canPrompt: false, canSteer: false, canFollowUp: false, canAbort: false, canAnswerAsk: false, canPlan: false },
      revision,
    });
    let state = reduceEvent(createInitialState(), { type: "__revision", revision: 5 });
    expect(reduceEvent(state, { type: "__revision", revision: 3 }).revision).toBe(5);
    state = reduceEvent(state, { type: "session_updated", seq: 1, session: {
      id: "s1", cwd: "/test", title: "new", runState: "idle", messageCount: 0, pendingMessageCount: 0, updatedAt: "", presentation: presentation(5),
    } });
    state = reduceEvent(state, { type: "session_updated", seq: 2, session: {
      id: "s1", cwd: "/test", title: "stale", runState: "idle", messageCount: 0, pendingMessageCount: 0, updatedAt: "", presentation: presentation(4),
    } });
    expect(state.sessions.get("s1")?.title).toBe("new");
    expect(state.revision).toBe(5);
  });

  it("handles timeline_item event", () => {
    const item: TimelineItem = {
      id: "t1", kind: "user", text: "hello", createdAt: "",
    };
    const state = reduceEvent(createInitialState(), {
      type: "timeline_item", sessionId: "s1", item, seq: 1,
    });
    expect(state.timelines.get("s1")).toHaveLength(1);
    expect(state.timelines.get("s1")![0].text).toBe("hello");
  });

  it("handles timeline_delta event", () => {
    const item: TimelineItem = {
      id: "t1", kind: "assistant", text: "Hel", createdAt: "",
    };
    let state = reduceEvent(createInitialState(), {
      type: "timeline_item", sessionId: "s1", item, seq: 1,
    });
    state = reduceEvent(state, {
      type: "timeline_delta", sessionId: "s1", itemId: "t1", delta: "lo", seq: 2,
    });
    expect(state.timelines.get("s1")![0].text).toBe("Hello");
  });

  it("handles maestro_state event", () => {
    const maestro: MaestroState = {
      schedules: [], observedAt: "",
    };
    const state = reduceEvent(createInitialState(), {
      type: "maestro_state", state: maestro, seq: 1,
    });
    expect(state.maestro).toBe(maestro);
  });

  it("handles extension_ui_request via queue", () => {
    const queue = new ExtensionUiQueue();
    const state = reduceEvent(createInitialState(), {
      type: "extension_ui_request",
      sessionId: "s1",
      request: { id: "r1", sessionId: "s1", method: "select", title: "Pick", options: ["A", "B"] },
      seq: 1,
    }, { dialogQueue: queue });
    expect(state.dialogs).toHaveLength(1);
    expect(state.dialogs[0].request.method).toBe("select");
  });

  it("handles extension_ui_cleared event", () => {
    const queue = new ExtensionUiQueue();
    queue.enqueue({ id: "r1", sessionId: "s1", method: "select", title: "Pick" });
    const state = reduceEvent(createInitialState(), {
      type: "extension_ui_cleared", sessionId: "s1", requestId: "r1", seq: 1,
    }, { dialogQueue: queue });
    expect(state.dialogs).toHaveLength(0);
  });

  it("handles error event", () => {
    const state = reduceEvent(createInitialState(), {
      type: "error", code: "E001", message: "Something failed", seq: 1,
    });
    expect(state.lastError).toBe("Something failed");
  });
});

describe("createAppActions", () => {
  it("prepends older history via __history_prepend with dedup", () => {
    const t1: TimelineItem = { id: "a", kind: "user", text: "旧消息", createdAt: "" };
    const t2: TimelineItem = { id: "b", kind: "assistant", text: "新消息", createdAt: "" };
    let state = reduceEvent(createInitialState(), { type: "__history_load", sessionId: "s1", items: [t2], seq: 1 });
    // 加载更早的一页（含重复的 b 应去重）
    state = reduceEvent(state, { type: "__history_prepend", sessionId: "s1", items: [t1, t2], seq: 2 });
    const items = state.timelines.get("s1")!;
    expect(items.map((i) => i.id)).toEqual(["a", "b"]); // t1 在最前, b 不重复
  });

  it("prepends to empty timeline", () => {
    const t1: TimelineItem = { id: "x", kind: "user", text: "唯一", createdAt: "" };
    const state = reduceEvent(createInitialState(), { type: "__history_prepend", sessionId: "s1", items: [t1], seq: 1 });
    expect(state.timelines.get("s1")!.map((i) => i.id)).toEqual(["x"]);
  });

  it("answerDialog sends response via queue and responder", () => {
    let responded = false;
    const queue = new ExtensionUiQueue();
    queue.enqueue({ id: "r1", sessionId: "s1", method: "input", title: "Name" });
    const actions = createAppActions(queue, (_sessionId, requestId, _response) => {
      expect(requestId).toBe("r1");
      responded = true;
    });
    actions.answerDialog("r1", "Alice");
    expect(responded).toBe(true);
    // 队列中已移除
    expect(queue.get("r1")?.status).toBe("answered");
  });

  it("answerDialog notifies the reducer to refresh the optimistic queue projection", () => {
    const queue = new ExtensionUiQueue();
    const request = { id: "r3", sessionId: "s1", method: "input" as const, title: "Name" };
    queue.enqueue(request);
    let state = reduceEvent(createInitialState(), { type: "extension_ui_request", request, seq: 1 } as HostEvent, { dialogQueue: queue });
    const actions = createAppActions(queue, () => undefined, () => {
      state = reduceEvent(state, { type: "__dialog_state_changed" }, { dialogQueue: queue });
    });
    actions.answerDialog("r3", "Alice");
    expect(state.dialogs).toEqual([]);
  });

  it("cancelDialog sends cancel response", () => {
    let responded = false;
    const queue = new ExtensionUiQueue();
    queue.enqueue({ id: "r2", sessionId: "s1", method: "select", title: "Pick" });
    const actions = createAppActions(queue, (_sessionId, _requestId, response) => {
      const r = response as { cancelled?: boolean };
      expect(r.cancelled).toBe(true);
      responded = true;
    });
    actions.cancelDialog("r2");
    expect(responded).toBe(true);
  });
});

/**
 * ISS-20260910 review F-001 / F-002：断连时弹窗答案不得静默丢失，
 * 本地错误不得冒充 host 事件流帧。
 * 反向验证：删除 reducer 的 __dialog_send_failed / __local_error 分支后，前两条必挂。
 */
describe("__dialog_send_failed 与 __local_error（review F-001/F-002）", () => {
  const req = { id: "r9", sessionId: "s1", method: "select", title: "Pick", options: ["A"] };

  it("发送失败：弹窗重新入队且写 lastError（旧实现弹窗永不消失、无提示）", () => {
    const queue = new ExtensionUiQueue();
    queue.enqueue(req);
    let state = reduceEvent(createInitialState(), { type: "extension_ui_request", request: req, seq: 1 } as HostEvent, { dialogQueue: queue });
    expect(state.dialogs.map((d) => d.request.id)).toEqual(["r9"]);

    // 用户作答 ⇒ answer 把条目变终态；此时弹窗从 pending 视图消失
    let sent = 0;
    const actions = createAppActions(queue, (_s, _id, _r, request) => { sent++; void request; });
    actions.answerDialog("r9", "A");
    expect(sent).toBe(1);
    state = reduceEvent(state, { type: "__dialog_send_failed", request: req, message: "Connection lost before response (extension_ui_response)" } as never, { dialogQueue: queue });

    // 断连 ⇒ 响应永不到达：弹窗必须回来（答案未丢失），并提示错误
    expect(state.dialogs.map((d) => d.request.id), "弹窗须重新出现，否则用户以为已提交").toEqual(["r9"]);
    expect(state.dialogs[0].status).toBe("pending");
    expect(state.lastError).toContain("Connection lost");
  });

  it("S_CONFIRM 回归：发送失败不得使已过期的弹窗复活并重获完整超时", () => {
    // 上一版修复用 enqueue 重建条目 ⇒ receivedAt 被刷新（实测 revived:1,status:pending,ageMs:0）。
    // 现由 reopen 保留原 receivedAt；已过期 ⇒ 不恢复，只提示无需重试。
    let now = 1000;
    const queue = new ExtensionUiQueue({ now: () => now });
    const timedRequest = { ...req, timeout: 1 };
    queue.enqueue(timedRequest);
    createAppActions(queue, () => undefined).answerDialog("r9", "A");
    now = 5000;
    const state = reduceEvent(createInitialState(), { type: "__dialog_send_failed", request: timedRequest, message: "lost" } as never, { dialogQueue: queue });
    expect(state.dialogs, "过期弹窗不得复活").toHaveLength(0);
    expect(state.lastError).toContain("已超时或已清理");
  });

  it("S_CONFIRM RV-001：host 已放弃（cleared）的 ask 不得被 reopen 复活", () => {
    // 根因链：host 超时/abort 现在也发 extension_ui_cleared（mobile-ui-context.ts），
    // 而 cleared 必须真正出队；否则条目仍以终态留在 Map 里，一次失败的 resend 就能把它拉回来。
    const queue = new ExtensionUiQueue();
    queue.enqueue(req);
    let state = reduceEvent(createInitialState(), { type: "extension_ui_request", request: req, seq: 1 } as HostEvent, { dialogQueue: queue });
    createAppActions(queue, () => undefined).answerDialog("r9", "A");
    // host 侧确认收到（respond）⇒ 发 cleared
    state = reduceEvent(state, { type: "extension_ui_cleared", sessionId: "s1", requestId: "r9", seq: 2 } as HostEvent, { dialogQueue: queue });
    expect(queue.get("r9"), "cleared 必须真正出队，不能只过滤投影数组").toBeUndefined();
    // 此时才发生发送失败（例如 WS 乱序/延迟 reject）⇒ 不得复活
    state = reduceEvent(state, { type: "__dialog_send_failed", request: req, message: "lost" } as never, { dialogQueue: queue });
    expect(state.dialogs, "host 已放弃的 ask 不得重新弹窗").toHaveLength(0);
    expect(state.lastError).toContain("已超时或已清理");
  });

  it("S_CONFIRM：窗口内恢复保留原 receivedAt，并按原时限正常过期（不永不过期）", () => {
    let now = 1000;
    const queue = new ExtensionUiQueue({ now: () => now });
    const timedRequest = { ...req, timeout: 10_000 };
    queue.enqueue(timedRequest);
    createAppActions(queue, () => undefined).answerDialog("r9", "A");
    now = 6000;
    const state = reduceEvent(createInitialState(), { type: "__dialog_send_failed", request: timedRequest, message: "lost" } as never, { dialogQueue: queue });
    expect(state.dialogs.map((d) => d.status)).toEqual(["pending"]);
    expect(queue.get("r9")?.receivedAt, "receivedAt 必须保留原值（enqueue 会刷新）").toBe(1000);
    expect(state.lastError).toBe("lost");
    now = 11_001; // 越过原时限 (1000 + 10_000) ⇒ 正常过期
    expect(queue.pendingDialogs).toHaveLength(0);
  });

  it("__local_error 写 lastError 但不产生 host 帧（域分离，无 seq 占位）", () => {
    let state = reduceEvent(createInitialState(), { type: "__local_error", message: "boom" } as never);
    expect(state.lastError).toBe("boom");
    // 不得污染任何 host 事件流可观察状态
    expect(state.dialogs).toEqual([]);
    expect(state.timelines.size).toBe(0);
  });

  it("answerDialog 把原 request 交给 responder；已 answered 时 cancelDialog 早退不重复发送", () => {
    const queue = new ExtensionUiQueue();
    queue.enqueue(req);
    const seen: string[] = [];
    const actions = createAppActions(queue, (_s, _id, _r, request) => seen.push(request.id));
    actions.answerDialog("r9", "A");
    actions.cancelDialog("r9"); // 已 answered ⇒ cancelDialog 早退，不重复发送
    expect(seen).toEqual(["r9"]);
  });
});
