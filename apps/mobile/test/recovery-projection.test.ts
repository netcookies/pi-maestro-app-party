import { describe, expect, it } from "vitest";
import { projectRecoveryUpdate, type RecoveryProjectionAdapter } from "../src/recovery-projection.js";
import type { HostEvent, SessionTargetIdentity } from "@maestro-mobile/mobile-sdk/protocol";
import type { AppAction } from "../src/app-state.js";

const target: SessionTargetIdentity = {
  sessionId: "s1", endpointId: "desktop-1", normalizedCwd: "/work", processGeneration: "p1",
};

function adapter(actions: AppAction[], events: HostEvent[], flushes: string[]): RecoveryProjectionAdapter {
  return {
    dispatch: (action) => actions.push(action),
    flushPendingEvents: () => flushes.push("flush"),
    clearPendingEvents: () => flushes.push("clear"),
    dispatchBuffered: (event) => events.push(event),
    sessionTargets: new Map(),
  };
}

describe("recovery projection adapter", () => {
  it("projects snapshot and replay as one transaction after flushing UI microbatch", () => {
    const actions: AppAction[] = [];
    const events: HostEvent[] = [];
    const flushes: string[] = [];
    projectRecoveryUpdate({
      type: "snapshot", generation: 2, requestGeneration: 4, target,
      snapshot: { session: { id: "s1", cwd: "/work", title: "S", runState: "idle", messageCount: 0, pendingMessageCount: 0, updatedAt: "" }, timeline: [], nextSeq: 0, wireSeq: 10 },
      replayedEvents: [{ type: "timeline_item", sessionId: "s1", target, item: { id: "m1", kind: "assistant", text: "ok", createdAt: "" }, seq: 10 }],
    }, adapter(actions, events, flushes));
    expect(flushes).toEqual(["flush"]);
    expect(events).toEqual([]);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ type: "__snapshot_transaction", events: [{ seq: 10 }] });
  });

  it("records only matching workspace targets for exact inbox navigation and clears them on reset", () => {
    const bridge = adapter([], [], []);
    const window = {
      sessionId: target.sessionId, endpointId: target.endpointId, cwd: target.normalizedCwd, target,
      identity: { workspaceId: "ws", ownerId: "o", ownerNonce: "n", endpointId: "e" }, name: "window",
      runtimeStatus: "idle" as const, status: "idle" as const, lifecycle: "settled" as const, workStatus: "idle" as const,
      todos: [], facets: [], attention: [],
    };
    const projection = { schemaVersion: 1 as const, source: "workspace" as const, scope: "workspace" as const,
      target: { workspaceId: "ws" }, epoch: "e", revision: 4, observedAt: "now", snapshot: true as const,
      data: { windows: [window, { ...window, target: { ...target, sessionId: "wrong" } }] } };
    projectRecoveryUpdate({ type: "bootstrap", query: "execution_projections", generation: 1, result: { revision: 4, projections: [projection] } }, bridge);
    expect([...bridge.sessionTargets.values()]).toEqual([target]);
    projectRecoveryUpdate({ type: "reset", generation: 2 }, bridge);
    expect(bridge.sessionTargets.size).toBe(0);
    projectRecoveryUpdate({ type: "event", generation: 2, event: { type: "workspace_window_projection_updated", projection, seq: 3 } }, bridge);
    expect([...bridge.sessionTargets.values()]).toEqual([target]);
  });

  it("clears pending UI events before projecting a connection reset", () => {
    const actions: AppAction[] = [];
    const flushes: string[] = [];
    projectRecoveryUpdate({ type: "reset", generation: 3 }, adapter(actions, [], flushes));
    expect(flushes).toEqual(["clear"]);
    expect(actions).toEqual([{ type: "__connection_reset", connectionGeneration: 3 }]);
  });
});
