import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { MobileHostServer } from "../src/server/mobile-host-server.js";
import { HostController } from "../src/host-controller.js";
import { MaestroStateReader } from "../src/maestro-state.js";
import { mkdir, rm, writeFile, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { createMobileClient, type WebSocketLike } from "@maestro-mobile/mobile-sdk";
import { MOBILE_SDK_VERSION } from "@maestro-mobile/mobile-sdk/protocol";

/** 版本断言必须跟 package.json 走：硬编码会在每次发版后失效（CI 构建即此失败）。 */
const HOST_VERSION = (JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

function sessionCatalog() {
  return { listSessions: async () => [] };
}

function protocolHello() {
  return {
    type: "protocol_hello" as const,
    protocolVersion: 2 as const,
    clientVersion: "test",
    capabilities: ["session_control", "monitor_read", "session_filter", "extension_ui", "desktop_plugin_control", "herdr_launch", "herdr_settings", "herdr_session_close"] as const,
    requestId: `hello-${randomUUID()}`,
  };
}

async function connectV2(url: string): Promise<WebSocket> {
  const ws = new WebSocket(`${url}/ws`);
  await new Promise<void>((resolve, reject) => {
    const onMessage = (data: WebSocket.RawData) => {
      const frame = JSON.parse(data.toString()) as { type?: string };
      if (frame.type !== "protocol_ready") return;
      ws.off("message", onMessage);
      resolve();
    };
    ws.on("message", onMessage);
    ws.once("error", reject);
    ws.once("open", () => ws.send(JSON.stringify(protocolHello())));
  });
  return ws;
}

async function exchangeHello(url: string, hello: object): Promise<{ ws: WebSocket; frame: Record<string, unknown> }> {
  const ws = new WebSocket(`${url}/ws`);
  const frame = await new Promise<Record<string, unknown>>((resolve, reject) => {
    const onMessage = (data: WebSocket.RawData) => {
      const value = JSON.parse(data.toString()) as Record<string, unknown>;
      if (value.type !== "protocol_ready" && value.type !== "protocol_error") return;
      ws.off("message", onMessage);
      resolve(value);
    };
    ws.on("message", onMessage);
    ws.once("error", reject);
    ws.once("open", () => ws.send(JSON.stringify(hello)));
  });
  return { ws, frame };
}

function createSdkSocket(url: string): WebSocketLike {
  const socket = new WebSocket(url);
  const adapter: WebSocketLike = {
    get readyState() { return socket.readyState; },
    send: (data) => socket.send(data),
    close: () => socket.close(),
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  socket.on("open", () => adapter.onopen?.());
  socket.on("message", (data) => adapter.onmessage?.({ data: data.toString() }));
  socket.on("close", () => adapter.onclose?.());
  socket.on("error", () => adapter.onerror?.());
  return adapter;
}



async function createTestServer(token?: string, options: ConstructorParameters<typeof MobileHostServer>[1] = {}) {
  const tmpDir = join(tmpdir(), `maestro-server-test-${randomUUID()}`);
  await mkdir(tmpDir, { recursive: true });
  const reader = new MaestroStateReader({ projectRoot: tmpDir });
  const controller = new HostController(sessionCatalog(), reader);
  const server = new MobileHostServer(controller, { ...(token ? { token } : {}), ...options });
  await server.listen(0, "127.0.0.1");
  const port = server.address().port;
  return { tmpDir, controller, server, port, url: `http://127.0.0.1:${port}` };
}

describe("MobileHostServer", () => {
  let ctx: Awaited<ReturnType<typeof createTestServer>>;

  beforeEach(async () => {
    ctx = await createTestServer();
  });

  afterEach(async () => {
    await ctx.server.close();
    await ctx.controller.dispose();
    await rm(ctx.tmpDir, { recursive: true, force: true });
  });

  it("serves /api/herdr-favorites and rejects unsafe paths", async () => {
    const normalized = await realpath(ctx.tmpDir);
    const add = await fetch(`${ctx.url}/api/herdr-favorites`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ addFavorite: ctx.tmpDir }),
    });
    expect(add.status).toBe(200);
    expect(((await add.json()) as { favorites: string[] }).favorites).toEqual([normalized]);

    const reorder = await fetch(`${ctx.url}/api/herdr-favorites`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reorderFavorites: [normalized] }),
    });
    expect(reorder.status).toBe(200);

    const unsafe = await fetch(`${ctx.url}/api/herdr-favorites`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ addFavorite: "/definitely/not/a/directory" }),
    });
    expect(unsafe.status).toBe(400);

    // 回归：reorderFavorites 的路径校验是异步的，必须真被 await 后才拒绝（旧实现用 every 把 Promise 当真值）。
    const unsafeReorder = await fetch(`${ctx.url}/api/herdr-favorites`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reorderFavorites: [normalized, "/definitely/not/a/directory"] }),
    });
    expect(unsafeReorder.status).toBe(400);

    const list = await fetch(`${ctx.url}/api/herdr-favorites`);
    expect(((await list.json()) as { favorites: string[] }).favorites).toEqual([normalized]);
  });

  it("gates herdr settings and close commands behind their capabilities", async () => {
    const withoutSettings = await exchangeHello(ctx.url, { ...protocolHello(), capabilities: ["herdr_launch"] });
    try {
      const frame = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const onMessage = (data: WebSocket.RawData) => {
          const value = JSON.parse(data.toString()) as Record<string, unknown>;
          if (value.type !== "command_result" || value.in_reply_to !== "herdr-settings-gated") return;
          withoutSettings.ws.off("message", onMessage);
          resolve(value);
        };
        withoutSettings.ws.on("message", onMessage);
        withoutSettings.ws.once("error", reject);
        withoutSettings.ws.send(JSON.stringify({ type: "get_herdr_settings", id: "herdr-settings-gated" }));
      });
      expect(frame).toMatchObject({ ok: false, error: { code: "capability_mismatch" } });
    } finally {
      withoutSettings.ws.close();
    }

    const target = { sessionId: "s1", endpointId: "e1", normalizedCwd: "/work", processGeneration: "g1" };
    const closeWs = await connectV2(ctx.url);
    try {
      const frame = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const onMessage = (data: WebSocket.RawData) => {
          const value = JSON.parse(data.toString()) as Record<string, unknown>;
          if (value.type !== "command_result" || value.in_reply_to !== "herdr-close-not-owned") return;
          closeWs.off("message", onMessage);
          resolve(value);
        };
        closeWs.on("message", onMessage);
        closeWs.once("error", reject);
        closeWs.send(JSON.stringify({ type: "close_herdr_session", id: "herdr-close-not-owned", sessionId: "s1", target }));
      });
      // 未登记会话必须 fail closed，且业务结果不被折叠成 failed
      expect(frame).toMatchObject({ ok: true, status: "observed", result: { status: "herdr_session_not_owned" } });
    } finally {
      closeWs.close();
    }
  });

  it("serves herdr settings snapshots and keeps per-client request ids idempotent", async () => {
    const ws = await connectV2(ctx.url);
    try {
      const frame = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const onMessage = (data: WebSocket.RawData) => {
          const value = JSON.parse(data.toString()) as Record<string, unknown>;
          if (value.type !== "command_result" || value.in_reply_to !== "herdr-settings") return;
          ws.off("message", onMessage);
          resolve(value);
        };
        ws.on("message", onMessage);
        ws.once("error", reject);
        ws.send(JSON.stringify({ type: "get_herdr_settings", id: "herdr-settings" }));
      });
      expect(frame).toMatchObject({
        ok: true,
        status: "observed",
        result: { settings: { runtime: "auto", resumeHistory: true, autoCleanupSpace: true }, favorites: [], launchedSpaces: [] },
      });

      const updated = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const onMessage = (data: WebSocket.RawData) => {
          const value = JSON.parse(data.toString()) as Record<string, unknown>;
          if (value.type !== "command_result" || value.in_reply_to !== "herdr-settings-update") return;
          ws.off("message", onMessage);
          resolve(value);
        };
        ws.on("message", onMessage);
        ws.once("error", reject);
        ws.send(JSON.stringify({ type: "update_herdr_settings", id: "herdr-settings-update", patch: { settings: { runtime: "pi-bolt", resumeHistory: false } } }));
      });
      expect(updated).toMatchObject({ ok: true, result: { settings: { runtime: "pi-bolt", resumeHistory: false, autoCleanupSpace: true } } });
    } finally {
      ws.close();
    }
  });

  it("preserves Herdr unknown launch outcomes in command_result", async () => {
    const ws = await connectV2(ctx.url);
    try {
      const frame = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const onMessage = (data: WebSocket.RawData) => {
          const value = JSON.parse(data.toString()) as Record<string, unknown>;
          if (value.type !== "command_result" || value.in_reply_to !== "herdr-unknown") return;
          ws.off("message", onMessage);
          resolve(value);
        };
        ws.on("message", onMessage);
        ws.once("error", reject);
        ws.send(JSON.stringify({ type: "launch_pi_session", id: "herdr-unknown", cwd: ctx.tmpDir }));
      });
      expect(frame).toMatchObject({ status: "unknown", ok: false, result: { status: "unknown", stage: "broker_projection_unavailable" } });
    } finally {
      ws.close();
    }
  });

  it("serves /api/health", async () => {
    const res = await fetch(`${ctx.url}/api/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
  });

  it("serves /api/status with version", async () => {
    const res = await fetch(`${ctx.url}/api/status`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { version: string; sessions: number };
    expect(body.version).toBe(HOST_VERSION);
    expect(body.sessions).toBe(0);
  });

  it("serves /api/sessions as summary list", async () => {
    const res = await fetch(`${ctx.url}/api/sessions`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { sessions: unknown[]; observedAt: string };
    expect(Array.isArray(body.sessions)).toBe(true);
    expect(body.observedAt).toBeTruthy();
  });

  it("forwards targeted session filters through the WebSocket query", async () => {
    const target = { sessionId: "readerless", endpointId: "desktop", normalizedCwd: ctx.tmpDir, processGeneration: "g1" };
    ctx.controller.desktopPlugins.register({
      target,
      capabilities: ["prompt"],
      transport: { close: () => undefined, request: async (request) => ({ type: "desktop_plugin_result", requestId: request.requestId, operation: request.operation.type, status: "accepted" }) },
    });
    ctx.controller.registerDesktopTarget(target);
    const ws = await connectV2(ctx.url);
    try {
      const request = (id: string, filters: object) => new Promise<{ sessions: { id: string }[]; targeted: boolean }>((resolve, reject) => {
        const onMessage = (data: WebSocket.RawData) => {
          const frame = JSON.parse(data.toString()) as { type: string; in_reply_to?: string; result?: { sessions: { id: string }[]; targeted: boolean } };
          if (frame.type !== "command_result" || frame.in_reply_to !== id) return;
          ws.off("message", onMessage);
          resolve(frame.result!);
        };
        ws.on("message", onMessage);
        ws.once("error", reject);
        ws.send(JSON.stringify({ type: "list_host_sessions", id, ...filters }));
      });
      await expect(request("targeted-missing", { sessionIds: ["missing"] })).resolves.toMatchObject({ sessions: [], targeted: true });
      await expect(request("targeted-cwd", { latestForCwds: [ctx.tmpDir] })).resolves.toMatchObject({ sessions: [{ id: "readerless" }], targeted: true });
    } finally {
      ws.close();
    }
  });

  it.each([true, false])("negotiates scoped session pages over WS (client=%s)", async (supported) => {
    const hello = protocolHello();
    const target = ctx.controller.directory.registerDesktopTarget({
      sessionId: "scoped-current", endpointId: "live", normalizedCwd: ctx.tmpDir, processGeneration: "1",
    }, ["prompt"]);
    const query = vi.spyOn(ctx.controller.application, "query");
    const { ws, frame } = await exchangeHello(ctx.url, supported
      ? { ...hello, capabilities: [...hello.capabilities, "session_list_scope"] } : hello);
    try {
      expect(frame.capabilities).toContain("session_list_scope");
      const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
        ws.on("message", (data) => {
          const response = JSON.parse(data.toString());
          if (response.in_reply_to === "scoped") resolve(response);
        });
        ws.once("error", reject);
        ws.send(JSON.stringify({ type: "list_host_sessions", id: "scoped", scope: "current", cwd: ctx.tmpDir, limit: 30 }));
      });
      if (supported) {
        expect(result).toMatchObject({ ok: true, result: { sessions: [{ target }], total: 1 } });
        expect(query).toHaveBeenCalledWith({ kind: "session_list", options: { scope: "current", cwd: ctx.tmpDir, limit: 30 } });
      } else {
        expect(result).toMatchObject({ ok: false, error: { code: "capability_mismatch" } });
        expect(query).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "session_list" }));
      }
    } finally {
      ws.close();
    }
  });

  it("forwards includeMonitor through the client command to the session query", async () => {
    const query = vi.spyOn(ctx.controller.application, "query");
    const ws = await connectV2(ctx.url);
    try {
      const result = await new Promise<{ sessions: unknown[] }>((resolve, reject) => {
        const onMessage = (data: WebSocket.RawData) => {
          const frame = JSON.parse(data.toString()) as { type: string; in_reply_to?: string; result?: { sessions: unknown[] } };
          if (frame.type !== "command_result" || frame.in_reply_to !== "include-monitor") return;
          ws.off("message", onMessage);
          resolve(frame.result!);
        };
        ws.on("message", onMessage);
        ws.once("error", reject);
        ws.send(JSON.stringify({ type: "list_host_sessions", id: "include-monitor", includeMonitor: true }));
      });

      expect(Array.isArray(result.sessions)).toBe(true);
      expect(query).toHaveBeenCalledWith({ kind: "session_list", options: { includeMonitor: true } });
    } finally {
      ws.close();
    }
  });

  it("serves image file via /api/file", async () => {
    // 构造一个最小 PNG
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const imgPath = join(ctx.tmpDir, "test.png");
    await writeFile(imgPath, png);

    const res = await fetch(`${ctx.url}/api/file?path=${encodeURIComponent(imgPath)}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    const body = Buffer.from(await res.arrayBuffer());
    expect(body.length).toBe(png.length);
  });

  it("rejects non-image or unsafe paths via /api/file", async () => {
    const txtPath = join(ctx.tmpDir, "test.txt");
    await writeFile(txtPath, "hello");

    // 非图片扩展名
    let res = await fetch(`${ctx.url}/api/file?path=${encodeURIComponent(txtPath)}`);
    expect(res.status).toBe(400);

    // 相对路径
    res = await fetch(`${ctx.url}/api/file?path=relative.png`);
    expect(res.status).toBe(400);

    // 不存在的文件
    res = await fetch(`${ctx.url}/api/file?path=${encodeURIComponent(join(ctx.tmpDir, "missing.png"))}`);
    expect(res.status).toBe(400);
  });

  it("serves /api/maestro with real state", async () => {
    const scheduleDir = join(ctx.tmpDir, ".pi", "flow-schedule", "v1", "schedules");
    await mkdir(scheduleDir, { recursive: true });
    await writeFile(
      join(scheduleDir, "sch-api.json"),
      JSON.stringify({
        scheduleId: "sch-api",
        state: "active",
        stepIds: ["s1"],
        steps: { s1: { stepId: "s1", prompt: "Test", state: "pending", attempts: [] } },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
    );
    const res = await fetch(`${ctx.url}/api/maestro`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { schedules: { scheduleId: string; state: string }[] };
    expect(body.schedules.length).toBe(1);
    expect(body.schedules[0].scheduleId).toBe("sch-api");
    expect(body.schedules[0].state).toBe("active");
  });

  it("serves /api/extension-ui/pending", async () => {
    const res = await fetch(`${ctx.url}/api/extension-ui/pending`);
    expect(res.status).toBe(200);
  });

  it("rejects unauthorized with token", async () => {
    await ctx.server.close();
    await ctx.controller.dispose();
    ctx = await createTestServer("secret-token");
    const res = await fetch(`${ctx.url}/api/health`);
    expect(res.status).toBe(401);
    const okRes = await fetch(`${ctx.url}/api/health?token=secret-token`);
    expect(okRes.status).toBe(200);
  });

  it("accepts WebSocket connection and receives protocol_ready before host_status", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${ctx.port}/ws`);
    const first = await new Promise<unknown>((resolve, reject) => {
      ws.on("message", (data) => {
        const frame = JSON.parse(data.toString()) as { type?: string };
        if (frame.type === "protocol_ready") resolve(frame);
      });
      ws.once("error", reject);
      ws.once("open", () => ws.send(JSON.stringify(protocolHello())));
    });
    expect((first as { type: string }).type).toBe("protocol_ready");
    ws.close();
  });

  it("accepts SDK handshakes with independent product and SDK versions and no required capability set", async () => {
    const { ws, frame } = await exchangeHello(ctx.url, {
      ...protocolHello(),
      protocolRevision: 0,
      sdkVersion: "99.7.3",
      clientVersion: "88.6.4",
      releaseVersion: "88.6.4",
      capabilities: [],
    });
    expect(frame).toMatchObject({
      type: "protocol_ready",
      protocolVersion: 2,
      protocolRevision: 0,
      sdkVersion: MOBILE_SDK_VERSION,
    });
    // Product releases remain diagnostics for a new SDK peer; they are not echoed
    // or compared by the protocol gate.
    expect(frame).not.toHaveProperty("releaseVersion");
    ws.close();
  });

  it("serves indexed windows, tool chunks and notification catch-up to a negotiated SDK", async () => {
    const client = createMobileClient({ url: ctx.url.replace(/^http:/, "ws:") + "/ws", wsFactory: createSdkSocket });
    const file = join(ctx.tmpDir, "events.jsonl");
    const target = { sessionId: "s", endpointId: "live", normalizedCwd: ctx.tmpDir, processGeneration: "g" };
    const rows = Array.from({ length: 120 }, (_, index) => ({ type: "message", message: { role: "user", content: `Question ${index}` } }));
    const tool = { type: "message", message: { role: "toolResult", toolCallId: "one", content: "large".repeat(8_000) } };
    await writeFile(file, [...rows, tool].map((row) => JSON.stringify(row)).join("\n") + "\n");
    ctx.controller.directory.registerDesktopTarget(target, ["prompt", "ask-user-question"], { sessionFile: file });
    const ready = new Promise<void>((resolve) => client.onConnectionState((state) => { if (state === "connected") resolve(); }));
    client.connect();
    try {
      await ready;
      const snapshot = await client.getSnapshot(target.sessionId, target);
      expect(snapshot.window).toMatchObject({ start: 41, end: 121, totalEntries: 121 });
      const item = snapshot.timeline.at(-1)!;
      expect(item.bodyTruncated).toBe(true);
      const chunk = await client.readToolBody(target, item.anchor!, 0);
      expect(chunk.text.length).toBeLessThan(40_000);
      expect(chunk.text + (await client.readToolBody(target, item.anchor!, chunk.nextOffset!)).text).toBe(tool.message.content);
      const { matches } = await client.searchMessages(target, { keyword: "Question 17" });
      expect(matches[0]?.anchor.index).toBe(17);
      const around = await client.readSessionWindow(target, { direction: "around", anchor: matches[0]!.anchor, limit: 5 });
      expect(around.items[2]?.text).toBe("Question 17");
      await expect(client.readSessionWindow({ ...target, processGeneration: "old" }, { direction: "latest", limit: 5 })).rejects.toMatchObject({ code: "target_unavailable" });
      const history = await client.getNotificationHistory(0);
      ctx.controller.onDesktopAskRequest(target, { type: "desktop_ask_request", requestId: "q", toolCallId: "q", questions: [] });
      const recent = await client.getNotificationHistory(history.through, history.instanceId);
      expect(recent.events).toMatchObject([{ target, kind: "ask_pending", requestId: expect.any(String), priority: "high" }]);
      expect((await client.getNotificationHistory(recent.through, recent.instanceId)).events).toEqual([]);
    } finally {
      client.dispose();
    }
  });

  it("completes a real SDK-to-Host handshake and command round trip", async () => {
    const client = createMobileClient({
      url: ctx.url.replace(/^http:/, "ws:") + "/ws",
      wsFactory: createSdkSocket,
      clientVersion: "88.6.4",
      sdkVersion: MOBILE_SDK_VERSION,
      reconnectBaseMs: 60_000,
    });
    const connected = new Promise<void>((resolve) => {
      const off = client.onConnectionState((state) => {
        if (state === "connected") {
          off();
          resolve();
        }
      });
    });
    client.connect();
    try {
      await connected;
      await expect(client.sendCommand({ type: "ping" })).resolves.toMatchObject({ pong: true });
    } finally {
      client.dispose();
    }
  });

  it("accepts an allowlisted legacy release and echoes only that release", async () => {
    const { ws, frame } = await exchangeHello(ctx.url, {
      ...protocolHello(),
      releaseVersion: "0.9.5",
    });
    expect(frame).toMatchObject({ type: "protocol_ready", releaseVersion: "0.9.5" });
    expect(frame).not.toHaveProperty("protocolRevision");
    expect(frame).not.toHaveProperty("sdkVersion");
    ws.close();
  });

  it("rejects a legacy release outside the explicit bridge allowlist", async () => {
    const { ws, frame } = await exchangeHello(ctx.url, {
      ...protocolHello(),
      releaseVersion: "0.9.6",
    });
    expect(frame).toMatchObject({ type: "protocol_error", code: "release_version_unsupported" });
    ws.close();
  });

  it("rejects a malformed protocol revision", async () => {
    const { ws, frame } = await exchangeHello(ctx.url, {
      ...protocolHello(),
      protocolRevision: -1,
      sdkVersion: MOBILE_SDK_VERSION,
    });
    expect(frame).toMatchObject({ type: "protocol_error", code: "protocol_version_unsupported" });
    ws.close();
  });

  it("replays current exact-target execution summaries after a Mobile reconnect", async () => {
    const target = { sessionId: "execution-reconnect", endpointId: "desktop", normalizedCwd: ctx.tmpDir, processGeneration: "generation-1" };
    const transport = { close: () => undefined, request: async (request: import("@maestro-mobile/shared").DesktopPluginRequest) => ({ type: "desktop_plugin_result" as const, requestId: request.requestId, operation: request.operation.type, status: "observed" as const }) };
    const registration = {
      target,
      capabilities: ["abort"] as const,
      runtimeStatus: "idle" as const,
      executionSummary: {
        revision: 1,
        todos: [{ id: "todo-1", subject: "Ship", status: "in_progress", updatedAt: 1 }],
        teammate: { running: 0, total: 0, agents: [] },
        backgroundJobs: [],
      },
      transport,
    };
    ctx.controller.desktopPlugins.register(registration);
    ctx.controller.applyDesktopProjection([registration]);

    const first = await connectV2(ctx.url);
    first.close();
    const second = new WebSocket(`${ctx.url}/ws`);
    try {
      const replay = new Promise<{ summary: { target: typeof target; todos: Array<{ id: string }> } }>((resolve, reject) => {
        second.on("message", (data) => {
          const frame = JSON.parse(data.toString()) as { type?: string; summary?: { target: typeof target; todos: Array<{ id: string }> } };
          if (frame.type === "session_execution_updated" && frame.summary) resolve({ summary: frame.summary });
        });
        second.once("error", reject);
      });
      second.once("open", () => second.send(JSON.stringify(protocolHello())));
      await expect(replay).resolves.toMatchObject({ summary: { target, todos: [{ id: "todo-1" }] } });
    } finally {
      second.close();
    }
  });

  it("rejects business frames before protocol_hello", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${ctx.port}/ws`);
    const frame = await new Promise<{ type: string; code: string }>((resolve, reject) => {
      ws.once("message", (data) => resolve(JSON.parse(data.toString()) as { type: string; code: string }));
      ws.once("error", reject);
      ws.once("open", () => ws.send(JSON.stringify({ id: "pre-handshake", type: "ping" })));
    });
    expect(frame).toEqual(expect.objectContaining({ type: "protocol_error", code: "protocol_version_unsupported" }));
    ws.close();
  });

  it("rejects legacy protocol hello versions", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${ctx.port}/ws`);
    const frame = await new Promise<{ type: string; code: string }>((resolve, reject) => {
      ws.once("message", (data) => resolve(JSON.parse(data.toString()) as { type: string; code: string }));
      ws.once("error", reject);
      ws.once("open", () => ws.send(JSON.stringify({ ...protocolHello(), protocolVersion: 1 })));
    });
    expect(frame).toEqual(expect.objectContaining({ type: "protocol_error", code: "protocol_version_unsupported" }));
    ws.close();
  });

  it("rejects duplicate protocol hello after readiness", async () => {
    const ws = await connectV2(ctx.url);
    const frame = await new Promise<{ type: string; code: string }>((resolve, reject) => {
      const onMessage = (data: WebSocket.RawData) => {
        const value = JSON.parse(data.toString()) as { type: string; code: string };
        if (value.type !== "protocol_error") return;
        ws.off("message", onMessage);
        resolve(value);
      };
      ws.on("message", onMessage);
      ws.once("error", reject);
      ws.send(JSON.stringify(protocolHello()));
    });
    expect(frame).toEqual(expect.objectContaining({ type: "protocol_error", code: "invalid_frame" }));
    ws.close();
  });

  it("rejects a target identity whose sessionId differs from the command", async () => {
    const ws = await connectV2(ctx.url);
    const reply = await new Promise<{ status: string; error: { code: string } }>((resolve, reject) => {
      ws.on("message", function handler(data) {
        const msg = JSON.parse(data.toString()) as { type: string; status: string; error: { code: string } };
        if (msg.type !== "command_result") return;
        ws.off("message", handler);
        resolve(msg);
      });
      ws.once("error", reject);
      ws.send(JSON.stringify({
        id: "target-mismatch",
        type: "abort",
        sessionId: "session-a",
        target: { sessionId: "session-b", endpointId: "host", normalizedCwd: ctx.tmpDir, processGeneration: "host-session-b-1" },
      }));
    });
    expect(reply.status).toBe("unknown");
    expect(reply.error.code).toBe("target_mismatch");
    ws.close();
  });

  it("returns the compatibility rejection for a legacy close_session command", async () => {
    const ws = await connectV2(ctx.url);
    const reply = await new Promise<{ ok: boolean; status: string; error: { code: string } }>((resolve, reject) => {
      ws.on("message", function handler(data) {
        const msg = JSON.parse(data.toString()) as { type: string; ok: boolean; status: string; error: { code: string } };
        if (msg.type !== "command_result") return;
        ws.off("message", handler);
        resolve(msg);
      });
      ws.once("error", reject);
      ws.send(JSON.stringify({ id: "legacy-close", type: "close_session", sessionId: "session-a" }));
    });
    expect(reply).toMatchObject({
      ok: false,
      status: "unknown",
      error: { code: "session_close_disabled" },
    });
    ws.close();
  });

  it("broadcasts maestro_state events to websocket clients", async () => {
    const ws = await connectV2(ctx.url);

    const seen = new Promise<unknown>((resolve) => {
      ws.on("message", (data) => {
        const msg = JSON.parse(data.toString()) as { type: string };
        if (msg.type === "maestro_state") resolve(msg);
      });
    });

    await ctx.controller.startMaestroPoll(50);
    const msg = (await seen) as { type: string; state: { schedules: unknown[] } };
    expect(msg.type).toBe("maestro_state");
    expect(Array.isArray(msg.state.schedules)).toBe(true);

    ctx.controller.stopMaestroPoll();
    ws.close();
  });

  it("returns an unavailable result when rollout is disabled", async () => {
    const disabled = await createTestServer(undefined, { rolloutMode: "disabled" });
    try {
      const ws = await connectV2(disabled.url);
      const reply = new Promise<{ ok: boolean; error: { code: string } }>((resolve) => {
        ws.on("message", (data) => {
          const msg = JSON.parse(data.toString()) as { type: string; ok: boolean; error: { code: string } };
          if (msg.type === "command_result") resolve(msg);
        });
      });
      ws.send(JSON.stringify({ id: "disabled-state", type: "get_maestro_state" }));
      await expect(reply).resolves.toEqual(expect.objectContaining({ ok: false, error: { code: "rollout_disabled" } }));
      expect(disabled.server.getReleaseContract()).toEqual({ releaseVersion: HOST_VERSION, protocolVersion: 2, rolloutMode: "disabled" });
      ws.close();
    } finally {
      await disabled.server.close();
      await disabled.controller.dispose();
      await rm(disabled.tmpDir, { recursive: true, force: true });
    }
  });

  it("observes mutating commands without executing them in shadow rollout", async () => {
    const shadow = await createTestServer(undefined, { rolloutMode: "shadow" });
    try {
      const ws = await connectV2(shadow.url);
      const reply = new Promise<{ ok: boolean; status: string; result: { rolloutMode: string } }>((resolve) => {
        ws.on("message", (data) => {
          const msg = JSON.parse(data.toString()) as { type: string; ok: boolean; status: string; result: { rolloutMode: string } };
          if (msg.type === "command_result") resolve(msg);
        });
      });
      ws.send(JSON.stringify({ id: "shadow-prompt", type: "prompt", sessionId: "missing", target: { sessionId: "missing", endpointId: "desktop", normalizedCwd: ctx.tmpDir, processGeneration: "generation-1" }, message: "no-op" }));
      await expect(reply).resolves.toEqual(expect.objectContaining({ ok: true, status: "observed", result: { rolloutMode: "shadow", operation: "prompt" } }));
      ws.close();
    } finally {
      await shadow.server.close();
      await shadow.controller.dispose();
      await rm(shadow.tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects a semver release mismatch during the v2 handshake", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${ctx.port}/ws`);
    // 用与当前契约不同的版本作“不匹配”样本：硬编码具体版本会在发版后变成真版本，测试失效。
    const mismatched = HOST_VERSION === "0.0.1" ? "0.0.2" : "0.0.1";
    const frame = await new Promise<{ type: string; code: string }>((resolve, reject) => {
      ws.once("message", (data) => resolve(JSON.parse(data.toString()) as { type: string; code: string }));
      ws.once("error", reject);
      ws.once("open", () => ws.send(JSON.stringify({ ...protocolHello(), releaseVersion: mismatched })));
    });
    expect(frame).toEqual(expect.objectContaining({ type: "protocol_error", code: "release_version_unsupported" }));
    ws.close();
  });

  it("responds with command_result for unsupported command", async () => {
    const ws = await connectV2(ctx.url);

    const reply = new Promise<unknown>((resolve) => {
      ws.on("message", (data) => {
        const msg = JSON.parse(data.toString()) as { type: string };
        if (msg.type === "command_result") resolve(msg);
      });
    });

    ws.send(JSON.stringify({ type: "unsupported_xyz" }));
    const msg = (await reply) as { ok: boolean; error: { code: string } };
    expect(msg.ok).toBe(false);
    expect(msg.error.code).toBe("unsupported_command");
    ws.close();
  });

  it("forwards readerless Desktop asks to Mobile and routes exact-target answers", async () => {
    const target = { sessionId: "desktop-ask", endpointId: "desktop", normalizedCwd: ctx.tmpDir, processGeneration: "generation-1" };
    let answered: unknown;
    ctx.controller.desktopPlugins.register({
      target,
      capabilities: ["ask-user-question"],
      transport: {
        close: () => undefined,
        request: async (request) => ({ type: "desktop_plugin_result", requestId: request.requestId, operation: request.operation.type, status: "accepted" }),
        answerAsk: async (response) => { answered = response; return { type: "desktop_ask_result", requestId: response.requestId, toolCallId: response.toolCallId, status: "accepted" }; },
      },
    });
    ctx.controller.registerDesktopTarget(target);
    const ws = await connectV2(ctx.url);
    try {
      const snapshotReply = new Promise<{ result?: { nextSeq: number; wireSeq: number } }>((resolve) => {
        ws.on("message", (raw) => {
          const frame = JSON.parse(raw.toString()) as { in_reply_to?: string; result?: { nextSeq: number; wireSeq: number } };
          if (frame.in_reply_to === "snapshot-1") resolve(frame);
        });
      });
      ws.send(JSON.stringify({ type: "get_snapshot", id: "snapshot-1", sessionId: target.sessionId, target }));
      expect((await snapshotReply).result).toMatchObject({ nextSeq: 0, wireSeq: expect.any(Number) });
      const ask = new Promise<{ request: { id: string; questions: unknown[] }; target: typeof target }>((resolve) => {
        ws.on("message", (raw) => {
          const event = JSON.parse(raw.toString()) as { type: string; request?: { id: string; questions: unknown[] }; target?: typeof target };
          if (event.type === "extension_ui_request" && event.request && event.target) resolve({ request: event.request, target: event.target });
        });
      });
      ctx.controller.onDesktopAskRequest(target, { type: "desktop_ask_request", requestId: "ask-1", toolCallId: "tool-1", questions: [{ question: "Continue?" }] });
      const received = await ask;
      expect(received).toMatchObject({ target, request: { questions: [{ question: "Continue?" }] } });
      const result = new Promise<{ type: string; ok: boolean; in_reply_to: string }>((resolve) => {
        ws.on("message", (raw) => {
          const frame = JSON.parse(raw.toString()) as { type: string; ok: boolean; in_reply_to: string };
          if (frame.in_reply_to === "answer-1") resolve(frame);
        });
      });
      ws.send(JSON.stringify({ type: "extension_ui_response", id: "answer-1", sessionId: target.sessionId, target, requestId: received.request.id, response: { id: received.request.id, selected: ["yes"] } }));
      expect(await result).toMatchObject({ type: "command_result", ok: true, in_reply_to: "answer-1" });
      expect(answered).toMatchObject({ requestId: "ask-1", toolCallId: "tool-1" });
      ctx.controller.onDesktopAskRequest(target, { type: "desktop_ask_request", requestId: "ask-2", toolCallId: "tool-2", questions: [{ question: "Later?" }] });
      const late = new WebSocket(`${ctx.url}/ws`);
      try {
        const replay = new Promise<{ target: typeof target; request: { questions: unknown[] } }>((resolve, reject) => {
          late.on("message", (raw) => {
            const event = JSON.parse(raw.toString()) as { type: string; target?: typeof target; request?: { questions: unknown[] } };
            if (event.type === "extension_ui_request" && event.target && event.request) resolve({ target: event.target, request: event.request });
          });
          late.once("error", reject);
        });
        late.once("open", () => late.send(JSON.stringify(protocolHello())));
        expect(await replay).toMatchObject({ target, request: { questions: [{ question: "Later?" }] } });
      } finally {
        late.close();
      }
    } finally {
      ws.close();
    }
  });

  it("returns target unavailable for an unregistered desktop session", async () => {
    const ws = await connectV2(ctx.url);
    await new Promise<void>((resolve, reject) => {
      ws.send(JSON.stringify({ type: "abort", sessionId: "sess-desktop-tui-1", target: { sessionId: "sess-desktop-tui-1", endpointId: "desktop", normalizedCwd: ctx.tmpDir, processGeneration: "generation-1" }, id: "cmd-abort-2" }));
      ws.on("message", (raw) => {
        const d = JSON.parse(raw.toString());
        if (d.type === "command_result" && d.in_reply_to === "cmd-abort-2") {
          expect(d.status).toBe("unknown");
          expect(d.error?.code).toBe("target_unavailable");
          ws.close();
          resolve();
        }
      });
      ws.on("error", reject);
    });
  });

  it("serves authenticated Broker projection diagnostics without exposing transports", async () => {
    const protectedServer = await createTestServer("diagnostic-secret");
    try {
      const unauthorized = await fetch(`${protectedServer.url}/api/desktop/current`);
      expect(unauthorized.status).toBe(401);
      const authorized = await fetch(`${protectedServer.url}/api/desktop/current`, {
        headers: { Authorization: "Bearer diagnostic-secret" },
      });
      expect(authorized.status).toBe(200);
      const body = await authorized.json() as { broker: { projectionValid: boolean }; targets: unknown[] };
      expect(body.broker.projectionValid).toBe(false);
      expect(body.targets).toEqual([]);
      expect(JSON.stringify(body)).not.toContain("transport");
    } finally {
      await protectedServer.server.close();
      await protectedServer.controller.dispose();
      await rm(protectedServer.tmpDir, { recursive: true, force: true });
    }
  });
});
describe("MobileHostServer.listen error propagation", () => {
  // 回归：端口被占时 listen() 必须 reject（而非永不 settle 导致 uncaughtException 裸崩）
  it("rejects with EADDRINUSE when the port is already in use", async () => {
    const first = await createTestServer();
    const second = new MobileHostServer(first.controller, {});
    let error: NodeJS.ErrnoException | undefined;
    try {
      await second.listen(first.port, "127.0.0.1");
    } catch (caught) {
      error = caught as NodeJS.ErrnoException;
    }
    expect(error?.code).toBe("EADDRINUSE");
    await first.server.close();
    await first.controller.dispose();
    await rm(first.tmpDir, { recursive: true, force: true });
  });

  it("resolves normally on a free port", async () => {
    const probe = await createTestServer();
    const port = probe.port;
    await probe.server.close();
    const reuse = new MobileHostServer(probe.controller, {});
    await reuse.listen(port, "127.0.0.1");
    await reuse.close();
    await probe.controller.dispose();
    await rm(probe.tmpDir, { recursive: true, force: true });
  });
});
