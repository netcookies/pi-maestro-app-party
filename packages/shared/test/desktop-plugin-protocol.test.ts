import { describe, expect, it } from "vitest";
import {
  DESKTOP_PLAN_REFINE_FEATURE,
  DESKTOP_PLUGIN_PROTOCOL_VERSION,
  isDesktopPluginClientFrame,
  isDesktopPluginExecutionSummary,
  isDesktopPluginServerFrame,
  isDesktopPlanRefineAction,
  isDesktopPlanRefineSnapshot,
  isDesktopPlanRefineUpdate,
  isDesktopPeerRequest,
  isDesktopPeerDelivery,
  isDesktopPeerResult,
  isDesktopPeerAccessGrant,
  DESKTOP_PEER_MAX_MESSAGE_BYTES,
} from "../src/desktop-plugin-protocol.js";
import { validateDesktopPluginClientFrame } from "../src/validation.js";
import {
  DESKTOP_BROKER_PROTOCOL_VERSION,
  isDesktopBrokerToHostFrame,
  isDesktopHostToBrokerFrame,
  isDesktopBrokerDeltaMutation,
} from "../src/desktop-broker-protocol.js";

describe("Desktop Plugin IPC protocol", () => {
  const hello = {
    type: "desktop_plugin_hello" as const,
    protocolVersion: DESKTOP_PLUGIN_PROTOCOL_VERSION,
    endpointId: "endpoint-1",
    sessionId: "session-1",
    normalizedCwd: "/work/app",
    processGeneration: "generation-1",
    capabilities: ["prompt", "abort"] as const,
    clientNonce: "nonce-1",
    secret: "secret-1",
  };

  it("validates bounded peer messaging as an additive negotiated protocol", () => {
    const target = { sessionId: "s", endpointId: "e", normalizedCwd: "/work", processGeneration: "g" };
    const request = { type: "desktop_peer_send", requestId: "r", deadlineAt: Date.now() + 1000, target, message: "hello" };
    expect(isDesktopPeerRequest(request)).toBe(true);
    expect(isDesktopPeerRequest({ ...request, message: "x".repeat(DESKTOP_PEER_MAX_MESSAGE_BYTES + 1) })).toBe(false);
    expect(isDesktopPeerDelivery({ type: "desktop_peer_delivery", requestId: "r", deliveryId: "d", source: target, target, deadlineAt: Date.now() + 1000, message: "hello" })).toBe(true);
    expect(isDesktopPluginClientFrame({ type: "desktop_peer_ack", deliveryId: "d", status: "accepted" })).toBe(true);
    expect(isDesktopPluginClientFrame({ type: "desktop_peer_reply", deliveryId: "d", replyId: "r", message: "reply" })).toBe(false);
    expect(isDesktopPeerResult({ type: "desktop_peer_result", requestId: "r", status: "accepted", deliveryId: "d" })).toBe(true);
  });

  it("validates peer authorization operations and structured results", () => {
    const target = { sessionId: "s", endpointId: "e", normalizedCwd: "/work/b", processGeneration: "g" };
    const base = { requestId: "r", deadlineAt: Date.now() + 1000 };
    expect(isDesktopPluginClientFrame({ type: "desktop_peer_access_list", ...base })).toBe(true);
    expect(isDesktopPeerRequest({ type: "desktop_peer_access_grant", ...base, target, direction: "bidirectional" })).toBe(true);
    expect(isDesktopPeerRequest({ type: "desktop_peer_access_grant", ...base, target, direction: "all" })).toBe(false);
    expect(isDesktopPluginClientFrame({ type: "desktop_peer_access_revoke", ...base, grantId: "grant-1" })).toBe(true);
    expect(isDesktopPeerAccessGrant({ grantId: "grant-1", sourceCwd: "/work/a", targetCwd: "/work/b", direction: "one_way", createdAt: Date.now(), managed: false })).toBe(true);
    expect(isDesktopPeerAccessGrant({ grantId: "grant-1", sourceCwd: "relative", targetCwd: "/work/b", direction: "one_way", createdAt: Date.now(), managed: false })).toBe(false);
    for (const cwd of ["/work/../other", "/work//app", "/work/.", "//work", "/work//", "C:relative", "C:\\work\\..\\other", "C:/work/app", "C:\\work\\\\app", "\\\\server\\share"]) {
      expect(isDesktopPeerAccessGrant({ grantId: "grant-1", sourceCwd: cwd, targetCwd: "/work/b", direction: "one_way", createdAt: Date.now(), managed: false })).toBe(false);
    }
    for (const cwd of ["/", "/work/app", "/work/app/", "C:\\", "C:\\work\\app", "C:\\work\\app\\", "\\\\server\\share\\", "\\\\server\\share\\app", "\\work\\app"]) {
      expect(isDesktopPeerAccessGrant({ grantId: "grant-1", sourceCwd: cwd, targetCwd: "/work/b", direction: "one_way", createdAt: Date.now(), managed: false })).toBe(true);
    }
    expect(isDesktopPeerResult({ type: "desktop_peer_result", requestId: "r", status: "failed", error: { code: "authorization_required" }, authorization: { sourceCwd: "/work/a", targetCwd: "/work/b" } })).toBe(true);
    expect(isDesktopPeerResult({ type: "desktop_peer_result", requestId: "r", status: "access_listed", peers: [target], grants: [], truncated: false })).toBe(true);
    expect(isDesktopPeerResult({ type: "desktop_peer_result", requestId: "r", status: "access_granted", grant: { grantId: "grant-1", sourceCwd: "/work/a", targetCwd: "/work/b", direction: "one_way", createdAt: Date.now(), managed: false } })).toBe(true);
  });

  it("accepts authenticated identity and optional session metadata", () => {
    expect(isDesktopPluginClientFrame(hello)).toBe(true);
    expect(() => validateDesktopPluginClientFrame(hello)).not.toThrow();
    expect(isDesktopPluginClientFrame({ ...hello, sessionFile: "/sessions/session-1.jsonl" })).toBe(true);
    expect(isDesktopPluginClientFrame({ ...hello, sessionFile: "" })).toBe(false);
    expect(isDesktopPluginClientFrame({ ...hello, processGeneration: "" })).toBe(false);
  });

  it("accepts a bounded optional Herdr launch correlation without changing target identity", () => {
    expect(isDesktopPluginClientFrame({ ...hello, launchNonce: "a".repeat(32) })).toBe(true);
    expect(isDesktopPluginClientFrame({ ...hello, launchNonce: "A".repeat(32) })).toBe(false);
    expect(isDesktopPluginClientFrame({ ...hello, launchNonce: "a".repeat(31) })).toBe(false);
    const target = { sessionId: "session-1", endpointId: "endpoint-1", normalizedCwd: "/work/app", processGeneration: "generation-1" };
    expect(isDesktopBrokerToHostFrame({
      type: "desktop_broker_snapshot_chunk", brokerInstanceId: "broker-1", snapshotId: "snapshot-1", revision: 1, chunkIndex: 0,
      records: [{ target, launchNonce: "a".repeat(32), capabilities: ["prompt"], runtimeStatus: "idle" }],
    })).toBe(true);
    expect(isDesktopBrokerToHostFrame({
      type: "desktop_broker_snapshot_chunk", brokerInstanceId: "broker-1", snapshotId: "snapshot-1", revision: 1, chunkIndex: 0,
      records: [{ target, launchNonce: "bad", capabilities: ["prompt"], runtimeStatus: "idle" }],
    })).toBe(false);
  });

  it("rejects the retired Plugin protocol v1 hello", () => {
    expect(isDesktopPluginClientFrame({ ...hello, protocolVersion: 1 })).toBe(false);
  });

  it("bounds execution snapshots and carries them in Broker records/deltas", () => {
    const target = { sessionId: "session-1", endpointId: "endpoint-1", normalizedCwd: "/work/app", processGeneration: "generation-1" };
    const summary = {
      revision: 1,
      todos: [{ id: "todo-1", subject: "Implement", status: "in_progress", updatedAt: 1 }],
      teammate: { running: 1, total: 1, agents: [{ correlationId: "agent-1", agent: "general", status: "running" }] },
      backgroundJobs: [{ id: "job-1", status: "running", startedAt: "2026-01-01T00:00:00.000Z" }],
    } as const;
    const event = { type: "desktop_plugin_event", event: "execution_summary", summary };
    expect(isDesktopPluginClientFrame(event)).toBe(true);
    expect(isDesktopPluginClientFrame({ ...event, summary: { ...summary, revision: 1.5 } })).toBe(false);
    expect(isDesktopPluginClientFrame({ ...event, summary: { ...summary, todos: Array.from({ length: 33 }, (_, index) => ({ id: `t${index}`, subject: "Todo", status: "pending", updatedAt: 1 })) } })).toBe(false);
    expect(isDesktopPluginClientFrame({ ...event, summary: { ...summary, todos: [{ ...summary.todos[0], subject: "x".repeat(513) }] } })).toBe(false);
    expect(isDesktopBrokerDeltaMutation({ kind: "execution_summary", target, summary })).toBe(true);
    expect(isDesktopBrokerToHostFrame({
      type: "desktop_broker_snapshot_chunk", brokerInstanceId: "broker-1", snapshotId: "snapshot-1", revision: 2, chunkIndex: 0,
      records: [{ target, capabilities: ["prompt"], runtimeStatus: "idle", executionSummary: summary }],
    })).toBe(true);
  });

  it("accepts ready frames and validates advertised event support", () => {
    const ready = {
      type: "desktop_plugin_ready" as const,
      protocolVersion: DESKTOP_PLUGIN_PROTOCOL_VERSION,
      endpointId: "endpoint-1",
      capabilities: ["prompt"],
    };
    expect(isDesktopPluginServerFrame(ready)).toBe(true);
    expect(isDesktopPluginServerFrame({ ...ready, supportedEvents: ["model_select", "thinking_level_select", "runtime_status"] })).toBe(true);
    expect(isDesktopPluginServerFrame({ ...ready, supportedEvents: ["unknown_event"] })).toBe(false);
  });

  it("requires exact target identity for side effects", () => {
    const request = {
      type: "desktop_plugin_request" as const,
      requestId: "request-1",
      commandId: "command-1",
      deadlineAt: Date.now() + 1000,
      target: {
        sessionId: "session-1",
        endpointId: "endpoint-1",
        normalizedCwd: "/work/app",
        processGeneration: "generation-1",
      },
      operation: { type: "abort" as const },
    };
    expect(isDesktopPluginClientFrame(request)).toBe(true);
    expect(isDesktopPluginClientFrame({ ...request, target: { ...request.target, endpointId: "other" } })).toBe(true);
    expect(isDesktopPluginClientFrame({ ...request, target: { ...request.target, processGeneration: "" } })).toBe(false);
  });

  it("accepts model and thinking operations plus their state events", () => {
    const target = {
      sessionId: "session-1",
      endpointId: "endpoint-1",
      normalizedCwd: "/work/app",
      processGeneration: "generation-1",
    };
    expect(isDesktopPluginClientFrame({
      type: "desktop_plugin_request",
      requestId: "request-model",
      commandId: "command-model",
      deadlineAt: Date.now() + 1000,
      target,
      operation: { type: "set_model", provider: "provider-a", modelId: "shared-id" },
    })).toBe(true);
    expect(isDesktopPluginClientFrame({
      type: "desktop_plugin_request",
      requestId: "request-thinking",
      commandId: "command-thinking",
      deadlineAt: Date.now() + 1000,
      target,
      operation: { type: "set_thinking", level: "high" },
    })).toBe(true);
    expect(isDesktopPluginClientFrame({
      type: "desktop_plugin_request",
      requestId: "request-list-models",
      commandId: "command-list-models",
      deadlineAt: Date.now() + 1000,
      target,
      operation: { type: "list_models" },
    })).toBe(true);
    expect(isDesktopPluginClientFrame({
      type: "desktop_plugin_request",
      requestId: "request-list-skills",
      commandId: "command-list-skills",
      deadlineAt: Date.now() + 1000,
      target,
      operation: { type: "list_skills" },
    })).toBe(true);

    expect(isDesktopPluginClientFrame({
      type: "desktop_plugin_event",
      event: "thinking_level_select",
      level: "xhigh",
    })).toBe(true);
    expect(isDesktopPluginClientFrame({
      type: "desktop_plugin_event",
      event: "runtime_status",
      runtimeStatus: "running",
    })).toBe(true);
    expect(isDesktopPluginClientFrame({
      type: "desktop_plugin_event",
      event: "runtime_status",
      runtimeStatus: "history",
    })).toBe(false);
    expect(isDesktopPluginClientFrame({
      type: "desktop_plugin_event",
      event: "session_summary",
      summary: {
        runtimeStatus: "running",
        activeSince: "2026-01-01T00:00:00.000Z",
        lastActivityAt: "2026-01-01T00:00:01.000Z",
        messageCount: 2,
        context: { tokens: 5, contextWindow: 10, percent: 50 },
      },
    })).toBe(true);
  });

  it("validates optional preview, input and settlement fields in Plugin, Broker snapshot and contiguous delta frames", () => {
    const target = { sessionId: "s", endpointId: "e", normalizedCwd: "/work", processGeneration: "g" };
    const baseline = { runtimeStatus: "idle", messageCount: 2 };
    const summary = { ...baseline, lastMessage: "x".repeat(256), lastUserMessageAt: "2026-01-01T00:00:00Z", desktopInputAt: "2026-01-01T00:00:01.000Z" };
    const pluginFrame = (value: unknown) => ({ type: "desktop_plugin_event", event: "session_summary", summary: value });
    const snapshot = (value: unknown) => ({
      type: "desktop_broker_snapshot_chunk", brokerInstanceId: "b", snapshotId: "s", revision: 4, chunkIndex: 0,
      records: [{ target, capabilities: ["prompt"], runtimeStatus: "idle", summary: value }],
    });
    const delta = (value: unknown) => ({
      type: "desktop_broker_delta", brokerInstanceId: "b", baseRevision: 4, revision: 5,
      mutation: { kind: "session_summary", target, summary: value },
    });
    const settled = ["succeeded", "failed", "aborted"].map((settledOutcome) => ({ ...summary, settledOutcome }));
    for (const value of [baseline, summary, { ...baseline, reset: true }, ...settled]) {
      expect(isDesktopPluginClientFrame(pluginFrame(value))).toBe(true);
      expect(isDesktopBrokerToHostFrame(snapshot(value))).toBe(true);
      expect(isDesktopBrokerToHostFrame(delta(value))).toBe(true);
    }
    for (const invalid of [
      { lastMessage: "x".repeat(257) }, { lastUserMessageAt: "not a timestamp" }, { desktopInputAt: "0" }, { desktopInputAt: null },
      { settledOutcome: null }, { settledOutcome: "unknown" }, { settledOutcome: { error: "provider error body" } },
      { runtimeStatus: "running", settledOutcome: "aborted" },
    ]) {
      const value = { ...summary, ...invalid };
      expect(isDesktopPluginClientFrame(pluginFrame(value))).toBe(false);
      expect(isDesktopBrokerToHostFrame(snapshot(value))).toBe(false);
      expect(isDesktopBrokerToHostFrame(delta(value))).toBe(false);
    }
    expect(isDesktopBrokerToHostFrame({ ...delta(summary), revision: 6 })).toBe(false);
  });

  it("validates broker snapshots, deltas, and exact-target commands", () => {
    const target = {
      sessionId: "session-1",
      endpointId: "endpoint-1",
      normalizedCwd: "/work/app",
      processGeneration: "generation-1",
    };
    const record = {
      target,
      sessionFile: "/sessions/session-1.jsonl",
      capabilities: ["prompt", "abort", "set_thinking", "goal_control", "list_models", "list_skills"],
      thinkingLevel: "medium",
      runtimeStatus: "idle" as const,
      summary: { runtimeStatus: "idle" as const, messageCount: 2 },
    };
    expect(isDesktopBrokerToHostFrame({
      type: "desktop_broker_hello",
      protocolVersion: DESKTOP_BROKER_PROTOCOL_VERSION,
      brokerInstanceId: "broker-1",
      clientNonce: "nonce-1",
      secret: "secret-1",
    })).toBe(true);
    expect(isDesktopBrokerToHostFrame({
      type: "desktop_broker_snapshot_chunk",
      brokerInstanceId: "broker-1",
      snapshotId: "snapshot-1",
      revision: 1,
      chunkIndex: 0,
      records: [record],
    })).toBe(true);
    expect(isDesktopBrokerToHostFrame({
      type: "desktop_broker_snapshot_chunk",
      brokerInstanceId: "broker-1",
      snapshotId: "snapshot-1",
      revision: 1,
      chunkIndex: 0,
      records: [{ ...record, sessionFile: "" }],
    })).toBe(false);
    expect(isDesktopBrokerToHostFrame({
      type: "desktop_broker_snapshot_chunk",
      brokerInstanceId: "broker-1",
      snapshotId: "snapshot-legacy",
      revision: 1,
      chunkIndex: 0,
      records: [{ ...record, thinkingLevel: undefined }],
    })).toBe(true);
    expect(isDesktopBrokerToHostFrame({
      type: "desktop_broker_delta",
      brokerInstanceId: "broker-1",
      baseRevision: 1,
      revision: 2,
      mutation: { kind: "thinking_level", target, level: "high" },
    })).toBe(true);
    expect(isDesktopBrokerToHostFrame({
      type: "desktop_broker_delta",
      brokerInstanceId: "broker-1",
      baseRevision: 2,
      revision: 3,
      mutation: { kind: "thinking_level", target, level: "" },
    })).toBe(false);
    expect(isDesktopBrokerToHostFrame({
      type: "desktop_broker_delta",
      brokerInstanceId: "broker-1",
      baseRevision: 1,
      revision: 2,
      mutation: { kind: "runtime_status", target, runtimeStatus: "running" },
    })).toBe(true);
    expect(isDesktopBrokerToHostFrame({
      type: "desktop_broker_delta",
      brokerInstanceId: "broker-1",
      baseRevision: 1,
      revision: 3,
      mutation: { kind: "runtime_status", target, runtimeStatus: "running" },
    })).toBe(false);
    expect(isDesktopHostToBrokerFrame({
      type: "desktop_broker_command",
      request: {
        type: "desktop_plugin_request",
        requestId: "request-1",
        commandId: "command-1",
        deadlineAt: Date.now() + 1000,
        target,
        operation: { type: "abort" },
      },
    })).toBe(true);
    for (const operation of [{ type: "list_models" as const }, { type: "list_skills" as const }, { type: "goal_control" as const, action: "pause" as const }, { type: "goal_control" as const, action: "resume" as const }]) {
      expect(isDesktopHostToBrokerFrame({
        type: "desktop_broker_command",
        request: {
          type: "desktop_plugin_request",
          requestId: `request-${operation.type}`,
          commandId: `command-${operation.type}`,
          deadlineAt: Date.now() + 1000,
          target,
          operation,
        },
      })).toBe(true);
    }
    expect(isDesktopHostToBrokerFrame({
      type: "desktop_broker_command",
      request: {
        type: "desktop_plugin_request",
        requestId: "bad-goal",
        commandId: "bad-goal",
        deadlineAt: Date.now() + 1000,
        target,
        operation: { type: "goal_control", action: "clear" },
      },
    })).toBe(false);
    expect(isDesktopHostToBrokerFrame({
      type: "desktop_broker_command",
      request: {
        type: "desktop_plugin_request",
        requestId: "request-stale-target",
        commandId: "command-stale-target",
        deadlineAt: Date.now() + 1000,
        target: { ...target, processGeneration: "" },
        operation: { type: "abort" },
      },
    })).toBe(false);
  });

  it("accepts accepted results for asynchronous user delivery", () => {
    expect(isDesktopPluginServerFrame({
      type: "desktop_plugin_result",
      requestId: "request-prompt",
      operation: "prompt",
      status: "accepted",
    })).toBe(true);
    expect(isDesktopPluginServerFrame({
      type: "desktop_plugin_result",
      requestId: "request-prompt",
      operation: "prompt",
      status: "observed",
    })).toBe(true);
  });

  it("validates plan-refine-v1 snapshots, actions, updates and broker relay frames", () => {
    const target = { sessionId: "s", endpointId: "e", normalizedCwd: "/work", processGeneration: "g" };
    const snapshot = {
      type: "desktop_plan_refine_snapshot", target, refineSessionId: "refine-1", planRequestId: "plan-1",
      operationId: 2, revision: 3, sequence: 4, status: "ready", markdown: "# Plan", turns: [],
      currentRole: "reviewer", currentModel: "provider/model", modelOptions: [{ id: "provider/model", name: "Model" }],
      availableActions: ["select_role", "select_model", "run", "apply", "discard", "cancel"],
    } as const;
    const action = {
      type: "desktop_plan_refine_action", target, refineSessionId: "refine-1", planRequestId: "plan-1",
      operationId: 2, revision: 3, actionId: "action-1", action: { action: "run", userInput: "Review this" },
    } as const;
    const update = {
      type: "desktop_plan_refine_update", target, refineSessionId: "refine-1", planRequestId: "plan-1",
      operationId: 2, revision: 3, sequence: 5, status: "running",
      turn: { turnId: "turn-1", role: "reviewer", model: "provider/model", userInput: "Review this", status: "running", appliesAs: "feedback", createdAt: 1 },
    } as const;
    expect(isDesktopPluginClientFrame(snapshot)).toBe(true);
    expect(isDesktopPluginClientFrame(action)).toBe(true);
    expect(isDesktopPluginClientFrame({ ...action, action: { action: "select_role", role: "hacker" } })).toBe(false);
    expect(isDesktopPluginClientFrame({ ...action, target: { ...target, processGeneration: "" } })).toBe(false);
    expect(isDesktopPluginClientFrame({ ...action, revision: -1 })).toBe(false);
    expect(isDesktopPluginClientFrame({ ...action, action: { action: "run", userInput: "x".repeat(16_385) } })).toBe(false);
    expect(isDesktopPluginClientFrame({ ...snapshot, markdown: "x".repeat(256_001) })).toBe(false);
    expect(isDesktopPluginClientFrame(update)).toBe(true);
    expect(isDesktopPluginClientFrame({ ...update, sequence: 1.5 })).toBe(false);
    expect(isDesktopBrokerToHostFrame({ type: "desktop_broker_plan_refine", target, message: snapshot })).toBe(true);
    expect(isDesktopHostToBrokerFrame({ type: "desktop_broker_plan_refine", target, message: action })).toBe(true);
    expect(isDesktopHostToBrokerFrame({ type: "desktop_broker_plan_refine", target, message: { ...action, target: { ...target, sessionId: "other" } } })).toBe(true);
  });

  it("negotiates plan-refine-v1 additively without changing legacy Plan frames", () => {
    expect(isDesktopPluginClientFrame({ ...hello, features: [DESKTOP_PLAN_REFINE_FEATURE] })).toBe(true);
    expect(isDesktopPluginClientFrame({ ...hello, features: ["unknown-feature"] })).toBe(false);
    const ready = { type: "desktop_plugin_ready", protocolVersion: DESKTOP_PLUGIN_PROTOCOL_VERSION, endpointId: "endpoint-1", capabilities: ["plan"] };
    expect(isDesktopPluginServerFrame({ ...ready, supportedFeatures: [DESKTOP_PLAN_REFINE_FEATURE] })).toBe(true);
    expect(isDesktopPluginServerFrame({ ...ready, supportedFeatures: ["unknown-feature"] })).toBe(false);
    const legacyRequest = { type: "desktop_plan_request", requestId: "r", kind: "review", sessionId: "s", operationId: 1, cwd: "/work", mode: "plan", markdown: "# Plan", revision: 1, pathLabel: "plan.md", availableActions: ["refine"], decisionDocuments: [], drafts: [] };
    expect(isDesktopPluginClientFrame(legacyRequest)).toBe(true);
    expect(isDesktopPluginServerFrame({ type: "desktop_plan_response", requestId: "r", kind: "review", status: "decision", decision: { action: "refine" } })).toBe(true);
    expect(isDesktopPluginClientFrame({ type: "desktop_plan_refine_snapshot", target: {}, refineSessionId: "r" })).toBe(false);
  });

  it("accepts correlated ask results and rejects incomplete receipts", () => {
    const result = {
      type: "desktop_ask_result" as const,
      requestId: "question:tool-1",
      toolCallId: "tool-1",
      status: "accepted" as const,
    };
    expect(isDesktopPluginClientFrame(result)).toBe(true);
    expect(isDesktopPluginClientFrame({ ...result, toolCallId: "" })).toBe(false);
    const target = {
      sessionId: "session-1",
      endpointId: "endpoint-1",
      normalizedCwd: "/work/app",
      processGeneration: "generation-1",
    };
    expect(isDesktopBrokerToHostFrame({ type: "desktop_broker_ask_result", target, result })).toBe(true);
    expect(isDesktopBrokerToHostFrame({ type: "desktop_broker_ask_result", target, result: { ...result, status: "failed", error: { code: "deadline_exceeded" } } })).toBe(true);
  });

  it("rejects malformed model and thinking operations and events", () => {
    const target = {
      sessionId: "session-1",
      endpointId: "endpoint-1",
      normalizedCwd: "/work/app",
      processGeneration: "generation-1",
    };
    expect(isDesktopPluginClientFrame({
      type: "desktop_plugin_event",
      event: "model_select",
      model: { provider: "", id: "model", name: "Model", reasoning: true, vision: false },
    })).toBe(false);
    expect(isDesktopPluginClientFrame({
      type: "desktop_plugin_event",
      event: "thinking_level_select",
      level: "",
    })).toBe(false);
    expect(isDesktopPluginClientFrame({
      type: "desktop_plugin_request",
      requestId: "request-thinking",
      commandId: "command-thinking",
      deadlineAt: Date.now() + 1000,
      target,
      operation: { type: "set_thinking", level: "" },
    })).toBe(false);
    expect(isDesktopPluginClientFrame({
      type: "desktop_plugin_request",
      requestId: "request-model",
      commandId: "command-model",
      deadlineAt: Date.now() + 1000,
      target,
      operation: { type: "set_model", provider: "provider-a", modelId: "" },
    })).toBe(false);
  });
});

describe("desktop plugin execution summary aggregate Todo counts", () => {
  const summary = () => ({
    revision: 3,
    todos: [{ id: "1", subject: "Task", status: "completed", updatedAt: 1 }],
    teammate: { running: 0, total: 0, agents: [] },
    backgroundJobs: [],
  });

  it("keeps a well-formed aggregate", () => {
    const value = { ...summary(), todoCounts: { done: 60, total: 63 } };
    expect(isDesktopPluginExecutionSummary(value)).toBe(true);
    expect(value.todoCounts).toEqual({ done: 60, total: 63 });
  });

  it("drops only the malformed aggregate instead of rejecting the summary", () => {
    for (const todoCounts of [{ done: 4, total: 3 }, { done: -1, total: 3 }, { total: 2 }, "x"]) {
      const value: Record<string, unknown> = { ...summary(), todoCounts };
      expect(isDesktopPluginExecutionSummary(value)).toBe(true);
      expect("todoCounts" in value).toBe(false);
    }
  });
});
