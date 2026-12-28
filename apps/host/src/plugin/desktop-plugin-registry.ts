import { normalize } from "node:path";
import type {
  DesktopPeerDelivery,
  DesktopAskResponse,
  DesktopAskResult,
  DesktopPlanResponse,
  DesktopPlanResult,
  DesktopPlanRefineAction,
  DesktopPlanRefineSnapshot,
  DesktopPlanRefineUpdate,
  DesktopBrokerDeltaMutation,
  DesktopBrokerTargetRecord,
  DesktopPluginCapability,
  DesktopPluginExecutionSummary,
  DesktopPluginModel,
  DesktopPluginRequest,
  DesktopPluginResult,
  DesktopPluginRuntimeStatus,
  DesktopPluginSessionSummary,
  DesktopPluginTarget,
} from "@maestro-mobile/shared";
import { isDesktopPluginExecutionSummary } from "@maestro-mobile/shared";
import {
  DesktopPluginRegistryStore,
  type DesktopPluginRegistryDiagnosticSnapshot,
} from "./desktop-plugin-registry-store.js";

export interface DesktopPluginTransport {
  deliverPeerMessage?(delivery: DesktopPeerDelivery, signal: AbortSignal): Promise<"accepted" | "rejected">;
  request(request: DesktopPluginRequest): Promise<DesktopPluginResult>;
  answerAsk?(response: DesktopAskResponse): Promise<DesktopAskResult>;
  answerPlan?(response: DesktopPlanResponse): Promise<DesktopPlanResult>;
  /** Relay one Review & Refine intent; returns false when no live refine session matches. */
  answerRefine?(action: DesktopPlanRefineAction): Promise<boolean>;
  sendRefine?(message: DesktopPlanRefineSnapshot | DesktopPlanRefineUpdate): Promise<boolean>;
  close(): void;
}
export interface DesktopPluginRegistration {
  target: DesktopPluginTarget;
  sessionFile?: string;
  /** Herdr launch correlation; optional and never part of target identity. */
  launchNonce?: string;
  capabilities: readonly DesktopPluginCapability[];
  features?: readonly string[];
  transport: DesktopPluginTransport;
  model?: DesktopPluginModel;
  thinkingLevel?: string;
  runtimeStatus: DesktopPluginRuntimeStatus;
  summary?: DesktopPluginSessionSummary;
  executionSummary?: DesktopPluginExecutionSummary;
  connectedAt?: string;
  lastEventAt?: string;
}

export interface DesktopPluginRegistryMutation {
  baseRevision: number;
  revision: number;
  mutation: DesktopBrokerDeltaMutation;
}

export interface DesktopPluginRegistryOptions {
  filePath?: string;
  brokerInstanceId?: string;
  store?: DesktopPluginRegistryStore;
}

function keyOf(target: DesktopPluginTarget): string {
  return [target.sessionId, target.endpointId, target.normalizedCwd, target.processGeneration].join("\u0000");
}

function normalizeTarget(target: DesktopPluginTarget): DesktopPluginTarget {
  return { ...target, normalizedCwd: normalize(target.normalizedCwd) };
}

function cloneRecord(registration: DesktopPluginRegistration): DesktopBrokerTargetRecord {
  return {
    target: { ...registration.target },
    ...(registration.sessionFile ? { sessionFile: registration.sessionFile } : {}),
    ...(registration.launchNonce ? { launchNonce: registration.launchNonce } : {}),
    capabilities: [...registration.capabilities],
    ...(registration.features ? { features: [...registration.features] } : {}),
    ...(registration.model ? { model: { ...registration.model } } : {}),

    ...(registration.thinkingLevel ? { thinkingLevel: registration.thinkingLevel } : {}),
    runtimeStatus: registration.runtimeStatus,
    ...(registration.summary ? { summary: structuredClone(registration.summary) } : {}),
    ...(registration.executionSummary ? { executionSummary: structuredClone(registration.executionSummary) } : {}),
    ...(registration.connectedAt ? { connectedAt: registration.connectedAt } : {}),
    ...(registration.lastEventAt ? { lastEventAt: registration.lastEventAt } : {}),
  };
}

export class DesktopPluginRegistry {
  private readonly registrations = new Map<string, DesktopPluginRegistration>();
  private readonly mutationListeners = new Set<(mutation: DesktopPluginRegistryMutation) => void>();
  private _revision = 0;
  private store?: DesktopPluginRegistryStore;
  private readonly brokerInstanceId: string;

  constructor(options: DesktopPluginRegistryOptions = {}) {
    this.brokerInstanceId = options.brokerInstanceId ?? `broker-${process.pid}`;
    this.store = options.store;
    if (!this.store && options.filePath) {
      this.store = new DesktopPluginRegistryStore({ filePath: options.filePath, brokerInstanceId: this.brokerInstanceId });
    }
  }

  setFilePath(filePath: string): void {
    this.store = new DesktopPluginRegistryStore({ filePath, brokerInstanceId: this.brokerInstanceId });
  }

  get revision(): number {
    return this._revision;
  }

  subscribe(listener: (mutation: DesktopPluginRegistryMutation) => void): () => void {
    this.mutationListeners.add(listener);
    return () => this.mutationListeners.delete(listener);
  }

  register(registration: Omit<DesktopPluginRegistration, "runtimeStatus"> & { runtimeStatus?: DesktopPluginRuntimeStatus }): DesktopPluginTarget {
    const target = normalizeTarget(registration.target);
    const key = keyOf(target);
    const previous = this.registrations.get(key);
    if (previous && previous.transport !== registration.transport) previous.transport.close();
    this.registrations.set(key, {
      ...registration,
      target,
      capabilities: [...registration.capabilities],
      ...(registration.features ? { features: [...registration.features] } : {}),
      ...(registration.launchNonce ? { launchNonce: registration.launchNonce } : {}),
      runtimeStatus: registration.runtimeStatus ?? "idle",
      ...(registration.executionSummary ? { executionSummary: structuredClone(registration.executionSummary) } : {}),
      connectedAt: registration.connectedAt ?? new Date().toISOString(),
    });
    this.mutate({ kind: "upsert", record: cloneRecord(this.registrations.get(key)!) });
    return target;
  }

  unregister(target: DesktopPluginTarget, expectedTransport?: DesktopPluginTransport): boolean {
    const normalizedTarget = normalizeTarget(target);
    const key = keyOf(normalizedTarget);
    const registration = this.registrations.get(key);
    if (!registration || (expectedTransport && registration.transport !== expectedTransport)) return false;
    this.registrations.delete(key);
    this.mutate({ kind: "remove", target: { ...registration.target } });
    registration.transport.close();
    return true;
  }

  updateModel(target: DesktopPluginTarget, model: DesktopPluginModel): boolean {
    const registration = this.resolve(target);
    if (!registration) return false;
    registration.model = { ...model };
    registration.lastEventAt = new Date().toISOString();
    this.mutate({ kind: "model", target: { ...registration.target }, model: { ...model } });
    return true;
  }

  updateThinkingLevel(target: DesktopPluginTarget, level: string): boolean {
    const registration = this.resolve(target);
    if (!registration) return false;
    registration.thinkingLevel = level;
    registration.lastEventAt = new Date().toISOString();
    this.mutate({ kind: "thinking_level", target: { ...registration.target }, level });
    return true;
  }

  updateRuntimeStatus(target: DesktopPluginTarget, runtimeStatus: DesktopPluginRuntimeStatus): boolean {
    const registration = this.resolve(target);
    if (!registration) return false;
    registration.runtimeStatus = runtimeStatus;
    // A legacy runtime-only report carries no settlement evidence for its run.
    if (registration.summary) delete registration.summary.settledOutcome;
    registration.lastEventAt = new Date().toISOString();
    this.mutate({ kind: "runtime_status", target: { ...registration.target }, runtimeStatus });
    return true;
  }

  updateSessionSummary(target: DesktopPluginTarget, summary: DesktopPluginSessionSummary): boolean {
    const registration = this.resolve(target);
    if (!registration) return false;
    registration.summary = structuredClone(summary);
    registration.runtimeStatus = summary.runtimeStatus;
    registration.lastEventAt = new Date().toISOString();
    this.mutate({ kind: "session_summary", target: { ...registration.target }, summary: { ...summary } });
    return true;
  }

  updateExecutionSummary(target: DesktopPluginTarget, summary: DesktopPluginExecutionSummary): boolean {
    if (!isDesktopPluginExecutionSummary(summary)) return false;
    const registration = this.resolve(target);
    if (!registration) return false;
    const previous = registration.executionSummary;
    if (previous && summary.revision < previous.revision) return false;
    if (previous && summary.revision === previous.revision) {
      return JSON.stringify(previous) === JSON.stringify(summary);
    }
    registration.executionSummary = structuredClone(summary);
    registration.lastEventAt = new Date().toISOString();
    this.mutate({ kind: "execution_summary", target: { ...registration.target }, summary: structuredClone(summary) });
    return true;
  }

  resolve(target: DesktopPluginTarget): DesktopPluginRegistration | undefined {
    return this.registrations.get(keyOf(normalizeTarget(target)));
  }

  hasCapability(target: DesktopPluginTarget, capability: DesktopPluginCapability): boolean {
    return this.resolve(target)?.capabilities.includes(capability) ?? false;
  }

  list(): DesktopPluginRegistration[] {
    return [...this.registrations.values()].map((registration) => ({
      ...registration,
      target: { ...registration.target },
      capabilities: [...registration.capabilities],
      ...(registration.features ? { features: [...registration.features] } : {}),
      ...(registration.model ? { model: { ...registration.model } } : {}),
      ...(registration.thinkingLevel ? { thinkingLevel: registration.thinkingLevel } : {}),
      ...(registration.summary ? { summary: structuredClone(registration.summary) } : {}),
      ...(registration.executionSummary ? { executionSummary: structuredClone(registration.executionSummary) } : {}),
    }));
  }

  snapshotRecords(): DesktopBrokerTargetRecord[] {
    return [...this.registrations.values()]
      .sort((left, right) => keyOf(left.target).localeCompare(keyOf(right.target)))
      .map(cloneRecord);
  }

  diagnosticSnapshot(): DesktopPluginRegistryDiagnosticSnapshot {
    return {
      schemaVersion: 1,
      brokerInstanceId: this.brokerInstanceId,
      revision: this._revision,
      registrations: this.snapshotRecords().map(({ launchNonce: _launchNonce, summary, ...record }) => {
        // 会话预览与结算结果只供已认证的实时链路，不写入磁盘诊断快照。
        if (summary) {
          delete summary.lastMessage;
          delete summary.settledOutcome;
        }
        return summary ? { ...record, summary } : record;
      }),
    };
  }

  async flush(): Promise<void> {
    await this.store?.flush(this.diagnosticSnapshot());
  }

  async closeStore(): Promise<void> {
    await this.store?.close();
  }

  clear(): void {
    for (const registration of [...this.registrations.values()]) {
      this.unregister(registration.target, registration.transport);
    }
  }

  private mutate(mutation: DesktopBrokerDeltaMutation): void {
    const baseRevision = this._revision;
    this._revision += 1;
    const change = { baseRevision, revision: this._revision, mutation };
    for (const listener of this.mutationListeners) {
      try {
        listener(change);
      } catch {
        // Listener failures must not prevent persistence of authoritative memory state.
      }
    }
    this.store?.schedule(() => this.diagnosticSnapshot());
  }
}
