import { describe, expect, it, vi } from "vitest";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { SessionDirectory, type SessionTargetIdentity } from "../src/control/SessionDirectory.js";
import { SessionCommandService } from "../src/application/session-command-service.js";
import { SessionQueryService } from "../src/application/session-query-service.js";
import { ApplicationCommandRouter } from "../src/application/application-command-router.js";
import { MonitorQueryService } from "../src/application/monitor-query-service.js";
import { MonitorReadService } from "../src/application/monitor-read-service.js";

describe("SessionDirectory", () => {
  it("projects real Desktop Plugin capabilities instead of readonly", () => {
    const directory = new SessionDirectory();
    const identity = directory.registerDesktopTarget({
      sessionId: "desktop-session",
      endpointId: "desktop-endpoint",
      normalizedCwd: "/work/app",
      processGeneration: "generation-1",
    }, ["prompt", "steer", "follow_up", "abort", "ask-user-question"]);

    expect(directory.resolve(identity)?.presentation).toMatchObject({
      role: "session",
      visibility: "session_list",
      control: {
        mode: "desktop_plugin",
        canPrompt: true,
        canSteer: true,
        canFollowUp: true,
        canAbort: true,
        canAnswerAsk: true,
      },
    });
    expect(directory.resolve(identity)?.runtimeStatus).toBe("idle");
    expect(directory.updateDesktopRuntimeStatus(identity, "running")).toBe(true);
    expect(directory.resolve(identity)?.runtimeStatus).toBe("running");
    const revision = directory.resolve(identity)?.presentation?.revision ?? 0;
    directory.registerDesktopTarget(identity, ["abort"]);
    expect(directory.resolve(identity)?.presentation?.control).toMatchObject({ canPrompt: false, canAnswerAsk: false, canAbort: true });
    expect(directory.resolve(identity)?.presentation?.revision).toBeGreaterThan(revision);
    directory.updateDesktopSummary(identity, { messageCount: 5, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: 0 } });
    const cleared = directory.updateDesktopSummary(identity, { reset: true, runtimeStatus: "sleeping" });
    expect(cleared?.patch.reset).toBe(true);
    expect(directory.resolve(identity)?.messageCount).toBeUndefined();
    expect(directory.resolve(identity)?.usage).toBeUndefined();
  });

  it("deduplicates preview patches and resets only the matching exact target", () => {
    const directory = new SessionDirectory();
    const target = directory.registerDesktopTarget({ sessionId: "same", endpointId: "e", normalizedCwd: "/work/app", processGeneration: "1" }, []);
    const sibling = directory.registerDesktopTarget({ ...target, processGeneration: "2" }, []);
    const fields = { lastMessage: "old preview", lastUserMessageAt: "2026-01-01T00:00:00.000Z", desktopInputAt: "2026-01-01T00:00:01.000Z" };
    const initial = directory.updateDesktopSummary(target, fields)!;
    expect(initial.patch).toEqual({ ...fields, reset: false });
    expect(directory.updateDesktopSummary(target, fields)).toBeUndefined();
    expect(directory.resolve(target)).toMatchObject({ ...fields, summaryRevision: initial.revision });
    directory.updateDesktopSummary(sibling, { lastMessage: "sibling" });
    const reset = directory.updateDesktopSummary(target, { reset: true, lastMessage: fields.lastMessage, messageCount: 1 });
    expect(reset?.patch).toEqual({ reset: true, lastMessage: fields.lastMessage, messageCount: 1 });
    expect(reset?.revision).toBeGreaterThan(initial.revision);
    expect(directory.resolve(target)).not.toHaveProperty("desktopInputAt");
    expect(directory.resolve(target)).not.toHaveProperty("lastUserMessageAt");
    expect(directory.updateDesktopSummary(target, reset!.patch)).toBeUndefined();
    expect(directory.resolve(sibling)?.lastMessage).toBe("sibling");
    directory.clearDesktopSummary(target, "idle");
    expect(directory.resolve(target)).not.toHaveProperty("lastMessage");
    expect(directory.resolve(target)).not.toHaveProperty("summaryRevision");
  });
});

describe("SessionCommandService", () => {
  it("does not reuse a request across Desktop generations", async () => {
    const directory = new SessionDirectory();
    const gateway = vi.fn(async (command: { target: SessionTargetIdentity }) => ({
      requestId: "same", operation: "set_thinking", status: "observed" as const, revision: 1,
      result: command.target.processGeneration,
    }));
    const service = new SessionCommandService(directory, { execute: gateway });
    const first: SessionTargetIdentity = { sessionId: "same", endpointId: "desktop", normalizedCwd: "/work/app", processGeneration: "first" };
    const second = { ...first, processGeneration: "second" };
    directory.registerDesktopTarget(first, ["set_thinking"]);
    directory.registerDesktopTarget(second, ["set_thinking"]);

    const results = await Promise.all([first, second].map((target) => service.execute({ requestId: "same", target, kind: "set_thinking", level: "high" })));
    expect(gateway).toHaveBeenCalledTimes(2);
    expect(results.map((result) => result.result)).toEqual(["first", "second"]);
  });

  it("requires explicit goal_control capability on the exact live Desktop target", async () => {
    const directory = new SessionDirectory();
    const target: SessionTargetIdentity = { sessionId: "goal-session", endpointId: "desktop", normalizedCwd: "/work/app", processGeneration: "generation-1" };
    const gateway = { execute: vi.fn(async () => ({ requestId: "goal", operation: "goal_control", status: "accepted" as const, revision: 1 })) };
    const service = new SessionCommandService(directory, gateway);

    directory.registerDesktopTarget(target, ["prompt"]);
    await expect(service.execute({ requestId: "denied", target, kind: "goal_control", goalAction: "pause" })).resolves.toMatchObject({ status: "unknown", error: { code: "target_unavailable" } });
    expect(gateway.execute).not.toHaveBeenCalled();

    directory.registerDesktopTarget(target, ["goal_control"]);
    await expect(service.execute({ requestId: "allowed", target, kind: "goal_control", goalAction: "pause" })).resolves.toMatchObject({ status: "accepted" });
    expect(gateway.execute).toHaveBeenCalledTimes(1);
  });

  it("returns unknown for an unavailable exact target and a missing Desktop gateway", async () => {
    const directory = new SessionDirectory();
    const target: SessionTargetIdentity = { sessionId: "same", endpointId: "desktop", normalizedCwd: "/work/app", processGeneration: "generation" };
    const service = new SessionCommandService(directory);
    const stale: SessionTargetIdentity = { ...target, processGeneration: "stale" };

    await expect(service.execute({ requestId: "missing", target: stale, kind: "abort" })).resolves.toMatchObject({
      status: "unknown",
      error: { code: "target_unavailable" },
    });

    directory.register({ identity: target, kind: "desktop", capabilities: ["abort"] });
    await expect(service.execute({ requestId: "desktop", target, kind: "abort" })).resolves.toMatchObject({
      status: "unknown",
      error: { code: "desktop_gateway_unavailable" },
    });
  });
});

describe("SessionQueryService", () => {
  it("serves current and monitor pages independently of the history catalog", async () => {
    const directory = new SessionDirectory();
    for (let i = 0; i < 5000; i++) {
      directory.registerHistoryTarget({ sessionId: `h${i}`, endpointId: "history", normalizedCwd: "/app", processGeneration: "persisted" }, `/app/${i}.jsonl`);
    }
    const source = {
      listSessions: vi.fn(async () => { throw new Error("history offline"); }),
      readHistoryPreviews: vi.fn(),
    };
    const current = directory.registerDesktopTarget({ sessionId: "current", endpointId: "e", normalizedCwd: "/app", processGeneration: "1" }, ["prompt"]);
    const monitors = Array.from({ length: 3 }, (_, i) => directory.registerDesktopTarget({ ...current, sessionId: `monitor-${i}` }, ["abort"]));
    const windows = [...monitors, { ...current, sessionId: "sleeping" }].map((target, i) => ({
      sessionId: target.sessionId, endpointId: target.endpointId, target, cwd: "/app", name: target.sessionId,
      runtimeStatus: i < 3 ? "idle" as const : "sleeping" as const,
      identity: { workspaceId: "ws", ownerId: "o", ownerNonce: "n", endpointId: target.endpointId },
      status: "idle" as const, lifecycle: "settled" as const, workStatus: "idle" as const,
      todos: [], attention: [], facets: [],
      presentation: {
        role: i < 3 ? "monitor" as const : "session" as const,
        visibility: i < 3 ? "monitor_tab" as const : "session_list" as const,
        control: { mode: "readonly" as const, canPrompt: false, canSteer: false, canFollowUp: false, canAbort: false, canAnswerAsk: false },
        revision: 1,
      },
    }));
    const service = new SessionQueryService(source, directory, undefined, Date.now, async () => ({ windows, observedAt: new Date().toISOString() }));
    const page = await service.list({ scope: "current", limit: 30 });
    expect(page.sessions.map((item) => item.id).sort()).toEqual(["current", "sleeping"]);
    expect(page.sessions.find((item) => item.id === "sleeping")?.presentation?.control.mode).toBe("readonly");
    expect(await service.list({ scope: "monitor", limit: 100 })).toMatchObject({ total: 3, hasMore: false });
    expect(source.listSessions).not.toHaveBeenCalled();
    expect(source.readHistoryPreviews).not.toHaveBeenCalled();
    await expect(service.list()).rejects.toThrow("history offline");
  });

  it("does not inherit history preview or input timestamps across targets with the same session ID", async () => {
    const directory = new SessionDirectory();
    const target = directory.registerDesktopTarget({ sessionId: "s", endpointId: "e", normalizedCwd: "/work/app", processGeneration: "1" }, [], { sessionFile: "/work/app/s.jsonl" });
    const sibling = directory.registerDesktopTarget({ ...target, processGeneration: "2" }, [], { sessionFile: "/work/app/s.jsonl" });
    const other = directory.registerDesktopTarget({ ...target, normalizedCwd: "/work/other" }, []);
    const time = "2026-01-02T00:00:00.000Z";
    directory.updateDesktopSummary(target, { lastMessage: "live", lastUserMessageAt: time, desktopInputAt: time, lastActivityAt: time });
    const listSessions = vi.fn(async () => [{ id: "s", cwd: "/work/app", path: "/work/app/s.jsonl", lastMessage: "history", lastUserMessageAt: time, desktopInputAt: time }]);
    const service = new SessionQueryService({ listSessions }, directory, undefined, () => Date.parse("2026-01-01T00:00:00.000Z"));
    const current = await service.list({ scope: "current" });
    expect(current.sessions[0]).toMatchObject({ target, lastMessage: "live", lastUserMessageAt: time, desktopInputAt: time, updatedAt: time });
    expect(listSessions).not.toHaveBeenCalled();
    const all = await service.list();
    for (const identity of [sibling, other]) {
      const row = all.sessions.find((session) => JSON.stringify(session.target) === JSON.stringify(identity));
      expect(row).toBeDefined();
      expect(row).not.toHaveProperty("lastMessage");
      expect(row).not.toHaveProperty("lastUserMessageAt");
      expect(row).not.toHaveProperty("desktopInputAt");
    }
    const history = all.sessions.find((session) => session.runtimeStatus === "history");
    expect(history).toMatchObject({ lastMessage: "history", lastUserMessageAt: time });
    expect(history).not.toHaveProperty("desktopInputAt");
    expect((await service.list({ latestForCwds: ["/work/app"] })).sessions.every((session) => session.cwd === "/work/app")).toBe(true);
  });

  it("preserves the list message count for read receipts and refreshes it on changes", async () => {
    const directory = new SessionDirectory();
    const row = { id: "history", path: "/one/s.jsonl", cwd: "/one", messageCount: 12 };
    const service = new SessionQueryService({ listSessions: async () => [row] }, directory);
    const target = (await service.list()).sessions[0]!.target!;
    expect((await service.snapshot(target, false)).value?.session.messageCount).toBe(12);
    row.messageCount++;
    await service.list();
    expect((await service.snapshot(target, false)).value?.session.messageCount).toBe(13);
  });

  it("keeps history scoped, prunes deleted records and does not revise unchanged registrations", async () => {
    const directory = new SessionDirectory();
    const records = [{ id: "same", cwd: "/one", path: "/one/s.jsonl", firstMessage: "private one" }];
    const service = new SessionQueryService({ listSessions: async (cwd) => cwd === "/one" ? records : [] }, directory);
    const first = await service.list({ cwd: "/one" });
    const history = first.sessions[0]!.target!;
    const revision = directory.revision;
    await service.list({ cwd: "/one" });
    expect(directory.revision).toBe(revision);
    const live = directory.registerDesktopTarget({ sessionId: "same", endpointId: "other", normalizedCwd: "/two", processGeneration: "2" }, ["prompt"]);
    expect((await service.list({ cwd: "/two" })).sessions).toMatchObject([{ target: live, title: "two" }]);
    expect((await service.list({ cwd: "/one" })).sessions).toMatchObject([{ target: history, title: "private one" }]);
    records.length = 0;
    await service.list({ cwd: "/one" });
    expect(directory.resolve(history)).toBeUndefined();
    expect(directory.resolve(live, "prompt")).toBeDefined();
  });
  it("does not infer Monitor placement from a session ID alone", async () => {
    const directory = new SessionDirectory();
    const source = {
      listSessions: vi.fn(async () => [
        { id: "monitor", cwd: "/work/app", title: "control", updatedAt: "2026-01-03T00:00:00Z" },
        { id: "a", cwd: "/work/app", title: "Alpha", updatedAt: "2026-01-02T00:00:00Z" },
        { id: "b", cwd: "/work/other", title: "Beta", updatedAt: "2026-01-01T00:00:00Z" },
      ]),
    };
    const readonly = {
      role: "session" as const,
      visibility: "session_list" as const,
      control: { mode: "readonly" as const, canPrompt: false, canSteer: false, canFollowUp: false, canAbort: false, canAnswerAsk: false },
      revision: 7,
    };
    const monitor = { ...readonly, role: "monitor" as const, visibility: "monitor_tab" as const };
    const service = new SessionQueryService(source, directory, (id) => id === "monitor" ? monitor : readonly);

    const page = await service.list({ projectCwds: ["/work/app"], limit: 1 });
    expect(page.sessions.map((session) => session.id)).toEqual(["monitor"]);
    expect(page.total).toBe(2);
    expect(page.sessions[0]?.presentation).toMatchObject({ role: "session", visibility: "session_list" });
    expect(source.listSessions).toHaveBeenCalledWith(undefined);
  });

  it("does not attribute an owner Monitor role to a history target without an exact identity", async () => {
    const directory = new SessionDirectory();
    const monitorPresentation = {
      role: "monitor" as const,
      visibility: "monitor_tab" as const,
      control: { mode: "readonly" as const, canPrompt: false, canSteer: false, canFollowUp: false, canAbort: false, canAnswerAsk: false },
      revision: 0,
    };
    const service = new SessionQueryService(
      { listSessions: async () => [{ id: "monitor", cwd: "/work/app", updatedAt: "2026-01-03T00:00:00Z" }] },
      directory,
      undefined,
      Date.now,
      async () => ({
        windows: [{
          sessionId: "monitor",
          endpointId: "monitor",
          runtimeStatus: "idle",
          identity: { workspaceId: "ws", ownerId: "owner", ownerNonce: "nonce", endpointId: "monitor" },
          name: "monitor",
          cwd: "/work/app",
          status: "idle",
          lifecycle: "settled",
          workStatus: "idle",
          todos: [],
          attention: [],
          facets: [],
          presentation: monitorPresentation,
        }],
        observedAt: "2026-01-03T00:00:00Z",
      }),
    );

    await expect(service.list({ includeMonitor: true })).resolves.toMatchObject({
      sessions: [{ id: "monitor", presentation: { role: "session", visibility: "session_list" }, runtimeStatus: "history" }],
    });
  });

  it("keeps an explicit monitor placement when composing an exact Desktop target", async () => {
    const directory = new SessionDirectory();
    const target = directory.registerDesktopTarget({
      sessionId: "monitor",
      endpointId: "desktop-endpoint",
      normalizedCwd: "/work/app",
      processGeneration: "generation-1",
    }, ["abort"]);
    const monitorPresentation = {
      role: "monitor" as const,
      visibility: "monitor_tab" as const,
      control: { mode: "readonly" as const, canPrompt: false, canSteer: false, canFollowUp: false, canAbort: false, canAnswerAsk: false },
      revision: 9,
    };
    const service = new SessionQueryService(
      { listSessions: async () => [] },
      directory,
      undefined,
      () => Date.parse("2026-01-03T00:00:00Z"),
      async () => ({
        windows: [{
          sessionId: "monitor",
          endpointId: "desktop-endpoint",
          target,
          runtimeStatus: "running",
          identity: { workspaceId: "ws", ownerId: "owner", ownerNonce: "nonce", endpointId: "telemetry-endpoint" },
          name: "Monitor owner",
          cwd: "/work/app",
          status: "running",
          lifecycle: "running",
          workStatus: "active",
          todos: [],
          attention: [],
          facets: [],
          presentation: monitorPresentation,
        }],
        observedAt: "2026-01-03T00:00:00Z",
      }),
    );

    await expect(service.list()).resolves.toMatchObject({ sessions: [] });
    await expect(service.list({ includeMonitor: true })).resolves.toMatchObject({
      sessions: [{
        endpointId: "desktop-endpoint",
        target,
        presentation: {
          role: "monitor",
          visibility: "monitor_tab",
          control: { mode: "desktop_plugin", canAbort: true },
        },
      }],
    });
  });

  it("projects list identity and runtime from the connected Desktop target", async () => {
    const directory = new SessionDirectory();
    const target = directory.registerDesktopTarget({
      sessionId: "desktop-session",
      endpointId: "desktop-endpoint",
      normalizedCwd: "/work/app",
      processGeneration: "generation-1",
    }, ["prompt", "abort"], { sessionFile: "/sessions/desktop-session.jsonl" });
    const readonly = {
      role: "session" as const,
      visibility: "session_list" as const,
      control: { mode: "readonly" as const, canPrompt: false, canSteer: false, canFollowUp: false, canAbort: false, canAnswerAsk: false },
      revision: 0,
    };
    const service = new SessionQueryService(
      { listSessions: async () => [{ id: "desktop-session", cwd: "/stale", updatedAt: "2026-01-03T00:00:00Z" }] },
      directory,
      undefined,
      Date.now,
      async () => ({
        windows: [{
          sessionId: "desktop-session",
          endpointId: "telemetry-endpoint",
          runtimeStatus: "running",
          identity: { workspaceId: "ws", ownerId: "owner", ownerNonce: "nonce", endpointId: "telemetry-endpoint" },
          name: "desktop-session",
          cwd: "/work/app",
          status: "running",
          lifecycle: "running",
          workStatus: "active",
          todos: [],
          attention: [],
          facets: [],
          presentation: readonly,
        }],
        observedAt: "2026-01-03T00:00:00Z",
      }),
      () => directory.resolve(target),
    );

    await expect(service.list()).resolves.toMatchObject({
      sessions: [{
        id: "desktop-session",
        sessionId: "desktop-session",
        endpointId: "desktop-endpoint",
        target,
        runtimeStatus: "idle",
        cwd: "/work/app",
        path: "/sessions/desktop-session.jsonl",
        presentation: { control: { mode: "desktop_plugin", canPrompt: true, canAbort: true } },
      }],
    });

    directory.updateDesktopRuntimeStatus(target, "running");
    await expect(service.list()).resolves.toMatchObject({
      sessions: [{ id: "desktop-session", runtimeStatus: "running" }],
    });
  });

  it("lists a readerless Desktop target without a persisted session record", async () => {
    const directory = new SessionDirectory();
    const target = directory.registerDesktopTarget({
      sessionId: "readerless-session",
      endpointId: "desktop-endpoint",
      normalizedCwd: "/work/readerless-app",
      processGeneration: "generation-1",
    }, ["prompt", "follow_up", "ask-user-question"]);
    const service = new SessionQueryService(
      { listSessions: async () => [] },
      directory,
      undefined,
      () => Date.parse("2026-01-04T00:00:00Z"),
    );

    await expect(service.list()).resolves.toEqual({
      sessions: [{
        id: "readerless-session",
        sessionId: "readerless-session",
        endpointId: "desktop-endpoint",
        target,
        targetKey: JSON.stringify(["readerless-session", "desktop-endpoint", "/work/readerless-app", "generation-1"]),
        runtimeStatus: "idle",
        cwd: "/work/readerless-app",
        cwdName: "readerless-app",
        path: "",
        title: "readerless-app",
        messageCount: 0,
        updatedAt: "2026-01-04T00:00:00.000Z",
        presentation: {
          role: "session",
          visibility: "session_list",
          control: {
            mode: "desktop_plugin",
            canPrompt: true,
            canSteer: false,
            canFollowUp: true,
            canAbort: false,
            canAnswerAsk: true,
            canPlan: false,
          },
          revision: 1,
        },
      }],
      observedAt: "2026-01-04T00:00:00.000Z",
    });
  });

  it("projects one exact selectable row per Desktop endpoint sharing a session", async () => {
    const directory = new SessionDirectory();
    const first: SessionTargetIdentity = {
      sessionId: "ambiguous-session",
      endpointId: "desktop-one",
      normalizedCwd: "/work/app",
      processGeneration: "generation-1",
    };
    const second: SessionTargetIdentity = { ...first, endpointId: "desktop-two", processGeneration: "generation-2" };
    directory.register({ identity: first, kind: "desktop", capabilities: ["abort"] });
    directory.register({ identity: second, kind: "desktop", capabilities: ["abort"] });
    const service = new SessionQueryService(
      { listSessions: async () => [{ id: first.sessionId, cwd: "/work/app", updatedAt: "2026-01-03T00:00:00Z" }] },
      directory,
      undefined,
      Date.now,
      async () => ({
        windows: [{
          sessionId: first.sessionId,
          endpointId: "monitor-endpoint",
          runtimeStatus: "running",
          identity: { workspaceId: "ws", ownerId: "owner", ownerNonce: "nonce", endpointId: "monitor-endpoint" },
          name: first.sessionId,
          cwd: first.normalizedCwd,
          status: "running",
          lifecycle: "running",
          workStatus: "active",
          todos: [],
          attention: [],
          facets: [],
          presentation: { role: "session", visibility: "session_list", control: { mode: "readonly", canPrompt: false, canSteer: false, canFollowUp: false, canAbort: false, canAnswerAsk: false }, revision: 0 },
        }],
        observedAt: "2026-01-03T00:00:00Z",
      }),
      () => undefined,
    );

    const list = await service.list({ includeMonitor: true });
    expect(list.sessions).toHaveLength(2);
    expect(list.sessions.map((session) => session.target)).toEqual(expect.arrayContaining([first, second]));
    expect(new Set(list.sessions.map((session) => session.targetKey)).size).toBe(2);
    expect(list.sessions.every((session) => session.presentation?.control.mode === "desktop_plugin")).toBe(true);
  });

  it("attributes Monitor placement only through the exact Desktop identity", async () => {
    const directory = new SessionDirectory();
    const target = { sessionId: "shared", endpointId: "desktop-endpoint", normalizedCwd: "/work/app", processGeneration: "g1" };
    directory.registerDesktopTarget(target, ["abort"]);
    const monitorPresentation = {
      role: "monitor" as const,
      visibility: "monitor_tab" as const,
      control: { mode: "readonly" as const, canPrompt: false, canSteer: false, canFollowUp: false, canAbort: false, canAnswerAsk: false },
      revision: 2,
    };
    const service = new SessionQueryService(
      { listSessions: async () => [{ id: "shared", cwd: "/work/app", path: "/sessions/shared.jsonl" }] },
      directory,
      undefined,
      Date.now,
      async () => ({
        windows: [{
          sessionId: "shared", endpointId: "desktop-endpoint", target, runtimeStatus: "idle",
          identity: { workspaceId: "ws", ownerId: "owner", ownerNonce: "nonce", endpointId: "shared" },
          name: "Monitor", cwd: "/work/app", status: "idle", lifecycle: "settled", workStatus: "idle",
          todos: [], attention: [], facets: [], presentation: monitorPresentation,
        }],
        observedAt: "2026-01-03T00:00:00Z",
      }),
    );

    const all = await service.list({ includeMonitor: true });
    expect(all.sessions).toHaveLength(2);
    const desktopRow = all.sessions.find((session) => session.targetKey === JSON.stringify([target.sessionId, target.endpointId, target.normalizedCwd, target.processGeneration]));
    const historyRow = all.sessions.find((session) => session.target?.endpointId === "history");
    expect(desktopRow?.presentation)
      .toMatchObject({ role: "monitor", visibility: "monitor_tab", control: { mode: "desktop_plugin", canAbort: true } });
    expect(historyRow?.presentation).toMatchObject({ role: "session", visibility: "session_list" });
    const defaultList = await service.list();
    expect(defaultList.sessions.some((session) => session.targetKey === desktopRow?.targetKey)).toBe(false);
    expect(defaultList.sessions.some((session) => session.target?.endpointId === "history")).toBe(true);
  });

  it("does not leak Monitor placement across ambiguous sibling Desktop targets", async () => {
    const directory = new SessionDirectory();
    const regular = { sessionId: "shared", endpointId: "regular", normalizedCwd: "/work/app", processGeneration: "g1" };
    const monitor = { ...regular, endpointId: "monitor-endpoint", processGeneration: "g2" };
    directory.registerDesktopTarget(regular, ["prompt"]);
    directory.registerDesktopTarget(monitor, ["abort"]);
    const monitorPresentation = {
      role: "monitor" as const,
      visibility: "monitor_tab" as const,
      control: { mode: "readonly" as const, canPrompt: false, canSteer: false, canFollowUp: false, canAbort: false, canAnswerAsk: false },
      revision: 2,
    };
    const service = new SessionQueryService(
      { listSessions: async () => [{ id: "shared", cwd: "/work/app" }] },
      directory,
      undefined,
      Date.now,
      async () => ({
        windows: [{
          sessionId: "shared", endpointId: monitor.endpointId, target: monitor, runtimeStatus: "idle",
          identity: { workspaceId: "ws", ownerId: "owner", ownerNonce: "nonce", endpointId: "shared" },
          name: "Monitor", cwd: "/work/app", status: "idle", lifecycle: "settled", workStatus: "idle",
          todos: [], attention: [], facets: [], presentation: monitorPresentation,
        }],
        observedAt: "2026-01-03T00:00:00Z",
      }),
    );

    const all = await service.list({ includeMonitor: true });
    expect(all.sessions).toHaveLength(2);
    expect(all.sessions.find((session) => session.target?.endpointId === regular.endpointId)?.presentation)
      .toMatchObject({ role: "session", visibility: "session_list" });
    expect(all.sessions.find((session) => session.target?.endpointId === monitor.endpointId)?.presentation)
      .toMatchObject({ role: "monitor", visibility: "monitor_tab" });
  });

  it("does not attribute Monitor placement when a unique Desktop target has no exact owner identity", async () => {
    const directory = new SessionDirectory();
    const target = { sessionId: "shared", endpointId: "desktop", normalizedCwd: "/work/app", processGeneration: "g1" };
    directory.registerDesktopTarget(target, ["abort"]);
    const monitorPresentation = {
      role: "monitor" as const,
      visibility: "monitor_tab" as const,
      control: { mode: "readonly" as const, canPrompt: false, canSteer: false, canFollowUp: false, canAbort: false, canAnswerAsk: false },
      revision: 1,
    };
    const service = new SessionQueryService(
      { listSessions: async () => [{ id: "shared", cwd: "/work/app" }] },
      directory,
      undefined,
      Date.now,
      async () => ({
        windows: [{
          sessionId: "shared", endpointId: "shared", runtimeStatus: "idle",
          identity: { workspaceId: "ws", ownerId: "owner", ownerNonce: "nonce", endpointId: "shared" },
          name: "Monitor", cwd: "/work/app", status: "idle", lifecycle: "settled", workStatus: "idle",
          todos: [], attention: [], facets: [], presentation: monitorPresentation,
        }],
        observedAt: "2026-01-03T00:00:00Z",
      }),
    );

    const list = await service.list({ includeMonitor: true });
    expect(list.sessions).toHaveLength(1);
    expect(list.sessions[0]?.target).toEqual(target);
    expect(list.sessions[0]?.presentation).toMatchObject({ role: "session", visibility: "session_list" });
  });

  it("applies Monitor placement to only the exact sibling Desktop target", async () => {
    const directory = new SessionDirectory();
    const regular = { sessionId: "shared", endpointId: "regular", normalizedCwd: "/work/app", processGeneration: "g1" };
    const monitor = { ...regular, endpointId: "monitor-endpoint", processGeneration: "g2" };
    directory.registerDesktopTarget(regular, ["prompt"]);
    directory.registerDesktopTarget(monitor, ["abort"]);
    const monitorPresentation = {
      role: "monitor" as const,
      visibility: "monitor_tab" as const,
      control: { mode: "readonly" as const, canPrompt: false, canSteer: false, canFollowUp: false, canAbort: false, canAnswerAsk: false },
      revision: 2,
    };
    const service = new SessionQueryService(
      { listSessions: async () => [{ id: "shared", cwd: "/work/app" }] },
      directory,
      undefined,
      Date.now,
      async () => ({
        windows: [{
          sessionId: "shared", endpointId: monitor.endpointId, target: monitor, runtimeStatus: "idle",
          identity: { workspaceId: "ws", ownerId: "owner", ownerNonce: "nonce", endpointId: "shared" },
          name: "Monitor", cwd: "/work/app", status: "idle", lifecycle: "settled", workStatus: "idle",
          todos: [], attention: [], facets: [], presentation: monitorPresentation,
        }],
        observedAt: "2026-01-03T00:00:00Z",
      }),
    );

    const list = await service.list({ includeMonitor: true });
    expect(list.sessions.find((session) => session.target?.endpointId === regular.endpointId)?.presentation)
      .toMatchObject({ role: "session", visibility: "session_list" });
    expect(list.sessions.find((session) => session.target?.endpointId === monitor.endpointId)?.presentation)
      .toMatchObject({ role: "monitor", visibility: "monitor_tab" });
  });

  it("does not expose an owner target as Monitor unless the Desktop registry confirms it", async () => {
    const directory = new SessionDirectory();
    const target = { sessionId: "orphaned", endpointId: "desktop-orphan", normalizedCwd: "/work/app", processGeneration: "g1" };
    const monitorPresentation = {
      role: "monitor" as const,
      visibility: "monitor_tab" as const,
      control: { mode: "readonly" as const, canPrompt: false, canSteer: false, canFollowUp: false, canAbort: false, canAnswerAsk: false },
      revision: 1,
    };
    const service = new SessionQueryService(
      { listSessions: async () => [] },
      directory,
      undefined,
      Date.now,
      async () => ({
        windows: [{
          sessionId: target.sessionId,
          endpointId: target.endpointId,
          target,
          runtimeStatus: "idle",
          identity: { workspaceId: "ws", ownerId: "owner", ownerNonce: "nonce", endpointId: target.sessionId },
          name: "Monitor", cwd: target.normalizedCwd, status: "idle", lifecycle: "settled", workStatus: "idle",
          todos: [], attention: [], facets: [], presentation: monitorPresentation,
        }],
        observedAt: "2026-01-03T00:00:00Z",
      }),
    );

    await expect(service.list({ includeMonitor: true })).resolves.toMatchObject({ sessions: [] });
  });

  it("honors targeted session IDs and latest cwd without paging", async () => {
    const directory = new SessionDirectory();
    const service = new SessionQueryService(
      { listSessions: async () => [
        { id: "old", cwd: "/work/app", updatedAt: "2026-01-01T00:00:00Z" },
        { id: "latest", cwd: "/work/app", updatedAt: "2026-01-02T00:00:00Z" },
        { id: "other", cwd: "/work/other", updatedAt: "2026-01-03T00:00:00Z" },
      ] },
      directory,
    );

    await expect(service.list({ latestForCwds: ["/work/app"] })).resolves.toMatchObject({
      targeted: true,
      sessions: [{ id: "latest" }],
    });
    await expect(service.list({ sessionIds: ["old"], latestForCwds: ["/work/app"] })).resolves.toMatchObject({
      targeted: true,
      sessions: [{ id: "latest" }, { id: "old" }],
    });
    await expect(service.list({ sessionIds: ["missing"] })).resolves.toMatchObject({ targeted: true, sessions: [] });
    await expect(service.list({ sessionIds: ["old"], limit: 1 })).rejects.toThrow("cannot be combined");
  });

  it("keeps current pages stable for readerless targets when the clock advances", async () => {
    const directory = new SessionDirectory();
    for (const sessionId of ["beta", "Alpha", "charlie"]) {
      directory.registerDesktopTarget({ sessionId, normalizedCwd: "/app", processGeneration: "1", endpointId: "e" }, ["prompt"]);
    }
    let now = 1_730_000_000_000;
    const service = new SessionQueryService({ listSessions: async () => [] }, directory, undefined, () => now++);
    const first = await service.list({ scope: "current", limit: 1 });
    const second = await service.list({ scope: "current", limit: 1, cursor: first.nextCursor });
    const third = await service.list({ scope: "current", limit: 1, cursor: second.nextCursor });
    expect([first, second, third].flatMap((page) => page.sessions.map((s) => s.id)).sort()).toEqual(["Alpha", "beta", "charlie"]);
    expect(third.hasMore).toBe(false);
  });

  it("paginates sibling Desktop endpoints without collapsing them by sessionId", async () => {
    const directory = new SessionDirectory();
    const first: SessionTargetIdentity = { sessionId: "same", endpointId: "endpoint-a", normalizedCwd: "/work/app", processGeneration: "generation-a" };
    const second: SessionTargetIdentity = { ...first, endpointId: "endpoint-b", processGeneration: "generation-b" };
    directory.register({ identity: first, kind: "desktop", capabilities: ["abort"] });
    directory.register({ identity: second, kind: "desktop", capabilities: ["abort"] });
    const service = new SessionQueryService(
      { listSessions: async () => [{ id: "same", cwd: "/work/app", updatedAt: "2026-01-01T00:00:00Z" }] },
      directory,
    );

    const page1 = await service.list({ limit: 1 });
    expect(page1.sessions).toHaveLength(1);
    expect(page1.hasMore).toBe(true);
    const page2 = await service.list({ limit: 1, cursor: page1.nextCursor });
    expect(page2.sessions).toHaveLength(1);
    expect(page2.sessions[0]?.target?.endpointId).not.toBe(page1.sessions[0]?.target?.endpointId);
    expect(page2.hasMore).toBe(false);
  });

  it.each([false, true])("loads history pages before the visible tail (snapshotFirst=%s)", async (snapshotFirst) => {
    const directory = new SessionDirectory();
    const temporaryDirectory = await realpath(await mkdtemp(join(tmpdir(), "session-query-history-")));
    try {
      const sessionFile = join(temporaryDirectory, "session.jsonl");
      const messages = Array.from({ length: 250 }, (_, index) => JSON.stringify({
        type: "message",
        message: { role: "user", content: `message-${index}`, timestamp: 1_760_000_000_000 + index },
      }));
      const header = JSON.stringify({ type: "session", id: "history-pagination", cwd: "/work/app", timestamp: new Date().toISOString() });
      await writeFile(sessionFile, `${header}\n${messages.join("\n")}\n`);

      const target: SessionTargetIdentity = {
        sessionId: "history-pagination",
        endpointId: "history",
        normalizedCwd: "/work/app",
        processGeneration: "persisted",
      };
      directory.registerHistoryTarget(target, sessionFile);
      const service = new SessionQueryService({ listSessions: async () => [] }, directory);
      if (snapshotFirst) await service.snapshot(target);

      const first = await service.history(target, 80);
      expect(first.value?.items.map((item) => item.text)).toEqual(
        Array.from({ length: 80 }, (_, index) => `message-${index + 90}`),
      );
      expect(first.value?.hasMore).toBe(true);

      const second = await service.history(target, 80);
      expect(second.value?.items.map((item) => item.text)).toEqual(
        Array.from({ length: 80 }, (_, index) => `message-${index + 10}`),
      );
      expect(second.value?.hasMore).toBe(true);
    } finally {
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("rejects a saved boundary after file replacement until a new snapshot is accepted", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "session-swap-")));
    try {
      const header = JSON.stringify({ type: "session", id: "history", cwd: root, timestamp: new Date().toISOString() });
      const write = (size: number) => writeFile(join(root, "s.jsonl"), `${header}\n` + Array.from({ length: size }, (_, i) =>
        JSON.stringify({ type: "message", message: { role: "user", content: String(i) } })).join("\n") + "\n");
      const directory = new SessionDirectory();
      const target = directory.registerHistoryTarget({ sessionId: "history", normalizedCwd: root, endpointId: "history", processGeneration: "persisted" }, join(root, "s.jsonl"));
      const service = new SessionQueryService({ listSessions: async () => [] }, directory);
      await write(250);
      await service.snapshot(target);
      await write(100);
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(service.history(target, 10)).resolves.toMatchObject({ ok: false, error: { code: "history_changed" } });
      }
      await service.snapshot(target);
      expect((await service.history(target, 10)).value?.items[0]?.text).toBe("10");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("serves snapshots and usage only through an exact Desktop target", async () => {
    const directory = new SessionDirectory();
    const target = directory.registerDesktopTarget({
      sessionId: "desktop-session",
      endpointId: "desktop-endpoint",
      normalizedCwd: "/work/app",
      processGeneration: "generation-1",
    }, ["abort"]);
    const service = new SessionQueryService({ listSessions: async () => [] }, directory);

    await expect(service.snapshot(target)).resolves.toMatchObject({
      ok: true,
      value: { session: { id: "desktop-session", presentation: { control: { mode: "desktop_plugin", canAbort: true } } } },
    });
    directory.updateDesktopSummary(target, {
      usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, totalTokens: 18, cost: 0.2 },
    });
    await expect(service.usage(target)).resolves.toMatchObject({
      ok: true,
      value: { entries: 1, totalTokens: 18, cost: 0.2 },
    });
    await expect(service.usage({ ...target, normalizedCwd: "/wrong" })).resolves.toMatchObject({
      ok: false,
      status: "unknown",
      error: { code: "target_unavailable" },
    });
  });

  it("projects the exact Desktop target presentation into a snapshot", async () => {
    const directory = new SessionDirectory();
    const target: SessionTargetIdentity = directory.registerDesktopTarget({
      sessionId: "desktop-session",
      endpointId: "desktop-endpoint",
      normalizedCwd: "/work/app",
      processGeneration: "generation-1",
    }, ["prompt", "abort", "ask-user-question"]);
    const service = new SessionQueryService({ listSessions: async () => [] }, directory);

    await expect(service.snapshot(target)).resolves.toMatchObject({
      ok: true,
      value: {
        session: {
          id: "desktop-session",
          presentation: { control: { mode: "desktop_plugin", canPrompt: true, canAbort: true, canAnswerAsk: true } },
        },
      },
    });
  });

  it("keeps history without an exact target readonly", async () => {
    const directory = new SessionDirectory();
    const service = new SessionQueryService(
      { listSessions: async () => [{ id: "history", cwd: "/work/app", updatedAt: "2026-01-01T00:00:00Z" }] },
      directory,
    );

    await expect(service.list()).resolves.toMatchObject({
      sessions: [{ id: "history", presentation: { control: { mode: "readonly", canPrompt: false } } }],
    });
  });

  it("routes session queries through the application facade", async () => {
    const directory = new SessionDirectory();
    const commands = new SessionCommandService(directory);
    const sessions = new SessionQueryService({ listSessions: async () => [{ id: "s-1", cwd: "/work/app", updatedAt: "2026-01-01T00:00:00Z" }] }, directory);
    const monitor = new MonitorQueryService(new MonitorReadService({ read: async () => ({ owners: [], observedAt: "2026-01-01T00:00:00Z", aliveCount: 0 }) }));
    const router = new ApplicationCommandRouter(commands, sessions, monitor);

    await expect(router.query({ kind: "session_list", options: { limit: 10 } })).resolves.toMatchObject({ sessions: [{ id: "s-1" }] });
  });
});
