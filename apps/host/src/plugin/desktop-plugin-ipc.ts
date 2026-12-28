import { randomBytes, timingSafeEqual } from "node:crypto";
import { dirname } from "node:path";
import { access, chmod, mkdir, unlink } from "node:fs/promises";
import net, { type Socket, type Server } from "node:net";
import type {
  DesktopPluginCapability,
  DesktopPeerAck,
  DesktopPeerDelivery,
  DesktopPeerRequest,
  DesktopPeerResult,
  DesktopAskRequest,
  DesktopPluginEvent,
  DesktopAskResponse,
  DesktopAskResult,
  DesktopPlanRequest,
  DesktopPlanResponse,
  DesktopPlanResult,
  DesktopPlanCancel,
  DesktopPlanRefineAction,
  DesktopPlanRefineSnapshot,
  DesktopPlanRefineUpdate,
  DesktopPluginClientFrame,
  DesktopPluginError,
  DesktopPluginFrame,
  DesktopPluginHello,
  DesktopPluginRequest,
  DesktopPluginResult,
  DesktopPluginServerFrame,
  DesktopPluginTarget,
} from "@maestro-mobile/shared";
import {
  DESKTOP_PLUGIN_PROTOCOL_VERSION,
  isCompatibleReleaseVersion,
  MOBILE_RELEASE_VERSION,
  isDesktopPluginClientFrame,
  isDesktopPluginServerFrame,
  validateDesktopPluginClientFrame,
  validateDesktopPluginServerFrame,
  DESKTOP_PEER_FEATURE,
  DESKTOP_PLAN_REFINE_FEATURE,
  DESKTOP_PEER_MAX_DEADLINE_MS,
  DESKTOP_PEER_MAX_PEERS,
  isDesktopPeerAck,
  isDesktopPeerRequest,
  isDesktopPeerResult,
  isDesktopPeerDelivery,
} from "@maestro-mobile/shared";
import { DesktopPluginRegistry, type DesktopPluginTransport } from "./desktop-plugin-registry.js";

export const DEFAULT_DESKTOP_PLUGIN_MAX_FRAME_BYTES = 1024 * 1024;
export const DEFAULT_DESKTOP_PLUGIN_HANDSHAKE_TIMEOUT_MS = 5_000;
export const DEFAULT_DESKTOP_PLUGIN_REQUEST_TIMEOUT_MS = 2_000;
export const DEFAULT_DESKTOP_PLUGIN_ASK_RESPONSE_TIMEOUT_MS = 2_000;
export const DEFAULT_DESKTOP_PLUGIN_PLAN_RESPONSE_TIMEOUT_MS = 120_000;

export interface DesktopPluginIpcServerOptions {
  socketPath: string;
  secret: string;
  registry?: DesktopPluginRegistry;
  registryPath?: string;
  maxFrameBytes?: number;
  handshakeTimeoutMs?: number;
  requestTimeoutMs?: number;
  releaseVersion?: string;
  supportedEvents?: readonly DesktopPluginEvent["event"][];
  onConnected?: (target: DesktopPluginTarget) => void;
  onModelSelect?: (target: DesktopPluginTarget, event: Extract<DesktopPluginEvent, { event: "model_select" }>) => void;
  onThinkingLevelSelect?: (target: DesktopPluginTarget, event: Extract<DesktopPluginEvent, { event: "thinking_level_select" }>) => void;
  onRuntimeStatus?: (target: DesktopPluginTarget, event: Extract<DesktopPluginEvent, { event: "runtime_status" }>) => void;
  onSessionSummary?: (target: DesktopPluginTarget, event: Extract<DesktopPluginEvent, { event: "session_summary" }>) => void;
  onExecutionSummary?: (target: DesktopPluginTarget, event: Extract<DesktopPluginEvent, { event: "execution_summary" }>) => void;
  onAskRequest?: (target: DesktopPluginTarget, request: DesktopAskRequest) => void;
  onAskResponse?: (target: DesktopPluginTarget, response: DesktopAskResponse) => void;
  onPlanRequest?: (target: DesktopPluginTarget, request: DesktopPlanRequest) => void;
  onPeerRequest?: (target: DesktopPluginTarget, request: DesktopPeerRequest, reply: (result: DesktopPeerResult) => void) => void;
  onPlanResponse?: (target: DesktopPluginTarget, response: DesktopPlanResponse) => void;
  onPlanRefine?: (target: DesktopPluginTarget, message: DesktopPlanRefineAction | DesktopPlanRefineSnapshot | DesktopPlanRefineUpdate) => void;
  onDisconnected?: (target: DesktopPluginTarget) => void;
}

export interface DesktopPluginIpcClientOptions {
  socketPath: string;
  secret: string;
  target: DesktopPluginTarget;
  sessionFile?: string;
  launchNonce?: string;
  capabilities: DesktopPluginCapability[];
  maxFrameBytes?: number;
  handshakeTimeoutMs?: number;
  releaseVersion?: string;
  onRequest: (request: DesktopPluginRequest) => Promise<DesktopPluginResult>;
  onAskResponse?: (response: DesktopAskResponse) => Promise<void>;
  onPlanResponse?: (response: DesktopPlanResponse) => Promise<void>;
  onPlanRefine?: (message: DesktopPlanRefineAction) => Promise<boolean>;
  features?: string[];
  onPeerDelivery?: (delivery: DesktopPeerDelivery) => Promise<void>;
  onDisconnected?: () => void;
}

function askCorrelationKey(requestId: string, toolCallId: string): string {
  return JSON.stringify([requestId, toolCallId]);
}

function planCorrelationKey(requestId: string, kind: string): string {
  return JSON.stringify([requestId, kind]);
}
function sanitizedMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 256) : "desktop plugin operation failed";
}

export async function removeStaleSocket(path: string): Promise<void> {
  try {
    await access(path);
  } catch {
    return;
  }
  const active = await new Promise<boolean>((resolve) => {
    const probe = net.createConnection(path);
    probe.once("connect", () => { probe.destroy(); resolve(true); });
    probe.once("error", () => { probe.destroy(); resolve(false); });
  });
  if (active) throw new Error("desktop plugin socket already in use");
  await unlink(path).catch(() => undefined);
}


function isSameSecret(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

function encodeFrame(frame: unknown, maxFrameBytes: number): Buffer {
  const payload = Buffer.from(`${JSON.stringify(frame)}\n`, "utf8");
  if (payload.length > maxFrameBytes) throw new Error("desktop plugin frame too large");
  return payload;
}

export class JsonLineConnection {
  private buffer = Buffer.alloc(0);
  private closed = false;

  constructor(
    private readonly socket: Socket,
    private readonly maxFrameBytes: number,
    private readonly onFrame: (frame: unknown) => void,
    private readonly onClosed: (error?: Error) => void,
  ) {
    socket.on("data", (data: Buffer) => this.receive(data));
    socket.once("error", (error) => this.close(error));
    socket.once("close", () => this.close());
  }

  send(frame: unknown): void {
    if (this.closed) throw new Error("desktop plugin disconnected");
    this.socket.write(encodeFrame(frame, this.maxFrameBytes));
  }

  closeAfterFlush(error?: Error): void {
    if (this.closed) return;
    this.socket.end(() => this.close(error));
  }

  close(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.socket.destroy();
    this.onClosed(error);
  }

  private receive(data: Buffer): void {
    if (this.closed) return;
    this.buffer = Buffer.concat([this.buffer, data]);
    if (this.buffer.length > this.maxFrameBytes && this.buffer.indexOf(0x0a) < 0) {
      this.close(new Error("desktop plugin frame too large"));
      return;
    }
    while (true) {
      const end = this.buffer.indexOf(0x0a);
      if (end < 0) return;
      const line = this.buffer.subarray(0, end);
      this.buffer = this.buffer.subarray(end + 1);
      if (line.length > this.maxFrameBytes) {
        this.close(new Error("desktop plugin frame too large"));
        return;
      }
      if (line.length === 0) continue;
      try {
        this.onFrame(JSON.parse(line.toString("utf8")));
      } catch {
        this.close(new Error("invalid desktop plugin frame"));
        return;
      }
    }
  }
}

class ServerTransport implements DesktopPluginTransport {
  private readonly pending = new Map<string, { resolve: (result: DesktopPluginResult) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly pendingAskResponses = new Map<string, { requestId: string; toolCallId: string; resolve: (result: DesktopAskResult) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly pendingPeerDeliveries = new Map<string, { resolve: (ack: DesktopPeerAck) => void; reject: (error: Error) => void; cleanup: () => void }>();
  private readonly pendingPlanResponses = new Map<string, { requestId: string; kind: "confirm" | "review"; resolve: (result: DesktopPlanResult) => void; timer: ReturnType<typeof setTimeout> }>();
  private closed = false;

  constructor(
    private readonly connection: JsonLineConnection,
    private readonly requestTimeoutMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  request(request: DesktopPluginRequest): Promise<DesktopPluginResult> {
    if (this.closed) return Promise.reject(new Error("desktop plugin disconnected"));
    const remaining = request.deadlineAt - this.now();
    if (remaining <= 0) return Promise.reject(new Error("desktop plugin deadline exceeded"));
    const timeout = Math.min(remaining, this.requestTimeoutMs);
    return new Promise<DesktopPluginResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(request.requestId);
        reject(new Error("desktop plugin deadline exceeded"));
      }, timeout);
      this.pending.set(request.requestId, { resolve, reject, timer });
      try {
        this.connection.send(request);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(request.requestId);
        reject(error instanceof Error ? error : new Error("desktop plugin disconnected"));
      }
    });
  }

  deliverPeerMessage(delivery: DesktopPeerDelivery, signal: AbortSignal): Promise<"accepted" | "rejected"> {
    if (this.closed) return Promise.reject(new Error("disconnected"));
    return new Promise<DesktopPeerAck>((resolve, reject) => {
      const finishError = (code: string) => { cleanup(); this.pendingPeerDeliveries.delete(delivery.deliveryId); reject(new Error(code)); };
      const onAbort = () => finishError("disconnected");
      const timer = setTimeout(() => finishError("deadline_exceeded"), Math.max(1, delivery.deadlineAt - Date.now()));
      const cleanup = () => { clearTimeout(timer); signal.removeEventListener("abort", onAbort); };
      this.pendingPeerDeliveries.set(delivery.deliveryId, { resolve, reject, cleanup });
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) { onAbort(); return; }
      try { this.connection.send(delivery); } catch { finishError("disconnected"); }
    }).then((ack) => ack.status);
  }
  handlePeerAck(ack: DesktopPeerAck): void {
    const pending = this.pendingPeerDeliveries.get(ack.deliveryId);
    if (!pending) return;
    pending.cleanup(); this.pendingPeerDeliveries.delete(ack.deliveryId); pending.resolve(ack);
  }

  answerAsk(response: DesktopAskResponse): Promise<DesktopAskResult> {
    if (this.closed) return Promise.resolve({ type: "desktop_ask_result", requestId: response.requestId, toolCallId: response.toolCallId, status: "unknown", error: { code: "disconnected" } });
    const key = askCorrelationKey(response.requestId, response.toolCallId);
    return new Promise<DesktopAskResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAskResponses.delete(key);
        resolve({ type: "desktop_ask_result", requestId: response.requestId, toolCallId: response.toolCallId, status: "unknown", error: { code: "deadline_exceeded" } });
      }, DEFAULT_DESKTOP_PLUGIN_ASK_RESPONSE_TIMEOUT_MS);
      this.pendingAskResponses.set(key, { requestId: response.requestId, toolCallId: response.toolCallId, resolve, reject, timer });
      try {
        this.connection.send(response);
      } catch (error) {
        clearTimeout(timer);
        this.pendingAskResponses.delete(key);
        resolve({ type: "desktop_ask_result", requestId: response.requestId, toolCallId: response.toolCallId, status: "unknown", error: { code: "disconnected" } });
      }
    });
  }

  answerPlan(response: DesktopPlanResponse): Promise<DesktopPlanResult> {
    if (this.closed) return Promise.resolve({ type: "desktop_plan_result", requestId: response.requestId, kind: response.kind, status: "unknown", error: { code: "disconnected" } });
    const key = planCorrelationKey(response.requestId, response.kind);
    return new Promise<DesktopPlanResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingPlanResponses.delete(key);
        resolve({ type: "desktop_plan_result", requestId: response.requestId, kind: response.kind, status: "unknown", error: { code: "deadline_exceeded" } });
      }, DEFAULT_DESKTOP_PLUGIN_PLAN_RESPONSE_TIMEOUT_MS);
      this.pendingPlanResponses.set(key, { requestId: response.requestId, kind: response.kind, resolve, timer });
      try { this.connection.send(response); }
      catch {
        clearTimeout(timer);
        this.pendingPlanResponses.delete(key);
        resolve({ type: "desktop_plan_result", requestId: response.requestId, kind: response.kind, status: "unknown", error: { code: "disconnected" } });
      }
    });
  }

  answerRefine(action: DesktopPlanRefineAction): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    try {
      this.connection.send(action);
      return Promise.resolve(true);
    } catch {
      return Promise.resolve(false);
    }
  }

  sendRefine(message: DesktopPlanRefineSnapshot | DesktopPlanRefineUpdate): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    try {
      this.connection.send(message);
      return Promise.resolve(true);
    } catch {
      return Promise.resolve(false);
    }
  }

  handlePlanResult(result: DesktopPlanResult): void {
    const key = planCorrelationKey(result.requestId, result.kind);
    const pending = this.pendingPlanResponses.get(key);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingPlanResponses.delete(key);
    pending.resolve(result);
  }
  handleAskResult(result: DesktopAskResult): void {
    const key = askCorrelationKey(result.requestId, result.toolCallId);
    const pending = this.pendingAskResponses.get(key);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingAskResponses.delete(key);
    pending.resolve(result);
  }

  handle(frame: DesktopPluginServerFrame): void {
    if (frame.type === "desktop_plugin_result") {
      const pending = this.pending.get(frame.requestId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(frame.requestId);
      pending.resolve(frame);
    } else if (frame.type === "desktop_plugin_error" && frame.requestId) {
      const pending = this.pending.get(frame.requestId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(frame.requestId);
      pending.reject(new Error(frame.code));
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pendingPeerDeliveries.values()) { pending.cleanup(); pending.reject(new Error("disconnected")); }
    this.pendingPeerDeliveries.clear();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("desktop plugin disconnected"));
    }
    this.pending.clear();
    for (const pending of this.pendingAskResponses.values()) {
      clearTimeout(pending.timer);
      pending.resolve({ type: "desktop_ask_result", requestId: pending.requestId, toolCallId: pending.toolCallId, status: "unknown", error: { code: "disconnected" } });
    }
    this.pendingAskResponses.clear();
    for (const pending of this.pendingPlanResponses.values()) {
      clearTimeout(pending.timer);
      pending.resolve({ type: "desktop_plan_result", requestId: pending.requestId, kind: pending.kind, status: "unknown", error: { code: "disconnected" } });
    }
    this.pendingPlanResponses.clear();
    this.connection.close();
  }
}

export class DesktopPluginIpcServer {
  readonly registry: DesktopPluginRegistry;
  private readonly server: Server;
  private readonly connections = new Set<JsonLineConnection>();
  private readonly targets = new Map<JsonLineConnection, DesktopPluginTarget>();
  private readonly negotiatedFeatures = new Map<JsonLineConnection, Set<string>>();
  private started = false;
  private closed = false;

  constructor(private readonly options: DesktopPluginIpcServerOptions) {
    if (!options.secret) throw new Error("desktop plugin secret is required");
    if (!options.socketPath) throw new Error("desktop plugin socket path is required");
    this.registry = options.registry ?? new DesktopPluginRegistry({ filePath: options.registryPath });
    if (options.registry && options.registryPath) this.registry.setFilePath(options.registryPath);
    this.server = net.createServer((socket) => this.accept(socket));
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.closed = false;
    await mkdir(dirname(this.options.socketPath), { recursive: true, mode: 0o700 });
    await chmod(dirname(this.options.socketPath), 0o700).catch(() => undefined);
    await removeStaleSocket(this.options.socketPath);
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => { this.server.off("listening", onListening); reject(error); };
      const onListening = () => { this.server.off("error", onError); resolve(); };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(this.options.socketPath);
    });
    await chmod(this.options.socketPath, 0o600).catch(() => undefined);
    this.started = true;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const connection of this.connections) connection.close();
    this.connections.clear();
    this.targets.clear();
    this.registry.clear();
    await this.registry.flush().catch(() => undefined);
    if (!this.started) return;
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    await unlink(this.options.socketPath).catch(() => undefined);
    this.started = false;
  }

  private accept(socket: Socket): void {
    const maxFrameBytes = this.options.maxFrameBytes ?? DEFAULT_DESKTOP_PLUGIN_MAX_FRAME_BYTES;
    let authenticated = false;
    let transport: ServerTransport | undefined;
    let target: DesktopPluginTarget | undefined;
    let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
    let connection!: JsonLineConnection;
    const onClosed = () => {
      if (handshakeTimer) clearTimeout(handshakeTimer);
      this.connections.delete(connection);
      if (target) {
        this.registry.unregister(target, transport);
        this.targets.delete(connection);
        this.negotiatedFeatures.delete(connection);
        this.options.onDisconnected?.(target);
      }
    };
    const onFrame = (raw: unknown) => {
      if (!authenticated) {
        this.authenticate(connection, raw, (registeredTarget, registeredTransport) => {
          authenticated = true;
          target = registeredTarget;
          transport = registeredTransport;
          if (handshakeTimer) clearTimeout(handshakeTimer);
          this.targets.set(connection, registeredTarget);
          this.options.onConnected?.(registeredTarget);
        });
        return;
      }
      if (raw && typeof raw === "object" && ["desktop_peer_list", "desktop_peer_send", "desktop_peer_access_list", "desktop_peer_access_grant", "desktop_peer_access_revoke"].includes(String((raw as { type?: unknown }).type))) {
        if (isDesktopPeerRequest(raw) && target && this.negotiatedFeatures.get(connection)?.has(DESKTOP_PEER_FEATURE)) { this.options.onPeerRequest?.(target, raw, (result) => { try { connection.send(result); } catch { /* source disconnected */ } }); return; }
        this.sendError(connection, "invalid_frame", undefined); return;
      }
      if (raw && typeof raw === "object" && (raw as { type?: unknown }).type === "desktop_peer_ack") {
        if (isDesktopPeerAck(raw) && this.negotiatedFeatures.get(connection)?.has(DESKTOP_PEER_FEATURE)) { transport?.handlePeerAck(raw); return; }
        this.sendError(connection, "invalid_frame", undefined); return;
      }
      if (raw && typeof raw === "object" && (raw as { type?: unknown }).type === "desktop_peer_reply") {
        this.sendError(connection, "invalid_frame", undefined); return;
      }
      if (raw && typeof raw === "object" && (raw as { type?: unknown }).type === "desktop_plugin_goodbye") {
        connection.close(new Error("desktop plugin goodbye"));
        return;
      }
      if (raw && typeof raw === "object" && (raw as { type?: unknown }).type === "desktop_plugin_event") {
        if (isDesktopPluginClientFrame(raw) && raw.type === "desktop_plugin_event" && target) {
          if (raw.event === "model_select") {
            this.registry.updateModel(target, raw.model);
            this.options.onModelSelect?.(target, raw);
          } else if (raw.event === "thinking_level_select") {
            this.registry.updateThinkingLevel(target, raw.level);
            this.options.onThinkingLevelSelect?.(target, raw);
          } else if (raw.event === "runtime_status") {
            this.registry.updateRuntimeStatus(target, raw.runtimeStatus);
            this.options.onRuntimeStatus?.(target, raw);
          } else if (raw.event === "execution_summary") {
            this.registry.updateExecutionSummary(target, raw.summary);
            this.options.onExecutionSummary?.(target, raw);
          } else {
            this.registry.updateSessionSummary(target, raw.summary);
            this.options.onSessionSummary?.(target, raw);
          }
          return;
        }
        this.sendError(connection, "invalid_frame", undefined);
        return;
      }
      if (raw && typeof raw === "object" && (raw as { type?: unknown }).type === "desktop_ask_response") {
        if (isDesktopPluginClientFrame(raw) && raw.type === "desktop_ask_response" && target) {
          this.options.onAskResponse?.(target, validateDesktopPluginClientFrame(raw) as DesktopAskResponse);
          return;
        }
        this.sendError(connection, "invalid_frame", undefined);
        return;
      }
      if (raw && typeof raw === "object" && (raw as { type?: unknown }).type === "desktop_ask_result") {
        if (isDesktopPluginClientFrame(raw) && raw.type === "desktop_ask_result") {
          transport?.handleAskResult(validateDesktopPluginClientFrame(raw) as DesktopAskResult);
          return;
        }
        this.sendError(connection, "invalid_frame", undefined);
        return;
      }
      if (raw && typeof raw === "object" && (raw as { type?: unknown }).type === "desktop_ask_request") {
        if (isDesktopPluginClientFrame(raw) && raw.type === "desktop_ask_request" && target) {
          this.options.onAskRequest?.(target, raw);
          return;
        }
        this.sendError(connection, "invalid_frame", undefined);
        return;
      }
      if (raw && typeof raw === "object" && (raw as { type?: unknown }).type === "desktop_plan_request") {
        if (isDesktopPluginClientFrame(raw) && raw.type === "desktop_plan_request" && target) {
          this.options.onPlanRequest?.(target, raw);
          return;
        }
        this.sendError(connection, "invalid_frame", undefined);
        return;
      }
      if (raw && typeof raw === "object" && (raw as { type?: unknown }).type === "desktop_plan_cancel") {
        if (isDesktopPluginClientFrame(raw) && raw.type === "desktop_plan_cancel" && target) {
          this.options.onPlanResponse?.(target, { type: "desktop_plan_response", requestId: raw.requestId, kind: raw.kind, status: "cancelled" });
          return;
        }
        this.sendError(connection, "invalid_frame", undefined);
        return;
      }
      if (raw && typeof raw === "object" && (raw as { type?: unknown }).type === "desktop_plan_result") {
        if (isDesktopPluginClientFrame(raw) && raw.type === "desktop_plan_result") {
          transport?.handlePlanResult(validateDesktopPluginClientFrame(raw) as DesktopPlanResult);
          return;
        }
        this.sendError(connection, "invalid_frame", undefined);
        return;
      }
      if (raw && typeof raw === "object"
        && ((raw as { type?: unknown }).type === "desktop_plan_refine_snapshot"
          || (raw as { type?: unknown }).type === "desktop_plan_refine_update"
          || (raw as { type?: unknown }).type === "desktop_plan_refine_action")) {
        if (isDesktopPluginClientFrame(raw) && target) {
          this.options.onPlanRefine?.(target, validateDesktopPluginClientFrame(raw) as Parameters<NonNullable<DesktopPluginIpcServerOptions["onPlanRefine"]>>[1]);
          return;
        }
        this.sendError(connection, "invalid_frame", undefined);
        return;
      }
      if (!isDesktopPluginServerFrame(raw)) {
        this.sendError(connection, "invalid_frame", undefined);
        connection.close(new Error("invalid desktop plugin server frame"));
        return;
      }
      transport?.handle(validateDesktopPluginServerFrame(raw));
    };
    connection = new JsonLineConnection(socket, maxFrameBytes, onFrame, onClosed);
    this.connections.add(connection);
    handshakeTimer = setTimeout(() => {
      this.sendError(connection, "authentication_failed", undefined);
      connection.close(new Error("desktop plugin handshake timeout"));
    }, this.options.handshakeTimeoutMs ?? DEFAULT_DESKTOP_PLUGIN_HANDSHAKE_TIMEOUT_MS);
  }

  private authenticate(
    connection: JsonLineConnection,
    raw: unknown,
    onAuthenticated: (target: DesktopPluginTarget, transport: ServerTransport) => void,
  ): void {
    if (!isDesktopPluginClientFrame(raw) || raw.type !== "desktop_plugin_hello") {
      this.sendError(connection, "invalid_frame", undefined);
      connection.close(new Error("desktop plugin hello required"));
      return;
    }
    let hello: DesktopPluginHello;
    try {
      hello = validateDesktopPluginClientFrame(raw) as DesktopPluginHello;
    } catch {
      this.sendError(connection, "protocol_version_unsupported", undefined);
      connection.close(new Error("desktop plugin protocol unsupported"));
      return;
    }
    if (!isSameSecret(hello.secret, this.options.secret)) {
      this.sendError(connection, "authentication_failed", undefined);
      connection.close(new Error("desktop plugin authentication failed"));
      return;
    }
    const expectedRelease = this.options.releaseVersion ?? MOBILE_RELEASE_VERSION;
    if (hello.releaseVersion !== undefined && !isCompatibleReleaseVersion(hello.releaseVersion, expectedRelease)) {
      this.sendError(connection, "release_version_unsupported", undefined);
      connection.closeAfterFlush(new Error("desktop plugin release unsupported"));
      return;
    }
    const target: DesktopPluginTarget = {
      sessionId: hello.sessionId,
      endpointId: hello.endpointId,
      normalizedCwd: hello.normalizedCwd,
      processGeneration: hello.processGeneration,
    };
    const transport = new ServerTransport(
      connection,
      this.options.requestTimeoutMs ?? DEFAULT_DESKTOP_PLUGIN_REQUEST_TIMEOUT_MS,
    );
    connection.send({ type: "desktop_plugin_challenge", protocolVersion: DESKTOP_PLUGIN_PROTOCOL_VERSION, nonce: randomBytes(16).toString("hex") });
    connection.send({
      type: "desktop_plugin_ready",
      protocolVersion: DESKTOP_PLUGIN_PROTOCOL_VERSION,
      endpointId: hello.endpointId,
      capabilities: hello.capabilities,
      releaseVersion: expectedRelease,
      ...(this.options.supportedEvents ? { supportedEvents: [...this.options.supportedEvents] } : {}),
      ...(this.options.onPeerRequest && hello.features?.includes(DESKTOP_PEER_FEATURE) ? { supportedFeatures: [DESKTOP_PEER_FEATURE] } : {}),
      ...(this.options.onPlanRefine && hello.features?.includes(DESKTOP_PLAN_REFINE_FEATURE)
        ? { supportedFeatures: [
            ...(this.options.onPeerRequest && hello.features?.includes(DESKTOP_PEER_FEATURE) ? [DESKTOP_PEER_FEATURE] : []),
            DESKTOP_PLAN_REFINE_FEATURE,
          ] }
        : {}),
    });
    this.registry.register({
      target,
      ...(hello.sessionFile ? { sessionFile: hello.sessionFile } : {}),
      ...(hello.launchNonce ? { launchNonce: hello.launchNonce } : {}),
      capabilities: hello.capabilities,
      features: this.options.onPeerRequest ? hello.features?.filter((feature) => feature === DESKTOP_PEER_FEATURE) : [],
      transport,
    });
    this.negotiatedFeatures.set(connection, new Set(this.options.onPeerRequest ? hello.features?.filter((feature) => feature === DESKTOP_PEER_FEATURE) ?? [] : []));
    onAuthenticated(target, transport);
  }

  private sendError(connection: JsonLineConnection, code: DesktopPluginError["code"], requestId: string | undefined): void {
    try { connection.send({ type: "desktop_plugin_error", ...(requestId ? { requestId } : {}), code, message: code }); } catch { /* socket already closed */ }
  }
}

export class DesktopPluginIpcClient {
  private connection: JsonLineConnection | undefined;
  private ready: Promise<void> | undefined;
  private closed = false;
  private readonly pendingPeer = new Map<string, { resolve: (result: DesktopPeerResult) => void; timer: ReturnType<typeof setTimeout> }>();
  private supportsPeerMessaging = false;
  private supportsPlanRefine = false;
  private supportsThinkingLevelSelect = false;
  private supportsRuntimeStatus = false;
  private supportsSessionSummary = false;
  private supportsExecutionSummary = false;

  constructor(private readonly options: DesktopPluginIpcClientOptions) {}

  get target(): DesktopPluginTarget {
    return { ...this.options.target };
  }

  async connect(): Promise<void> {
    if (this.ready) return this.ready;
    this.ready = new Promise<void>((resolve, reject) => {
      const socket = net.createConnection(this.options.socketPath);
      let authenticated = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let connection!: JsonLineConnection;
      const finishError = (error: Error) => {
        if (timer) clearTimeout(timer);
        reject(error);
        connection.close(error);
      };
      connection = new JsonLineConnection(socket, this.options.maxFrameBytes ?? DEFAULT_DESKTOP_PLUGIN_MAX_FRAME_BYTES, (raw) => {
        if (!authenticated) {
          if (!isDesktopPluginServerFrame(raw)) return finishError(new Error("invalid desktop plugin server frame"));
          const frame = validateDesktopPluginServerFrame(raw);
          if (frame.type === "desktop_plugin_ready") {
            const expectedRelease = this.options.releaseVersion ?? MOBILE_RELEASE_VERSION;
            if (frame.releaseVersion !== undefined && !isCompatibleReleaseVersion(frame.releaseVersion, expectedRelease)) {
              return finishError(new Error("desktop plugin release unsupported"));
            }
            authenticated = true;
            this.supportsPeerMessaging = frame.supportedFeatures?.includes(DESKTOP_PEER_FEATURE) ?? false;
            this.supportsPlanRefine = frame.supportedFeatures?.includes(DESKTOP_PLAN_REFINE_FEATURE) ?? false;
            this.supportsThinkingLevelSelect = frame.supportedEvents?.includes("thinking_level_select") ?? false;
            this.supportsRuntimeStatus = frame.supportedEvents?.includes("runtime_status") ?? false;
            this.supportsSessionSummary = frame.supportedEvents?.includes("session_summary") ?? false;
            this.supportsExecutionSummary = frame.supportedEvents?.includes("execution_summary") ?? false;
            if (timer) clearTimeout(timer);
            resolve();
          }
          return;
        }
        if (isDesktopPeerResult(raw)) { const pending = this.pendingPeer.get(raw.requestId); if (pending) { clearTimeout(pending.timer); this.pendingPeer.delete(raw.requestId); pending.resolve(raw); } return; }
        if (isDesktopPeerDelivery(raw)) {
          const target = this.options.target;
          if (!this.supportsPeerMessaging || !this.options.onPeerDelivery || raw.deadlineAt <= Date.now()
            || raw.target.sessionId !== target.sessionId || raw.target.endpointId !== target.endpointId
            || raw.target.normalizedCwd !== target.normalizedCwd || raw.target.processGeneration !== target.processGeneration) {
            connection.send({ type: "desktop_peer_ack", deliveryId: raw.deliveryId, status: "rejected" }); return;
          }
          const receipt = (status: DesktopPeerAck["status"]) => { try { connection.send({ type: "desktop_peer_ack", deliveryId: raw.deliveryId, status }); } catch { /* disconnected */ } };
          void this.options.onPeerDelivery(raw).then(() => receipt("accepted"), () => receipt("rejected"));
          return;
        }
        if (isDesktopPluginClientFrame(raw) && raw.type === "desktop_ask_response") {
          const response = validateDesktopPluginClientFrame(raw) as DesktopAskResponse;
          this.handleAskResponse(response);
          return;
        }
        if (isDesktopPluginClientFrame(raw) && raw.type === "desktop_plugin_request") {
          let request: DesktopPluginRequest;
          try {
            request = validateDesktopPluginClientFrame(raw) as DesktopPluginRequest;
          } catch {
            connection.send({ type: "desktop_plugin_error", code: "invalid_frame", message: "invalid request" });
            return;
          }
          const target = this.options.target;
          const targetMatches = request.target.sessionId === target.sessionId
            && request.target.endpointId === target.endpointId
            && request.target.normalizedCwd === target.normalizedCwd
            && request.target.processGeneration === target.processGeneration;
          if (!targetMatches) {
            connection.send({ type: "desktop_plugin_error", requestId: request.requestId, code: "target_mismatch", message: "target_mismatch" });
            return;
          }
          const capability = request.operation.type === "follow_up" ? "follow_up" : request.operation.type;
          if (!this.options.capabilities.includes(capability)) {
            connection.send({ type: "desktop_plugin_error", requestId: request.requestId, code: "capability_mismatch", message: "capability_mismatch" });
            return;
          }
          if (request.deadlineAt <= Date.now()) {
            connection.send({ type: "desktop_plugin_error", requestId: request.requestId, code: "deadline_exceeded", message: "deadline_exceeded" });
            return;
          }
          connection.send({ type: "desktop_plugin_receipt", requestId: request.requestId, operation: request.operation.type, status: "accepted" });
          void this.options.onRequest(request).then((result) => {
            connection.send({ ...result, requestId: request.requestId, operation: request.operation.type });
          }).catch((error: unknown) => {
            try {
              connection.send({ type: "desktop_plugin_result", requestId: request.requestId, operation: request.operation.type, status: "failed", error: { code: "plugin_command_failed", message: sanitizedMessage(error) } });
            } catch {
              // disconnect is already the terminal outcome for this request
            }
          });
          return;
        }
        if (isDesktopPluginServerFrame(raw)) {
          const frame = validateDesktopPluginServerFrame(raw);
          if (frame.type === "desktop_plan_response") {
            void this.handlePlanResponse(frame);
            return;
          }
          if (frame.type === "desktop_plan_refine_action") {
            void this.handlePlanRefineAction(frame);
            return;
          }
          if (frame.type === "desktop_plugin_receipt" || frame.type === "desktop_plugin_result") {
            return;
          }
          if (frame.type === "desktop_plugin_error") {
            finishError(new Error(frame.code));
            return;
          }
        }
        finishError(new Error("invalid desktop plugin frame"));
      }, (error) => {
        this.closed = true;
        this.clearPeerRequests();
        this.clearPeerRequests();
        if (!authenticated) {
          reject(error ?? new Error("desktop plugin disconnected"));
        }
        this.options.onDisconnected?.();
      });
      this.connection = connection;
      timer = setTimeout(() => finishError(new Error("desktop plugin handshake timeout")), this.options.handshakeTimeoutMs ?? DEFAULT_DESKTOP_PLUGIN_HANDSHAKE_TIMEOUT_MS);
      socket.once("connect", () => {
        try {
          const target = this.options.target;
          connection.send({
            type: "desktop_plugin_hello",
            protocolVersion: DESKTOP_PLUGIN_PROTOCOL_VERSION,
            endpointId: target.endpointId,
            sessionId: target.sessionId,
            normalizedCwd: target.normalizedCwd,
            ...(this.options.sessionFile ? { sessionFile: this.options.sessionFile } : {}),
            ...(process.env.MAESTRO_HERDR_LAUNCH_NONCE ? { launchNonce: process.env.MAESTRO_HERDR_LAUNCH_NONCE } : {}),
            processGeneration: target.processGeneration,
            capabilities: this.options.capabilities,
            ...(this.options.features ? { features: this.options.features } : {}),
            clientNonce: randomBytes(16).toString("hex"),
            secret: this.options.secret,
            ...(process.env.E2E_RELEASE_VERSION ? { releaseVersion: process.env.E2E_RELEASE_VERSION } : { releaseVersion: this.options.releaseVersion ?? MOBILE_RELEASE_VERSION }),
          });
        } catch (error) {
          finishError(error instanceof Error ? error : new Error("desktop plugin hello failed"));
        }
      });
    });
    return this.ready;
  }

  private async handlePlanResponse(response: DesktopPlanResponse): Promise<void> {
    try {
      await this.options.onPlanResponse?.(response);
      this.connection?.send({ type: "desktop_plan_result", requestId: response.requestId, kind: response.kind, status: "accepted" });
    } catch (error) {
      try {
        this.connection?.send({ type: "desktop_plan_result", requestId: response.requestId, kind: response.kind, status: "failed", error: { code: "plugin_plan_rejected", message: sanitizedMessage(error) } });
      } catch {
        // The connection is already closed; there is no upstream acknowledgement to send.
      }
    }
  }
  private handlePlanRefineAction(action: DesktopPlanRefineAction): void {
    void (async () => {
      try {
        await this.options.onPlanRefine?.(action);
      } catch {
        // A failed relay stays local: Flow is the only authority for terminal state.
      }
    })();
  }

  private handleAskResponse(response: DesktopAskResponse): void {
    void (async () => {
      try {
        await this.options.onAskResponse?.(response);
        this.connection?.send({
          type: "desktop_ask_result",
          requestId: response.requestId,
          toolCallId: response.toolCallId,
          status: "accepted",
        });
      } catch (error) {
        try {
          this.connection?.send({
            type: "desktop_ask_result",
            requestId: response.requestId,
            toolCallId: response.toolCallId,
            status: "failed",
            error: { code: "plugin_ask_rejected", message: sanitizedMessage(error) },
          });
        } catch {
          // The connection is already closed; there is no upstream acknowledgement to send.
        }
      }
    })();
  }

  private clearPeerRequests(): void {
    for (const [requestId, pending] of this.pendingPeer) { clearTimeout(pending.timer); pending.resolve({ type: "desktop_peer_result", requestId, status: "unknown", error: { code: "disconnected" } }); }
    this.pendingPeer.clear();
  }

  async requestPeers(request: DesktopPeerRequest): Promise<DesktopPeerResult> {
    const fail = (code: string): DesktopPeerResult => ({ type: "desktop_peer_result", requestId: request.requestId, status: "failed", error: { code } });
    if (!isDesktopPeerRequest(request)) return fail("invalid_frame");
    if (this.closed || !this.isConnected) return fail("disconnected");
    await this.connect();
    if (!this.supportsPeerMessaging) return fail("feature_not_negotiated");
    if (request.deadlineAt <= Date.now() || request.deadlineAt > Date.now() + DESKTOP_PEER_MAX_DEADLINE_MS) return fail("deadline_exceeded");
    if (this.pendingPeer.has(request.requestId)) return fail("duplicate_request");
    if (this.pendingPeer.size >= DESKTOP_PEER_MAX_PEERS) return fail("busy");
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.pendingPeer.delete(request.requestId); resolve({ type: "desktop_peer_result", requestId: request.requestId, status: "unknown", error: { code: "deadline_exceeded" } }); }, request.deadlineAt - Date.now());
      this.pendingPeer.set(request.requestId, { resolve, timer });
      try { this.connection?.send(request); } catch { clearTimeout(timer); this.pendingPeer.delete(request.requestId); resolve(fail("disconnected")); }
    });
  }

  async sendModelSelect(event: Extract<DesktopPluginEvent, { event: "model_select" }>): Promise<void> {
    await this.sendEvent(event);
  }

  async sendThinkingLevelSelect(event: Extract<DesktopPluginEvent, { event: "thinking_level_select" }>): Promise<void> {
    await this.connect();
    if (!this.supportsThinkingLevelSelect) return;
    await this.sendEvent(event);
  }

  async sendRuntimeStatus(event: Extract<DesktopPluginEvent, { event: "runtime_status" }>): Promise<void> {
    await this.connect();
    if (!this.supportsRuntimeStatus) return;
    await this.sendEvent(event);
  }

  async sendSessionSummary(event: Extract<DesktopPluginEvent, { event: "session_summary" }>, allowRuntimeFallback = true): Promise<void> {
    await this.connect();
    if (this.supportsSessionSummary) {
      await this.sendEvent(event);
      return;
    }
    // 只有输入时间更新时，不向未协商摘要的旧 Broker 伪发运行状态事件。
    if (allowRuntimeFallback && this.supportsRuntimeStatus) {
      await this.sendEvent({
        type: "desktop_plugin_event",
        event: "runtime_status",
        runtimeStatus: event.summary.runtimeStatus,
      });
    }
  }

  async sendExecutionSummary(event: Extract<DesktopPluginEvent, { event: "execution_summary" }>): Promise<void> {
    await this.connect();
    if (this.supportsExecutionSummary) await this.sendEvent(event);
  }

  private async sendEvent(event: DesktopPluginEvent): Promise<void> {
    await this.connect();
    if (this.closed || !this.connection) throw new Error("desktop plugin disconnected");
    this.connection.send(event);
  }

  async sendAskRequest(request: DesktopAskRequest): Promise<void> {
    await this.connect();
    if (this.closed || !this.connection) throw new Error("desktop plugin disconnected");
    this.connection.send(request);
  }

  async sendAskCancellation(request: DesktopAskRequest): Promise<void> {
    await this.connect();
    if (this.closed || !this.connection) throw new Error("desktop plugin disconnected");
    const response: DesktopAskResponse = {
      type: "desktop_ask_response",
      requestId: request.requestId,
      toolCallId: request.toolCallId,
      response: { id: request.requestId, cancelled: true },
    };
    this.connection.send(response);
  }

  async sendPlanRequest(request: DesktopPlanRequest): Promise<void> {
    await this.connect();
    if (this.closed || !this.connection) throw new Error("desktop plugin disconnected");
    this.connection.send(request);
  }

  async sendPlanCancellation(request: DesktopPlanRequest): Promise<void> {
    await this.connect();
    if (this.closed || !this.connection) throw new Error("desktop plugin disconnected");
    this.connection.send({ type: "desktop_plan_cancel", requestId: request.requestId, kind: request.kind });
  }

  /** Relay one Review & Refine frame (snapshot, update, or user action). */
  async sendPlanRefine(message: DesktopPlanRefineAction | DesktopPlanRefineSnapshot | DesktopPlanRefineUpdate): Promise<void> {
    if (!this.supportsPlanRefine) throw new Error("feature_not_negotiated");
    await this.connect();
    if (this.closed || !this.connection) throw new Error("desktop plugin disconnected");
    this.connection.send(message);
  }


  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearPeerRequests();
    this.connection?.close();
  }

  /** True only after the Plugin advertised plan-refine-v1 in its ready frame. */
  get isPlanRefineSupported(): boolean {
    return this.supportsPlanRefine;
  }

  get isConnected(): boolean {
    return Boolean(this.connection) && !this.closed;
  }
}
