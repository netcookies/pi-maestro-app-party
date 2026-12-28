import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { RawData } from "ws";
import { URL } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { readFile, stat } from "node:fs/promises";
import { realpath } from "node:fs/promises";
import { isAbsolute, normalize, join } from "node:path";
import { homedir, tmpdir } from "node:os";
import type {
  ClientCommand,
  HostEvent,
  HostSessionList,
  HostStatus,
  SessionSnapshot,
  ProtocolCapability,
  ProtocolHello,
  JsonValue,
  MobileRolloutMode,
} from "@maestro-mobile/mobile-sdk/protocol";
import type { DesktopPluginTarget } from "@maestro-mobile/shared";
import type { HostController } from "../host-controller.js";
import { toDesktopRefineAction } from "../plugin/refine-protocol-projection.js";
import type { SessionTargetIdentity } from "../control/SessionDirectory.js";
import type { CommandResult as ApplicationCommandResult } from "../application/session-command-service.js";
import {
  isCompatibleProtocolVersion,
  isProtocolRevision,
  isReleaseVersion,
  MOBILE_PROTOCOL_MAJOR,
  MOBILE_PROTOCOL_REVISION,
  MOBILE_SDK_VERSION,
  parseRolloutMode,
  validateClientCommand,
  validateProtocolHello,
} from "@maestro-mobile/mobile-sdk/protocol";
import { isSessionTargetIdentity, isDesktopPluginTarget } from "@maestro-mobile/shared";

const HOST_PROTOCOL_CAPABILITIES: ProtocolCapability[] = [
  "session_control",
  "desktop_plugin_control",
  "extension_ui",
  "monitor_read",
  "session_filter",
  "session_list_scope",
  "session_windows",
  "notification_history",
  "execution_projection_read",
  "plan",
  "plan_refine",
  "herdr_launch",
  "herdr_settings",
  "herdr_session_close",
];

/** Legacy clients predate protocolRevision and are bridged only for known releases. */
const DEFAULT_LEGACY_RELEASE_VERSIONS = ["0.9.5"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const ROLLOUT_MUTATING_COMMANDS = new Set([
  "open_session",
  "launch_pi_session",
  "update_maestro_settings",
  "set_model",
  "set_thinking",
  "goal_control",
  "compact",
  "rename_session",
  "close_session",
  "prompt",
  "steer",
  "follow_up",
  "abort",
  "extension_ui_response",
  "desktop_plan_response",
  "plan_refine_action",
]);

function isMutatingCommand(command: ClientCommand): boolean {
  return ROLLOUT_MUTATING_COMMANDS.has(command.type);
}

export interface MobileHostServerOptions {
  token?: string;
  corsOrigin?: string;
  /** WS Origin 额外白名单（除 loopback 与绑定 host 外的受信来源，如显式 LAN IP） */
  allowedOrigins?: string[];
  /** 入站单帧上限（字节）。默认 8MB；测试可注入小值验证超限隔离 */
  maxPayload?: number;
  /** 背压软高水位（字节），默认 1MB */
  highWaterMarkBytes?: number;
  /** 背压硬上限（字节，约束队列驻留），默认 32MB */
  hardLimitBytes?: number;
  /** required 帧持续越阈的宽限期（ms），默认 5000 */
  slowGraceMs?: number;
  /** 心跳周期（ms）：每周期 ping，下周期仍无 pong 则 terminate。默认 30s；测试可注入小值 */
  heartbeatIntervalMs?: number;
  /** Mobile Protocol v2 rollout. Defaults to enabled. */
  rolloutMode?: MobileRolloutMode;
  /** Host product version used for diagnostics and getReleaseContract(). */
  releaseVersion?: string;
  /** Exact product releases accepted by the pre-SDK legacy bridge. */
  legacyReleaseVersions?: readonly string[];
}

interface ClientSocket {
  id: string;
  ws: WebSocket;
  /** in-flight 命令数（并发限制） */
  inflight: number;
  /** 已进入关闭流程：发送出口短路 + 背压关断幂等 */
  closing: boolean;
  /** 被丢弃的 best_effort 帧计数（观测用，60s 节流汇总） */
  droppedFrames: number;
  lastDropLogAt: number;
  /** 背压宽限：首次越阈时间戳，持续越阈达宽限期才 close，避免突发抖动误杀 */
  slowSince: number;
  /** 连续未应答心跳数：达上限才 terminate（单次漏答不得误杀活连接） */
  heartbeatMisses: number;
  /** Protocol v2 hello 完成后才允许接收命令和发送业务事件。 */
  handshaken: boolean;
  capabilities: ProtocolCapability[];
}

/**
 * MobileHostServer — 移动端直连服务器（HTTP REST + WebSocket）
 *
 * 直连模式：同一局域网/同机，无 relay。
 * - WS: /ws 实时事件流 + 客户端命令
 * - HTTP: /api/health, /api/status, /api/sessions, /api/maestro
 *
 * 安全：token 可选（Bearer header 或 ?token=）
 */
export class MobileHostServer {
  private readonly server: Server;
  private readonly webSocketServer: WebSocketServer;
  private readonly clients = new Set<ClientSocket>();
  /** 单客户端并发命令上限：超过则拒绝，防命令洪泛（DoS） */
  private static readonly MAX_CONNECTIONS = 32;
  private static readonly MAX_CONCURRENT_COMMANDS = 8;
  /** 软高水位：best_effort 帧越阈即丢；required 帧持续越阈达宽限期才断线。
   * 必须显著低于硬顶，否则「required 宽限投递」区间被压缩到几乎不存在 */
  private static readonly HIGH_WATER_MARK_BYTES = 1 * 1024 * 1024;
  /** 硬上限：约束队列驻留（buffered + 新帧）。默认 32MB：实测合法最大帧（4000 条 snapshot）≈7.4MB，
   * 留 4× 余量；单帧自身越顶不阻断（防重连死循环），只告警 */
  private static readonly HARD_LIMIT_BYTES = 32 * 1024 * 1024;
  private static readonly SLOW_GRACE_MS = 5_000;
  private static readonly DROP_LOG_INTERVAL_MS = 60_000;
  /** 连续未应答次数上限：3 = 容忍两次漏答（默认 30s 周期即约 90s 无响应/无数据才判定死连） */
  private static readonly HEARTBEAT_MAX_MISSES = 3;
  private unsubscribeController: (() => void) | undefined;
  /** listen() 等待中的错误回调；非空表示正在绑定端口 */
  private listenError: ((error: Error) => void) | undefined;
  private boundHost = "0.0.0.0";
  /** 背压参数（构造时从 options 解析，默认取静态常量） */
  private readonly highWaterMarkBytes: number;
  private readonly hardLimitBytes: number;
  private readonly slowGraceMs: number;
  private readonly rolloutMode: MobileRolloutMode;
  private readonly releaseVersion: string;
  private readonly legacyReleaseVersions: ReadonlySet<string>;

  constructor(
    private readonly controller: HostController,
    private readonly options: MobileHostServerOptions = {},
  ) {
    this.webSocketServer = new WebSocketServer({ noServer: true, maxPayload: this.options.maxPayload ?? 8 * 1024 * 1024 });
    this.highWaterMarkBytes = this.options.highWaterMarkBytes ?? MobileHostServer.HIGH_WATER_MARK_BYTES;
    this.hardLimitBytes = this.options.hardLimitBytes ?? MobileHostServer.HARD_LIMIT_BYTES;
    this.slowGraceMs = this.options.slowGraceMs ?? MobileHostServer.SLOW_GRACE_MS;
    this.rolloutMode = parseRolloutMode(this.options.rolloutMode ?? process.env.MAESTRO_MOBILE_ROLLOUT);
    // Keep Mobile's product/version diagnostics owned by Host. The SDK version is
    // independent metadata and must never become the product release gate.
    this.releaseVersion = this.options.releaseVersion ?? this.controller.getStatus().version;
    this.legacyReleaseVersions = new Set(this.options.legacyReleaseVersions ?? DEFAULT_LEGACY_RELEASE_VERSIONS);
    this.server = createServer((request, response) => {
      void this.handleHttp(request, response);
    });
    this.server.on("upgrade", (request, socket, head) => {
      this.handleUpgrade(request, socket, head);
    });
    // 常驻单一 error 入口：启动期错误只交给 listen() 的 reject，以免与友好提示重复打印原始错误；
    // listen 成功后的 server error（EMFILE 等）无监听者时会以 uncaughtException 崩掉守护进程，故仅记录不抛出。
    this.server.on("error", (error) => {
      const pending = this.listenError;
      this.listenError = undefined;
      if (pending) pending(error);
      else console.error("[maestro-mobile] http server error:", error);
    });

    this.webSocketServer.on("connection", (ws) => {
      if (this.clients.size >= MobileHostServer.MAX_CONNECTIONS) {
        console.warn(`[maestro-mobile] ws rejected: too many connections (limit=${MobileHostServer.MAX_CONNECTIONS})`);
        ws.close(1013, "too many connections");
        return;
      }
      const client: ClientSocket = { id: crypto.randomUUID(), ws, inflight: 0, closing: false, droppedFrames: 0, lastDropLogAt: 0, slowSince: 0, heartbeatMisses: 0, handshaken: false, capabilities: [] };
      this.clients.add(client);
      // 故障隔离到连接粒度（本 run 主根因）：此前无 error listener，超限/非法帧的 error 事件直接变
      // uncaughtException → cli fatal() → 整个 host 退出（单手机一帧崩掉所有客户端）。现在只断该连接，
      // 其余连接无感。listener 必须先于任何 send 注册。
      ws.on("error", (error: Error & { code?: string }) => {
        // 注意：ws 在协议错误路径（receiverOnError）已同步发过 close 帧，此处不得 terminate，
        // 否则抢掉 1009 通知，客户端只能看到裸 TCP 断。幂等 closing 标记下走 graceful 重复 close（无副作用）。
        console.error(`[maestro-mobile] ws error client=${client.id} code=${error.code ?? "-"} message=${sanitizeWsErrorMessage(error.message, [this.options.token ?? ""])} (isolated)`);
        this.closeClient(client, "ws_error");
      });
      // 活性由标准 ping/pong 心跳维护（见 startHeartbeat）：客户端栈（RN OkHttp/浏览器/Node ws）
      // 均自动应答 pong，无需改协议。半开连接、死 socket 在下个周期被 terminate，
      // 也封住 close() 等失联连接 graceful close 的≈30s 悬挂。
      ws.on("pong", () => {
        client.heartbeatMisses = 0;
      });
      ws.on("message", (data) => {
        // 收到任何入站数据即证明连接存活，清零漏答计数（防止 iOS/RN 客户端因底层 pong 延迟被心跳误杀）
        client.heartbeatMisses = 0;
        if (client.inflight >= MobileHostServer.MAX_CONCURRENT_COMMANDS) {
          // 限流拒绝也要回 in_reply_to：否则客户端那条命令挂 30s 超时。
          // 此处解析一次只为取 id；解析失败回空（真正的 invalid_json 判定在 handleClientMessage 里）
          let replyTo = "";
          try {
            const parsed = JSON.parse(data.toString()) as { id?: unknown };
            if (typeof parsed?.id === "string") replyTo = parsed.id;
          } catch { /* 非 JSON：无 id 可回 */ }
          this.sendError(client, "too_many_commands", undefined, replyTo);
          return;
        }
        client.inflight++;
        // .catch 不可省：void 链上任何 rejection（含未来新增分支）都会经 unhandledRejection 冒到 cli fatal() 退进程
        void this.handleClientMessage(client, data)
          .catch((error: unknown) => {
            console.error(`[maestro-mobile] ws command crashed client=${client.id}:`, error instanceof Error ? sanitizeWsErrorMessage(error.message, [this.options.token ?? ""]) : error);
          })
          .finally(() => {
            client.inflight--;
          });
      });
      ws.on("close", (code: number, reason: Buffer) => {
        client.closing = true;
        if (client.droppedFrames > 0) {
          console.warn(`[maestro-mobile] ws closed client=${client.id} code=${code} droppedTotal=${client.droppedFrames}`);
        } else if (code !== 1000 && code !== 1001) {
          console.warn(`[maestro-mobile] ws closed client=${client.id} code=${code} reason=${sanitizeWsErrorMessage(reason.toString(), [this.options.token ?? ""]).slice(0, 60)}`);
        }
        this.clients.delete(client);
      });
      // Protocol v2 要求 client hello 先于所有 HostEvent。

    });

    this.unsubscribeController = this.controller.onEvent((event) => {
      let payload: string;
      try {
        payload = JSON.stringify(event);
      } catch (error) {
        // 序列化失败（循环引用/BigInt）属事件自身缺陷：只记一次不抛出（controller 侧已有 per-listener 防护，
        // 但本 listener 抛错会使本事件对其后客户端丢失——提前 return 避免半途截断）
        console.error(`[maestro-mobile] ws broadcast serialize failed type=${(event as { type?: string }).type ?? "?"}:`, error instanceof Error ? error.message : error);
        return;
      }
      // 协议层可丢性（packages/shared/src/protocol.ts:324-328）：只有 timeline_delta 声明「尚不存在可忽略，
      // 终态由 timeline_item 补齐」。其余事件无 server 侧重放保证，一律 required（宁断不默丢）。
      const delivery = event.type === "timeline_delta" ? "best_effort" : "required";
      const windowed = this.controller.windowEvent(event);
      const preview = windowed === event ? payload : JSON.stringify(windowed);
      for (const client of [...this.clients]) {
        if (event.type.endsWith("_projection_updated") && !client.capabilities.includes("execution_projection_read")) continue;
        if (event.type.startsWith("desktop_plan_") && !client.capabilities.includes("plan")) continue;
        this.sendFrame(client, client.capabilities.includes("session_windows") ? preview : payload, delivery, event.type);
      }
    });
  }

  private remoteOf(ws: WebSocket): string {
    return (ws as unknown as { _socket?: { remoteAddress?: string } })._socket?.remoteAddress ?? "-";
  }

  /** 心跳周期句柄 */
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;

  /**
   * 服务端心跳：每周期对无响应的连接 terminate（半开/死 socket），有响应则 ping。
   * 替代此前没用的 ws.setTimeout（WebSocket 对象无此方法）；也让 close():「graceful 等待」不再被失联连接拖≈30s。
   */
  private startHeartbeat(intervalMs: number): void {
    if (this.heartbeatTimer) return; // 幂等：重复 listen 不得叠加 interval（否则多路 ping/terminate）
    this.heartbeatTimer = setInterval(() => {
      for (const client of [...this.clients]) {
        // 必须容忍一次漏答：本机 event loop 卡顶（实测 load>150）会让 pong 排队跨过半个周期，
        // 单次未应答即 terminate 会误杀健康连接（表现为手机无端断线，需重连+补拉）。
        if (client.heartbeatMisses >= MobileHostServer.HEARTBEAT_MAX_MISSES) {
          console.warn(`[maestro-mobile] ws heartbeat lost client=${client.id} remote=${this.remoteOf(client.ws)} misses=${client.heartbeatMisses} → terminate`);
          this.closeClient(client, "heartbeat_lost");
          continue;
        }
        client.heartbeatMisses++;
        try {
          client.ws.ping();
        } catch {
          this.closeClient(client, "ping_failed");
        }
      }
    }, intervalMs);
    this.heartbeatTimer.unref?.(); // 不阻止进程退出
  }

  private sendProtocolError(client: ClientSocket, code: "protocol_version_unsupported" | "protocol_hello_required" | "release_version_unsupported" | "invalid_frame", message: string): void {
    this.sendFrame(client, {
      type: "protocol_error",
      code,
      message,
      supportedVersion: MOBILE_PROTOCOL_MAJOR,
    }, "required", "protocol_error");
    setTimeout(() => this.closeClient(client, code), 0).unref?.();
  }

  private acceptProtocolHello(client: ClientSocket, hello: ProtocolHello): void {
    if (!isCompatibleProtocolVersion(hello.protocolVersion)) {
      this.sendProtocolError(client, "protocol_version_unsupported", `Protocol major ${String(hello.protocolVersion)} is unsupported`);
      return;
    }

    // protocolRevision marks the SDK-era handshake. It is an additive schema
    // revision, not a product release: only a revision we understand is valid.
    const isSdkPeer = hello.protocolRevision !== undefined;
    if (isSdkPeer && !isProtocolRevision(hello.protocolRevision)) {
      this.sendProtocolError(client, "protocol_version_unsupported", "Protocol revision is malformed");
      return;
    }
    if (isSdkPeer && hello.protocolRevision !== MOBILE_PROTOCOL_REVISION) {
      this.sendProtocolError(client, "protocol_version_unsupported", `Protocol revision ${hello.protocolRevision} is unsupported`);
      return;
    }

    // Pre-SDK clients may optionally identify their product release. Keep the
    // bridge allowlist explicit and exact; never use an arbitrary client claim
    // as the release echoed by protocol_ready. A new SDK peer skips this gate.
    let legacyRelease: string | undefined;
    if (!isSdkPeer) {
      const claimedRelease = hello.releaseVersion ?? (isReleaseVersion(hello.clientVersion) ? hello.clientVersion : undefined);
      if (claimedRelease !== undefined && !this.legacyReleaseVersions.has(claimedRelease)) {
        this.sendProtocolError(client, "release_version_unsupported", `Legacy release ${claimedRelease} is unsupported`);
        return;
      }
      legacyRelease = claimedRelease;
    }

    client.handshaken = true;
    client.capabilities = hello.capabilities;
    this.sendFrame(client, {
      type: "protocol_ready",
      protocolVersion: MOBILE_PROTOCOL_MAJOR,
      ...(isSdkPeer ? { protocolRevision: MOBILE_PROTOCOL_REVISION, sdkVersion: MOBILE_SDK_VERSION } : {}),
      hostVersion: this.controller.getStatus().version,
      capabilities: this.rolloutMode === "disabled" ? [] : HOST_PROTOCOL_CAPABILITIES,
      revision: this.controller.directory.revision,
      ...(legacyRelease !== undefined ? { releaseVersion: legacyRelease } : {}),
      rolloutMode: this.rolloutMode,
    }, "required", "protocol_ready");
    this.sendFrame(client, { type: "host_status", status: "connected", seq: 0 }, "required", "host_status");
    this.sendFrame(client, { type: "host_info", info: this.controller.getStatus(), seq: 0 }, "required", "host_info");
    if (this.rolloutMode !== "disabled") {
      for (const event of this.controller.currentDesktopExecutionEvents()) this.sendFrame(client, event, "required", event.type);
      for (const event of this.controller.pendingDesktopAskEvents()) this.sendFrame(client, event, "required", event.type);
      if (hello.capabilities.includes("plan")) {
        for (const event of this.controller.pendingDesktopPlanEvents()) this.sendFrame(client, event, "required", event.type);
      }
      if (hello.capabilities.includes("plan_refine")) {
        for (const event of this.controller.pendingDesktopRefineEvents()) this.sendFrame(client, event, "required", event.type);
      }
    }
  }

  /**
   * 单一发送出口（故障隔离 + 背压收口）：所有 WS 写出必须经此，不得直接 ws.send。
   * - required（command_result/握手/协议错误/timeline_item/session_updated/raw_event/…）：
   *   越阈不静默丢；持续越阈达宽限期 close(1013)，由客户端重连 + P2-2 snapshot 补拉自愈。
   *   不自研排队/drain 补发：消除 close×drain 竞态，局域网工具不值得该复杂度。
   * - best_effort（仅 timeline_delta）：越阈直接丢弃并计数，终态由后续 timeline_item 补齐，不断线。
   */
  private sendFrame(client: ClientSocket, message: object | string, delivery: "required" | "best_effort", kind = "object"): boolean {
    if (client.closing || client.ws.readyState !== client.ws.OPEN) return false;
    if (!client.handshaken && kind !== "protocol_ready" && kind !== "protocol_error") return false;
    let payload: string;
    try {
      payload = typeof message === "string" ? message : JSON.stringify(message);
    } catch (error) {
      console.error(`[maestro-mobile] ws sendFrame serialize failed kind=${kind} client=${client.id}:`, error instanceof Error ? error.message : error);
      return false;
    }
    const buffered = client.ws.bufferedAmount;
    // 硬顶语义：约束的是「队列驻留」，不是「单帧大小」。
    // 实测合法最大帧 = 4000 条 timeline 的 snapshot ≈ 7.4MB（本机 164MB 会话），
    // 若把超限单帧也断线，客户端重连后会再次拉到同一帧 → 重连死循环，比 OOM 更糟。
    // 因此：单帧自身越顶 → 照发（它是唯一副本）+ 告警；积压+新帧越顶 → 断线重连自愈。
    const payloadBytes = Buffer.byteLength(payload);
    if (payloadBytes > this.hardLimitBytes) {
      console.warn(`[maestro-mobile] ws oversized required frame client=${client.id} kind=${kind} bytes=${payloadBytes} limit=${this.hardLimitBytes} (sent anyway; data-layer budget is separate concern)`);
      return this.rawSend(client, payload);
    }
    if (buffered + payloadBytes > this.hardLimitBytes) {
      // 硬顶：无论何种投递都先断线；required 走到这里绝不静默丢数据（断线重连才是既定自愈路径）
      console.warn(`[maestro-mobile] ws buffer hard limit client=${client.id} remote=${this.remoteOf(client.ws)} buffered=${buffered} frame=${payloadBytes} → close(1013)`);
      this.closeClient(client, "slow_consumer");
      return false;
    }
    if (buffered >= this.highWaterMarkBytes) {
      if (delivery === "best_effort") {
        client.droppedFrames++;
        const now = Date.now();
        if (now - client.lastDropLogAt >= MobileHostServer.DROP_LOG_INTERVAL_MS) {
          client.lastDropLogAt = now;
          console.warn(`[maestro-mobile] ws slow consumer client=${client.id} remote=${this.remoteOf(client.ws)} buffered=${buffered} droppedSinceLastLog (best_effort frames, continuing)`);
        }
        return false;
      }
      if (!client.slowSince) {
        client.slowSince = Date.now();
      } else if (Date.now() - client.slowSince >= this.slowGraceMs) {
        // required 帧无法送达：与其默默丢，不如在可重连边界上断线（1013 = retryable，与满载拒绝同码）
        console.warn(`[maestro-mobile] ws slow consumer exceeded grace client=${client.id} remote=${this.remoteOf(client.ws)} buffered=${buffered} → close(1013)`);
        this.closeClient(client, "slow_consumer");
      }
      // 宽限期内：不丢、不断，交给 ws 内部缓冲（软/硬双阈值 + 5s 宽限，驻留有界）
      return this.rawSend(client, payload);
    }
    client.slowSince = 0;
    return this.rawSend(client, payload);
  }

  private rawSend(client: ClientSocket, payload: string): boolean {
    // 关闭可能就在本次 sendFrame 判定内发生（硬顶/宽限到期）：此时不得再写，
    // 否则「已判定必须送达」的那一帧反而静默丢失（ws 对 CLOSING 只累加计数不报错）。
    if (client.closing) return false;
    try {
      client.ws.send(payload);
      return true;
    } catch (error) {
      // 理论上仅 CONNECTING 态会同步抛（服务端不可达）；保留隔离防未来分支变化
      console.error(`[maestro-mobile] ws send threw client=${client.id}:`, error instanceof Error ? error.message : error);
      this.closeClient(client, "send_failed");
      return false;
    }
  }

  /**
   * 幂等关闭：只由首个调用者真正关。默认 graceful close（让 close 帧送达，客户端能看到 1013/reason）；
   * ws 内部已在协议错误路径自行发过 close 帧（receiverOnError），重复 close 无副作用。
   * heartbeat_lost/ping_failed 等对端已死的场景直接 terminate 强制拆。
   */
  private closeClient(client: ClientSocket, reason: string): void {
    if (client.closing) return;
    client.closing = true;
    this.clients.delete(client);
    try {
      if (reason === "heartbeat_lost" || reason === "ping_failed" || reason === "send_failed") {
        client.ws.terminate();
      } else {
        client.ws.close(1013, reason);
        // graceful close 对端不应答时不等≈30s closeTimeout：2s 后强制拆
        setTimeout(() => {
          try { client.ws.terminate(); } catch { /* 已清理 */ }
        }, 2_000).unref?.();
      }
    } catch (error) {
      console.error(`[maestro-mobile] ws close failed client=${client.id} reason=${reason}:`, error instanceof Error ? error.message : error);
    }
  }

  getReleaseContract(): { releaseVersion: string; protocolVersion: typeof MOBILE_PROTOCOL_MAJOR; rolloutMode: MobileRolloutMode } {
    return { releaseVersion: this.releaseVersion, protocolVersion: MOBILE_PROTOCOL_MAJOR, rolloutMode: this.rolloutMode };
  }

  listen(port: number, hostname = "0.0.0.0"): Promise<void> {
    this.boundHost = hostname;
    return new Promise((resolve, reject) => {
      // EADDRINUSE / EACCES / 非法绑定地址都以 server 的 error 事件产生。此前无监听者：
      // 该 Promise 永不 settle，错误以 uncaughtException 裸崩（而此时 cli 的 handler 尚未注册）。
      this.listenError = reject;
      this.server.listen(port, hostname, () => {
        this.listenError = undefined;
        // 心跳必须在绑定成功后启动：放在 listen() 之前时，EADDRINUSE 会留下一个无人 cleanup 的 interval，
        // 且同实例重试 listen() 会覆盖 heartbeatTimer，使 close() 只能清最后一个。
        this.startHeartbeat(this.options.heartbeatIntervalMs ?? 30_000);
        resolve();
      });
    });
  }

  address(): { port: number } {
    const address = this.server.address();
    if (!address || typeof address === "string") {
      throw new Error("Server is not listening on a TCP port");
    }
    return { port: address.port };
  }

  async close(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined; // 必须置空：否则幂等守卫会阻止下次 listen() 重启心跳
    }
    this.unsubscribeController?.();
    for (const client of this.clients) {
      client.ws.close();
    }
    this.clients.clear();
    this.webSocketServer.close();
    // 失联/半开连接的 graceful close 帧无应答，wss.close 会等 ws 内部≈30s closeTimeout：
    // 优雅等待有界（3s），超时后强拆残留 socket，shutdown 不再悬挂。
    await new Promise<void>((resolve) => {
      const forceSockets = () => {
        for (const socket of this.webSocketServer.clients) {
          try { socket.terminate(); } catch { /* 已断开 */ }
        }
      };
      const timer = setTimeout(() => { forceSockets(); resolve(); }, 3_000);
      this.webSocketServer.once("close", () => { clearTimeout(timer); resolve(); });
    });
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => (error ? reject(error) : resolve()));
    });
  }

  // ── HTTP ──────────────────────────────────────────────────────────────────

  private async handleHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
      applyCorsHeaders(response, this.options.corsOrigin);
      if (request.method === "OPTIONS") {
        response.statusCode = 204;
        response.end();
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/pair-short") {
        // 两段式配对：短码换取 {token, ips}。此端点不做 token 鉴权——短码本身就是一次性凭证（5 分钟 TTL）。
        const code = url.searchParams.get("code") ?? "";
        const { consumePairingCode } = await import("./pairing-codes.js");
        const entry = await consumePairingCode(code);
        if (!entry) {
          writeJson(response, 404, { error: "pairing code invalid or expired" });
          return;
        }
        writeJson(response, 200, { token: entry.token, ips: entry.ips, port: entry.port });
        return;
      }


      if (!this.authorized(request, url)) {
        writeJson(response, 401, { error: "Unauthorized" });
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/health") {
        writeJson(response, 200, { ok: true });
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/status") {
        const status = this.controller.getStatus();
        writeJson(response, 200, status satisfies HostStatus);
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/herdr-favorites") {
        const settings = await this.controller.getHerdrSettings();
        writeJson(response, 200, { favorites: settings.favorites });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/herdr-favorites") {
        const body = await readJsonBody(request);
        const patch = typeof body === "object" && body !== null ? body as Record<string, unknown> : {};
        const addFavorite = typeof patch.addFavorite === "string" ? patch.addFavorite : undefined;
        const removeFavorite = typeof patch.removeFavorite === "string" ? patch.removeFavorite : undefined;
        const reorderFavorites = Array.isArray(patch.reorderFavorites)
          ? patch.reorderFavorites.filter((entry): entry is string => typeof entry === "string")
          : undefined;
        if (addFavorite !== undefined && !(await isSafeFavoritePath(addFavorite))) {
          writeJson(response, 400, { error: "addFavorite must be an existing absolute directory path" });
          return;
        }
        if (reorderFavorites !== undefined) {
          // isSafeFavoritePath 是异步的；必须 await 后才能判断，否则 Promise 恒为真值而绕过校验。
          const checks = await Promise.all(reorderFavorites.map(isSafeFavoritePath));
          if (!checks.every(Boolean)) {
            writeJson(response, 400, { error: "reorderFavorites entries must be existing absolute directory paths" });
            return;
          }
        }
        const updated = await this.controller.updateHerdrSettings({
          ...(addFavorite !== undefined ? { addFavorite: await realpath(addFavorite) } : {}),
          ...(removeFavorite !== undefined ? { removeFavorite } : {}),
          ...(reorderFavorites !== undefined ? { reorderFavorites } : {}),
        });
        writeJson(response, 200, { favorites: updated.favorites });
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/notifications") {
        writeJson(response, 200, await this.controller.readNotificationConfig());
        return;
      }
      if (request.method === "PUT" && url.pathname === "/api/notifications") {
        const body = await readJsonBody(request);
        writeJson(response, 200, await this.controller.updateNotificationConfig(body));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/notifications/test") {
        writeJson(response, 200, await this.controller.testNotification(url.searchParams.get("providerId") ?? undefined));
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/desktop/current") {
        const target = desktopTargetFromQuery(url);
        if (target === null) {
          writeJson(response, 400, { error: "exact target requires sessionId, endpointId, normalizedCwd, and processGeneration" });
          return;
        }
        writeJson(response, 200, this.controller.getDesktopCurrentStatus(target ?? undefined));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/sessions") {
        const cwd = url.searchParams.get("cwd") ?? undefined;
        const limitRaw = url.searchParams.get("limit");
        const limit = limitRaw === null ? undefined : Number(limitRaw);
        const cursor = url.searchParams.get("cursor") ?? undefined;
        const query = url.searchParams.get("query") ?? undefined;
        const projectCwds = url.searchParams.getAll("projectCwds").flatMap((value) => value.split(",")).filter(Boolean);
        const list = await this.controller.application.query({
          kind: "session_list",
          options: {
            ...(cwd ? { cwd } : {}),
            ...(projectCwds.length ? { projectCwds } : {}),
            ...(limitRaw !== null ? { limit } : {}),
            ...(cursor ? { cursor } : {}),
            ...(query ? { query } : {}),
          },
        });
        writeJson(response, 200, list);
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/maestro") {
        const state = await this.controller.application.readMaestroState();
        writeJson(response, 200, state);
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/maestro-settings") {
        const overview = await this.controller.application.readSettings();
        writeJson(response, 200, overview);
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/pair-ips") {
        // 扫码配对的候选 IP 列表（App 扫短 QR 后拉取；本机全部非内部 IPv4）
        const { networkInterfaces } = await import("node:os");
        const rank = (ip: string): number =>
          ip.startsWith("192.168.") ? 0 : ip.startsWith("10.") ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3;
        const ips: { ip: string; r: number }[] = [];
        for (const addrs of Object.values(networkInterfaces())) {
          for (const a of addrs ?? []) {
            if (a.family !== "IPv4" || a.internal) continue;
            if (a.address.startsWith("169.254.")) continue;
            ips.push({ ip: a.address, r: rank(a.address) });
          }
        }
        ips.sort((x, y) => x.r - y.r);
        writeJson(response, 200, { ips: ips.map((c) => c.ip) });
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/workspace-telemetry") {
        const monitor = await this.controller.application.query({ kind: "monitor" });
        writeJson(response, 200, monitor);
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/live-sessions") {
        writeJson(response, 410, { error: "live session listing is not part of Protocol v2" });
        return;
      }

      // 图片/文件只读预览：绝对路径 + 图片扩展名 + 大小限制
      if (request.method === "GET" && url.pathname === "/api/file") {
        const filePath = url.searchParams.get("path") ?? "";
        const result = await serveImageFile(filePath);
        if (!result) {
          writeJson(response, 400, { error: "Invalid or unsupported file path" });
          return;
        }
        const { data, mime } = result;
        response.writeHead(200, {
          "Content-Type": mime,
          "Content-Length": data.length,
          "Cache-Control": "private, max-age=300",
        });
        response.end(data);
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/extension-ui/pending") {
        writeJson(response, 200, { pending: 0 });
        return;
      }

      writeJson(response, 404, { error: `No route for ${request.method} ${url.pathname}` });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      writeJson(response, 500, { error: message });
    }
  }

  private authorized(request: IncomingMessage, url: URL): boolean {
    const token = this.options.token;
    if (!token) return true;
    const header = request.headers.authorization;
    if (header && header.startsWith("Bearer ")) {
      return header.slice("Bearer ".length).trim() === token;
    }
    return url.searchParams.get("token") === token;
  }

  private handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
    if (url.pathname !== "/ws") {
      socket.destroy();
      return;
    }
    // P0-1：浏览器发起的 WS（带 Origin）必须来自白名单，防恶意网页 drive-by 连接；
    // 非浏览器客户端（RN fetch/ws）通常无 Origin，放行后仍由 token 鉴权把关。
    if (!this.isOriginAllowed(request.headers.origin, request.headers.host)) {
      console.error("[maestro-mobile] WS upgrade rejected: 403 origin=", request.headers.origin);
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    if (!this.authorized(request, url)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      console.error("[maestro-mobile] WS upgrade rejected: 401 (token mismatch) from", request.socket.remoteAddress);
      socket.destroy();
      return;
    }
    this.webSocketServer.handleUpgrade(request, socket, head, (ws) => {
      this.webSocketServer.emit("connection", ws, request);
    });
  }

  /**
   * WS 握手 Origin 白名单：scheme 限定 + loopback 变体 + 绑定 host（非 0.0.0.0 时）
   * + 同源 Host 头 + 显式配置。
   *
   * ISS-20260910-005 收紧（以下均为实测 new URL() 行为，非推断）：
   *  1. scheme 必须落在 http/https/ws/wss：旧实现完全不看 protocol，
   *     `file://`、`data:` 等只要 hostname 对上就放行。
   *  2. 同源比较改用 parsed.host。旧写法 `${hostname}:${parsed.port}` 在无端口时
   *     产生尾冒号（`new URL("http://192.168.1.10").port === ""`）⇒ 永不匹配，
   *     是无效果死比较。parsed.host 已含非默认端口、并规范掉默认端口
   *     （`https://a.example:443`.host === "a.example"），语义止于「主机+非默认端口」。
   *  3. allowedOrigins 支持两种写法：完整 URL（可精确到端口）或裸 hostname。
   *     旧实现用 new URL(o) 解析，而 `new URL("trusted.example.com")` 抛错 ⇒ 该配置
   *     静默永不生效（只能配成完整 URL 才有效），属配置陷阱。
   *
   * 不变的两条（刻意的宽松，改它们会锁死现有使用）：
   *  - 无 Origin 一律放行（:552 原样保留）：RN/原生客户端不发 Origin，仍有 token 把关。
   *  - loopback 与 boundHost 分支只看 hostname、忽略 port：本地开发页面常在随机端口
   *    （http://localhost:3000 连 4739 的 host），纳port 比较会直接打断现有用法。
   */
  private isOriginAllowed(origin: string | undefined, requestHost = ""): boolean {
    if (!origin) return true; // 非浏览器客户端
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      return false;
    }
    // scheme 限定：Origin 只可能是页面来源（http/https）或原生客户端回填的 WS URL 自身（ws/wss）
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:"
      && parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
      return false;
    }
    const hostname = parsed.hostname.toLowerCase();
    const originHost = parsed.host.toLowerCase(); // hostname + 非默认端口（无端口时即 hostname）
    if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]") {
      return true;
    }
    // 原生客户端（React Native OkHttp 等）会把 Origin 设为 WS URL 自身（= 本机地址）。
    // 这类请求 host 头与 origin 同源，放行；浏览器跨站 drive-by 的 origin 不会等于本机地址。
    // 只比 originHost：实测 new URL("http://[::1]:80").hostname 已带方括号，
    // 再拼 `[${hostname}]` 会得到 `[[::1]]` ⇒ 永不匹配（同族死比较，已删除）；
    // 而 hostHeader === hostname 也冗余（无端口时 parsed.host 本来就 === hostname）。
    const hostHeader = requestHost.toLowerCase();
    if (hostHeader && hostHeader === originHost) {
      return true;
    }
    const bound = this.boundHost.toLowerCase();
    if (bound !== "0.0.0.0" && bound !== "::" && bareHost(hostname) === bareHost(bound)) {
      // IPv6 归一：boundHost 来自 server.address()/命令行（无括号），Origin 的 hostname 带括号
      return true;
    }
    const allowed = this.options.allowedOrigins ?? [];
    return allowed.some((o) => this.matchesAllowedOrigin(o, hostname, parsed.port));
  }

  /**
   * 白名单条目匹配：借助标准 new URL() 归一化解析 scheme/host/port。
   * 裸 hostname 或未带 scheme 的写法统一垫入 "http://" 代理解析，避免易碎的手工切片。
   */
  private matchesAllowedOrigin(configured: string, hostname: string, originPort: string): boolean {
    const entry = configured.trim().toLowerCase();
    if (!entry) return false;
    let urlStr = entry;
    if (!urlStr.includes("://")) {
      const colons = (urlStr.match(/:/g) || []).length;
      if (colons > 1 && !urlStr.startsWith("[")) {
        urlStr = `http://[${urlStr}]`;
      } else {
        urlStr = `http://${urlStr}`;
      }
    }
    try {
      const u = new URL(urlStr);
      const entryHost = bareHost(u.hostname);
      const entryPort = u.port || undefined; // 默认端口规范化为空串即 undefined
      if (entryHost !== bareHost(hostname)) return false;
      if (entryPort !== undefined && entryPort !== originPort) return false;
      return true;
    } catch {
      return false;
    }
  }

  private targetForCommand(command: { sessionId: string; target?: unknown }): SessionTargetIdentity | undefined {
    if (command.target !== undefined && isSessionTargetIdentity(command.target)) return command.target;
    if (command.sessionId) {
      const active = this.controller.directory.list().find((t) => t.identity.sessionId === command.sessionId && t.kind === "desktop");
      if (active) return active.identity;
    }
    return undefined;
  }

  private scopedRequestId(client: ClientSocket, command: ClientCommand, target: SessionTargetIdentity): string {
    return JSON.stringify([client.id, command.id, target.sessionId, target.endpointId, target.normalizedCwd, target.processGeneration]);
  }

  private sendApplicationResult(client: ClientSocket, command: ClientCommand, result: ApplicationCommandResult): void {
    this.sendFrame(client, {
      type: "command_result",
      in_reply_to: command.id ?? "",
      ok: result.status !== "failed" && result.status !== "unknown",
      status: result.status,
      revision: result.revision,
      ...(result.result !== undefined ? { result: result.result } : {}),
      ...(result.error ? { error: result.error } : {}),
    }, "required", "command_result");
  }

  private sendUnavailable(client: ClientSocket, command: ClientCommand, code: string): void {
    this.sendFrame(client, {
      type: "command_result",
      in_reply_to: command.id ?? "",
      ok: false,
      status: "unknown",
      revision: this.controller.directory.revision,
      error: { code },
    }, "required", "command_result");
  }

  private sendShadowResult(client: ClientSocket, command: ClientCommand): void {
    this.sendFrame(client, {
      type: "command_result",
      in_reply_to: command.id ?? "",
      ok: true,
      status: "observed",
      revision: this.controller.directory.revision,
      result: { rolloutMode: "shadow", operation: command.type },
    }, "required", "command_result");
  }

  private sendQueryResult(client: ClientSocket, command: ClientCommand, result: { ok: boolean; value?: unknown; status?: "unknown" | "failed"; error?: { code: string; message?: string }; revision: number }): void {
    this.sendFrame(client, {
      type: "command_result",
      in_reply_to: command.id ?? "",
      ok: result.ok,
      status: result.status ?? (result.ok ? "observed" : "failed"),
      revision: result.revision,
      ...(result.ok && result.value !== undefined ? { result: result.value as JsonValue } : {}),
      ...(!result.ok && result.error ? { error: result.error } : {}),
    }, "required", "command_result");
  }
  private async handleClientMessage(client: ClientSocket, data: RawData): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data.toString());
    } catch {
      if (!client.handshaken) {
        this.sendProtocolError(client, "invalid_frame", "Protocol v2 hello must be valid JSON");
      } else {
        this.sendFrame(client, { type: "error", code: "invalid_json", message: "Invalid JSON", seq: 0 }, "required", "error");
      }
      return;
    }

    if (!client.handshaken) {
      try {
        const hello = validateProtocolHello(parsed);
        this.acceptProtocolHello(client, hello);
      } catch {
        this.sendProtocolError(client, "protocol_version_unsupported", "Protocol v2 hello is required");
      }
      return;
    }

    if (typeof parsed === "object" && parsed !== null && (parsed as { type?: unknown }).type === "protocol_hello") {
      this.sendProtocolError(client, "invalid_frame", "Protocol hello has already completed");
      return;
    }

    let command: ClientCommand;
    try {
      command = validateClientCommand(parsed);
      if (typeof command.id !== "string" || command.id.length === 0) {
        throw new Error("Invalid ClientCommand: id must be a non-empty string");
      }
    } catch (error) {
      const rawId = (parsed as { id?: unknown } | null)?.id;
      const replyTo = typeof rawId === "string" ? rawId : "";
      const reason = error instanceof Error ? error.message : "Invalid ClientCommand";
      const code = reason.includes("unknown type") ? "unsupported_command" : "invalid_command";
      this.sendFrame(client, {
        type: "command_result",
        in_reply_to: replyTo,
        ok: false,
        status: "failed",
        revision: this.controller.directory.revision,
        error: { code, message: reason },
      }, "required", "command_result");
      return;
    }

    if (this.rolloutMode === "disabled" && command.type !== "ping") {
      this.sendUnavailable(client, command, "rollout_disabled");
      return;
    }
    if (this.rolloutMode === "shadow" && isMutatingCommand(command)) {
      this.sendShadowResult(client, command);
      return;
    }

    const commandTarget = command as ClientCommand & { sessionId?: string; target?: unknown };
    if (commandTarget.target !== undefined && (
      !isSessionTargetIdentity(commandTarget.target)
      || (typeof commandTarget.sessionId === "string" && commandTarget.target.sessionId !== commandTarget.sessionId)
    )) {
      this.sendUnavailable(client, command, "target_mismatch");
      return;
    }
    try {
      switch (command.type) {
        case "ping": {
          this.sendAck(client, command, { pong: true });
          break;
        }
        case "get_notification_history": {
          if (!client.capabilities.includes("notification_history")) { this.sendUnavailable(client, command, "capability_mismatch"); break; }
          this.sendAck(client, command, this.controller.notificationsSince(command.after, command.instanceId));
          break;
        }
        case "read_session_window":
        case "read_tool_body":
        case "search_session_messages":
        case "search_project_history": {
          if (!client.capabilities.includes("session_windows")) { this.sendUnavailable(client, command, "capability_mismatch"); break; }
          const reading = this.controller.reading;
          const result = command.type === "search_project_history" ? await reading.search(command.cwd, command)
            : command.type === "search_session_messages" ? await reading.search(command.target, command)
            : command.type === "read_tool_body" ? await this.controller.readToolBody(command.target, command.anchor, command.offset)
            : await reading.window(command.target, command);
          this.sendAck(client, command, result);
          break;
        }
        case "load_more_history": {
          const target = this.targetForCommand(command);
          if (!target) { this.sendUnavailable(client, command, "target_unavailable"); break; }
          const result = await this.controller.application.sessionOperation({ kind: "load_more_history", target, count: command.count });
          this.sendAck(client, command, result);
          break;
        }
        case "search_history": {
          const target = this.targetForCommand(command);
          if (!target) { this.sendUnavailable(client, command, "target_unavailable"); break; }
          const maxResults = clampCommandInt(command.maxResults, 50, MAX_SEARCH_RESULTS);
          const previewLength = clampCommandInt(command.previewLength, 120, MAX_SEARCH_PREVIEW_LENGTH);
          const result = await this.controller.application.sessionOperation({ kind: "search_history", target, keyword: command.keyword, maxResults, previewLength });
          this.sendAck(client, command, result);
          break;
        }
        case "list_models": {
          const target = this.targetForCommand(command);
          if (!target) { this.sendUnavailable(client, command, "target_unavailable"); break; }
          this.sendAck(client, command, await this.controller.application.sessionOperation({ kind: "list_models", target }));
          break;
        }
        case "list_skills": {
          const target = this.targetForCommand(command);
          if (!target) { this.sendUnavailable(client, command, "target_unavailable"); break; }
          this.sendAck(client, command, await this.controller.application.sessionOperation({ kind: "list_skills", target }));
          break;
        }
        case "get_maestro_settings": {
          this.sendAck(client, command, await this.controller.application.readSettings());
          break;
        }
        case "update_maestro_settings": {
          if (command.key !== "settings") {
            this.sendError(client, "unsupported_key", undefined, command.id);
            break;
          }
          this.sendAck(client, command, await this.controller.application.updateSettings(command.patch));
          break;
        }
        case "get_notification_config": {
          if (!client.capabilities.includes("notification_control")) { this.sendUnavailable(client, command, "capability_mismatch"); break; }
          this.sendAck(client, command, await this.controller.application.readNotificationConfig());
          break;
        }
        case "update_notification_config": {
          if (!client.capabilities.includes("notification_control")) { this.sendUnavailable(client, command, "capability_mismatch"); break; }
          this.sendAck(client, command, await this.controller.application.updateNotificationConfig(command.patch));
          break;
        }
        case "test_notification": {
          if (!client.capabilities.includes("notification_control")) { this.sendUnavailable(client, command, "capability_mismatch"); break; }
          this.sendAck(client, command, await this.controller.application.testNotification(command.providerId));
          break;
        }
        case "set_model": {
          const target = this.targetForCommand(command);
          if (!target) { this.sendUnavailable(client, command, "target_unavailable"); break; }
          const result = await this.controller.application.command({ requestId: this.scopedRequestId(client, command, target), target, kind: "set_model", modelId: command.modelId, provider: command.provider });
          this.sendApplicationResult(client, command, result);
          break;
        }
        case "set_thinking": {
          const target = this.targetForCommand(command);
          if (!target) { this.sendUnavailable(client, command, "target_unavailable"); break; }
          const result = await this.controller.application.command({ requestId: this.scopedRequestId(client, command, target), target, kind: "set_thinking", level: command.level });
          this.sendApplicationResult(client, command, result);
          break;
        }
        case "goal_control": {
          if (!client.capabilities.includes("session_control")) { this.sendUnavailable(client, command, "capability_mismatch"); break; }
          if (!isSessionTargetIdentity(command.target)) { this.sendUnavailable(client, command, "target_unavailable"); break; }
          const target = command.target;
          const result = await this.controller.application.command({ requestId: this.scopedRequestId(client, command, target), target, kind: "goal_control", goalAction: command.action });
          this.sendApplicationResult(client, command, result);
          break;
        }
        case "compact":
        case "rename_session": {
          this.sendUnavailable(client, command, "unsupported_command");
          break;
        }

        case "list_host_sessions": {
          if (command.scope && !client.capabilities.includes("session_list_scope")) {
            this.sendUnavailable(client, command, "capability_mismatch");
            break;
          }
          const list = await this.controller.application.query({
            kind: "session_list",
            options: {
              ...(command.scope ? { scope: command.scope } : {}),
              ...(command.cwd ? { cwd: command.cwd } : {}),
              ...(command.query ? { query: command.query } : {}),
              ...(command.includeMonitor !== undefined ? { includeMonitor: command.includeMonitor } : {}),
              ...(command.limit !== undefined ? { limit: command.limit } : {}),
              ...(command.cursor ? { cursor: command.cursor } : {}),
              ...(command.sessionIds !== undefined ? { sessionIds: command.sessionIds } : {}),
              ...(command.latestForCwds !== undefined ? { latestForCwds: command.latestForCwds } : {}),
            },
          });
          this.sendAck(client, command, list);
          break;
        }
        case "get_herdr_status": {
          const status = await this.controller.getHerdrStatus();
          this.sendAck(client, command, status);
          this.controller.publishHerdrAvailability(status, command.id);
          break;
        }
        case "get_herdr_settings": {
          if (!client.capabilities.includes("herdr_settings")) { this.sendUnavailable(client, command, "capability_mismatch"); break; }
          this.sendAck(client, command, await this.controller.getHerdrSettings());
          break;
        }
        case "update_herdr_settings": {
          if (!client.capabilities.includes("herdr_settings")) { this.sendUnavailable(client, command, "capability_mismatch"); break; }
          this.sendAck(client, command, await this.controller.updateHerdrSettings(command.patch));
          break;
        }
        case "close_herdr_session": {
          if (!client.capabilities.includes("herdr_session_close")) { this.sendUnavailable(client, command, "capability_mismatch"); break; }
          const target = this.targetForCommand(command);
          if (!target) { this.sendUnavailable(client, command, "target_unavailable"); break; }
          const requestId = command.id ? `${client.id}:${command.id}` : crypto.randomUUID();
          const result = await this.controller.closeHerdrSession(requestId, target);
          this.sendAck(client, command, result);
          break;
        }
        case "close_all_herdr_sessions": {
          if (!client.capabilities.includes("herdr_session_close")) { this.sendUnavailable(client, command, "capability_mismatch"); break; }
          const closed = await this.controller.closeAllHerdrSessions();
          this.sendAck(client, command, { closed });
          break;
        }
        case "launch_pi_session": {
          if (!client.capabilities.includes("herdr_launch")) { this.sendUnavailable(client, command, "capability_mismatch"); break; }
          const requestId = command.id ? `${client.id}:${command.id}` : crypto.randomUUID();
          const result = await this.controller.launchPiSession(
            requestId,
            command.cwd,
            command.label,
            {
              ...(command.runtime !== undefined ? { runtime: command.runtime } : {}),
              ...(command.resumeSessionRef !== undefined ? { resumeSessionRef: command.resumeSessionRef } : {}),
            },
          );
          this.sendAck(client, command, result);
          break;
        }
        case "open_session": {
          this.sendUnavailable(client, command, "session_creation_disabled");
          break;
        }
        case "close_session": {
          this.sendUnavailable(client, command, "session_close_disabled");
          break;
        }
        case "prompt": {
          const target = this.targetForCommand(command);
          if (!target) {
            this.sendUnavailable(client, command, "target_unavailable");
            break;
          }
          const result = await this.controller.application.command({
            requestId: this.scopedRequestId(client, command, target),
            target,
            kind: "prompt",
            message: command.message,
            images: command.images,
          });
          this.sendApplicationResult(client, command, result);
          break;
        }
        case "steer": {
          const target = this.targetForCommand(command);
          if (!target) {
            this.sendUnavailable(client, command, "target_unavailable");
            break;
          }
          const result = await this.controller.application.command({ requestId: this.scopedRequestId(client, command, target), target, kind: "steer", message: command.message });
          this.sendApplicationResult(client, command, result);
          break;
        }
        case "follow_up": {
          const target = this.targetForCommand(command);
          if (!target) {
            this.sendUnavailable(client, command, "target_unavailable");
            break;
          }
          const result = await this.controller.application.command({ requestId: this.scopedRequestId(client, command, target), target, kind: "follow_up", message: command.message });
          this.sendApplicationResult(client, command, result);
          break;
        }
        case "abort": {
          const target = this.targetForCommand(command);
          if (!target) {
            this.sendUnavailable(client, command, "target_unavailable");
            break;
          }
          const result = await this.controller.application.command({ requestId: this.scopedRequestId(client, command, target), target, kind: "abort" });
          this.sendApplicationResult(client, command, result);
          break;
        }
        case "extension_ui_response": {
          const target = this.targetForCommand(command);
          if (!target || !this.controller.directory.resolve(target)) { this.sendUnavailable(client, command, "target_unavailable"); break; }
          const ok = await this.controller.application.respondToExtensionUi(command.sessionId, command.requestId, command.response, target);
          if (ok) this.sendAck(client, command, {});
          else this.sendError(client, "request_not_found", undefined, command.id);
          break;
        }
        case "desktop_plan_response": {
          if (!client.capabilities.includes("plan")) { this.sendUnavailable(client, command, "capability_mismatch"); break; }
          const target = this.targetForCommand(command);
          if (!target || !this.controller.directory.resolve(target, "plan")) { this.sendUnavailable(client, command, "target_unavailable"); break; }
          const ok = await this.controller.respondToDesktopPlan(command.sessionId, command.requestId, command.response, target);
          if (ok) this.sendAck(client, command, {});
          else this.sendError(client, "request_not_found", undefined, command.id);
          break;
        }
        case "plan_refine_action": {
          console.log(`[refine-wire] plan_refine_action received: client=${client.id} action=${command.refine?.action?.action}`);
          if (!client.capabilities.includes("plan_refine")) {
            console.log(`[refine-wire] rejected: capability_mismatch`);
            this.sendUnavailable(client, command, "capability_mismatch");
            break;
          }
          const target = this.targetForCommand(command);
          if (!target || !this.controller.directory.resolve(target, "plan")) {
            console.log(`[refine-wire] rejected: target_unavailable (target=${JSON.stringify(target)})`);
            this.sendUnavailable(client, command, "target_unavailable");
            break;
          }
          const projected = toDesktopRefineAction(command.refine, target);
          if (!projected) {
            console.log(`[refine-wire] rejected: target_mismatch`);
            this.sendUnavailable(client, command, "target_mismatch");
            break;
          }
          const ok = await this.controller.respondToDesktopRefine(projected, target);
          console.log(`[refine-wire] respondToDesktopRefine result: ${ok}`);
          if (ok) this.sendAck(client, command, {});
          else this.sendError(client, "refine_session_unavailable", undefined, command.id);
          break;
        }
        case "get_maestro_state": {
          this.sendAck(client, command, await this.controller.application.readMaestroState());
          break;
        }
        case "get_monitor_state": {
          const monitor = await this.controller.application.query({ kind: "monitor" });
          this.sendAck(client, command, monitor);
          break;
        }
        case "get_execution_projections": {
          if (!client.capabilities.includes("execution_projection_read")) {
            this.sendUnavailable(client, command, "capability_mismatch");
            break;
          }
          const snapshot = await this.controller.readMonitorSnapshot();
          this.sendAck(client, command, { projections: snapshot.projections, revision: snapshot.revision });
          break;
        }
        case "get_snapshot": {
          const target = this.targetForCommand(command);
          if (!target) {
            this.sendUnavailable(client, command, "target_unavailable");
            break;
          }
          const wireSeq = this.controller.nextEventSequence;
          const result = client.capabilities.includes("session_windows")
            ? await this.controller.windowSnapshot(target)
            : await this.controller.application.query({ kind: "session_snapshot", target }) as { ok: boolean; value?: SessionSnapshot; status?: "unknown" | "failed"; error?: { code: string; message?: string }; revision: number };
          this.sendQueryResult(client, command, result.ok && result.value
            ? { ...result, value: { ...result.value, wireSeq } }
            : result);
          break;
        }
        case "get_session_usage": {
          const target = this.targetForCommand(command);
          if (!target) {
            this.sendUnavailable(client, command, "target_unavailable");
            break;
          }
          this.sendQueryResult(client, command, await this.controller.application.query({ kind: "session_usage", target }) as { ok: boolean; value?: unknown; status?: "unknown" | "failed"; error?: { code: string; message?: string }; revision: number });
          break;
        }
        default:
          this.sendError(client, "unsupported_command", undefined, (command as { id?: string }).id ?? "");
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 必须带 in_reply_to：客户端靠它匹配 pendingCommands，空值会让命令挂满 30s 超时
      const code = message === "session_not_found" || message === "target_unavailable" || message === "target_mismatch" || message === "history_changed"
        ? message
        : "command_failed";
      this.sendError(client, code, message, (command as { id?: string }).id ?? "");
    }
  }

  private sendAck(client: ClientSocket, command: ClientCommand, result: unknown): void {
    const record = isRecord(result) ? result : undefined;
    const status = record?.status === "unknown" || record?.status === "failed" || record?.status === "accepted" || record?.status === "ready"
      ? record.status
      : "observed";
    if (record?.ok === false) {
      const rawError = record.error;
      const code = typeof rawError === "string"
        ? rawError
        : isRecord(rawError) && typeof rawError.code === "string" ? rawError.code : "operation_failed";
      this.sendFrame(client, {
        type: "command_result",
        in_reply_to: command.id ?? "",
        ok: false,
        status,
        revision: typeof record.revision === "number" ? record.revision : this.controller.directory.revision,
        error: { code },
        result: result as JsonValue,
      }, "required", "command_result");
      return;
    }
    this.sendFrame(client, {
      type: "command_result",
      in_reply_to: command.id ?? "",
      ok: status !== "failed" && status !== "unknown",
      status,
      revision: typeof record?.revision === "number" ? record.revision : this.controller.directory.revision,
      result: result as JsonValue,
    }, "required", "command_result");
  }

  private sendError(client: ClientSocket, code: string, message?: string, replyTo = ""): void {
    this.sendFrame(client, {
      type: "command_result",
      in_reply_to: replyTo,
      ok: false,
      status: "failed",
      revision: this.controller.directory.revision,
      // 回传网络的唯一脉络：必须带上本实例 token 作为已知密串（底层错误文本可能回显含 ?token= 的 URL）
      error: { code, message: message ? sanitizeWsErrorMessage(message, [this.options.token ?? ""]) : code },
    }, "required", "command_result");
  }
}

const MAX_SEARCH_RESULTS = 200;
const MAX_SEARCH_PREVIEW_LENGTH = 400;

/**
 * 命令参数钳制（导出以供回归测试直接钉本函数，避免测试复制一份算式假通过）：
 * 非有限值（NaN/Infinity/null/字符串形态）落默认值，有限值夹到 [1, max]。
 */
export function clampCommandInt(raw: number | undefined, dflt: number, max: number): number {
  return Number.isFinite(raw) ? Math.min(Math.max(1, Math.floor(raw as number)), max) : dflt;
}

/**
 * 去 IPv6 方括号。实测 new URL("http://[::1]:80").hostname === "[::1]"（带括号），
 * 而 server.address().address / 命令行传入的绑定地址不带括号，两侧必须归一后才能比较。
 */
function bareHost(host: string): string {
  return host.replace(/^\[(.*)\]$/, "$1");
}

/**
 * WS/日志/响应用错误文本脱敏：限长 + 去换行 + 抹掉已知敏感根。
 * 背景：command_failed 曾把底层 fs/SDK 的 Error.message（含用户目录绝对路径）原样回传网络。
 *
 * 设计：只替换「已知敏感值」（token 本体、home 目录、cwd、盘符路径），不用泛用正则猜“这段像不像路径”——
 * 后者会把 `/api/v1/users`、`http://host/api/v1` 这类诊断信息误删（独立评审 RV-002）。
 * 完整堆栈只进服务端日志的结构化字段，不经此函数回传客户端。
 */
export function sanitizeWsErrorMessage(raw: string, secrets: string[] = []): string {
  if (!raw) return "";
  let out = raw.replace(/[ \t\r\n]+/g, " ").slice(0, 200);
  // 1) 显式已知密串（如本实例 token）：只要出现在文本里就抹掉，不限形态
  for (const secret of secrets) {
    if (secret && secret.length >= 8) out = out.split(secret).join("[redacted]");
  }
  // 2) 用户主目录与进程 cwd：局域网工具里这两个值会泄露用户名/项目位置
  for (const root of [homedir(), process.cwd()]) {
    if (root && root.length > 1) out = out.split(root).join("~");
  }
  // 3) Windows 盘符路径形态无歧义，可直接折叠到文件名。负向后顾防 URL scheme 误伤：
  //    "http://host/x" 里的 p:// 会被 [A-Za-z]:[\/] 命中，但它前面是字母 t → 排除
  out = out.replace(/(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"']*/g, (m) => m.split(/[\\/]/).filter(Boolean).pop() ?? "[path]");
  return out;
}

function desktopTargetFromQuery(url: URL): DesktopPluginTarget | null | undefined {
  const fields = ["sessionId", "endpointId", "normalizedCwd", "processGeneration"] as const;
  const values = fields.map((field) => url.searchParams.get(field));
  if (values.every((value) => value === null)) return undefined;
  if (values.some((value) => value === null)) return null;
  const target = {
    sessionId: values[0]!,
    endpointId: values[1]!,
    normalizedCwd: values[2]!,
    processGeneration: values[3]!,
  };
  return isDesktopPluginTarget(target) ? target : null;
}
/** favorites 只接受已存在的绝对目录路径（TUI manager-fav 经 HTTP 落盘） */
async function isSafeFavoritePath(value: string): Promise<boolean> {
  if (!value.startsWith("/") || value.length > 4096) return false;
  try {
    return (await stat(value)).isDirectory();
  } catch {
    return false;
  }
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 256 * 1024) throw new Error("request_body_too_large");
    chunks.push(buffer);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid_json_body");
  return value as Record<string, unknown>;
}

function writeJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(body));
}



function applyCorsHeaders(response: ServerResponse, origin?: string): void {
  if (origin) {
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,OPTIONS");
    response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  }
}

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);
const MAX_IMAGE_BYTES = 20 * 1024 * 1024; // 20MB

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
};

/** stat 包装（抛错由调用方捕获） */
function fstat(p: string): Promise<{ size: number }> {
  return stat(p) as unknown as Promise<{ size: number }>;
}

/** 安全读取本地图片：绝对路径 + 图片扩展名 + 大小限制 + realpath 防 symlink 绕过 */
async function serveImageFile(filePath: string): Promise<{ data: Buffer; mime: string } | undefined> {
  const trimmed = filePath.trim();
  if (!trimmed || !isAbsolute(trimmed)) return undefined;
  // 防止路径穿越：normalize 后必须仍是绝对路径且不含 ..
  const normalized = normalize(trimmed);
  if (!isAbsolute(normalized) || normalized.includes("..")) return undefined;

  const ext = normalized.slice(normalized.lastIndexOf(".")).toLowerCase();
  if (!IMAGE_EXTENSIONS.has(ext)) return undefined;

  try {
    // P3-3：先解析真实路径，防止指向任意位置的 symlink 绕过绝对路径约束
    const resolved = await realpath(normalized);
    if (!(await isUnderAllowedRoot(resolved))) return undefined;
    // 先 stat 校验大小再读取，避免超大文件先耗尽内存
    const stat = await fstat(resolved);
    if (stat.size === 0 || stat.size > MAX_IMAGE_BYTES) return undefined;
    const data = await readFile(resolved);
    return { data, mime: IMAGE_MIME[ext] ?? "application/octet-stream" };
  } catch {
    return undefined;
  }
}

/** 允许读取的根目录：用户目录、系统临时目录、进程工作目录（会话产物、图片预览所在）。取 realpath 以兼容 /tmp → /private/tmp */
async function isUnderAllowedRoot(resolved: string): Promise<boolean> {
  const roots = [homedir(), tmpdir(), process.cwd()];
  for (const root of roots) {
    try {
      const rp = await realpath(root);
      if (resolved === rp || resolved.startsWith(rp + "/")) return true;
    } catch {
      // root 不存在时跳过
    }
  }
  return false;
}
