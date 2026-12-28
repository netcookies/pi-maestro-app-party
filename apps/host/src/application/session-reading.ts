import { randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import {
  HISTORY_CHANGED, isMessageAnchor, isSessionTargetIdentity, sessionTargetKey,
  type HistoryMatches, type HistorySearch, type MessageAnchor, type SessionTargetIdentity,
  type SessionWindow, type ToolBodyPage, type WindowQuery,
} from "@maestro-mobile/shared";
import type { SessionDirectory } from "../control/SessionDirectory.js";
import type { SessionCatalog } from "../types.js";
import { pendingWindow, readToolBody, readWindow, searchPage, type ReadingFile, type SearchPosition } from "../jsonl-pager-reading.js";

const MAX_SESSIONS = 8;
const MAX_HITS = 50;
const MAX_HIT_BYTES = 128 * 1024;
const MAX_CURSORS = 128;
type ProjectFile = ReadingFile & { messageCount?: number };
interface Continuation { query: string; sessionId: string; position?: SearchPosition }

/** 新接口只接受目录中的精确目标，或从该项目的只读目录核实后的历史项。 */
export class SessionReading {
  private readonly cursors = new Map<string, Continuation>();
  private activeSearches = 0;

  constructor(private readonly directory: SessionDirectory, private readonly catalog: SessionCatalog) {}

  private file(target: SessionTargetIdentity, allowPending = false): ReadingFile {
    if (!isSessionTargetIdentity(target) || Object.values(target).some((part) => typeof part === "string" && part.includes("\0"))) {
      throw new Error("target_unavailable");
    }
    const entry = this.directory.resolve(target);
    if (!entry || sessionTargetKey(entry.identity) !== sessionTargetKey(target)
      || (!entry.sessionFile && (!allowPending || entry.kind !== "desktop"))) throw new Error("target_unavailable");
    return { target: { ...entry.identity }, path: entry.sessionFile ?? "", history: entry.kind === "history" };
  }

  private checkFile(file: ReadingFile): void {
    const current = this.file(file.target);
    if (current.path !== file.path || current.history !== file.history) throw new Error("target_unavailable");
  }

  /** 快照复用一次读取；旧协议的翻页边界仍需原始文件代次。 */
  async readWindow(target: SessionTargetIdentity, query: WindowQuery): Promise<{ page: SessionWindow; fileGeneration: string }> {
    if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 500
      || (query.direction === "latest" ? query.anchor !== undefined
        : !["before", "after", "around"].includes(query.direction) || !isMessageAnchor(query.anchor))) {
      throw new Error("invalid_request");
    }
    const file = this.file(target, query.direction === "latest");
    if (!file.path) return pendingWindow(file.target);
    const result = await readWindow(file, query);
    this.checkFile(file);
    return result;
  }

  async window(target: SessionTargetIdentity, query: WindowQuery): Promise<SessionWindow> {
    return (await this.readWindow(target, query)).page;
  }

  async toolBody(target: SessionTargetIdentity, anchor: MessageAnchor, offset: number): Promise<ToolBodyPage> {
    if (!isMessageAnchor(anchor) || !anchor.itemId || !Number.isSafeInteger(offset) || offset < 0) throw new Error("invalid_request");
    const file = this.file(target);
    const page = await readToolBody(file, anchor, offset);
    this.checkFile(file);
    return page;
  }

  private async project(cwd: string): Promise<ProjectFile[]> {
    const allowed = isAbsolute(cwd) && resolve(cwd) === cwd && !cwd.includes("\0")
      && ((this.catalog.projectRoot && cwd === resolve(this.catalog.projectRoot))
        || this.directory.list().some(({ identity }) => identity.normalizedCwd === cwd));
    if (!allowed) throw new Error("target_unavailable");
    const byId = new Map<string, ProjectFile | null>();
    for (const row of await this.catalog.listSessions(cwd)) {
      if (!row || typeof row !== "object") continue;
      const { id, cwd: project, path, messageCount } = row as Record<string, unknown>;
      if (project !== cwd || typeof id !== "string" || !id || id.includes("\0")
        || typeof path !== "string" || !isAbsolute(path) || path.includes("\0")) continue;
      const target = { sessionId: id, normalizedCwd: cwd, endpointId: "history", processGeneration: "persisted" };
      // 同一项目下两个文件声称有相同 ID 时，不能把命中注册到另一个文件。
      if (byId.has(id) && byId.get(id)?.path !== path) byId.set(id, null);
      else byId.set(id, { target, path, history: true, messageCount: typeof messageCount === "number" ? messageCount : undefined });
    }
    return [...byId.values()].filter((item): item is ProjectFile => !!item)
      .sort((a, b) => a.target.sessionId.localeCompare(b.target.sessionId));
  }

  private canRegister(file: ReadingFile): boolean {
    const current = this.directory.resolve(file.target);
    return !current || (current.kind === "history" && current.sessionFile === file.path);
  }

  private continuation(query: string, file: ReadingFile, position?: SearchPosition): string {
    const token = randomUUID();
    this.cursors.set(token, { query, sessionId: file.target.sessionId, position });
    if (this.cursors.size > MAX_CURSORS) this.cursors.delete(this.cursors.keys().next().value!);
    return token;
  }

  async search(source: SessionTargetIdentity | string, search: HistorySearch): Promise<HistoryMatches> {
    const project = typeof source === "string";
    if (typeof search.keyword !== "string" || search.keyword.length > 500 || (!search.questionsOnly && !search.keyword.trim())
      || (search.questionsOnly !== undefined && (project || typeof search.questionsOnly !== "boolean"))) throw new Error("invalid_request");
    const key = JSON.stringify([project ? source : sessionTargetKey(source), search.keyword, search.questionsOnly === true]);
    const resume = search.cursor === undefined ? undefined : this.cursors.get(search.cursor);
    if (search.cursor !== undefined && resume?.query !== key) throw new Error(HISTORY_CHANGED);
    if (this.activeSearches >= 2) throw new Error("busy");
    this.activeSearches++;
    try {
      const files: ProjectFile[] = project ? await this.project(source) : [this.file(source)];
      const start = resume ? files.findIndex((file) => file.target.sessionId === resume.sessionId) : 0;
      if (start < 0) throw new Error(HISTORY_CHANGED);
      const matches: HistoryMatches["matches"] = [];
      let remaining = MAX_HIT_BYTES;
      // 逐个打开，避免项目级并行索引挤占窗口读取。即便无命中也允许继续。
      for (let i = start; i < files.length; i++) {
        const file = files[i]!;
        if (i - start >= MAX_SESSIONS || matches.length >= MAX_HITS) return { matches, nextCursor: this.continuation(key, file) };
        const position = i === start ? resume?.position : undefined;
        if (project && !this.canRegister(file)) {
          if (position) throw new Error(HISTORY_CHANGED);
          continue;
        }
        let page;
        try {
          page = await searchPage(file, search, MAX_HITS - matches.length, position);
        } catch (error) {
          // 目录枚举后可能删除、换头或被符号链接替换，绝不注册未验证的候选项。
          if (project && !position && error instanceof Error && error.message === "target_unavailable") continue;
          throw error;
        }
        if (!project) this.checkFile(file);
        else if (page.matches.length) {
          if (!this.canRegister(file)) throw new Error("target_unavailable");
          this.directory.registerHistoryTarget(file.target, file.path, file.messageCount);
        }
        for (const hit of page.matches) {
          const bytes = Buffer.byteLength(JSON.stringify(hit)) + 1;
          if (bytes > MAX_HIT_BYTES) throw new Error("result_too_large");
          if (bytes > remaining) {
            const { generation, index } = hit.anchor;
            return { matches, nextCursor: this.continuation(key, file, { generation, index }) };
          }
          remaining -= bytes;
          matches.push(hit);
        }
        if (page.next) return { matches, nextCursor: this.continuation(key, file, page.next) };
      }
      return { matches };
    } finally {
      this.activeSearches--;
    }
  }
}
