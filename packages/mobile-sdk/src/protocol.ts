import {
  MOBILE_PROTOCOL_VERSION,
  type MobileProtocolVersion,
  type MobileRolloutMode,
} from "./release.js";
import type { DesktopPlanRequest, DesktopPlanResponse } from "./mobile-plan-protocol.js";
import { isDesktopPlanRequest, isDesktopPlanResponse } from "./mobile-plan-protocol.js";
import type {
  MobilePlanRefineAction,
  MobilePlanRefineActionResult,
  MobilePlanRefineSnapshot,
  MobilePlanRefineTerminal,
  MobilePlanRefineUpdate,
} from "./mobile-plan-refine-protocol.js";
import {
  isMobilePlanRefineAction,
  isMobilePlanRefineActionResult,
  isMobilePlanRefineSnapshot,
  isMobilePlanRefineTerminal,
  isMobilePlanRefineUpdate,
} from "./mobile-plan-refine-protocol.js";


/**
 * Maestro Mobile 共享协议类型
 *
 * 数据契约核心：
 * - HostEvent — host 推送给客户端的统一事件流
 * - ClientCommand — 客户端发给 host 的命令
 * - MaestroState — teammate/flow-schedule 调度状态投影
 * - MonitorWindow — monitor 窗口状态
 * - ExtensionUiRequest/Response — ask 弹窗协议（解决 maestro ask 在 remote 环境失效问题）
 */

// ─────────────────────────────────────────────────────────────────────────────
// 基础类型
// ─────────────────────────────────────────────────────────────────────────────

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

/**
 * Bump only for a breaking wire change. Backward-compatible fields and events must be capability-negotiated.
 */

export type ProtocolCapability =
  | "session_control"
  | "desktop_plugin_control"
  | "extension_ui"
  | "monitor_read"
  | "session_filter"
  | "session_list_scope"
  | "session_windows"
  | "notification_history"
  | "execution_projection_read"
  | "plan"
  | "plan_refine"
  | "notification_control"
  | "background_transport"
  | "herdr_launch"
  | "herdr_settings"
  | "herdr_session_close";

export type OperationStatus = "requested" | "accepted" | "observed" | "failed" | "unknown";

export interface OperationReceipt {
  requestId: string;
  operation: string;
  status: OperationStatus;
  revision: number;
}

export type SessionRole = "session" | "monitor";
export type SessionVisibility = "session_list" | "monitor_tab" | "hidden";
export type SessionControlMode = "desktop_plugin" | "readonly";

/** 稳定标识一个具体运行时端点；四个字段必须整体透传，不得由 cwd、时间或权限推断。 */
export interface SessionTargetIdentity {
  sessionId: string;
  endpointId: string;
  normalizedCwd: string;
  processGeneration: string;
}

/** Exact-target key shared by Host list rows and Mobile event projection. */
export function sessionTargetKey(identity: SessionTargetIdentity): string {
  return JSON.stringify([identity.sessionId, identity.endpointId, identity.normalizedCwd, identity.processGeneration]);
}

/**
 * Runtime/liveness is independent from list placement and control authority.
 * - running: a runtime endpoint is executing an agent turn.
 * - idle: a runtime endpoint is connected and ready for another turn.
 * - sleeping: telemetry still knows the endpoint, but it is disconnected.
 * - history: only the persisted session record remains; no runtime endpoint is confirmed.
 */
export type SessionRuntimeStatus = "running" | "idle" | "sleeping" | "history";

/** Control authority; never infer it from runtimeStatus, cwd, PID, name, or timestamps. */
export interface SessionControl {
  mode: SessionControlMode;
  canPrompt: boolean;
  canSteer: boolean;
  canFollowUp: boolean;
  canAbort: boolean;
  canAnswerAsk: boolean;
  canPlan: boolean;
  canGoalControl?: boolean;
}

/** Server-owned UI placement and control projection, orthogonal to runtimeStatus. */
export interface SessionPresentation {
  /** Semantic role, not an activity signal. */
  role: SessionRole;
  /** The only authority for choosing the Sessions, Monitor, or hidden surface. */
  visibility: SessionVisibility;
  /** The only authority for whether and how Mobile may control the target. */
  control: SessionControl;
  revision: number;
  monitorWindowCount?: number;
}

export interface ProtocolHello {
  type: "protocol_hello";
  protocolVersion: MobileProtocolVersion;
  /** Optional additive schema revision; protocolVersion remains the breaking-change gate. */
  protocolRevision?: number;
  /** SDK implementation version for diagnostics only; never a compatibility gate. */
  sdkVersion?: string;
  clientVersion: string;
  capabilities: ProtocolCapability[];
  requestId: string;
  /** Optional during the transition; current Mobile clients always send it. */
  releaseVersion?: string;
}

export interface ProtocolReady {
  type: "protocol_ready";
  protocolVersion: MobileProtocolVersion;
  /** Optional additive schema revision; protocolVersion remains the breaking-change gate. */
  protocolRevision?: number;
  /** Host SDK/protocol implementation version for diagnostics only. */
  sdkVersion?: string;
  hostVersion: string;
  capabilities: ProtocolCapability[];
  revision: number;
  /** Release coupling and rollout state are server-authoritative during legacy bridge. */
  releaseVersion?: string;
  rolloutMode?: MobileRolloutMode;
}

export interface ProtocolErrorFrame {
  type: "protocol_error";
  code: "protocol_version_unsupported" | "protocol_hello_required" | "release_version_unsupported" | "invalid_frame";
  message: string;
  supportedVersion: MobileProtocolVersion;
}

export interface HostError {
  /** Stable source/provider code when supplied by the producer. */
  code: string;
  /** Human-readable, sanitized message. */
  message: string;
  source: "model" | "provider" | "command" | "transport" | "extension" | "protocol" | "tool";
  /** Only present when the producer supplied an explicit HTTP status. */
  httpStatus?: number;
  provider?: string;
  model?: string;
  type?: string;
  retryable?: boolean;
  requestId?: string;
  /** Bounded, sanitized diagnostic fields; secrets and raw response bodies are excluded. */
  details?: JsonValue;
}

export interface CommandResult {
  type: "command_result";
  in_reply_to: string;
  ok: boolean;
  status: OperationStatus;
  revision: number;
  result?: JsonValue;
  error?: { code: string; message?: string; details?: HostError };
}

export type HostFrame = HostEvent | ProtocolReady | ProtocolErrorFrame | CommandResult;
export type ClientFrame = ProtocolHello | ClientCommand;


export interface MessageAnchor {
  index: number;
  generation: string;
  itemId?: string;
}

export interface WindowQuery {
  direction: "latest" | "before" | "after" | "around";
  anchor?: MessageAnchor;
  limit: number;
}

export interface SessionWindow {
  items: TimelineItem[];
  generation: string;
  start: number;
  end: number;
  totalEntries: number;
}

export interface ToolBodyPage { text: string; nextOffset?: number }
export interface HistoryHit { target: SessionTargetIdentity; anchor: MessageAnchor; text: string; kind: string }
export interface HistoryMatches { matches: HistoryHit[]; nextCursor?: string }
export interface HistorySearch { keyword: string; cursor?: string; questionsOnly?: boolean }
export type NotificationRecord = Extract<HostEvent, { type: "notification_event" }>;
export interface NotificationHistory { instanceId: string; through: number; gap: boolean; events: NotificationRecord[]; hasMore: boolean }

export interface TimelineItem {
  id: string;
  anchor?: MessageAnchor;
  /** 未落盘的实时工具只允许临时查阅正文，不能当成可恢复的历史坐标。 */
  bodyAnchor?: MessageAnchor;
  bodyTruncated?: boolean;
  kind: "user" | "assistant" | "thinking" | "tool" | "system" | "notice";
  text: string;
  createdAt: string;
  /** notice 专属类型：peer / teammate / background / loop / system */
  noticeKind?: string;
  /** 通告来源短标识（如 peer 会话短 id），用于区分同一类通告 */
  noticeSource?: string;
  toolName?: string;
  toolCallId?: string;
  toolArgs?: JsonValue;
  toolResult?: JsonValue;
  isError?: boolean;
  error?: HostError;
  status?: "running" | "completed" | "failed";
  /** Host-cache absolute image paths; raw image bytes never travel in timeline events. */
  images?: string[];
}

export interface SessionState {
  id: string;
  cwd: string;
  title: string;
  runState: "idle" | "streaming" | "compacting" | "aborting" | "error";
  messageCount: number;
  pendingMessageCount: number;
  updatedAt: string;
  sessionFile?: string;
  model?: JsonValue;
  thinkingLevel?: string;
  presentation?: SessionPresentation;
}

export interface SessionUsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
}

export interface SessionContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

/**
 * Exact-target list-card projection. Activity fields are event-driven; usage/context are
 * published only at semantic checkpoints such as agent_end or session_compact.
 */
export interface SessionSummaryPatch {
  lastMessage?: string;
  lastUserMessageAt?: string;
  desktopInputAt?: string;
  /** Invalidate previously merged summary fields for this exact target. */
  reset?: boolean;
  runtimeStatus?: SessionRuntimeStatus;
  /** Start of the current running interval; null explicitly clears it. */
  activeSince?: string | null;
  /** Most recent authoritative runtime/message activity timestamp. */
  lastActivityAt?: string;
  messageCount?: number;
  usage?: SessionUsageTotals;
  context?: SessionContextUsage | null;
}

export interface SessionSnapshot {
  window?: Omit<SessionWindow, "items">;
  session: SessionState;
  timeline: TimelineItem[];
  nextSeq: number;
  /** Exclusive Host event-stream sequence sampled before this snapshot query. */
  wireSeq?: number;
  /** Exact live target history is unavailable when no authoritative JSONL reader exists. */
  historyAvailable?: boolean;
  /** 是否还有更早的历史可懒加载 */
  hasMoreHistory?: boolean;
}

/** Host 端 Pi 已存在会话的摘要（移动端只读列表用，不携带大字段） */
export interface HostSessionSummary {
  lastMessage?: string;
  lastUserMessageAt?: string;
  desktopInputAt?: string;
  /** Compatibility alias for sessionId; both identify the same Pi session. */
  id: string;
  sessionId: string;
  endpointId: string;
  /** Exact live target. Missing only for persisted history or a legacy Host. */
  target?: SessionTargetIdentity;
  /** 稳定的列表行 identity；存在精确 endpoint 时包含完整 target。 */
  targetKey?: string;
  /** Runtime/liveness axis; do not use it alone as control authorization. */
  runtimeStatus: SessionRuntimeStatus;
  cwd: string;
  cwdName: string;
  path: string;
  title: string;
  /** 用户自定义会话名（session_info） */
  name?: string;
  /** 最近使用的模型（provider/modelId） */
  model?: string;
  messageCount: number;
  updatedAt: string;
  /** Current running interval and last authoritative activity for this exact endpoint. */
  activeSince?: string;
  lastActivityAt?: string;
  /** Per-target projection revision; list snapshots and events use it to reject stale races. */
  summaryRevision?: number;
  createdAt?: string;
  /** 累计 Token 用量（若已聚合） */
  totalTokens?: number;
  /** 累计成本（美元） */
  cost?: number;
  /** Structured totals used to derive cache hit semantics without guessing. */
  usage?: SessionUsageTotals;
  /** 实时上下文用量（若处于活跃/已打开状态） */
  context?: SessionContextUsage | null;
  presentation?: SessionPresentation;
}

/** 省略时沿用旧协议，包含历史；指定范围时只查运行时投影。 */
export type HostSessionListScope = "current" | "monitor";

export const HISTORY_CHANGED = "history_changed" as const;

export interface SessionHistoryPage {
  items: TimelineItem[];
  hasMore: boolean;
  totalEntries: number;
  historyAvailable?: boolean;
}

export interface HostSessionList {
  sessions: HostSessionSummary[];
  observedAt: string;
  /** 稳定 keyset cursor；仅分页请求返回。 */
  nextCursor?: string;
  /** 是否还有下一页；仅分页请求返回。 */
  hasMore?: boolean;
  /** cwd/query 过滤后的会话总数；仅分页请求返回。 */
  total?: number;
  /** 定向摘要请求的能力确认；旧 Host 忽略请求字段时不会返回。 */
  targeted?: boolean;
}

/** 活跃会话（vibe coding 中）摘要 */
export interface LiveSessionInfo {
  sessionId: string;
  cwdName: string;
  path: string;
  firstMessage: string;
  entryCount: number;
  messageCount: number;
  updatedAt: number;
  live: boolean;
  liveAgeMs: number;
}

export interface LiveSessionList {
  sessions: LiveSessionInfo[];
  observedAt: string;
  liveCount: number;
}

export interface BackgroundJobSummary {
  id: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled" | "unknown";
  label?: string;
  startedAt?: string;
  finishedAt?: string;
  progress?: number;
  error?: HostError;
}

/**
 * Flow Goal snapshot projected from the latest `goal-state` session entry.
 * Producer whitelists and bounds every field; consumers must treat all but
 * `text`/`status` as optional because Flow omits them when unset.
 */
export interface SessionGoalSummary {
  id?: string;
  /** Goal objective, truncated by the producer to 512 chars. */
  text: string;
  status: string;
  pauseReason?: string;
  tokenBudget?: number;
  tokensUsed?: number;
  timeUsedSeconds?: number;
  iteration?: number;
  verificationFailures?: number;
  acceptance?: string[];
}

/**
 * Flow Loop snapshot projected from the latest `loop-state` session entry.
 * The whole array is one snapshot; consumers must never accumulate entries.
 */
export interface SessionLoopSummary {
  id: string;
  kind?: string;
  /** Loop task text, truncated by the producer to 512 chars. */
  task: string;
  status: string;
  runCount: number;
  maxRuns: number;
  intervalMs?: number;
}

/** Session-scoped execution data. The target is mandatory to prevent heuristic attribution. */
export interface SessionExecutionSummary {
  target: SessionTargetIdentity;
  revision: number;
  /**
   * Bounded Todo window. Producers cap this list, so it must never be treated as
   * the complete set: counts come from `todoCounts` when a producer sends it.
   */
  todos: MonitorTodoSummary[];
  /** Aggregate over the complete Todo set, independent of the `todos` window cap. */
  todoCounts?: ExecutionTodoCounts;
  goal?: SessionGoalSummary;
  loop?: SessionLoopSummary[];
  teammate: {
    running: number;
    total: number;
    agents: TeammateAgentState[];
  };
  workspace?: {
    label?: string;
    workspaceId?: string;
    ownerId?: string;
  };
  backgroundJobs: BackgroundJobSummary[];
}

export interface ExecutionTodoCounts {
  done: number;
  total: number;
}

/** Teammate/Monitor 合同：workspace owner 运行时状态（pi-maestro-teammate 持久化） */
export interface WorkspaceOwnerState {
  workspaceId: string;
  normalizedCwd: string;
  ownerId: string;
  ownerNonce?: string;
  pid: number;
  sessionId: string;
  sessionName?: string;
  /** Optional producer-owned exact Desktop target; absent on legacy snapshots. */
  desktopTargetIdentity?: SessionTargetIdentity;
  /** Optional producer-owned role; absent means the owner remains a regular session. */
  workspaceRole?: "session" | "monitor";
  publishedAt: number;
  mainActivityAt?: number;
  contextPressure?: JsonValue;
  mainLastSettle?: JsonValue;
  mainProgress?: JsonValue;
  agents: JsonValue[];
  settled: JsonValue[];
  backgroundJobs: JsonValue[];
  /** Versioned pi-maestro-teammate root Todo snapshots, when published. */
  todos?: JsonValue[];
  alive: boolean;
  ageMs: number;
}

export interface WorkspaceTelemetryState {
  owners: WorkspaceOwnerState[];
  observedAt: string;
  aliveCount: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Maestro 状态投影（flow-schedule store 的只读投影）
// ─────────────────────────────────────────────────────────────────────────────

export type MaestroScheduleState =
  | "draft"
  | "active"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled";

export type MaestroDispatchState =
  | "prepared"
  | "published"
  | "accepted"
  | "completed"
  | "failed"
  | "timeout"
  | "cancelled";

export interface MaestroStepSummary {
  stepId: string;
  title: string;
  state: string;
  dispatches: MaestroDispatchSummary[];
}

export interface MaestroDispatchSummary {
  dispatchId: string;
  state: MaestroDispatchState;
  agent?: string;
  task?: string;
  startedAt?: string;
  completedAt?: string;
  resultSummary?: string;
  error?: string;
  attempt: number;
}

export interface MaestroScheduleSummary {
  scheduleId: string;
  title: string;
  state: MaestroScheduleState;
  progress: { completed: number; total: number };
  steps: MaestroStepSummary[];
  createdAt: string;
  updatedAt: string;
  targetIdentity?: {
    workspaceId: string;
    ownerId: string;
    endpointId: string;
  };
}

export interface MaestroState {
  schedules: MaestroScheduleSummary[];
  observedAt: string;
}

// ─────────────────────────────────────────────────────────────────────────────
/** Teammate dispatch 运行状态（pi-maestro-teammate owner.agents 条目，有界投影） */
export interface TeammateAgentState {
  correlationId?: string;
  name?: string;
  agent?: string;
  status?: string;
  phase?: string;
  /** 最近输出行（host 端截断至有界条数） */
  outputTail?: string[];
  pendingInteractions?: number;
}

/** Monitor 窗口 facet：teammate agents 详情（host 投影合同） */
export interface TeammateAgentsFacet {
  kind: "teammate-agents";
  target: {
    identity: {
      workspaceId: string;
      ownerId: string;
      ownerNonce: string;
      endpointId: string;
    };
  };
  revision: string;
  data: {
    agents: TeammateAgentState[];
    backgroundJobs: BackgroundJobSummary[];
    contextPressure?: JsonValue;
  };
}

export type MonitorFacet = TeammateAgentsFacet;

/** Monitor 窗口状态 */
// ─────────────────────────────────────────────────────────────────────────────

export interface MonitorPendingAsk {
  toolCallId: string;
  toolName: string;
  title?: string;
  question?: string;
  options?: Array<{ label: string; description?: string }>;
  header?: string;
  multiSelect?: boolean;
}

export interface MonitorWindowSummary {
  sessionId: string;
  endpointId: string;
  /** Exact Desktop target shared by the owner producer; absent on legacy snapshots. */
  target?: SessionTargetIdentity;
  runtimeStatus: SessionRuntimeStatus;
  identity: {
    workspaceId: string;
    ownerId: string;
    ownerNonce: string;
    endpointId: string;
  };
  name?: string;
  objective?: string;
  /** 监控窗口工作目录（服务端 projection 字段）。 */
  cwd?: string;
  status: string;
  lifecycle: string;
  workStatus: string;
  todos: MonitorTodoSummary[];
  attention: MonitorAttentionSummary[];
  facets: MonitorFacet[];
  pendingAsk?: MonitorPendingAsk;
  presentation?: SessionPresentation;
  lastSettle?: { at: number; lastResult: string };
}

export interface MonitorTodoSummary {
  id: string;
  subject: string;
  status: string;
  assigneeLabel?: string;
  updatedAt: number;
  /** Completion timestamp from Flow, when the task already finished. */
  completedAt?: number;
  /** Completion summary/evidence text, truncated by the producer to 512 chars. */
  summary?: string;
  /** Task description, truncated by the producer to 512 chars. */
  description?: string;
  /** Active working time in milliseconds; producers may default it to 0. */
  durationMs?: number;
}

export interface MonitorAttentionSummary {
  code: string;
  severity: "info" | "warning" | "error";
  message: string;
}

export interface MonitorState {
  windows: MonitorWindowSummary[];
  observedAt: string;
  revision?: number;
}

/** Exact workspace owner incarnation used by owner-scoped read projections. */
export interface OwnerProjectionTarget {
  workspaceId: string;
  ownerId: string;
  ownerNonce: string;
  endpointId: string;
}

export interface WorkspaceProjectionTarget {
  workspaceId: string;
}

/** Shared version/order metadata; each source retains its own payload contract. */
export interface ExecutionProjectionEnvelope<Source extends string, Target, Data> {
  schemaVersion: 1;
  source: Source;
  scope: "owner" | "workspace";
  target: Target;
  /** Runtime incarnation; owner projections use ownerNonce, workspace projections use Host epoch. */
  epoch: string;
  /** Host projection revision within epoch + source + target. */
  revision: number;
  observedAt: string;
  /** Initial and reconnect payloads are complete snapshots for their exact scope. */
  snapshot: true;
  data: Data;
}

export type TodoProjection = ExecutionProjectionEnvelope<"todo", OwnerProjectionTarget, { items: MonitorTodoSummary[] }>;
export type TeammateProjection = ExecutionProjectionEnvelope<"teammate", OwnerProjectionTarget, { agents: TeammateAgentState[] }>;
export type WorkspaceWindowProjection = ExecutionProjectionEnvelope<"workspace", WorkspaceProjectionTarget, { windows: MonitorWindowSummary[] }>;
export type BackgroundJobProjection = ExecutionProjectionEnvelope<"background-job", OwnerProjectionTarget, { jobs: BackgroundJobSummary[] }>;
export type ExecutionProjection = TodoProjection | TeammateProjection | WorkspaceWindowProjection | BackgroundJobProjection;

// ─────────────────────────────────────────────────────────────────────────────
// Extension UI（ask 弹窗协议）
// ─────────────────────────────────────────────────────────────────────────────

export type ExtensionUiMethod =
  | "select"
  | "confirm"
  | "input"
  | "editor"
  | "notify"
  | "setStatus"
  | "setWidget"
  | "setTitle"
  | "set_editor_text";

export interface ExtensionUiRequest {
  id: string;
  sessionId: string;
  method: ExtensionUiMethod;
  /** 只有可信生产者明确标记的普通文本提问可在解锁后回复。 */
  quickReply?: "plain_text";
  title?: string;
  message?: string;
  options?: string[];
  /** Desktop ask-user-question payload; rendered as a wizard even without a JSONL reader. */
  questions?: JsonValue[];
  placeholder?: string;
  prefill?: string;
  timeout?: number;
  widgetKey?: string;
  widgetLines?: string[];
  widgetPlacement?: string;
  statusKey?: string;
  statusText?: string;
  notifyType?: string;
  text?: string;
}

export type ExtensionUiResponse =
  | { id: string; cancelled: true }
  | { id: string; cancelled?: false; value: string }
  | { id: string; cancelled?: false; confirmed: boolean }
  | { id: string; cancelled?: false; selected: string[] };

/** 不含 id 的 ExtensionUiResponse 联合类型（分布式 Omit） */
export type DistributiveOmitUiResponse =
  | { cancelled: true }
  | { cancelled?: false; value: string }
  | { cancelled?: false; confirmed: boolean }
  | { cancelled?: false; selected: string[] };

// ─────────────────────────────────────────────────────────────────────────────
// HostEvent — host 推送给客户端的统一事件流
// ─────────────────────────────────────────────────────────────────────────────

export type HostEvent =
  | { type: "host_status"; status: string; seq: number }
  | { type: "host_info"; info: HostStatus; seq: number }
  | { type: "session_updated"; session: SessionState; target?: SessionTargetIdentity; seq: number }
  | { type: "session_summary_updated"; target: SessionTargetIdentity; patch: SessionSummaryPatch; revision: number; seq: number }
  /**
   * 消息终态投影：host 在 message_end 时按稳定 id 发出。
   * 客户端契约：若 timeline 中已存在相同 id 的条目则替换，否则追加。
   */
  | { type: "timeline_item"; sessionId: string; item: TimelineItem; target?: SessionTargetIdentity; seq: number }
  /** Exact-target bounded timeline replacement used after readerless JSONL rewrites. */
  | { type: "timeline_snapshot"; sessionId: string; items: TimelineItem[]; target?: SessionTargetIdentity; seq: number }
  /**
   * 流式增量：message_update 期间按同一稳定 itemId 发出（可节流）。
   * 客户端契约：已存在该 id 的条目则追加文本；尚不存在时可忽略（终态由 timeline_item 补齐）。
   */
  | { type: "timeline_delta"; sessionId: string; itemId: string; delta: string; target?: SessionTargetIdentity; seq: number }
  | { type: "raw_event"; sessionId: string; event: JsonValue; target?: SessionTargetIdentity; seq: number }
  | { type: "command_error"; sessionId: string; command: string; message: string; error?: HostError; target?: SessionTargetIdentity; seq: number }
  | { type: "session_error"; sessionId: string; error: HostError; target?: SessionTargetIdentity; seq: number }
  | { type: "session_execution_updated"; summary: SessionExecutionSummary; reset?: boolean; seq: number }
  | { type: "todo_projection_updated"; projection: TodoProjection; seq: number }
  | { type: "teammate_projection_updated"; projection: TeammateProjection; seq: number }
  | { type: "workspace_window_projection_updated"; projection: WorkspaceWindowProjection; seq: number }
  | { type: "background_job_projection_updated"; projection: BackgroundJobProjection; seq: number }
  | { type: "extension_ui_request"; sessionId: string; request: ExtensionUiRequest; target?: SessionTargetIdentity; seq: number }
  | { type: "extension_ui_cleared"; sessionId: string; requestId: string; target?: SessionTargetIdentity; seq: number }
  | { type: "desktop_plan_request"; sessionId: string; request: DesktopPlanRequest; target: SessionTargetIdentity; seq: number }
  | { type: "desktop_plan_cleared"; sessionId: string; requestId: string; kind?: "confirm" | "review"; target: SessionTargetIdentity; seq: number }
  /**
   * Native multi-round Review & Refine projection. Emitted only when the
   * `plan_refine` capability was negotiated by both ends and the exact target's
   * Plugin advertised `plan-refine-v1`.
   */
  | { type: "plan_refine_snapshot"; sessionId: string; snapshot: MobilePlanRefineSnapshot; target: SessionTargetIdentity; seq: number }
  | { type: "plan_refine_update"; sessionId: string; update: MobilePlanRefineUpdate; target: SessionTargetIdentity; seq: number }
  | { type: "plan_refine_action_result"; sessionId: string; result: MobilePlanRefineActionResult; target: SessionTargetIdentity; seq: number }
  | { type: "plan_refine_terminal"; sessionId: string; terminal: MobilePlanRefineTerminal; target: SessionTargetIdentity; seq: number }
  | { type: "maestro_state"; state: MaestroState; seq: number }
  | { type: "monitor_state"; state: MonitorState; seq: number }
  | { type: "teammate_event"; scheduleId: string; dispatchId?: string; status: string; seq: number }
  | { type: "notification_event"; priority?: "normal" | "high"; desktopInputAt?: string; instanceId?: string; eventId: string; kind: "ask_pending" | "plan_pending" | "plan_review_pending" | "plan_confirm_pending" | "agent_settled" | "session_error"; sessionId: string; target?: SessionTargetIdentity; requestId?: string; deadlineAt?: number; title: string; body: string; occurredAt: string; dedupeKey: string; seq: number }
  | { type: "error"; code: string; message: string; seq: number }
  | { type: "herdr_availability"; status: string; version?: string; protocol?: number; requestId?: string; seq: number }
  | { type: "herdr_launch"; requestId: string; status: "accepted" | "ready" | "failed" | "unknown"; stage: string; paneId?: string; target?: SessionTargetIdentity; /** 实际使用的运行时（auto 解析后回显） */ runtime?: "pi" | "pi-bolt"; error?: HostError; seq: number };

// ─────────────────────────────────────────────────────────────────────────────
// ClientCommand — 客户端发给 host 的命令
// ─────────────────────────────────────────────────────────────────────────────

export interface ClientCommandMeta {
  /** 命令幂等键与响应匹配键；Protocol v2 客户端必须使用字符串。 */
  id?: string;
}

export type TargetedSessionCommand = {
  sessionId: string;
  /** New clients must provide the complete server-issued target; Host no longer infers by sessionId. */
  target: SessionTargetIdentity;
};

/** Herdr 启动的 Pi 会话运行时选择；auto 由 Host 按探测结果解析 */
export type HerdrRuntime = "auto" | "pi" | "pi-bolt";

/** Herdr 会话启动配置（Host 持久化，Mobile/TUI 经协议读写） */
export interface HerdrLaunchSettings {
  runtime: HerdrRuntime;
  /** 从历史会话页恢复历史会话到新 space */
  resumeHistory: boolean;
  /** 会话退出后自动清理无其他存活 pane 的 space */
  autoCleanupSpace: boolean;
}

/** Host 经本功能启动的 Herdr space 登记（供 Mobile 判定「本 Host 启动」） */
export interface HerdrLaunchedSpace {
  paneId: string;
  workspaceId?: string;
  label?: string;
  cwd: string;
  /** 该 space 内 Pi 注册的 exact target；Mobile 用它判定归属 */
  sessionId?: string;
  endpointId?: string;
  processGeneration?: string;
  runtime?: "pi" | "pi-bolt";
  launchedAt: string;
}

export interface HerdrSettingsSnapshot {
  settings: HerdrLaunchSettings;
  favorites: string[];
  launchedSpaces: HerdrLaunchedSpace[];
}

/** close_herdr_session 的业务结果；帧级 status 恒为 observed/failed */
export type HerdrCloseOutcome = "closed" | "close_timeout" | "herdr_session_busy" | "herdr_session_not_owned";

export interface HerdrCloseResult {
  status: HerdrCloseOutcome;
  paneId?: string;
  workspaceId?: string;
}

export type ClientCommandPayload =
  /** Deprecated compatibility envelope: Host always rejects it and never creates/attaches a session. */
  | { type: "open_session"; cwd: string; mode?: "create" | "continue"; sessionFile?: string; target?: SessionTargetIdentity }
  | { type: "list_host_sessions"; scope?: HostSessionListScope; cwd?: string; limit?: number; cursor?: string; query?: string; includeMonitor?: boolean; sessionIds?: string[]; latestForCwds?: string[] }
  | { type: "launch_pi_session"; cwd: string; label?: string; runtime?: HerdrRuntime; /** 历史 JSONL 绝对路径；Host realpath 验证后拼 --session */ resumeSessionRef?: string }
  | { type: "get_herdr_status" }
  | { type: "get_herdr_settings" }
  | { type: "update_herdr_settings"; patch: { settings?: Partial<Pick<HerdrLaunchSettings, "runtime" | "resumeHistory" | "autoCleanupSpace">>; addFavorite?: string; removeFavorite?: string; /** 整表替换，表达排序与批量整理 */ reorderFavorites?: string[] } }
  | { type: "close_all_herdr_sessions" }
  | ({ type: "close_herdr_session" } & TargetedSessionCommand)
  | ({ type: "read_session_window" } & TargetedSessionCommand & WindowQuery)
  | ({ type: "read_tool_body"; anchor: MessageAnchor; offset: number } & TargetedSessionCommand)
  | ({ type: "search_session_messages" } & TargetedSessionCommand & HistorySearch)
  | ({ type: "search_project_history"; cwd: string } & HistorySearch)
  | { type: "get_notification_history"; instanceId?: string; after: number }
  | ({ type: "load_more_history"; count?: number } & TargetedSessionCommand)
  | ({ type: "search_history"; keyword: string; maxResults?: number; previewLength?: number } & TargetedSessionCommand)
  | ({ type: "list_models" } & TargetedSessionCommand)
  | ({ type: "list_skills" } & TargetedSessionCommand)
  | { type: "get_maestro_settings" }
  | { type: "update_maestro_settings"; key: string; patch: Record<string, unknown> }
  | { type: "get_notification_config" }
  | { type: "update_notification_config"; patch: Record<string, unknown> }
  | { type: "test_notification"; providerId?: string }
  | ({ type: "set_model"; modelId: string; provider?: string } & TargetedSessionCommand)
  | ({ type: "set_thinking"; level: string } & TargetedSessionCommand)
  | ({ type: "goal_control"; action: "pause" | "resume" } & TargetedSessionCommand)
  | ({ type: "compact"; customInstructions?: string } & TargetedSessionCommand)
  | ({ type: "rename_session"; name: string } & TargetedSessionCommand)
  /** Deprecated compatibility envelope: Host never closes a session through this command. */
  | ({ type: "close_session" } & TargetedSessionCommand)
  | ({ type: "prompt"; message: string; images?: { data: string; mime: string }[] } & TargetedSessionCommand)
  | ({ type: "steer"; message: string } & TargetedSessionCommand)
  | ({ type: "follow_up"; message: string } & TargetedSessionCommand)
  | ({ type: "abort" } & TargetedSessionCommand)
  | ({ type: "extension_ui_response"; requestId: string; response: ExtensionUiResponse } & TargetedSessionCommand)
  | ({ type: "extension_ui_response"; requestId: string; response: ExtensionUiResponse } & TargetedSessionCommand)
  | ({ type: "desktop_plan_response"; requestId: string; response: DesktopPlanResponse } & TargetedSessionCommand)
  | ({ type: "plan_refine_action"; refine: MobilePlanRefineAction } & TargetedSessionCommand)
  | ({ type: "get_snapshot" } & TargetedSessionCommand)
  | ({ type: "get_session_usage" } & TargetedSessionCommand)
  | { type: "get_maestro_state" }
  | { type: "get_monitor_state" }
  /** Read-only complete category snapshots; not a combined canonical store. */
  | { type: "get_execution_projections" }
  | { type: "ping" };

export type ClientCommand = ClientCommandMeta & ClientCommandPayload;

/** 会话 token 用量（JSONL 聚合；entries=0 表示无 usage 数据） */
export interface SessionUsageSummary {
  sessionId: string;
  entries: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  /** input+output+cacheRead+cacheWrite 之和；reasoning 已包含在 output 中 */
  totalTokens: number;
  /** 累计成本（美元；免费模型为 0） */
  cost: number;
  /** SDK 实时上下文用量（未流式响应或刚 compact 后可能为 null） */
  context: { tokens: number | null; contextWindow: number; percent: number | null } | null;
}

export interface HostStatus {
  ok: boolean;
  version: string;
  maestroDetected: boolean;
  maestroVersion?: string;
  /** Pi coding agent 版本（探测失败时不返回，UI 显示「待接入」） */
  piVersion?: string;
  /** pi-maestro-flow 扩展版本 */
  flowVersion?: string;
  /** Maestro CLI 版本 */
  maestroCliVersion?: string;
  sessions: number;
  uptimeMs: number;
  /** Herdr 运行时探测结果（get_herdr_status 合并后下发） */
  herdr?: {
    status: string;
    running: boolean;
    version?: string;
    protocol?: number;
    runtimes?: { pi: boolean; piBolt: boolean };
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 错误类型
// ─────────────────────────────────────────────────────────────────────────────

export class ProtocolError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "ProtocolError";
  }
}

export function isSessionWindowBounds(value: unknown): value is Omit<SessionWindow, "items"> {
  return isRecord(value) && typeof value.generation === "string" && value.generation.length > 0 && value.generation.length <= 128
    && isNonNegativeSafeInteger(value.start) && isNonNegativeSafeInteger(value.end) && isNonNegativeSafeInteger(value.totalEntries)
    && value.start <= value.end && value.end <= value.totalEntries && value.end - value.start <= 500;
}

export function isMessageAnchor(value: unknown): value is MessageAnchor {
  return isRecord(value) && isNonNegativeSafeInteger(value.index) && isString(value.generation)
    && value.generation.length > 0 && value.generation.length <= 128 && optionalString(value.itemId)
    && (value.itemId === undefined || (typeof value.itemId === "string" && value.itemId.length <= 4096));
}

export function isTimelineItem(value: unknown): value is TimelineItem {
  // 历史 JSONL 可无时间戳，Host 使用空字符串作为未知时间，不应用当前时间伪造它。
  if (!isRecord(value) || !isString(value.id) || typeof value.createdAt !== "string") return false;
  if (value.anchor !== undefined && !isMessageAnchor(value.anchor)) return false;
  if (value.bodyAnchor !== undefined && (!isMessageAnchor(value.bodyAnchor) || value.bodyAnchor.itemId !== value.id || value.kind !== "tool")) return false;
  if (value.bodyTruncated !== undefined && typeof value.bodyTruncated !== "boolean") return false;
  if (typeof value.text !== "string") return false;
  if (!["user", "assistant", "thinking", "tool", "system", "notice"].includes(String(value.kind))) return false;
  if (value.kind === "notice" && !isString(value.noticeKind)) return false;
  if (value.noticeSource !== undefined && !isString(value.noticeSource)) return false;
  return true;
}

export function isSessionPresentation(value: unknown): value is SessionPresentation {
  if (!isRecord(value) || !isRecord(value.control)) return false;
  const control = value.control;
  return (value.role === "session" || value.role === "monitor")
    && (value.visibility === "session_list" || value.visibility === "monitor_tab" || value.visibility === "hidden")
    && isNonNegativeInteger(value.revision)
    && (control.mode === "desktop_plugin" || control.mode === "readonly")
    && typeof control.canPrompt === "boolean" && typeof control.canSteer === "boolean"
    && typeof control.canFollowUp === "boolean" && typeof control.canAbort === "boolean"
    && typeof control.canAnswerAsk === "boolean" && typeof control.canPlan === "boolean"
    && (control.canGoalControl === undefined || typeof control.canGoalControl === "boolean")
    && (value.monitorWindowCount === undefined || isNonNegativeInteger(value.monitorWindowCount));
}

export function isHostEvent(value: unknown): value is HostEvent {
  if (!isRecord(value) || !isFiniteNumber(value.seq) || typeof value.type !== "string") return false;
  switch (value.type) {
    case "host_status":
      return isString(value.status);
    case "host_info":
      return isRecord(value.info);
    case "session_updated":
      return isRecord(value.session)
        && (value.target === undefined || isSessionTargetIdentity(value.target));
    case "session_summary_updated":
      return isSessionTargetIdentity(value.target)
        && isSessionSummaryPatch(value.patch)
        && isFiniteNumber(value.revision)
        && value.revision >= 0;
    case "timeline_item":
      return isString(value.sessionId) && isTimelineItem(value.item)
        && (value.target === undefined || isSessionTargetIdentity(value.target));
    case "timeline_snapshot":
      return isString(value.sessionId) && Array.isArray(value.items) && value.items.every(isTimelineItem)
        && (value.target === undefined || isSessionTargetIdentity(value.target));
    case "timeline_delta":
      return isString(value.sessionId) && isString(value.itemId) && isString(value.delta)
        && (value.target === undefined || isSessionTargetIdentity(value.target));
    case "raw_event":
      return isString(value.sessionId) && "event" in value
        && (value.target === undefined || isSessionTargetIdentity(value.target));
    case "command_error":
      return isString(value.sessionId) && isString(value.command) && isString(value.message)
        && (value.error === undefined || isHostError(value.error))
        && (value.target === undefined || isSessionTargetIdentity(value.target));
    case "session_error":
      return isString(value.sessionId) && isHostError(value.error)
        && (value.target === undefined || (isSessionTargetIdentity(value.target) && value.target.sessionId === value.sessionId));
    case "session_execution_updated":
      return isSessionExecutionSummary(value.summary) && (value.reset === undefined || typeof value.reset === "boolean");
    case "todo_projection_updated":
      return isTodoProjection(value.projection);
    case "teammate_projection_updated":
      return isTeammateProjection(value.projection);
    case "workspace_window_projection_updated":
      return isWorkspaceWindowProjection(value.projection);
    case "background_job_projection_updated":
      return isBackgroundJobProjection(value.projection);
    case "extension_ui_request":
      return isString(value.sessionId) && isRecord(value.request)
        && (value.target === undefined || isSessionTargetIdentity(value.target));
    case "extension_ui_cleared":
      return isString(value.sessionId) && isString(value.requestId)
        && (value.target === undefined || isSessionTargetIdentity(value.target));
    case "extension_ui_request":
      return isString(value.sessionId) && isRecord(value.request)
        && (value.target === undefined || isSessionTargetIdentity(value.target));
    case "extension_ui_cleared":
      return isString(value.sessionId) && isString(value.requestId)
        && (value.target === undefined || isSessionTargetIdentity(value.target));
    case "desktop_plan_request":
      return isString(value.sessionId) && isRecord(value.request)
        && isDesktopPlanRequest(value.request) && isSessionTargetIdentity(value.target);
    case "desktop_plan_cleared":
      return isString(value.sessionId) && isString(value.requestId)
        && (value.kind === undefined || value.kind === "confirm" || value.kind === "review")
        && isSessionTargetIdentity(value.target);
    case "plan_refine_snapshot":
      return isString(value.sessionId) && isMobilePlanRefineSnapshot(value.snapshot)
        && isSessionTargetIdentity(value.target);
    case "plan_refine_update":
      return isString(value.sessionId) && isMobilePlanRefineUpdate(value.update)
        && isSessionTargetIdentity(value.target);
    case "plan_refine_action_result":
      return isString(value.sessionId) && isMobilePlanRefineActionResult(value.result)
        && isSessionTargetIdentity(value.target);
    case "plan_refine_terminal":
      return isString(value.sessionId) && isMobilePlanRefineTerminal(value.terminal)
        && isSessionTargetIdentity(value.target);
    case "maestro_state":
      return isRecord(value.state);
    case "monitor_state":
      return isMonitorState(value.state);
    case "teammate_event":
      return isString(value.scheduleId) && isString(value.status)
        && (value.dispatchId === undefined || isString(value.dispatchId));
    case "notification_event":
      return isString(value.eventId) && optionalEnum(value.kind, "ask_pending", "plan_pending", "plan_review_pending", "plan_confirm_pending", "agent_settled", "session_error")
        && value.kind !== undefined && isString(value.sessionId)
        && (value.target === undefined || (isSessionTargetIdentity(value.target) && value.target.sessionId === value.sessionId))
        && optionalString(value.requestId) && optionalFiniteNumber(value.deadlineAt)
        && optionalEnum(value.priority, "normal", "high") && optionalString(value.desktopInputAt) && optionalString(value.instanceId)
        && isString(value.title) && isString(value.body) && isString(value.occurredAt) && isString(value.dedupeKey);
    case "herdr_availability":
      return isString(value.status) && optionalString(value.version) && optionalFiniteNumber(value.protocol) && optionalString(value.requestId);
    case "herdr_launch":
      return isString(value.requestId) && optionalEnum(value.status, "accepted", "ready", "failed", "unknown")
        && value.status !== undefined && isString(value.stage)
        && optionalString(value.paneId)
        && optionalEnum(value.runtime, "pi", "pi-bolt")
        && (value.target === undefined || isSessionTargetIdentity(value.target))
        && (value.error === undefined || isHostError(value.error));
    case "error":
      return isString(value.code) && isString(value.message);
    default:
      return false;
  }
}

export function isClientCommand(value: unknown): value is ClientCommand {
  if (!isRecord(value) || typeof value.type !== "string") return false;
  if (value.id !== undefined && !isString(value.id)) return false;
  if (value.target !== undefined && !isSessionTargetIdentity(value.target)) return false;
  if (value.type !== "open_session" && value.type !== "close_session"
    && value.type !== "list_host_sessions" && value.type !== "get_notification_history" && value.type !== "search_project_history"
    && value.type !== "get_maestro_settings" && value.type !== "get_notification_config"
    && value.type !== "update_notification_config" && value.type !== "test_notification" && value.type !== "get_maestro_state"
    && value.type !== "get_monitor_state"
    && value.type !== "get_execution_projections" && value.type !== "ping"
    && value.type !== "update_maestro_settings"
    && value.type !== "launch_pi_session" && value.type !== "get_herdr_status"
    && value.type !== "get_herdr_settings" && value.type !== "update_herdr_settings"
    && value.type !== "close_all_herdr_sessions"
    && (value.target === undefined || !isSessionTargetIdentity(value.target))) return false;
  switch (value.type) {
    case "launch_pi_session":
      return isString(value.cwd) && (value.label === undefined || isString(value.label))
        && optionalEnum(value.runtime, "auto", "pi", "pi-bolt")
        && (value.resumeSessionRef === undefined || isValidSessionRefPath(value.resumeSessionRef));
    case "get_herdr_status":
      return true;
    case "get_herdr_settings":
    case "close_all_herdr_sessions":
      return true;
    case "update_herdr_settings":
      return isHerdrSettingsPatch(value.patch);
    case "close_herdr_session":
      return isString(value.sessionId) && isSessionTargetIdentity(value.target)
        && value.target.sessionId === value.sessionId;
    case "open_session":
      return isString(value.cwd) && optionalEnum(value.mode, "create", "continue") && optionalString(value.sessionFile);
    case "list_host_sessions":
      return optionalEnum(value.scope, "current", "monitor") && (value.scope === undefined || value.includeMonitor === undefined)
        && optionalString(value.cwd) && optionalFiniteNumber(value.limit) && optionalString(value.cursor)
        && optionalString(value.query) && (value.includeMonitor === undefined || typeof value.includeMonitor === "boolean")
        && optionalStringArray(value.sessionIds) && optionalStringArray(value.latestForCwds);
    case "get_maestro_settings":
    case "get_notification_config":
    case "test_notification":
    case "get_maestro_state":
    case "get_monitor_state":
    case "get_execution_projections":
    case "ping":
      return true;
    case "read_session_window":
      return isSessionTargetIdentity(value.target) && value.target.sessionId === value.sessionId
        && isNonNegativeSafeInteger(value.limit) && value.limit > 0 && value.limit <= 500
        && (value.direction === "latest" ? value.anchor === undefined
          : (value.direction === "before" || value.direction === "after" || value.direction === "around") && isMessageAnchor(value.anchor));
    case "read_tool_body":
      return isSessionTargetIdentity(value.target) && value.target.sessionId === value.sessionId
        && isMessageAnchor(value.anchor) && Boolean(value.anchor.itemId) && isNonNegativeSafeInteger(value.offset);
    case "search_session_messages":
    case "search_project_history":
      return (value.type === "search_project_history" ? isString(value.cwd) && !!value.cwd.trim() && !value.cwd.includes("\0") && value.target === undefined && value.questionsOnly === undefined
        : isSessionTargetIdentity(value.target) && value.target.sessionId === value.sessionId && (value.questionsOnly === undefined || typeof value.questionsOnly === "boolean"))
        && typeof value.keyword === "string" && (value.questionsOnly === true || !!value.keyword.trim()) && value.keyword.length <= 500
        && (value.cursor === undefined || (isString(value.cursor) && value.cursor.length <= 4096));
    case "get_notification_history":
      return isNonNegativeSafeInteger(value.after) && optionalString(value.instanceId) && value.target === undefined;
    case "load_more_history":
      return isString(value.sessionId) && optionalFiniteNumber(value.count);
    case "search_history":
      return isString(value.sessionId) && isString(value.keyword)
        && optionalFiniteNumber(value.maxResults) && optionalFiniteNumber(value.previewLength);
    case "list_models":
    case "list_skills":
    case "set_model":
    case "set_thinking":
    case "goal_control":
    case "compact":
    case "rename_session":
    case "close_session":
    case "get_snapshot":
    case "get_session_usage":
    case "abort":
      return isString(value.sessionId)
        && (value.type !== "set_model" || (isString(value.modelId) && optionalString(value.provider)))
        && (value.type !== "set_thinking" || isString(value.level))
        && (value.type !== "goal_control" || value.action === "pause" || value.action === "resume")
        && (value.type !== "rename_session" || isString(value.name))
        && (value.type !== "compact" || optionalString(value.customInstructions));
    case "update_maestro_settings":
      return isString(value.key) && isRecord(value.patch);
    case "update_notification_config":
      return isRecord(value.patch);
    case "prompt":
      return isString(value.sessionId) && isString(value.message) && optionalImageArray(value.images);
    case "steer":
    case "follow_up":
      return isString(value.sessionId) && isString(value.message);
    case "extension_ui_response":
      return isString(value.sessionId) && isString(value.requestId) && isRecord(value.response);
    case "extension_ui_response":
      return isString(value.sessionId) && isString(value.requestId) && isRecord(value.response);
    case "extension_ui_response":
      return isString(value.sessionId) && isString(value.requestId) && isRecord(value.response);
    case "desktop_plan_response":
      return isString(value.sessionId) && isString(value.requestId)
        && isDesktopPlanResponse(value.response) && isSessionTargetIdentity(value.target);
    case "plan_refine_action":
      return isString(value.sessionId) && isMobilePlanRefineAction(value.refine)
        && isSessionTargetIdentity(value.target);
    default:
      return false;
  }
}

export function isClientFrame(value: unknown): value is ClientFrame {
  if (isProtocolHello(value)) return true;
  return isClientCommand(value);
}

export function isHostFrame(value: unknown): value is HostFrame {
  if (isHostEvent(value)) return true;
  if (!isRecord(value) || typeof value.type !== "string") return false;
  if (value.type === "protocol_ready") {
    return value.protocolVersion === MOBILE_PROTOCOL_VERSION && isString(value.hostVersion)
      && (value.protocolRevision === undefined || isNonNegativeInteger(value.protocolRevision))
      && (value.sdkVersion === undefined || isString(value.sdkVersion))
      && isStringArray(value.capabilities) && isFiniteNumber(value.revision)
      && optionalString(value.releaseVersion)
      && optionalRolloutMode(value.rolloutMode);
  }
  if (value.type === "protocol_error") {
    return isString(value.message) && value.supportedVersion === MOBILE_PROTOCOL_VERSION
      && (value.code === "protocol_version_unsupported" || value.code === "protocol_hello_required" || value.code === "release_version_unsupported" || value.code === "invalid_frame");
  }
  if (value.type === "command_result") {
    return isString(value.in_reply_to) && typeof value.ok === "boolean"
      && isOperationStatus(value.status) && isFiniteNumber(value.revision)
      && (value.error === undefined || (isRecord(value.error)
        && isString(value.error.code)
        && optionalString(value.error.message)
        && (value.error.details === undefined || isHostError(value.error.details))));
  }
  return false;
}

export function isProtocolHello(value: unknown): value is ProtocolHello {
  if (!isRecord(value)) return false;
  return value.type === "protocol_hello"
    && value.protocolVersion === MOBILE_PROTOCOL_VERSION
    && (value.protocolRevision === undefined || isNonNegativeInteger(value.protocolRevision))
    && (value.sdkVersion === undefined || isString(value.sdkVersion))
    && isString(value.clientVersion)
    && isStringArray(value.capabilities)
    && isString(value.requestId)
    && optionalString(value.releaseVersion);
}

function isOperationStatus(value: unknown): value is OperationStatus {
  return value === "requested" || value === "accepted" || value === "observed"
    || value === "failed" || value === "unknown";
}

function isNonNegativeInteger(value: unknown): value is number {
  return isFiniteNumber(value) && Number.isInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isHostError(value: unknown): value is HostError {
  if (!isRecord(value) || !isString(value.code) || !isString(value.message)) return false;
  if (value.source !== "model" && value.source !== "provider" && value.source !== "command"
    && value.source !== "transport" && value.source !== "extension" && value.source !== "protocol"
    && value.source !== "tool") return false;
  if (value.httpStatus !== undefined
    && (!isFiniteNumber(value.httpStatus) || !Number.isInteger(value.httpStatus) || value.httpStatus < 100 || value.httpStatus > 599)) return false;
  if (value.provider !== undefined && !isString(value.provider)) return false;
  if (value.model !== undefined && !isString(value.model)) return false;
  if (value.type !== undefined && !isString(value.type)) return false;
  if (value.retryable !== undefined && typeof value.retryable !== "boolean") return false;
  if (value.requestId !== undefined && !isString(value.requestId)) return false;
  return value.details === undefined || isRecord(value.details);
}

export function isExecutionProjection(value: unknown): value is ExecutionProjection {
  return isTodoProjection(value) || isTeammateProjection(value)
    || isWorkspaceWindowProjection(value) || isBackgroundJobProjection(value);
}

function isProjectionEnvelope(value: unknown, source: string, scope: "owner" | "workspace"): value is Record<string, unknown> {
  return isRecord(value) && value.schemaVersion === 1 && value.source === source && value.scope === scope
    && (scope === "owner" ? isOwnerProjectionTarget(value.target) : isWorkspaceProjectionTarget(value.target))
    && isString(value.epoch) && isFiniteNumber(value.revision) && Number.isInteger(value.revision) && value.revision >= 0
    && isString(value.observedAt) && value.snapshot === true && isRecord(value.data);
}

function isTodoProjection(value: unknown): value is TodoProjection {
  return isProjectionEnvelope(value, "todo", "owner") && isRecord(value.data)
    && Array.isArray(value.data.items) && value.data.items.every(isMonitorTodoSummary);
}

function isTeammateProjection(value: unknown): value is TeammateProjection {
  return isProjectionEnvelope(value, "teammate", "owner") && isRecord(value.data)
    && Array.isArray(value.data.agents) && value.data.agents.every(isTeammateAgentState);
}

function isWorkspaceWindowProjection(value: unknown): value is WorkspaceWindowProjection {
  return isProjectionEnvelope(value, "workspace", "workspace") && isRecord(value.data)
    && Array.isArray(value.data.windows) && value.data.windows.every(isMonitorWindowSummary);
}

function isBackgroundJobProjection(value: unknown): value is BackgroundJobProjection {
  return isProjectionEnvelope(value, "background-job", "owner") && isRecord(value.data)
    && Array.isArray(value.data.jobs) && value.data.jobs.every(isBackgroundJobSummary);
}

function isOwnerProjectionTarget(value: unknown): value is OwnerProjectionTarget {
  return isRecord(value) && isString(value.workspaceId) && isString(value.ownerId)
    && isString(value.ownerNonce) && value.ownerNonce.length > 0 && isString(value.endpointId);
}

function isWorkspaceProjectionTarget(value: unknown): value is WorkspaceProjectionTarget {
  return isRecord(value) && isString(value.workspaceId);
}

function isMonitorState(value: unknown): value is MonitorState {
  return isRecord(value) && isString(value.observedAt)
    && Array.isArray(value.windows) && value.windows.every(isMonitorWindowSummary)
    && (value.revision === undefined || isNonNegativeSafeInteger(value.revision));
}

function isMonitorWindowSummary(value: unknown): value is MonitorWindowSummary {
  return isRecord(value) && isString(value.sessionId) && isString(value.endpointId)
    && (value.target === undefined || (isSessionTargetIdentity(value.target)
      && value.target.sessionId === value.sessionId && value.target.endpointId === value.endpointId))
    && (value.runtimeStatus === "running" || value.runtimeStatus === "idle" || value.runtimeStatus === "sleeping" || value.runtimeStatus === "history")
    && isRecord(value.identity) && isString(value.identity.workspaceId) && isString(value.identity.ownerId)
    && isString(value.identity.ownerNonce) && isString(value.identity.endpointId)
    && isString(value.status) && isString(value.lifecycle) && isString(value.workStatus)
    && Array.isArray(value.todos) && value.todos.every(isMonitorTodoSummary)
    && Array.isArray(value.attention) && value.attention.every(isMonitorAttentionSummary)
    && Array.isArray(value.facets);
}

function isMonitorAttentionSummary(value: unknown): value is MonitorAttentionSummary {
  return isRecord(value) && isString(value.code) && isString(value.message)
    && (value.severity === "info" || value.severity === "warning" || value.severity === "error");
}

export function isBackgroundJobSummary(value: unknown): value is BackgroundJobSummary {
  if (!isRecord(value) || !isString(value.id)) return false;
  if (value.status !== "queued" && value.status !== "running" && value.status !== "completed"
    && value.status !== "failed" && value.status !== "cancelled" && value.status !== "unknown") return false;
  if (value.label !== undefined && !isString(value.label)) return false;
  if (value.startedAt !== undefined && !isString(value.startedAt)) return false;
  if (value.finishedAt !== undefined && !isString(value.finishedAt)) return false;
  if (value.progress !== undefined && (!isFiniteNumber(value.progress) || value.progress < 0 || value.progress > 1)) return false;
  return value.error === undefined || isHostError(value.error);
}

function isSessionExecutionSummary(value: unknown): value is SessionExecutionSummary {
  if (!isRecord(value) || !isSessionTargetIdentity(value.target) || !isNonNegativeSafeInteger(value.revision)
    || !Array.isArray(value.todos) || !value.todos.every(isMonitorTodoSummary)
    || !isRecord(value.teammate) || !isFiniteNumber(value.teammate.running) || value.teammate.running < 0
    || !Number.isInteger(value.teammate.running) || !isFiniteNumber(value.teammate.total) || value.teammate.total < 0
    || !Number.isInteger(value.teammate.total) || value.teammate.running > value.teammate.total
    || !Array.isArray(value.teammate.agents) || !value.teammate.agents.every(isTeammateAgentState)
    || !Array.isArray(value.backgroundJobs) || !value.backgroundJobs.every(isBackgroundJobSummary)) return false;
  if (value.workspace !== undefined && (!isRecord(value.workspace)
    || (value.workspace.label !== undefined && !isString(value.workspace.label))
    || (value.workspace.workspaceId !== undefined && !isString(value.workspace.workspaceId))
    || (value.workspace.ownerId !== undefined && !isString(value.workspace.ownerId))
    || ![value.workspace.label, value.workspace.workspaceId, value.workspace.ownerId].some(isString))) return false;
  // Layered validation: a malformed optional projection loses only that field so an
  // unrelated producer bug cannot suppress the whole execution summary.
  dropInvalidOptional(value, "goal", isSessionGoalSummary);
  dropInvalidOptional(value, "loop", (candidate) => Array.isArray(candidate) && candidate.every(isSessionLoopSummary));
  dropInvalidOptional(value, "todoCounts", isExecutionTodoCounts);
  return true;
}

function isExecutionTodoCounts(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const { done, total } = value;
  return isNonNegativeSafeInteger(done) && isNonNegativeSafeInteger(total) && done <= total;
}

function dropInvalidOptional(
  value: Record<string, unknown>,
  key: string,
  isValid: (candidate: unknown) => boolean,
): void {
  if (value[key] !== undefined && !isValid(value[key])) delete value[key];
}

function isSessionGoalSummary(value: unknown): value is SessionGoalSummary {
  if (!isRecord(value) || !isString(value.text) || !isString(value.status)) return false;
  if (value.id !== undefined && !isString(value.id)) return false;
  if (value.pauseReason !== undefined && !isString(value.pauseReason)) return false;
  for (const field of ["tokenBudget", "tokensUsed", "timeUsedSeconds", "iteration", "verificationFailures"] as const) {
    const candidate = value[field];
    if (candidate !== undefined && (!isFiniteNumber(candidate) || candidate < 0 || !Number.isInteger(candidate))) return false;
  }
  return value.acceptance === undefined || isStringArray(value.acceptance);
}

function isSessionLoopSummary(value: unknown): value is SessionLoopSummary {
  if (!isRecord(value) || !isString(value.id) || !isString(value.task) || !isString(value.status)) return false;
  if (!isNonNegativeSafeInteger(value.runCount) || !isNonNegativeSafeInteger(value.maxRuns)) return false;
  if (value.kind !== undefined && !isString(value.kind)) return false;
  return value.intervalMs === undefined || isNonNegativeSafeInteger(value.intervalMs);
}

function isMonitorTodoSummary(value: unknown): value is MonitorTodoSummary {
  if (!isRecord(value) || !isString(value.id) || !isString(value.subject) || !isString(value.status)
    || !isFiniteNumber(value.updatedAt)) return false;
  if (value.assigneeLabel !== undefined && !isString(value.assigneeLabel)) return false;
  // Optional Todo extras degrade per field: an older or newer producer must not
  // invalidate the whole execution summary over a summary/duration mismatch.
  dropInvalidOptional(value, "summary", isString);
  dropInvalidOptional(value, "description", isString);
  dropInvalidOptional(value, "completedAt", isFiniteNumber);
  dropInvalidOptional(value, "durationMs", isNonNegativeSafeInteger);
  return true;
}

function isTeammateAgentState(value: unknown): value is TeammateAgentState {
  if (!isRecord(value)) return false;
  const hasIdentity = [value.correlationId, value.name, value.agent].some(isString);
  return hasIdentity && isString(value.status)
    && [value.correlationId, value.name, value.agent, value.status, value.phase]
    .every((field) => field === undefined || isString(field))
    && (value.outputTail === undefined || isStringArray(value.outputTail))
    && (value.pendingInteractions === undefined || (isFiniteNumber(value.pendingInteractions) && value.pendingInteractions >= 0));
}

export function isSessionTargetIdentity(value: unknown): value is SessionTargetIdentity {
  if (!isRecord(value)) return false;
  return isString(value.sessionId)
    && isString(value.endpointId)
    && isString(value.normalizedCwd)
    && isString(value.processGeneration);
}

export function isSessionSummaryPatch(value: unknown): value is SessionSummaryPatch {
  if (!isRecord(value)) return false;
  const hasKnownField = ["reset", "runtimeStatus", "activeSince", "lastActivityAt", "messageCount", "usage", "context", "lastMessage", "lastUserMessageAt", "desktopInputAt"]
    .some((field) => field in value);
  if (!hasKnownField) return false;
  if (value.reset !== undefined && typeof value.reset !== "boolean") return false;
  if (value.runtimeStatus !== undefined
    && value.runtimeStatus !== "running" && value.runtimeStatus !== "idle"
    && value.runtimeStatus !== "sleeping" && value.runtimeStatus !== "history") return false;
  if (value.activeSince !== undefined && value.activeSince !== null && !isString(value.activeSince)) return false;
  if (value.lastMessage !== undefined && (typeof value.lastMessage !== "string" || value.lastMessage.length > 256)) return false;
  if (!optionalString(value.lastUserMessageAt) || !optionalString(value.desktopInputAt)) return false;
  if (value.lastActivityAt !== undefined && !isString(value.lastActivityAt)) return false;
  if (value.messageCount !== undefined
    && (!Number.isInteger(value.messageCount) || (value.messageCount as number) < 0)) return false;
  if (value.usage !== undefined && !isSessionUsageTotals(value.usage)) return false;
  return value.context === undefined || value.context === null || isSessionContextUsage(value.context);
}

function isSessionUsageTotals(value: unknown): value is SessionUsageTotals {
  if (!isRecord(value)) return false;
  return [value.input, value.output, value.cacheRead, value.cacheWrite, value.totalTokens, value.cost]
    .every((item) => isFiniteNumber(item) && item >= 0);
}

function isSessionContextUsage(value: unknown): value is SessionContextUsage {
  if (!isRecord(value)) return false;
  return (value.tokens === null || (isFiniteNumber(value.tokens) && value.tokens >= 0))
    && isFiniteNumber(value.contextWindow) && value.contextWindow >= 0
    && (value.percent === null || (isFiniteNumber(value.percent) && value.percent >= 0));
}

function isString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function optionalString(value: unknown): boolean {
  return value === undefined || isString(value);
}

function optionalFiniteNumber(value: unknown): boolean {
  return value === undefined || isFiniteNumber(value);
}

function optionalEnum<T extends string>(value: unknown, ...allowed: T[]): boolean {
  return value === undefined || (typeof value === "string" && allowed.includes(value as T));
}

function optionalRolloutMode(value: unknown): boolean {
  return value === undefined || value === "disabled" || value === "shadow" || value === "enabled";
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isString);
}

/** resumeSessionRef 白名单：绝对路径、无 .. 段、无控制字符、长度上限（注入防护） */
function isValidSessionRefPath(value: unknown): value is string {
  if (!isString(value) || value.length > 4096) return false;
  if (!value.startsWith("/")) return false;
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  // 分隔符白名单：路径段禁止 ..、shell 元字符与空格；真实 Pi session 路径（目录名形如 --Users-x-Projects-y--）不含这些字符
  return value.split("/").every((segment) => segment !== ".." && /^[^\s;`$|&<>\\'"?!\[\]{}()#~%*+=:]*$/u.test(segment));
}

function isHerdrSettingsPatch(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (Object.keys(value).length === 0) return false;
  const settings = value.settings;
  if (settings !== undefined) {
    if (!isRecord(settings)) return false;
    if (settings.runtime !== undefined && !optionalEnum(settings.runtime, "auto", "pi", "pi-bolt")) return false;
    if (settings.resumeHistory !== undefined && typeof settings.resumeHistory !== "boolean") return false;
    if (settings.autoCleanupSpace !== undefined && typeof settings.autoCleanupSpace !== "boolean") return false;
  }
  if (value.addFavorite !== undefined && !(isString(value.addFavorite) && isValidSessionRefPath(value.addFavorite))) return false;
  if (value.removeFavorite !== undefined && !(isString(value.removeFavorite) && isValidSessionRefPath(value.removeFavorite))) return false;
  if (value.reorderFavorites !== undefined) {
    if (!Array.isArray(value.reorderFavorites) || value.reorderFavorites.length > 100) return false;
    if (!value.reorderFavorites.every((entry) => isString(entry) && isValidSessionRefPath(entry))) return false;
    if (new Set(value.reorderFavorites).size !== value.reorderFavorites.length) return false;
  }
  return true;
}

function optionalStringArray(value: unknown): boolean {
  return value === undefined || isStringArray(value);
}

function optionalImageArray(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every((item) =>
    isRecord(item) && isString(item.data) && isString(item.mime)));
}
