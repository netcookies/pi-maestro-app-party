import { describe, expect, it, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { AgentSettledEvent } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { DesktopPluginExecutionSummary, DesktopPluginResult, DesktopPluginModel, DesktopPluginRuntimeStatus, DesktopPluginSessionSummary, DesktopPluginTarget, HostEvent } from "@maestro-mobile/shared";
import { DesktopBroker, DesktopBrokerHostClient } from "../src/plugin/desktop-broker.js";
import { DesktopBrokerHostIpc, DesktopBrokerProjectedRegistry } from "../src/plugin/desktop-broker-host-ipc.js";
import { DesktopPluginIpcServer } from "../src/plugin/desktop-plugin-ipc.js";
import { DesktopControlGatewayService } from "../src/control/desktop-control-gateway.js";
import { DesktopPluginRegistry } from "../src/plugin/desktop-plugin-registry.js";
import { createDesktopPluginExtension } from "../src/plugin/desktop-plugin-extension.js";
import { getDesktopPluginRuntimeRecord } from "../src/plugin/desktop-plugin-runtime-state.js";
import { HostController } from "../src/host-controller.js";
import { MaestroStateReader } from "../src/maestro-state.js";

/** 最小假 Pi API/ctx：只保真 extension 实际使用的成员，避免用宽泛 mock 掩盖真实调用。 */
function fakePi(options: { models: { provider: string; id: string; name: string }[]; availableModels?: { provider: string; id: string; name: string }[]; skills?: { name: string; description?: string }[]; goalCommand?: boolean; model?: unknown; configuredAuth?: boolean; entries?: unknown[]; mode?: "tui" | "rpc" }) {
  let sessionEntries = options.entries ?? [];
  const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
  const terminalListeners = new Set<(data: string) => unknown>();

  const eventHandlers = new Map<string, ((payload: unknown) => void)[]>();
  const registeredCommands = new Map<string, { handler: (args: string, ctx: unknown) => unknown }>();
  const setModelCalls: unknown[] = [];
  const setThinkingCalls: string[] = [];
  let thinkingLevel = "medium";
  let sessionId = "tui-session";
  const sent: { content: unknown; options?: { deliverAs?: string; expandPromptTemplates?: boolean } }[] = [];
  const customMessages: { customType: string; content: unknown; details?: unknown }[] = [];
  const pi = {
    registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => unknown }) => registeredCommands.set(name, command),
    registerMessageRenderer: () => undefined,
    registerTool: () => undefined,
    registeredCommands,
    sendMessage: (message: { customType: string; content: unknown; details?: unknown }) => { customMessages.push(message); },
    events: {
      on(event: string, handler: (payload: unknown) => void) {
        eventHandlers.set(event, [...(eventHandlers.get(event) ?? []), handler]);
        return () => eventHandlers.set(event, (eventHandlers.get(event) ?? []).filter((candidate) => candidate !== handler));
      },
      emit(event: string, payload: unknown) {
        for (const handler of eventHandlers.get(event) ?? []) handler(payload);
      },
    },
    on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    sendUserMessage(content: unknown, sendOptions?: { deliverAs?: string; expandPromptTemplates?: boolean }) {
      sent.push({ content, options: sendOptions });
      if (sendOptions?.expandPromptTemplates === true) {
        const action = content === "/goal stop" ? "paused" : "active";
        sessionEntries = [...sessionEntries, { type: "custom", customType: "goal-state", data: { version: 1, goal: { id: "goal-1", text: "Test goal", status: action } } }];
      }
    },
    getAllTools: () => [],
    getCommands: () => [
      ...(options.goalCommand ? [{ name: "goal", description: "Manage Goal", source: "extension" }] : []),
      ...(options.skills ?? []).map((skill) => ({ name: `skill:${skill.name}`, description: skill.description, source: "skill" })),
    ],
    setModel: async (model: unknown) => {
      setModelCalls.push(model);
      return true;
    },
    getThinkingLevel: () => thinkingLevel,
    setThinkingLevel: (level: string) => {
      const previousLevel = thinkingLevel;
      thinkingLevel = level;
      setThinkingCalls.push(level);
      for (const handler of handlers.get("thinking_level_select") ?? []) {
        handler({ type: "thinking_level_select", level, previousLevel }, ctx);
      }
    },
  };
  const ctx = {
    cwd: "/work/app",
    mode: options.mode,
    ui: { onTerminalInput(listener: (data: string) => unknown) {
      terminalListeners.add(listener);
      return () => { terminalListeners.delete(listener); };
    } },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => `/sessions/${sessionId}.jsonl`,
      getEntries: () => sessionEntries,
    },
    model: options.model === undefined
      ? { provider: "provider-a", id: "shared-id", name: "Model A", reasoning: true, input: ["text"] }
      : options.model,
    modelRegistry: {
      find: (provider: string, id: string) => options.models.find((m) => m.provider === provider && m.id === id),
      getAll: () => options.models,
      getAvailable: () => options.availableModels ?? options.models,
      hasConfiguredAuth: () => options.configuredAuth ?? true,
    },
    isIdle: () => true,
    abort: () => {},
  };
  const emit = (event: string, payload: unknown) => {
    for (const handler of handlers.get(event) ?? []) handler(payload, ctx);
  };
  const emitAsync = async (event: string, payload: unknown): Promise<void> => {
    await Promise.all((handlers.get(event) ?? []).map((handler) => handler(payload, ctx)));
  };
  return {
    pi,
    ctx,
    setModelCalls,
    setThinkingCalls,
    sent,
    customMessages,
    emit,
    emitAsync,
    handlers,
    terminalListeners,
    terminalInput: (data: string) => [...terminalListeners].map((listener) => listener(data)),
    emitBus: (event: string, payload: unknown) => pi.events.emit(event, payload),
    setSessionId: (nextSessionId: string) => { sessionId = nextSessionId; },
    setSessionEntries: (entries: unknown[]) => { sessionEntries = entries; },
  };
}

async function waitFor(check: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("condition not reached");
}

describe("Desktop Plugin extension (TUI side)", () => {
  let server: DesktopPluginIpcServer | undefined;
  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it("switches TUI model/thinking in-process and reports their state events", async () => {
    const dir = await mkdtemp(join(tmpdir(), "maestro-ext-"));
    const registry = new DesktopPluginRegistry();
    const received: DesktopPluginModel[] = [];
    const thinkingLevels: string[] = [];
    const runtimeStatuses: DesktopPluginRuntimeStatus[] = [];
    const executionSummaries: DesktopPluginExecutionSummary[] = [];
    server = new DesktopPluginIpcServer({
      socketPath: join(dir, "plugin.sock"),
      secret: "test-secret",
      registry,
      supportedEvents: ["model_select", "thinking_level_select", "runtime_status", "execution_summary"],
      onModelSelect: (_target, event) => { received.push(event.model); },
      onThinkingLevelSelect: (_target, event) => { thinkingLevels.push(event.level); },
      onRuntimeStatus: (_target, event) => { runtimeStatuses.push(event.runtimeStatus); },
      onExecutionSummary: (_target, event) => { executionSummaries.push(event.summary); },
    });
    await server.start();

    const fake = fakePi({
      models: [{ provider: "provider-b", id: "shared-id", name: "Model B" }],
      availableModels: [],
      model: { provider: "provider-b", id: "shared-id", name: "Model B", reasoning: false, input: ["text", "image"] },
      skills: [{ name: "review", description: "Review changes" }],
      goalCommand: true,
      entries: [{ type: "custom", customType: "goal-state", data: { version: 1, goal: { id: "goal-1", text: "Test goal", status: "active" } } }],
    });
    const extension = createDesktopPluginExtension({ socketPath: join(dir, "plugin.sock"), secret: "test-secret" });
    extension(fake.pi as never);
    fake.emit("session_start", { type: "session_start", reason: "startup" });

    await waitFor(() => registry.list().length > 0);
    await waitFor(() => runtimeStatuses.includes("idle") && thinkingLevels.includes("medium"));
    const target = registry.list()[0].target;
    expect(target.sessionId).toBe("tui-session");
    expect(registry.list()[0].sessionFile).toBe("/sessions/tui-session.jsonl");
    expect(registry.hasCapability(target, "set_model")).toBe(true);
    expect(registry.hasCapability(target, "set_thinking")).toBe(true);
    expect(registry.hasCapability(target, "list_models")).toBe(true);
    expect(registry.hasCapability(target, "list_skills")).toBe(true);

    fake.emit("agent_start", { type: "agent_start" });
    await waitFor(() => runtimeStatuses.at(-1) === "running");
    fake.emit("agent_end", { type: "agent_end", messages: [] });
    fake.emit("agent_settled", { type: "agent_settled" });
    await waitFor(() => runtimeStatuses.at(-1) === "idle");

    // Host → TUI: 必须命中 provider/id 并用同一个进程的 API 切换模型
    const gateway = new DesktopControlGatewayService(registry);
    await expect(gateway.query(target, "list_models")).resolves.toEqual([
      { provider: "provider-b", id: "shared-id", name: "Model B", reasoning: false, vision: true },
    ]);
    await expect(gateway.query(target, "list_skills")).resolves.toEqual([
      { name: "review", description: "Review changes" },
    ]);
    const result = await gateway.execute({ requestId: "ext-set-model", target: target as DesktopPluginTarget, kind: "set_model", provider: "provider-b", modelId: "shared-id" });
    expect(result).toMatchObject({ status: "observed" });
    expect(fake.setModelCalls).toEqual([{ provider: "provider-b", id: "shared-id", name: "Model B" }]);

    const thinkingResult = await registry.resolve(target)!.transport.request({
      type: "desktop_plugin_request",
      requestId: "ext-set-thinking",
      commandId: "ext-set-thinking",
      deadlineAt: Date.now() + 1000,
      target,
      operation: { type: "set_thinking", level: "high" },
    });
    expect(thinkingResult).toMatchObject({ status: "accepted" });
    expect(fake.setThinkingCalls).toEqual(["high"]);
    await waitFor(() => thinkingLevels.at(-1) === "high");

    const goalResult = await gateway.execute({ requestId: "ext-goal-pause", target: target as DesktopPluginTarget, kind: "goal_control", goalAction: "pause" });
    expect(goalResult).toMatchObject({ status: "accepted" });
    await waitFor(() => executionSummaries.at(-1)?.goal?.status === "paused");
    expect(fake.sent.at(-1)).toEqual({ content: "/goal stop", options: { expandPromptTemplates: true } });
    const resumeResult = await gateway.execute({ requestId: "ext-goal-resume", target: target as DesktopPluginTarget, kind: "goal_control", goalAction: "resume" });
    expect(resumeResult).toMatchObject({ status: "accepted" });
    await waitFor(() => executionSummaries.at(-1)?.goal?.status === "active");
    expect(fake.sent.at(-1)).toEqual({ content: "/goal resume", options: { expandPromptTemplates: true } });

    // 未知模型必须失败而非静默
    const missing = await gateway.execute({ requestId: "ext-missing", target: target as DesktopPluginTarget, kind: "set_model", provider: "provider-z", modelId: "nope" });
    expect(missing).toMatchObject({ status: "failed", error: { code: "model_change_failed" } });

    // TUI → Host: 用户在 TUI 内切换模型后必须上报结构化事件
    fake.emit("model_select", {
      type: "model_select",
      model: { provider: "provider-b", id: "shared-id", name: "Model B", reasoning: false, input: ["text", "image"] },
      previousModel: undefined,
      source: "cycle",
    });
    await waitFor(() => received.some((model) => model.provider === "provider-b"));
    expect(received.at(-1)).toEqual({ provider: "provider-b", id: "shared-id", name: "Model B", reasoning: false, vision: true });
  });

  const run = (stopReasons: (AssistantMessage["stopReason"] | undefined)[], outcome: DesktopPluginSessionSummary["settledOutcome"], aborted = false) => (
    { stopReasons, outcome, aborted }
  );
  it.each([
    { name: "normal completion", runs: [run(["stop"], "succeeded")] },
    { name: "successful auto-retry", runs: [run(["error", "error", "stop"], "succeeded")] },
    { name: "retry exhaustion", runs: [run(["error", "error", "error"], "failed")] },
    { name: "retry backoff cancellation and later recovery", runs: [run(["error"], "aborted", true), run(["stop"], "succeeded")] },
    { name: "aborted final response", runs: [run(["aborted"], "aborted")] },
    { name: "abort without a response", runs: [run([undefined], "aborted", true)] },
    { name: "queued continuation", runs: [run(["stop", "stop"], "succeeded")] },
    { name: "no final response evidence", runs: [run([undefined], undefined)] },
  ])("projects the final Pi outcome through Broker: $name", async ({ runs }) => {
    const dir = await mkdtemp(join(tmpdir(), "maestro-ext-settled-"));
    const projection = new DesktopBrokerProjectedRegistry();
    const controller = new HostController({ listSessions: async () => [] }, new MaestroStateReader({ projectRoot: dir }), projection);
    const events: HostEvent[] = [];
    controller.onEvent((event) => events.push(event));
    const socketPath = join(dir, "plugin.sock");
    const hostSocket = join(dir, "host.sock");
    const secret = "test-secret";
    const broker = new DesktopBroker({ pluginSocketPath: socketPath, secret });
    const uplink = new DesktopBrokerHostIpc({
      socketPath: hostSocket, secret, projection,
      onProjection: (records) => controller.applyDesktopProjection(records),
    });
    const uplinkClient = new DesktopBrokerHostClient(broker, { socketPath: hostSocket, secret });
    const fake = fakePi({ models: [] });
    fake.ctx.sessionManager.getSessionFile = () => join(dir, "session.jsonl");
    createDesktopPluginExtension({ socketPath, secret })(fake.pi as never);
    const privateError = "Private provider error payload";
    try {
      await uplink.start();
      await broker.start();
      uplinkClient.start();
      await waitFor(() => projection.isValid);
      fake.emit("session_start", { type: "session_start", reason: "startup" });
      await waitFor(() => projection.list()[0]?.summary?.runtimeStatus === "idle");
      const target = projection.list()[0].target;
      let messageCount = 0;

      for (const { stopReasons, outcome, aborted } of runs) {
        events.length = 0;
        for (const stopReason of stopReasons) {
          fake.emit("agent_start", { type: "agent_start" });
          await waitFor(() => controller.directory.resolve(target)?.runtimeStatus === "running");
          expect(projection.resolve(target)?.summary).not.toHaveProperty("settledOutcome");
          const messages = [];
          if (stopReason !== undefined) {
            const message = { role: "assistant", stopReason, content: [], ...(stopReason === "error" ? { errorMessage: privateError } : {}) };
            messages.push(message);
            fake.emit("message_end", { type: "message_end", message });
            messageCount += 1;
            await waitFor(() => controller.directory.resolve(target)?.messageCount === messageCount);
          }
          fake.emit("agent_end", { type: "agent_end", messages });
          expect(getDesktopPluginRuntimeRecord()?.localStatus).toBe("running");
          expect(events.filter((event) => event.type === "notification_event" || event.type === "session_error")).toEqual([]);
        }

        const settled = { type: "agent_settled", aborted } satisfies AgentSettledEvent;
        fake.emit(settled.type, settled);
        await waitFor(() => controller.directory.resolve(target)?.runtimeStatus === "idle");
        const summary = projection.resolve(target)?.summary;
        expect(summary?.settledOutcome).toBe(outcome);
        const notifications = events.filter((event) => event.type === "notification_event");
        expect(notifications).toEqual(outcome === "aborted" ? [] : [expect.objectContaining({
          kind: outcome === "failed" ? "session_error" : "agent_settled", sessionId: target.sessionId, target,
        })]);
        expect(events.filter((event) => event.type === "session_error")).toEqual(outcome !== "failed" ? [] : [expect.objectContaining({
          sessionId: target.sessionId, target, error: { code: "model_error", source: "model", message: "桌面会话本轮执行失败" },
        })]);
        expect(getDesktopPluginRuntimeRecord()?.summary?.activeSince).toBeNull();
        expect(getDesktopPluginRuntimeRecord()?.summary).not.toHaveProperty("settledOutcome");
        expect(broker.registry.diagnosticSnapshot().registrations[0]?.summary).not.toHaveProperty("settledOutcome");
        expect(controller.getDesktopCurrentStatus(target).targets[0]?.summary).not.toHaveProperty("settledOutcome");
        expect(JSON.stringify(events)).not.toContain("settledOutcome");
        expect(JSON.stringify([summary, events])).not.toContain(privateError);
      }
    } finally {
      await fake.emitAsync("session_shutdown", { type: "session_shutdown" });
      uplinkClient.close();
      await uplink.close();
      await broker.close();
      await controller.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("publishes bounded same-process Todo, teammate, and background execution data", async () => {
    const dir = await mkdtemp(join(tmpdir(), "maestro-ext-execution-"));
    const providerKey = Symbol.for("pi-maestro.workspace-projection-providers.v1");
    const globals = globalThis as Record<symbol, unknown>;
    const previousProviders = globals[providerKey];
    globals[providerKey] = new Map([
      ["todo", {
        kind: "todo",
        snapshot: () => [{ kind: "todo", data: { id: "todo-1", subject: "Ship", status: "in_progress", updatedAt: 1, assigneeLabel: "root" } }],
      }],
    ]);
    const teammateKey = Symbol.for("pi-maestro-teammate.root-registry");
    const previousTeammate = globals[teammateKey];
    globals[teammateKey] = {
      currentWorkspaceId: "workspace-1",
      currentSessionId: "tui-session",
      currentSourceId: "source-1",
      sessionGeneration: 1,
    };
    try {
      const summaries: DesktopPluginExecutionSummary[] = [];
      const registry = new DesktopPluginRegistry();
      server = new DesktopPluginIpcServer({
        socketPath: join(dir, "plugin.sock"),
        secret: "test-secret",
        registry,
        supportedEvents: ["execution_summary"],
        onExecutionSummary: (_target, event) => { summaries.push(event.summary); },
      });
      await server.start();
      const fake = fakePi({ models: [] });
      createDesktopPluginExtension({ socketPath: join(dir, "plugin.sock"), secret: "test-secret" })(fake.pi as never);
      fake.emit("session_start", { type: "session_start", reason: "startup" });
      await waitFor(() => registry.list()[0]?.executionSummary?.todos[0]?.id === "todo-1");
      const initialRevision = registry.list()[0].executionSummary!.revision;
      fake.emitBus("teammate:started", {
        projection: { workspaceId: "workspace-1", sessionId: "tui-session", sourceId: "source-1", generation: 1 },
        correlationId: "agent-1", agent: "general", status: "running", name: "reviewer",
      });
      fake.emitBus("bash-bg:update", { jobs: [{ id: "job-1", command: "pnpm test", cwd: "/work/app", pid: 10, status: "running", startedAt: 1, updatedAt: 2, exitCode: null, outputTail: "", outputBytes: 0, logPath: "/tmp/job.log" }] });
      await waitFor(() => registry.list()[0]?.executionSummary?.teammate.agents[0]?.correlationId === "agent-1");
      await waitFor(() => registry.list()[0]?.executionSummary?.backgroundJobs[0]?.id === "job-1");
      const execution = registry.list()[0].executionSummary!;
      expect(execution.teammate).toMatchObject({ running: 1, total: 1 });
      expect(execution.backgroundJobs).toEqual([expect.objectContaining({ id: "job-1", status: "running", label: "pnpm test" })]);
      expect(summaries.some((summary) => summary.teammate.agents.some((agent) => agent.correlationId === "agent-1"))).toBe(true);
      expect(execution.revision).toBeGreaterThan(initialRevision);
      for (let index = 0; index < 70; index += 1) {
        fake.emitBus("teammate:started", {
          projection: { workspaceId: "workspace-1", sessionId: "tui-session", sourceId: "source-1", generation: 1 },
          correlationId: `agent-${index + 2}`, agent: "general", status: "running",
        });
      }
      await waitFor(() => registry.list()[0]?.executionSummary?.teammate.agents.at(-1)?.correlationId === "agent-71");
      expect(registry.list()[0]?.executionSummary?.teammate.total).toBe(64);
      const bounded = structuredClone(registry.list()[0].executionSummary!);
      fake.emitBus("teammate:started", {
        projection: { workspaceId: "workspace-2", sessionId: "sibling", sourceId: "source-2", generation: 1 },
        correlationId: "sibling-agent", agent: "general", status: "running",
      });
      expect(() => fake.emitBus("bash-bg:update", { jobs: [{ id: "bad", command: "bad", cwd: "/work/app", pid: 1, status: "running", startedAt: Number.MAX_VALUE, updatedAt: 1, exitCode: null, outputTail: "", outputBytes: 0, logPath: "/tmp/bad.log" }] })).not.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(registry.list()[0].executionSummary).toEqual(bounded);
      expect(registry.list()[0].executionSummary?.teammate.agents.some((agent) => agent.correlationId === "sibling-agent")).toBe(false);
      globals[teammateKey] = {
        currentWorkspaceId: "workspace-1",
        currentSessionId: "tui-session",
        currentSourceId: "source-2",
        sessionGeneration: 2,
      };
      fake.emitBus("teammate:started", {
        projection: { workspaceId: "workspace-1", sessionId: "tui-session", sourceId: "source-1", generation: 1 },
        correlationId: "old-fence-agent", agent: "general", status: "running",
      });
      fake.emitBus("maestro:todo-state-changed", { version: 1 });
      await waitFor(() => registry.list()[0]?.executionSummary?.teammate.total === 0);
      fake.emitBus("teammate:started", {
        projection: { workspaceId: "workspace-1", sessionId: "tui-session", sourceId: "source-2", generation: 2 },
        correlationId: "new-fence-agent", agent: "general", status: "running",
      });
      await waitFor(() => registry.list()[0]?.executionSummary?.teammate.agents[0]?.correlationId === "new-fence-agent");
    } finally {
      if (previousProviders === undefined) delete globals[providerKey];
      else globals[providerKey] = previousProviders;
      if (previousTeammate === undefined) delete globals[teammateKey];
      else globals[teammateKey] = previousTeammate;
    }
  });

  it("lists the bound model when Pi has no available or catalog snapshot", async () => {
    const dir = await mkdtemp(join(tmpdir(), "maestro-ext-model-fallback-"));
    const registry = new DesktopPluginRegistry();
    server = new DesktopPluginIpcServer({
      socketPath: join(dir, "plugin.sock"),
      secret: "test-secret",
      registry,
    });
    await server.start();

    const fake = fakePi({
      models: [],
      availableModels: [],
      model: { provider: "provider-live", id: "live-model", name: "Live model", reasoning: true, input: ["text", "image"] },
    });
    createDesktopPluginExtension({ socketPath: join(dir, "plugin.sock"), secret: "test-secret" })(fake.pi as never);
    fake.emit("session_start", { type: "session_start", reason: "startup" });

    await waitFor(() => registry.list().length > 0);
    await expect(new DesktopControlGatewayService(registry).query(registry.list()[0].target, "list_models")).resolves.toEqual([
      { provider: "provider-live", id: "live-model", name: "Live model", reasoning: true, vision: true },
    ]);
  });

  it("shuts down an in-flight connection setup without creating a zombie client", async () => {
    const dir = await mkdtemp(join(tmpdir(), "maestro-ext-shutdown-connect-"));
    const registry = new DesktopPluginRegistry();
    server = new DesktopPluginIpcServer({
      socketPath: join(dir, "plugin.sock"),
      secret: "test-secret",
      registry,
    });
    await server.start();

    const fake = fakePi({ models: [] });
    createDesktopPluginExtension({ socketPath: join(dir, "plugin.sock"), secret: "test-secret" })(fake.pi as never);
    fake.emit("session_start", { type: "session_start", reason: "startup" });
    await fake.emitAsync("session_shutdown", { type: "session_shutdown" });

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(registry.list()).toHaveLength(0);
  });

  it("does not let an old connection attempt take over a restarted session", async () => {
    const dir = await mkdtemp(join(tmpdir(), "maestro-ext-restart-connect-"));
    const socketPath = join(dir, "plugin.sock");
    const registry = new DesktopPluginRegistry();
    server = new DesktopPluginIpcServer({ socketPath, secret: "test-secret", registry });
    await server.start();

    const fake = fakePi({ models: [] });
    createDesktopPluginExtension({ socketPath, secret: "test-secret" })(fake.pi as never);
    fake.emit("session_start", { type: "session_start", reason: "startup" });
    const shutdown = fake.emitAsync("session_shutdown", { type: "session_shutdown" });
    fake.setSessionId("restarted-session");
    fake.emit("session_start", { type: "session_start", reason: "switch" });
    await shutdown;

    await waitFor(() => registry.list().length === 1);
    const target = registry.list()[0].target as DesktopPluginTarget;
    expect(target.sessionId).toBe("restarted-session");
    expect(registry.list()[0].sessionFile).toBe("/sessions/restarted-session.jsonl");
    const gateway = new DesktopControlGatewayService(registry);
    await expect(gateway.execute({ requestId: "restart-prompt", target, kind: "prompt", message: "hello" }))
      .resolves.toMatchObject({ status: "accepted" });
    expect(fake.sent).toHaveLength(1);

    await fake.emitAsync("session_shutdown", { type: "session_shutdown" });
    await waitFor(() => registry.list().length === 0);
  });

  it("collects root Todo state from the durable session snapshot", async () => {
    const dir = await mkdtemp(join(tmpdir(), "maestro-ext-root-todo-"));
    const registry = new DesktopPluginRegistry();
    server = new DesktopPluginIpcServer({
      socketPath: join(dir, "plugin.sock"),
      secret: "test-secret",
      registry,
      supportedEvents: ["execution_summary"],
    });
    await server.start();
    const fake = fakePi({
      models: [],
      entries: [{ type: "custom", customType: "todo-state", data: { version: 8, tasks: { "todo-root": { id: "todo-root", subject: "Root task", status: "pending", updatedAt: 10, assignee: { label: "root" } } } } }],
    });
    createDesktopPluginExtension({ socketPath: join(dir, "plugin.sock"), secret: "test-secret" })(fake.pi as never);
    fake.emit("session_start", { type: "session_start", reason: "startup" });
    await waitFor(() => registry.list()[0]?.executionSummary?.todos[0]?.id === "todo-root");
    expect(registry.list()[0]?.executionSummary?.todos).toEqual([{ id: "todo-root", subject: "Root task", status: "pending", updatedAt: 10, assigneeLabel: "root", durationMs: 0 }]);
  });

  it("reports complete Todo counts and keeps unfinished items inside the capped window", async () => {
    const dir = await mkdtemp(join(tmpdir(), "maestro-ext-todo-counts-"));
    const registry = new DesktopPluginRegistry();
    server = new DesktopPluginIpcServer({
      socketPath: join(dir, "plugin.sock"),
      secret: "test-secret",
      registry,
      supportedEvents: ["execution_summary"],
    });
    await server.start();
    // 40 completed Todos inserted before 3 unfinished ones: the 32-item protocol
    // window used to expose only completed items and report 32/32.
    const tasks: Record<string, unknown> = {};
    for (let index = 0; index < 40; index += 1) {
      tasks[`done-${index}`] = { id: `done-${index}`, subject: `Done ${index}`, status: "completed", updatedAt: index };
    }
    tasks["open-1"] = { id: "open-1", subject: "Still pending", status: "pending", updatedAt: 100 };
    tasks["open-2"] = { id: "open-2", subject: "Still blocked", status: "blocked", updatedAt: 101 };
    const fake = fakePi({ models: [], entries: [{ type: "custom", customType: "todo-state", data: { version: 8, tasks } }] });
    createDesktopPluginExtension({ socketPath: join(dir, "plugin.sock"), secret: "test-secret" })(fake.pi as never);
    fake.emit("session_start", { type: "session_start", reason: "startup" });
    await waitFor(() => registry.list()[0]?.executionSummary?.todos.length === 32);
    const summary = registry.list()[0]?.executionSummary;
    expect(summary?.todoCounts).toEqual({ done: 40, total: 42 });
    expect(summary?.todos.slice(0, 2).map((todo) => todo.id)).toEqual(["open-1", "open-2"]);
  });

  it("folds every todo-content entry into summary and active duration", async () => {    const dir = await mkdtemp(join(tmpdir(), "maestro-ext-todo-content-"));
    const registry = new DesktopPluginRegistry();
    server = new DesktopPluginIpcServer({ socketPath: join(dir, "plugin.sock"), secret: "test-secret", registry, supportedEvents: ["execution_summary"] });
    await server.start();
    const contentEntry = (id: string, contents: Record<string, unknown>) => ({ type: "custom", id, customType: "todo-content", data: { version: 1, contents } });
    const fake = fakePi({
      models: [],
      entries: [
        contentEntry("content-1", { refA: { description: "first description" }, refB: { description: "second description" } }),
        contentEntry("content-2", { refA: { summary: "done and verified" } }),
        contentEntry("content-3", { refB: { summary: "shipped" } }),
        {
          type: "custom",
          customType: "todo-state",
          data: {
            version: 8,
            tasks: {
              a: { id: "a", subject: "Task A", status: "completed", updatedAt: 20, completedAt: 20, activeDurationMs: 90000, contentRef: "refA" },
              b: { id: "b", subject: "Task B", status: "completed", updatedAt: 10, completedAt: 10, activeDurationMs: 30000, contentRef: "refB" },
              c: { id: "c", subject: "Task C", status: "pending", updatedAt: 30 },
            },
          },
        },
      ],
    });
    createDesktopPluginExtension({ socketPath: join(dir, "plugin.sock"), secret: "test-secret" })(fake.pi as never);
    fake.emit("session_start", { type: "session_start", reason: "startup" });
    await waitFor(() => registry.list()[0]?.executionSummary?.todos.length === 3);
    // Unfinished Todos are ordered first so the protocol window always exposes work still to do.
    expect(registry.list()[0].executionSummary?.todos).toEqual([
      { id: "c", subject: "Task C", status: "pending", updatedAt: 30, durationMs: 0 },
      { id: "a", subject: "Task A", status: "completed", updatedAt: 20, completedAt: 20, summary: "done and verified", description: "first description", durationMs: 90000 },
      { id: "b", subject: "Task B", status: "completed", updatedAt: 10, completedAt: 10, summary: "shipped", description: "second description", durationMs: 30000 },
    ]);

    // An unrelated session with the same entry count and lastId must never adopt the cached content.
    fake.setSessionEntries([
      contentEntry("content-1", { refA: { description: "session-two description" } }),
      contentEntry("content-2", { refA: { summary: "session-two summary" } }),
      contentEntry("content-3", {}),
      {
        type: "custom",
        customType: "todo-state",
        data: {
          version: 8,
          tasks: {
            a: { id: "a", subject: "Task A2", status: "completed", updatedAt: 5, contentRef: "refA" },
          },
        },
      },
    ]);
    fake.emit("turn_end", { type: "turn_end" });
    await waitFor(() => registry.list()[0]?.executionSummary?.todos[0]?.subject === "Task A2");
    expect(registry.list()[0].executionSummary?.todos[0]).toMatchObject({
      subject: "Task A2",
      summary: "session-two summary",
      description: "session-two description",
    });
  });

  it("projects the latest live Goal and hides finished or cleared Goals", async () => {
    const dir = await mkdtemp(join(tmpdir(), "maestro-ext-goal-"));
    const registry = new DesktopPluginRegistry();
    server = new DesktopPluginIpcServer({
      socketPath: join(dir, "plugin.sock"),
      secret: "test-secret",
      registry,
      supportedEvents: ["execution_summary"],
    });
    await server.start();
    const activeGoal = {
      id: "goal-1",
      text: "Ship the release",
      status: "active",
      iteration: 3,
      tokensUsed: 45000,
      tokenBudget: 100000,
      timeUsedSeconds: 7500,
      pauseReason: "verification",
      verificationFailures: 2,
      acceptance: ["pnpm test", 42, "git diff --check"],
      baselineTokens: 72779362,
      supersededByGoalId: "older-goal",
    };
    const goalEntry = (goal: unknown) => ({ type: "custom", customType: "goal-state", data: { version: 2, goal } });
    const fake = fakePi({
      models: [],
      entries: [goalEntry({ ...activeGoal, status: "done" }), goalEntry(activeGoal)],
    });
    createDesktopPluginExtension({ socketPath: join(dir, "plugin.sock"), secret: "test-secret" })(fake.pi as never);
    fake.emit("session_start", { type: "session_start", reason: "startup" });
    await waitFor(() => registry.list()[0]?.executionSummary?.goal?.text === "Ship the release");
    const goal = registry.list()[0].executionSummary!.goal!;
    expect(goal).toEqual({
      id: "goal-1",
      text: "Ship the release",
      status: "active",
      iteration: 3,
      tokensUsed: 45000,
      tokenBudget: 100000,
      timeUsedSeconds: 7500,
      pauseReason: "verification",
      verificationFailures: 2,
      acceptance: ["pnpm test", "git diff --check"],
    });
    expect(registry.list()[0].executionSummary?.todos).toEqual([]);

    // A malformed Todo projection must not suppress an otherwise valid Goal.
    fake.setSessionEntries([
      { type: "custom", customType: "todo-state", data: { version: 8, tasks: { broken: { id: "broken", status: "pending", updatedAt: 1 } } } },
      goalEntry({ ...activeGoal, text: "Ship v2" }),
    ]);
    fake.emit("turn_end", { type: "turn_end" });
    await waitFor(() => registry.list()[0]?.executionSummary?.goal?.text === "Ship v2");
    expect(registry.list()[0].executionSummary?.todos).toEqual([]);

    fake.setSessionEntries([goalEntry({ ...activeGoal, text: "x".repeat(700) })]);
    fake.emit("turn_end", { type: "turn_end" });
    await waitFor(() => registry.list()[0]?.executionSummary?.goal?.text.length === 512);

    fake.setSessionEntries([goalEntry(activeGoal), goalEntry(null)]);
    fake.emit("turn_end", { type: "turn_end" });
    await waitFor(() => registry.list()[0]?.executionSummary?.goal === undefined);

    fake.setSessionEntries([goalEntry({ ...activeGoal, text: "Ship v3" })]);
    fake.emit("turn_end", { type: "turn_end" });
    await waitFor(() => registry.list()[0]?.executionSummary?.goal?.text === "Ship v3");
    fake.setSessionEntries([goalEntry({ ...activeGoal, status: "done" })]);
    fake.emit("turn_end", { type: "turn_end" });
    await waitFor(() => registry.list()[0]?.executionSummary?.goal === undefined);
  });

  it("projects only the latest Loop snapshot with a whitelisted shape", async () => {
    const dir = await mkdtemp(join(tmpdir(), "maestro-ext-loop-"));
    const registry = new DesktopPluginRegistry();
    server = new DesktopPluginIpcServer({
      socketPath: join(dir, "plugin.sock"),
      secret: "test-secret",
      registry,
      supportedEvents: ["execution_summary"],
    });
    await server.start();
    const loopEntry = (loops: unknown[]) => ({ type: "custom", customType: "loop-state", data: { loops, updatedAt: 1 } });
    const liveLoop = {
      id: "loop-1",
      kind: "prompt",
      task: "watch CI",
      status: "scheduled",
      runCount: 3,
      maxRuns: 10,
      intervalMs: 300000,
      createdAt: 1,
      cwd: "/work/app",
    };
    const fake = fakePi({
      models: [],
      entries: [
        loopEntry([{ ...liveLoop, id: "stale", task: "stale snapshot", status: "running" }]),
        loopEntry([liveLoop, { id: "broken", task: "missing status", runCount: 1, maxRuns: 2 }]),
      ],
    });
    createDesktopPluginExtension({ socketPath: join(dir, "plugin.sock"), secret: "test-secret" })(fake.pi as never);
    fake.emit("session_start", { type: "session_start", reason: "startup" });
    await waitFor(() => registry.list()[0]?.executionSummary?.loop?.length === 1);
    expect(registry.list()[0].executionSummary?.loop).toEqual([{
      id: "loop-1",
      kind: "prompt",
      task: "watch CI",
      status: "scheduled",
      runCount: 3,
      maxRuns: 10,
      intervalMs: 300000,
    }]);

    fake.setSessionEntries([loopEntry([liveLoop]), loopEntry([])]);
    fake.emitBus("loop:update", { jobs: [] });
    await waitFor(() => registry.list()[0]?.executionSummary?.loop === undefined);
  });

  it("publishes an empty root Todo summary when no durable Todo state exists", async () => {    const dir = await mkdtemp(join(tmpdir(), "maestro-ext-empty-todo-"));
    const registry = new DesktopPluginRegistry();
    server = new DesktopPluginIpcServer({ socketPath: join(dir, "plugin.sock"), secret: "test-secret", registry, supportedEvents: ["execution_summary"] });
    await server.start();
    const fake = fakePi({ models: [], entries: [] });
    createDesktopPluginExtension({ socketPath: join(dir, "plugin.sock"), secret: "test-secret" })(fake.pi as never);
    fake.emit("session_start", { type: "session_start", reason: "startup" });
    await waitFor(() => registry.list()[0]?.executionSummary?.todos.length === 0);
    expect(registry.list()[0]?.executionSummary?.todos).toEqual([]);
  });
  it("publishes Pi 1.0 session usage from existing and completed assistant entries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "maestro-ext-usage-"));
    const registry = new DesktopPluginRegistry();
    server = new DesktopPluginIpcServer({
      socketPath: join(dir, "plugin.sock"),
      secret: "test-secret",
      registry,
      supportedEvents: ["session_summary"],
    });
    await server.start();
    const fake = fakePi({
      models: [],
      entries: [{
        type: "custom",
        id: "assistant-1",
        customType: "diagnostic",
      }, {
        type: "message",
        id: "assistant-1",
        message: {
          role: "assistant",
          usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 5, totalTokens: 155, cost: { total: 0.4 } },
        },
      }],
    });
    createDesktopPluginExtension({ socketPath: join(dir, "plugin.sock"), secret: "test-secret" })(fake.pi as never);
    fake.emit("session_start", { type: "session_start", reason: "startup" });
    await waitFor(() => registry.list()[0]?.summary?.usage?.totalTokens === 155);

    fake.emit("message_end", {
      type: "message_end",
      message: {
        role: "assistant",
        usage: { input: 200, output: 40, cacheRead: 60, cacheWrite: 10, totalTokens: 310, cost: { total: 0.6 } },
      },
    });
    await waitFor(() => registry.list()[0]?.summary?.usage?.totalTokens === 465);
    expect(registry.list()[0]?.summary?.usage).toEqual({
      input: 300,
      output: 60,
      cacheRead: 90,
      cacheWrite: 15,
      totalTokens: 465,
      cost: 1,
    });
  });

  it("reports only actual TUI input through UDS without inheriting it on a session switch", async () => {
    const dir = await mkdtemp(join(tmpdir(), "maestro-ext-input-"));
    const socketPath = join(dir, "plugin.sock");
    const registry = new DesktopPluginRegistry({ filePath: join(dir, "diagnostic.json") });
    const received: string[] = [];
    server = new DesktopPluginIpcServer({
      socketPath, secret: "test-secret", registry, supportedEvents: ["session_summary"],
      onSessionSummary: (_target, event) => { if (event.summary.desktopInputAt) received.push(event.summary.desktopInputAt); },
    });
    await server.start();
    const at = "2026-01-01T00:00:00.000Z";
    const fake = fakePi({ mode: "tui", models: [], entries: [
      { type: "message", timestamp: at, message: { role: "user", content: "previous prompt" } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "previous answer" }] } },
      { type: "message", message: { role: "toolResult", content: "never a preview" } },
    ] });
    createDesktopPluginExtension({ socketPath, secret: "test-secret" })(fake.pi as never);
    try {
      fake.emit("session_start", { type: "session_start", reason: "startup" });
      await waitFor(() => registry.list()[0]?.summary?.lastMessage === "previous answer");
      const target = registry.list()[0]!.target;
      const summary = () => registry.resolve(target)?.summary;
      expect(summary()).toMatchObject({ lastMessage: "previous answer", lastUserMessageAt: at });
      expect(summary()).not.toHaveProperty("desktopInputAt");
      expect(registry.diagnosticSnapshot().registrations[0]?.summary).not.toHaveProperty("lastMessage");

      const gateway = new DesktopControlGatewayService(registry);
      await expect(gateway.execute({ requestId: "phone", target, kind: "prompt", message: "sent by phone" })).resolves.toMatchObject({ status: "accepted" });
      expect(fake.sent.at(-1)?.content).toBe("sent by phone");
      for (const source of ["extension", "interactive", "rpc"]) fake.emit("input", { type: "input", source, text: "not terminal input" });
      fake.emit("agent_start", { type: "agent_start" });
      const sentAt = Date.parse("2026-01-02T00:00:00.000Z");
      fake.emit("message_end", { type: "message_end", message: { role: "user", timestamp: sentAt, content: "sent by phone" } });
      await waitFor(() => summary()?.lastMessage === "sent by phone");
      expect(summary()).toMatchObject({ lastUserMessageAt: new Date(sentAt).toISOString() });
      for (const control of ["\x04", "\x1b[I", "\x1b[6;12;8t", "\x1b[97;1:3u", "\x1b[200~pasted\x1b[201~"]) {
        expect(fake.terminalInput(control)).toEqual([undefined]);
      }
      expect(getDesktopPluginRuntimeRecord()?.summary).not.toHaveProperty("desktopInputAt");
      expect(received).toEqual([]);

      const previousActivity = summary()?.lastActivityAt;
      const before = Date.now();
      expect(fake.terminalInput("\x1b[97;1u")).toEqual([undefined]);
      await waitFor(() => received.length === 1);
      const inputAt = received[0]!;
      expect(Date.parse(inputAt)).toBeGreaterThanOrEqual(before);
      expect(summary()).toMatchObject({ desktopInputAt: inputAt, lastActivityAt: previousActivity, lastMessage: "sent by phone" });

      fake.terminalInput("中");
      const text = "👋".repeat(200);
      fake.emit("message_end", { type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "private" }, { type: "text", text }] } });
      await waitFor(() => summary()?.lastMessage === text.slice(0, 256));
      expect(summary()).toMatchObject({ lastUserMessageAt: new Date(sentAt).toISOString() });
      expect(Date.parse(summary()?.desktopInputAt ?? "")).toBeGreaterThanOrEqual(Date.parse(inputAt));
      const lastInput = summary()?.desktopInputAt;
      fake.emit("agent_settled", { type: "agent_settled" });
      await waitFor(() => summary()?.runtimeStatus === "idle");
      expect(summary()?.desktopInputAt).toBe(lastInput);

      const staleListener = [...fake.terminalListeners][0]!;
      fake.terminalInput("x");
      fake.setSessionEntries([]);
      fake.emit("session_start", { type: "session_start", reason: "switch" });
      staleListener("x");
      await waitFor(() => registry.list().some((row) => row.target.processGeneration !== target.processGeneration && row.summary !== undefined));
      const next = registry.list().find((row) => row.target.processGeneration !== target.processGeneration);
      expect(next?.target.sessionId).toBe(target.sessionId);
      expect(next?.summary).not.toHaveProperty("desktopInputAt");
      expect(next?.summary).not.toHaveProperty("lastMessage");
      expect(next?.summary).not.toHaveProperty("lastUserMessageAt");
      expect(fake.terminalListeners.size).toBe(1);
    } finally {
      await fake.emitAsync("session_shutdown", { type: "session_shutdown" });
      expect(fake.terminalListeners.size).toBe(0);
      await server.close();
      server = undefined;
      await registry.closeStore();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not synthesize a legacy runtime event for terminal typing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "maestro-ext-legacy-input-"));
    const socketPath = join(dir, "plugin.sock");
    const registry = new DesktopPluginRegistry();
    const statuses: DesktopPluginRuntimeStatus[] = [];
    server = new DesktopPluginIpcServer({
      socketPath, secret: "test-secret", registry, supportedEvents: ["runtime_status"],
      onRuntimeStatus: (_target, event) => { statuses.push(event.runtimeStatus); },
    });
    await server.start();
    const fake = fakePi({ mode: "tui", models: [] });
    createDesktopPluginExtension({ socketPath, secret: "test-secret" })(fake.pi as never);
    try {
      fake.emit("session_start", { type: "session_start", reason: "startup" });
      await waitFor(() => statuses.length === 1);
      fake.terminalInput("x");
      fake.emit("agent_start", { type: "agent_start" });
      await waitFor(() => statuses.includes("running"));
      expect(statuses).toEqual(["idle", "running"]);
      expect(registry.list()[0]?.summary).toBeUndefined();
    } finally {
      await fake.emitAsync("session_shutdown", { type: "session_shutdown" });
      await server.close();
      server = undefined;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reconnects and re-reports current model, thinking level, and execution summary after the socket drops", async () => {
    const providerKey = Symbol.for("pi-maestro.workspace-projection-providers.v1");
    const globals = globalThis as Record<symbol, unknown>;
    const previousProviders = globals[providerKey];
    globals[providerKey] = new Map([["todo", { kind: "todo", snapshot: () => [{ kind: "todo", data: { id: "todo-reconnect", subject: "Reconnect", status: "pending", updatedAt: 1 } }] }]]);
    const dir = await mkdtemp(join(tmpdir(), "maestro-ext-reconnect-"));
    const socketPath = join(dir, "plugin.sock");
    const registry = new DesktopPluginRegistry();
    const received: DesktopPluginModel[] = [];
    const thinkingLevels: string[] = [];
    server = new DesktopPluginIpcServer({
      socketPath,
      secret: "test-secret",
      registry,
      supportedEvents: ["thinking_level_select", "execution_summary"],
      onModelSelect: (_target, event) => { received.push(event.model); },
      onThinkingLevelSelect: (_target, event) => { thinkingLevels.push(event.level); },
    });
    await server.start();

    const fake = fakePi({ models: [] });
    const extension = createDesktopPluginExtension({ socketPath, secret: "test-secret" });
    extension(fake.pi as never);
    fake.emit("session_start", { type: "session_start", reason: "startup" });
    await waitFor(() => registry.list().length > 0);
    const target = registry.list()[0].target;

    // 重连后必须重发当前模型，否则 Host 会一直显示旧模型
    fake.emit("model_select", {
      type: "model_select",
      model: { provider: "provider-c", id: "model-c", name: "Model C", reasoning: false, input: ["text"] },
      previousModel: undefined,
      source: "set",
    });
    await waitFor(() => received.length > 0);
    fake.pi.setThinkingLevel("xhigh");
    await waitFor(() => thinkingLevels.at(-1) === "xhigh");
    const thinkingReportsBeforeReconnect = thinkingLevels.filter((level) => level === "xhigh").length;
    await waitFor(() => registry.list()[0]?.executionSummary?.todos[0]?.id === "todo-reconnect");

    await server.close();
    server = undefined;
    await waitFor(() => registry.list().length === 0);

    const restarted = new DesktopPluginIpcServer({
      socketPath,
      secret: "test-secret",
      registry,
      supportedEvents: ["thinking_level_select", "execution_summary"],
      onModelSelect: (_target, event) => { received.push(event.model); },
      onThinkingLevelSelect: (_target, event) => { thinkingLevels.push(event.level); },
    });
    server = restarted;
    await restarted.start();

    await waitFor(() => received.some((model) => model.id === "model-c") && restarted.registry.list().length > 0);
    await waitFor(() => thinkingLevels.filter((level) => level === "xhigh").length > thinkingReportsBeforeReconnect);
    await waitFor(() => restarted.registry.list()[0]?.executionSummary?.todos[0]?.id === "todo-reconnect");
    expect(restarted.registry.hasCapability(target as DesktopPluginTarget, "set_model")).toBe(true);
    if (previousProviders === undefined) delete globals[providerKey];
    else globals[providerKey] = previousProviders;
  });

  it("keeps active and queued peer requests blocked after the IPC socket disconnects", async () => {
    const dir = await mkdtemp(join(tmpdir(), "maestro-ext-peer-disconnect-"));
    const socketPath = join(dir, "plugin.sock");
    const registry = new DesktopPluginRegistry();
    server = new DesktopPluginIpcServer({
      socketPath, secret: "test-secret", registry,
      onPeerRequest: (_source, request, reply) => reply({ type: "desktop_peer_result", requestId: request.requestId, status: "listed", peers: [] }),
    });
    await server.start();
    const fake = fakePi({ models: [] });
    createDesktopPluginExtension({ socketPath, secret: "test-secret" })(fake.pi as never);
    fake.emit("session_start", { type: "session_start", reason: "startup" });
    try {
      await waitFor(() => registry.list().length > 0);
      const registration = registry.list()[0]!;
      const source = { ...registration.target, sessionId: "unremembered-disconnect-source", endpointId: "source-endpoint" };
      for (const deliveryId of ["active-peer", "queued-peer"]) {
        const receipt = await registration.transport.deliverPeerMessage!({
          type: "desktop_peer_delivery", requestId: `request-${deliveryId}`, deliveryId,
          source, target: registration.target, deadlineAt: Date.now() + 30_000, message: "requires local approval",
        }, new AbortController().signal);
        expect(receipt).toBe("accepted");
      }
      fake.emit("message_start", { type: "message_start", message: { role: "custom", ...fake.customMessages[0] } });
      await server.close();
      server = undefined;
      await waitFor(() => getDesktopPluginRuntimeRecord()?.pluginBroker === "disconnected");
      const gate = fake.handlers.get("tool_call")?.[0];
      expect(gate).toBeDefined();
      const context = { ui: { confirm: async () => true } };
      expect(await gate!({ toolName: "read", toolCallId: "active-after-disconnect", input: {} }, context)).toMatchObject({ block: true });
      fake.emit("agent_end", { type: "agent_end", messages: [] });
      fake.emit("agent_settled", { type: "agent_settled" });
      fake.emit("message_start", { type: "message_start", message: { role: "custom", ...fake.customMessages[1] } });
      expect(await gate!({ toolName: "read", toolCallId: "queued-after-disconnect", input: {} }, context)).toMatchObject({ block: true });
    } finally {
      await fake.emitAsync("session_shutdown", { type: "session_shutdown" });
    }
  });

  it("always asks Pi to queue prompt as steer so streaming never drops it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "maestro-ext-deliver-"));
    const registry = new DesktopPluginRegistry();
    const runtimeStatuses: DesktopPluginRuntimeStatus[] = [];
    server = new DesktopPluginIpcServer({
      socketPath: join(dir, "plugin.sock"),
      secret: "test-secret",
      registry,
      supportedEvents: ["runtime_status"],
      onRuntimeStatus: (_target, event) => { runtimeStatuses.push(event.runtimeStatus); },
    });
    await server.start();

    const fake = fakePi({ models: [] });
    const extension = createDesktopPluginExtension({ socketPath: join(dir, "plugin.sock"), secret: "test-secret" });
    extension(fake.pi as never);
    fake.emit("session_start", { type: "session_start", reason: "startup" });
    await waitFor(() => registry.list().length > 0);
    const target = registry.list()[0].target as DesktopPluginTarget;

    // Pi 仅在 AgentSession 处于 streaming 时读取 deliverAs；因此传 steer 使空闲=新轮次、
    // 流式中=入队 steer，与 host 侧「streaming 自动降级为 steer」语义一致。
    const gateway = new DesktopControlGatewayService(registry);
    // `sendUserMessage` 是 fire-and-forget；`accepted` 只表示 Pi 接受异步处理请求。
    // 只有 agent_start/agent_settled 事件才能建立最终的 running/idle 生命周期证据。
    await expect(gateway.execute({ requestId: "d1", target, kind: "prompt", message: "hello" })).resolves.toMatchObject({ status: "accepted" });
    expect(fake.sent.at(-1)?.options).toEqual({ deliverAs: "steer" });

    // 以 "/" 开头的消息仍是合法消息（sendUserMessage 绕过扩展命令解析），不得被预检拦截。
    await expect(gateway.execute({ requestId: "d2", target, kind: "prompt", message: "/skill:foo bar" })).resolves.toMatchObject({ status: "accepted" });
    expect(fake.sent.at(-1)?.options).toEqual({ deliverAs: "steer" });

    expect(fake.sent).toHaveLength(2);

    // `accepted` 后由真实 runtime 生命周期确认，驱动 Mobile 的 running/idle 投影。
    fake.emit("agent_start", { type: "agent_start" });
    await waitFor(() => runtimeStatuses.at(-1) === "running");
    fake.emit("agent_end", { type: "agent_end", messages: [] });
    fake.emit("agent_settled", { type: "agent_settled" });
    await waitFor(() => runtimeStatuses.at(-1) === "idle");
  });

  it("reports delivery_failed instead of a silent observed when delivery is impossible", async () => {
    const dispatch = async (
      dir: string,
      fake: ReturnType<typeof fakePi>,
    ): Promise<{ status: string; error?: { code?: string; message?: string } }> => {
      const socketPath = join(dir, "plugin.sock");
      const registry = new DesktopPluginRegistry();
      const scenarioServer = new DesktopPluginIpcServer({ socketPath, secret: "test-secret", registry });
      await scenarioServer.start();
      const extension = createDesktopPluginExtension({ socketPath, secret: "test-secret" });
      extension(fake.pi as never);
      fake.emit("session_start", { type: "session_start", reason: "startup" });
      await waitFor(() => registry.list().length > 0);
      const target = registry.list()[0].target as DesktopPluginTarget;
      const gateway = new DesktopControlGatewayService(registry);
      const result = await gateway.execute({ requestId: `fail-${dir}`, target, kind: "prompt", message: "hello" });
      await scenarioServer.close();
      return result as { status: string; error?: { code?: string; message?: string } };
    };

    const noModelDir = await mkdtemp(join(tmpdir(), "maestro-ext-nomodel-"));
    const noModel = fakePi({ models: [], model: null });
    const noModelResult = await dispatch(noModelDir, noModel);
    expect(noModelResult.status).toBe("failed");
    // code 是稳定的可判别码；具体原因走 message，便于诊断而不破坏机器可读性。
    expect(noModelResult.error?.code).toBe("delivery_failed");
    expect(noModelResult.error?.message).toBe("no_model_selected");
    expect(noModel.sent).toHaveLength(0);

    const noAuthDir = await mkdtemp(join(tmpdir(), "maestro-ext-noauth-"));
    const noAuth = fakePi({ models: [], configuredAuth: false });
    const noAuthResult = await dispatch(noAuthDir, noAuth);
    expect(noAuthResult.status).toBe("failed");
    expect(noAuthResult.error?.code).toBe("delivery_failed");
    expect(noAuthResult.error?.message).toBe("missing_model_auth");
    expect(noAuth.sent).toHaveLength(0);
  });
});
