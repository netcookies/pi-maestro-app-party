import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { SessionInfo } from "@earendil-works/pi-coding-agent";
import type { SessionCatalog } from "../types.js";
import { boundedPreviewText as boundedText, type PiMessageSummary } from "./pi-message-summary.js";
import { cacheSessionProject, comparisonKey, PiSessionHistoryReader, SdkHistoryPreviewReader, type HistoryPreviewTarget } from "./pi-session-history.js";

const PI_SDK_PACKAGE = "@earendil-works/pi-coding-agent";
const SDK_SUMMARY_TTL_MS = 4_000;

function sdkPaths() {
  return {
    injected: process.env.PI_PACKAGE_DIR?.trim(),
    nodePath: process.env.NODE_PATH,
    path: process.env.PATH,
    agentDir: process.env.PI_CODING_AGENT_DIR,
    home: homedir(),
  };
}

type SdkPaths = ReturnType<typeof sdkPaths>;

/** Host 用到的 Pi SDK 运行时子集：只做只读会话枚举 */
type PiSdkRuntime = Pick<typeof import("@earendil-works/pi-coding-agent"), "SessionManager">;

/** 条件导出目标：字符串即目标，条件对象取 import → default（原生 ESM 优先） */
function pickTarget(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value !== "object" || value === null) return undefined;
  const conditions = value as Record<string, unknown>;
  return pickTarget(conditions.import) ?? pickTarget(conditions.default);
}

/**
 * 从包目录解析 ESM 入口文件。
 * Pi 的 `exports["."]` 只有 import/types 条件，`require.resolve` 会直接报
 * "No exports main defined"，因此必须读 manifest 自行解析。
 */
async function entryFromPackageDir(packageDir: string): Promise<string | undefined> {
  try {
    const manifest = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8")) as {
      main?: unknown;
      exports?: unknown;
    };
    const rootExport = typeof manifest.exports === "object" && manifest.exports !== null
      ? (manifest.exports as Record<string, unknown>)["."]
      : manifest.exports; // exports 写成字符串时本身就是 "." 的目标
    const target = pickTarget(rootExport) ?? pickTarget(manifest.main);
    if (!target) return undefined;
    const entry = resolve(packageDir, target);
    return existsSync(entry) ? entry : undefined;
  } catch {
    return undefined;
  }
}

function usableRuntime(module: unknown): PiSdkRuntime | undefined {
  const sdk = module as Partial<PiSdkRuntime>;
  return typeof sdk.SessionManager?.list === "function" ? sdk as PiSdkRuntime : undefined;
}

async function importPackageDir(packageDir: string): Promise<PiSdkRuntime | undefined> {
  const entry = await entryFromPackageDir(packageDir);
  if (!entry) return undefined;
  try {
    return usableRuntime(await import(pathToFileURL(entry).href));
  } catch {
    return undefined;
  }
}

/** agent 根由 Host 的本地配置决定，与客户端选择的项目目录无关。 */
function piAgentDir({ agentDir: dir, home }: SdkPaths): string {
  if (!dir) return join(home, ".pi", "agent");
  if (dir === "~") return home;
  if (dir.startsWith("~/") || (process.platform === "win32" && dir.startsWith("~\\"))) {
    return resolve(join(home, dir.slice(2)));
  }
  // 与 Pi 一致，支持本地 file URL 和 MSYS/WSL 盘符路径。
  if (process.platform === "win32" && !dir.includes("\\")) {
    const drive = dir.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
    if (drive) return resolve(`${drive[1]}:\\${(drive[2] ?? "").replaceAll("/", "\\")}`);
  }
  return resolve(dir.startsWith("file://") ? fileURLToPath(dir) : dir);
}

async function managedPiSdkPackageDir(paths: SdkPaths): Promise<string | undefined> {
  try {
    const agentDir = piAgentDir(paths);
    const version = (await readFile(join(agentDir, "install", "current-version"), "utf8")).trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9.+-]*$/.test(version)) return undefined;
    const packageDir = join(
      agentDir,
      "install",
      "releases",
      version,
      "node_modules",
      PI_SDK_PACKAGE,
    );
    return await entryFromPackageDir(packageDir) ? packageDir : undefined;
  } catch {
    return undefined;
  }
}

export function findManagedPiSdkPackageDir(): Promise<string | undefined> {
  return managedPiSdkPackageDir(sdkPaths());
}

/**
 * PATH / NODE_PATH 推导出的全局 node_modules 候选。
 * npm 全局布局差异大：homebrew/nvm 是 `<prefix>/bin` → `<prefix>/lib/node_modules`，
 * Windows 是 `%APPDATA%\npm` → 其下直接是包目录。用两侧推导代替写死平台前缀。
 */
function globalNodeModulesRoots({ nodePath, path }: SdkPaths): string[] {
  const roots = new Set<string>();
  const add = (dir: string): void => {
    if (dir.length > 0 && existsSync(dir)) roots.add(dir);
  };
  for (const dir of (nodePath ?? "").split(delimiter)) add(dir);
  for (const dir of (path ?? "").split(delimiter)) {
    if (!dir) continue;
    add(join(dir, "node_modules"));
    add(join(dir, "..", "lib", "node_modules"));
  }
  return [...roots];
}

/**
 * 解析 Pi SDK 运行时。
 *
 * Host 是被 extension 拉起的独立 Node 进程，不经过 Pi 扩展加载器，拿不到加载器给扩展注入的
 * host-provided peer 映射，所以按顺序回退：
 *  1. `PI_PACKAGE_DIR`（Pi 官方约定，`getPackageDir()` 读同一个变量）：extension 启动子进程时
 *     注入宿主自身包目录，复用宿主正在运行的那一份 runtime，不额外安装副本；
 *  2. 常规 Node 解析：workspace 开发，或 npm 本地/全局安装（peer dependency 随包安装）;
 *  3. 全局 node_modules：Pi 装在全局、Host 独立安装；
 *  4. Pi managed install：从 `PI_CODING_AGENT_DIR/install/current-version` 定位当前 release。
 */
async function resolvePiSdk(paths: SdkPaths): Promise<PiSdkRuntime | undefined> {
  const { injected } = paths;
  if (injected) {
    const fromHost = await importPackageDir(injected);
    if (fromHost) return fromHost;
  }
  try {
    const normal = usableRuntime(await import("@earendil-works/pi-coding-agent"));
    if (normal) return normal;
  } catch {
    // 常规解析不可用 → 继续尝试全局安装前缀
  }
  for (const root of globalNodeModulesRoots(paths)) {
    const fromGlobal = await importPackageDir(join(root, PI_SDK_PACKAGE));
    if (fromGlobal) return fromGlobal;
  }
  const managedPackageDir = await managedPiSdkPackageDir(paths);
  return managedPackageDir ? importPackageDir(managedPackageDir) : undefined;
}

export async function loadPiSdk(): Promise<PiSdkRuntime> {
  const paths = sdkPaths();
  const sdk = await resolvePiSdk(paths);
  if (sdk) return sdk;
  throw new Error(
    `无法加载 Pi SDK runtime ${PI_SDK_PACKAGE}（PI_PACKAGE_DIR=${paths.injected ?? "未设置"}）。`
    + "请确保 Pi 的 Node SDK 包已安装，且 PI_PACKAGE_DIR（如设置）指向包含可导入入口的 Pi package 目录。",
  );
}

type SdkSummary = Omit<SessionInfo, "allMessagesText">;

interface SdkEnvironment {
  key: string;
  runtime: Promise<PiSdkRuntime | undefined>;
  snapshots: Map<string, { summaries: SdkSummary[]; expiresAt: number }>;
  flights: Map<string, Promise<SdkSummary[]>>;
}

async function readSdkSummaries(
  sdk: PiSdkRuntime,
  requestedCwd: string,
  previewTargets: WeakMap<object, HistoryPreviewTarget>,
): Promise<SdkSummary[]> {
  const project = resolve(requestedCwd);
  const projectKey = comparisonKey(project);
  const summaries: SdkSummary[] = [];
  // Pi 的目录编码不可逆：只接受原始 cwd 与请求项目一致的记录，不能把碰撞目录注册到当前项目。
  for (const record of await sdk.SessionManager.list(requestedCwd)) {
    const { cwd, id, path, created, modified, messageCount, name, firstMessage, parentSessionPath } = record;
    if (typeof cwd !== "string" || !isAbsolute(cwd) || cwd.includes("\0") || comparisonKey(resolve(cwd)) !== projectKey) continue;
    // 只投影列表字段，不让全文或超长首条消息随摘要留在内存中。
    const summary = Object.freeze({
      id, cwd: project, path, created, modified, messageCount, parentSessionPath,
      name: name && boundedText(name), firstMessage: firstMessage && boundedText(firstMessage),
    });
    // 只接收本 catalog 产生的记录，不直接拿请求方提供的路径读文件。
    if (typeof path === "string" && isAbsolute(path) && !path.includes("\0") && typeof id === "string" && id) {
      previewTargets.set(summary, { path, sessionId: id, normalizedCwd: project });
    }
    summaries.push(summary);
  }
  // 各页共用只读摘要，命中后不再复制全部记录。
  Object.freeze(summaries);
  return summaries;
}

/** 仅枚举既有历史，不创建 AgentSession；无 SDK 时才由 Node 枚举项目。 */
export class PiSessionCatalog implements SessionCatalog {
  private readonly history = new PiSessionHistoryReader();
  private readonly sdkPreviews = new SdkHistoryPreviewReader();
  private readonly sdkPreviewTargets = new WeakMap<object, HistoryPreviewTarget>();
  private sdk?: SdkEnvironment;

  constructor(public readonly projectRoot = process.cwd()) {}

  readHistoryPreviews(records: readonly unknown[]): Promise<ReadonlyMap<unknown, PiMessageSummary>> {
    const targets = records.flatMap((record) => {
      const exact = record && typeof record === "object" ? this.sdkPreviewTargets.get(record) : undefined;
      return exact ? [[record, exact] as const] : [];
    });
    // Bolt 已在原摘要读取时顺手补齐，不对同一个文件再读一次。
    return this.sdkPreviews.read(targets);
  }

  async listSessions(cwd?: string): Promise<unknown[]> {
    const paths = sdkPaths();
    const agentRoot = piAgentDir(paths);
    const key = JSON.stringify([paths, agentRoot]);
    // 切换 SDK 或 agent 根时整组换掉，旧请求即使延后完成也写不进新环境。
    if (this.sdk?.key !== key) {
      this.sdk = { key, runtime: resolvePiSdk(paths), snapshots: new Map(), flights: new Map() };
    }
    const { runtime, snapshots, flights } = this.sdk;
    const sdk = await runtime;
    if (!sdk) return this.history.list(agentRoot, cwd ?? resolve(this.projectRoot));

    const requestedCwd = cwd ?? this.projectRoot;
    const projectKey = comparisonKey(resolve(requestedCwd));
    const cached = snapshots.get(projectKey);
    if (cached) {
      snapshots.delete(projectKey);
      if (Date.now() < cached.expiresAt) {
        snapshots.set(projectKey, cached);
        return cached.summaries;
      }
    }
    const pending = flights.get(projectKey);
    if (pending) return pending;

    // 仅成功时从完成时间起短暂复用。错误原样抛出，下一次请求可立即重试 SDK。
    const refresh = readSdkSummaries(sdk, requestedCwd, this.sdkPreviewTargets).then((summaries) => {
      cacheSessionProject(snapshots, projectKey, {
        summaries, expiresAt: Date.now() + SDK_SUMMARY_TTL_MS,
      }, (entry) => entry.summaries.length);
      return summaries;
    }).finally(() => flights.delete(projectKey));
    flights.set(projectKey, refresh);
    return refresh;
  }
}
