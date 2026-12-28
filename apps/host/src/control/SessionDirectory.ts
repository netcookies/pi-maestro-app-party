import { normalize } from "node:path";
import type { SessionPresentation, SessionSummaryPatch, SessionTargetIdentity } from "@maestro-mobile/shared";
import type { DesktopPluginCapability, DesktopPluginModel, DesktopPluginRuntimeStatus, DesktopPluginTarget } from "@maestro-mobile/shared";

export type { SessionTargetIdentity } from "@maestro-mobile/shared";

export type SessionControlCapability = "prompt" | "steer" | "follow_up" | "abort" | "set_model" | "set_thinking" | "goal_control" | "ask" | "plan";

export interface SessionDirectoryTarget extends Omit<SessionSummaryPatch, "activeSince" | "reset"> {
  identity: SessionTargetIdentity;
  kind: "desktop" | "history";
  capabilities: readonly SessionControlCapability[];
  /** Reader metadata supplied by the exact Desktop runtime; not part of identity. */
  sessionFile?: string;
  model?: DesktopPluginModel;
  thinkingLevel?: string;
  presentation?: SessionPresentation;
  activeSince?: string;
  summaryRevision?: number;
}

export interface SessionSummaryUpdate {
  target: SessionDirectoryTarget;
  patch: SessionSummaryPatch;
  revision: number;
}

function keyOf(identity: SessionTargetIdentity): string {
  return [identity.sessionId, identity.endpointId, identity.normalizedCwd, identity.processGeneration].join("\u0000");
}

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

const LEGACY_RESETTABLE_FIELDS = ["activeSince", "lastActivityAt", "messageCount", "usage", "context"] as const;
const PREVIEW_FIELDS = ["lastMessage", "lastUserMessageAt", "desktopInputAt"] as const;
const RESETTABLE_FIELDS = [...LEGACY_RESETTABLE_FIELDS, ...PREVIEW_FIELDS] as const;
const LEGACY_SUMMARY_FIELDS = ["runtimeStatus", ...LEGACY_RESETTABLE_FIELDS] as const;
const SUMMARY_FIELDS = ["runtimeStatus", ...RESETTABLE_FIELDS] as const;

type SummaryField = typeof SUMMARY_FIELDS[number];

function dropSummaryFields(target: SessionDirectoryTarget): void {
  for (const field of RESETTABLE_FIELDS) delete target[field];
}

function presentationForTarget(
  kind: SessionDirectoryTarget["kind"],
  capabilities: readonly SessionControlCapability[],
  revision: number,
): SessionPresentation {
  const available = new Set(capabilities);
  return {
    role: "session",
    visibility: "session_list",
    control: {
      mode: kind === "desktop" ? "desktop_plugin" : "readonly",
      canPrompt: available.has("prompt"),
      canSteer: available.has("steer"),
      canFollowUp: available.has("follow_up"),
      canAbort: available.has("abort"),
      canAnswerAsk: available.has("ask"),
      canPlan: available.has("plan"),
      ...(available.has("goal_control") ? { canGoalControl: true } : {}),
    },
    revision,
  };
}

export class SessionDirectory {
  private readonly targets = new Map<string, SessionDirectoryTarget>();
  private readonly historyTargets = new Map<string, SessionDirectoryTarget>();
  private _revision = 0;

  get revision(): number {
    return this._revision;
  }

  registerDesktopTarget(
    target: DesktopPluginTarget,
    capabilities: readonly DesktopPluginCapability[],
    metadata: { sessionFile?: string; model?: DesktopPluginModel; thinkingLevel?: string } = {},
  ): SessionTargetIdentity {
    const controlCapabilities: SessionControlCapability[] = [];
    for (const capability of capabilities) {
      if (capability === "prompt" || capability === "steer" || capability === "follow_up" || capability === "abort" || capability === "set_model" || capability === "set_thinking" || capability === "goal_control") {
        controlCapabilities.push(capability);
      } else if (capability === "ask-user-question") {
        controlCapabilities.push("ask");
      } else if (capability === "plan") {
        controlCapabilities.push("plan");
      }
    }
    const identity: SessionTargetIdentity = {
      sessionId: target.sessionId,
      endpointId: target.endpointId,
      normalizedCwd: normalize(target.normalizedCwd),
      processGeneration: target.processGeneration,
    };
    const existing = this.resolve(identity);
    this.register({
      ...existing,
      identity,
      kind: "desktop",
      capabilities: controlCapabilities,
      presentation: existing && sameValue(existing.capabilities, controlCapabilities) ? existing.presentation : undefined,
      ...(metadata.sessionFile !== undefined ? { sessionFile: metadata.sessionFile } : existing?.sessionFile ? { sessionFile: existing.sessionFile } : {}),
      model: metadata.model ? { ...metadata.model } : existing?.model,
      thinkingLevel: metadata.thinkingLevel ?? existing?.thinkingLevel,
      runtimeStatus: existing?.runtimeStatus ?? "idle",
    });
    return identity;
  }

  registerHistoryTarget(identity: SessionTargetIdentity, sessionFile: string, messageCount?: number): SessionTargetIdentity {
    const existing = this.historyTargets.get(keyOf(identity));
    if (existing?.sessionFile === sessionFile && (messageCount === undefined || existing.messageCount === messageCount)) return identity;
    this.register({
      identity: { ...identity, normalizedCwd: normalize(identity.normalizedCwd) },
      kind: "history",
      capabilities: [],
      sessionFile,
      messageCount,
      runtimeStatus: "history",
      presentation: presentationForTarget("history", [], this._revision + 1),
    });
    return identity;
  }

  pruneHistory(cwd: string, sessionIds: ReadonlySet<string>): void {
    for (const [key, target] of this.historyTargets) {
      if (target.identity.normalizedCwd !== cwd || sessionIds.has(target.identity.sessionId)) continue;
      this.historyTargets.delete(key);
      this._revision++;
    }
  }

  updateDesktopModel(identity: SessionTargetIdentity, model?: DesktopPluginModel): boolean {
    const target = this.resolve(identity);
    if (!target || target.kind !== "desktop") return false;
    if (sameValue(target.model, model)) return true;
    const next = { ...target };
    if (model === undefined) delete next.model;
    else next.model = { ...model };
    this.register(next);
    return true;
  }

  updateDesktopThinking(identity: SessionTargetIdentity, level: string | undefined): boolean {
    const target = this.resolve(identity);
    if (!target || target.kind !== "desktop") return false;
    if (target.thinkingLevel === level) return true;
    const next = { ...target };
    if (level === undefined) delete next.thinkingLevel;
    else next.thinkingLevel = level;
    this.register(next);
    return true;
  }

  clearDesktopSummary(identity: SessionTargetIdentity, runtimeStatus: DesktopPluginRuntimeStatus): boolean {
    const target = this.resolve(identity);
    if (!target || target.kind !== "desktop") return false;
    const next = { ...target, runtimeStatus };
    dropSummaryFields(next);
    delete next.summaryRevision;
    this.register(next);
    return true;
  }

  updateDesktopRuntimeStatus(identity: SessionTargetIdentity, runtimeStatus: DesktopPluginRuntimeStatus): boolean {
    return this.updateDesktopSummary(identity, { runtimeStatus }) !== undefined;
  }

  updateDesktopSummary(identity: SessionTargetIdentity, patch: SessionSummaryPatch): SessionSummaryUpdate | undefined {
    const target = this.resolve(identity);
    if (!target || target.kind !== "desktop") return undefined;
    const changed: SessionSummaryPatch = {};
    const next = { ...target };
    // reset 先清除旧值，再应用本次明确提供的字段，与移动端合并规则一致。
    if (patch.reset) dropSummaryFields(next);
    const mergeField = <K extends Exclude<SummaryField, "activeSince">>(field: K): void => {
      const value = patch[field];
      if (value === undefined || sameValue(value, next[field])) return;
      const projected = { [field]: value };
      Object.assign(next, projected);
      Object.assign(changed, projected);
    };
    for (const field of SUMMARY_FIELDS) {
      if (field !== "activeSince") mergeField(field);
    }
    if (patch.activeSince !== undefined && patch.activeSince !== (next.activeSince ?? null)) {
      changed.activeSince = patch.activeSince;
      if (patch.activeSince === null) delete next.activeSince;
      else next.activeSince = patch.activeSince;
    }
    if (SUMMARY_FIELDS.every((field) => sameValue(target[field], next[field]))) return undefined;
    if (patch.reset) changed.reset = true;
    else if (!LEGACY_SUMMARY_FIELDS.some((field) => changed[field] !== undefined)) {
      // 老端要求 patch 至少有一个认识的字段。中性标记保留 seq，不伪造旧字段变化。
      changed.reset = false;
    }

    next.summaryRevision = ++this._revision;
    this.targets.set(keyOf(next.identity), next);
    return { target: next, patch: changed, revision: next.summaryRevision };
  }

  register(target: SessionDirectoryTarget): void {
    const normalizedIdentity = { ...target.identity, normalizedCwd: normalize(target.identity.normalizedCwd) };
    const capabilities = [...target.capabilities];
    const presentation = target.presentation ?? presentationForTarget(target.kind, capabilities, this._revision + 1);
    const entries = target.kind === "history" ? this.historyTargets : this.targets;
    entries.set(keyOf(normalizedIdentity), {
      ...target,
      identity: normalizedIdentity,
      capabilities,
      presentation,
    });
    this._revision += 1;
  }

  unregister(identity: SessionTargetIdentity): boolean {
    const key = keyOf({ ...identity, normalizedCwd: normalize(identity.normalizedCwd) });
    const removed = this.targets.delete(key) || this.historyTargets.delete(key);
    if (removed) this._revision += 1;
    return removed;
  }

  resolve(identity: SessionTargetIdentity, capability?: SessionControlCapability): SessionDirectoryTarget | undefined {
    const key = keyOf({ ...identity, normalizedCwd: normalize(identity.normalizedCwd) });
    const target = this.targets.get(key) ?? this.historyTargets.get(key);
    if (!target) return undefined;
    if (capability && !target.capabilities.includes(capability)) return undefined;
    return target;
  }

  list(kind?: "desktop"): SessionDirectoryTarget[] {
    const targets = kind === "desktop" ? [...this.targets.values()] : [...this.targets.values(), ...this.historyTargets.values()];
    return targets.map((target) => ({ ...target, capabilities: [...target.capabilities] }));
  }
}
