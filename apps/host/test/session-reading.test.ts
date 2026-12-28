import { appendFile, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HistorySearch, SessionTargetIdentity, SessionWindow } from "@maestro-mobile/shared";
import { SessionReading } from "../src/application/session-reading.js";
import { SessionDirectory } from "../src/control/SessionDirectory.js";
import { replayPageBeforeJsonl } from "../src/jsonl-pager.js";

const message = (role: string, content: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({
  type: "message", message: { role, content, ...extra },
});
const user = (text: string) => message("user", text);
const result = (text: string) => message("toolResult", text, { toolCallId: "tool-1" });
const header = (id: string, cwd: string) => JSON.stringify({ type: "session", version: 3, id, cwd, timestamp: "2026-01-01T00:00:00.000Z" });
const lines = (...rows: string[]) => rows.join("\n") + "\n";
const indexes = (page: SessionWindow) => page.items.map((item) => item.anchor?.index);
let root: string, file: string;
let directory: SessionDirectory;
let target: SessionTargetIdentity;
let reading: SessionReading;
let catalog: { projectRoot: string; listSessions: ReturnType<typeof vi.fn<(cwd?: string) => Promise<unknown[]>>> };

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "session-reading-")));
  vi.stubEnv("HOME", root);
  file = join(root, "live.jsonl");
  directory = new SessionDirectory();
  target = directory.registerDesktopTarget({
    sessionId: "live", endpointId: "desktop", normalizedCwd: root, processGeneration: "1",
  }, ["prompt"], { sessionFile: file });
  catalog = { projectRoot: root, listSessions: vi.fn(async () => [] as unknown[]) };
  reading = new SessionReading(directory, catalog);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe("带代次的独立消息窗口", () => {
  it("按原始序号翻页，坏行和重复工具占位；追加及两个客户端交错不移动边界", async () => {
    await writeFile(file, lines(user("同文"), '{"type":"message",bad', user("同文"), result("结果"), result("重复"), user("同文"), user("末尾")));
    const { page, fileGeneration } = await reading.readWindow(target, { direction: "latest", limit: 2 });
    expect(page).toMatchObject({ start: 5, end: 7, totalEntries: 7 });
    expect(indexes(page)).toEqual([5, 6]);
    const anchor = page.items[0]!.anchor!;
    expect(anchor).toEqual({ index: 5, generation: page.generation, itemId: page.items[0]!.id });
    expect((await replayPageBeforeJsonl(file, page.start, 3, fileGeneration)).items.map((item) => item.text)).toEqual(["同文", "结果"]);
    await appendFile(file, lines(user("增加")));
    const [first, second, around] = await Promise.all([
      reading.window(target, { direction: "before", anchor, limit: 4 }),
      reading.window(target, { direction: "after", anchor, limit: 2 }),
      reading.window(target, { direction: "around", anchor, limit: 1 }),
    ]);
    expect(first).toMatchObject({ generation: page.generation, start: 1, end: 5, totalEntries: 8 });
    expect(indexes(first)).toEqual([2, 3]);
    expect(indexes(second)).toEqual([6, 7]);
    expect(indexes(around)).toEqual([5]);
    expect((await reading.window(target, { direction: "before", anchor, limit: 4 }))).toEqual(first);
    expect(await reading.window(target, { direction: "before", anchor: { generation: page.generation, index: 0 }, limit: 4 })).toMatchObject({ start: 0, end: 0, items: [] });
  });

  it("拒绝错误代次、错项、跨目标锚点及同目标换文件", async () => {
    await writeFile(file, lines(user("a")));
    const anchor = (await reading.window(target, { direction: "latest", limit: 1 })).items[0]!.anchor!;
    const around = (t: SessionTargetIdentity, a = anchor) => reading.window(t, { direction: "around", anchor: a, limit: 1 });
    const other = directory.registerDesktopTarget({ ...target, processGeneration: "2" }, [], { sessionFile: file });
    await expect(around(other)).rejects.toThrow("history_changed");
    await expect(around(target, { ...anchor, itemId: "missing" })).rejects.toThrow("history_changed");
    await expect(around(target)).resolves.toMatchObject({ generation: anchor.generation });
    const next = join(root, "next.jsonl");
    await writeFile(next, lines(user("b")));
    await rename(next, file);
    await expect(around(target)).rejects.toThrow("history_changed");
    const fresh = (await reading.window(target, { direction: "latest", limit: 1 })).items[0]!.anchor!;
    await writeFile(next, lines(user("c")));
    directory.registerDesktopTarget(target, [], { sessionFile: next });
    await expect(around(target, fresh)).rejects.toThrow("history_changed");
    await expect(around({ ...target, processGeneration: "3" })).rejects.toThrow("target_unavailable");
  });

  it("读取途中同一身份改绑到另一文件时，不交付原文件的消息或命中", async () => {
    const next = join(root, "next.jsonl");
    await writeFile(file, lines(user("old")));
    await writeFile(next, lines(user("new")));
    const pending = [reading.window(target, { direction: "latest", limit: 1 }), reading.search(target, { keyword: "old" })];
    directory.registerDesktopTarget(target, [], { sessionFile: next });
    for (const result of await Promise.allSettled(pending)) {
      expect(result).toMatchObject({ status: "rejected", reason: new Error("target_unavailable") });
    }
  });

  it("按序列化字节保留锚点附近区间，前后续读仍覆盖全部序号", async () => {
    const text = "汉".repeat(65_000) + "\n".repeat(12_000);
    await writeFile(file, lines(...Array.from({ length: 12 }, (_, i) => user(`${i}${text}`))));
    const latest = await reading.window(target, { direction: "latest", limit: 500 });
    expect(latest.end).toBe(12);
    expect(latest.start).toBeGreaterThan(0);
    const focus = { generation: latest.generation, index: 5 };
    const around = await reading.window(target, { direction: "around", anchor: focus, limit: 500 });
    expect(indexes(around)).toContain(5);
    const check = (page: SessionWindow) => {
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(512 * 1024);
      expect(indexes(page)).toEqual(Array.from({ length: page.end - page.start }, (_, i) => page.start + i));
      expect(page.start).toBeLessThan(page.end);
    };
    check(latest);
    check(around);
    let start = around.start, end = around.end;
    while (start > 0) {
      const page = await reading.window(target, { direction: "before", anchor: { ...focus, index: start }, limit: 500 });
      check(page);
      expect(page.end).toBe(start);
      start = page.start;
    }
    while (end < 12) {
      const page = await reading.window(target, { direction: "after", anchor: { ...focus, index: end - 1 }, limit: 500 });
      check(page);
      expect(page.start).toBe(end);
      end = page.end;
    }
  });

  it("单条记录无法装入时显式失败，不跳读，不使相邻有效窗口失效", async () => {
    await writeFile(file, lines(user("first"), user("x".repeat(600_000)), user("last")));
    const latest = await reading.window(target, { direction: "latest", limit: 500 });
    expect(indexes(latest)).toEqual([2]);
    const anchor = latest.items[0]!.anchor!;
    await expect(reading.window(target, { direction: "before", anchor, limit: 2 })).rejects.toThrow("window_item_too_large");
    await expect(reading.window(target, { direction: "around", anchor: { generation: anchor.generation, index: 1 }, limit: 3 }))
      .rejects.toThrow("window_item_too_large");
    expect((await reading.window(target, { direction: "around", anchor, limit: 2 })).items[0]!.text).toBe("last");
  });

  it("桌面会话文件尚未创建或为空时可打开空窗口，创建后正常读取；历史缺失不伪装为空", async () => {
    const latest = () => reading.window(target, { direction: "latest", limit: 80 });
    const detached = directory.registerDesktopTarget({ ...target, endpointId: "not-yet-persisted" }, []);
    expect(await reading.window(detached, { direction: "latest", limit: 1 })).toMatchObject({ totalEntries: 0, items: [] });
    await expect(latest()).resolves.toMatchObject({ start: 0, end: 0, totalEntries: 0, items: [] });
    const missingHistory = directory.registerHistoryTarget({ ...target, endpointId: "history", processGeneration: "persisted" }, file);
    await expect(reading.window(missingHistory, { direction: "latest", limit: 1 })).rejects.toThrow("target_unavailable");
    await writeFile(file, "");
    const empty = await latest();
    expect(empty.totalEntries).toBe(0);
    await appendFile(file, lines(user("first")));
    const first = await latest();
    expect(first.generation).toBe(empty.generation);
    expect(indexes(first)).toEqual([0]);
    await rm(file);
    await expect(reading.window(target, { direction: "around", anchor: first.items[0]!.anchor!, limit: 1 })).rejects.toThrow("history_changed");
  });

  it("工具仅返回摘要，按精确项分段还原 Unicode 正文，失效后禁止拼接", async () => {
    const full = "工具🧩".repeat(60_000) + "needle";
    await writeFile(file, lines(user("开头"), result(full), result("needle")));
    const page = await reading.window(target, { direction: "latest", limit: 5 });
    expect(page.items).toHaveLength(2);
    const tool = page.items[1]!;
    expect(tool.bodyTruncated).toBe(true);
    expect(Buffer.byteLength(tool.text)).toBeLessThan(16_384);
    const hit = await reading.search(target, { keyword: "NEEDLE" });
    expect(hit.matches).toHaveLength(1);
    expect(hit.matches[0]).toMatchObject({ anchor: tool.anchor, kind: "tool", text: expect.stringContaining("needle") });
    let offset = 0, rebuilt = "", pages = 0;
    for (;;) {
      const chunk = await reading.toolBody(target, tool.anchor!, offset);
      expect(Buffer.byteLength(chunk.text)).toBeLessThanOrEqual(128 * 1024);
      expect(chunk.text.isWellFormed()).toBe(true);
      rebuilt += chunk.text;
      pages++;
      if (chunk.nextOffset === undefined) break;
      expect(chunk.nextOffset).toBeGreaterThan(offset);
      offset = chunk.nextOffset;
    }
    expect(pages).toBeGreaterThan(1);
    expect(rebuilt).toBe(full);
    await expect(reading.toolBody(target, page.items[0]!.anchor!, 0)).rejects.toThrow();
    await expect(reading.toolBody(target, { ...tool.anchor!, itemId: "other" }, 0)).rejects.toThrow();
    await writeFile(file, lines(user("开头"), result("other")));
    await expect(reading.toolBody(target, tool.anchor!, offset)).rejects.toThrow("history_changed");
  });
});

describe("有界搜索", () => {
  it("提问列表只收真实用户消息，忽略系统接续；同文搜索可准确回跳并独立续查", async () => {
    await writeFile(file, lines(message("assistant", "同文"), user("Continue the active goal: 同文"),
      ...Array.from({ length: 151 }, () => user("同文"))));
    const query = { keyword: "", questionsOnly: true };
    let page = await reading.search(target, query);
    const hits = [...page.matches];
    expect(page.nextCursor).toBeTruthy();
    const cursor = page.nextCursor;
    await expect(reading.search(target, { keyword: "另一词", cursor })).rejects.toThrow();
    const other = await reading.search(target, { keyword: "同文" });
    expect(other.matches[0]?.kind).toBe("assistant");
    while (page.nextCursor) {
      page = await reading.search(target, { ...query, cursor: page.nextCursor });
      hits.push(...page.matches);
    }
    expect(hits.map((hit) => hit.anchor.index)).toEqual(Array.from({ length: 151 }, (_, i) => i + 2));
    expect(hits.every((hit) => hit.kind === "user")).toBe(true);
    const anchor = hits[99]!.anchor;
    expect((await reading.window(target, { direction: "around", anchor, limit: 3 })).items[1]!.anchor).toEqual(anchor);
    await writeFile(file, lines(user("同文")));
    await expect(reading.search(target, { ...query, cursor })).rejects.toThrow("history_changed");
  });

  it("大文件未命中也按字节让出，继续扫描不漏尾行，回跳与最新窗口共用代次", async () => {
    const long = user("填".repeat(700_000));
    await writeFile(file, [...Array.from({ length: 10 }, () => long), user("last needle")].join("\n"));
    const query: HistorySearch = { keyword: "needle" };
    let page = await reading.search(target, query);
    expect(page.matches).toEqual([]);
    expect(page.nextCursor).toBeTruthy();
    page = await reading.search(target, { ...query, cursor: page.nextCursor });
    expect(page.nextCursor).toBeTruthy();
    // 淘汰已有偏移的缓存，但文件本身未变，续查应当仍能精确前进。
    for (let i = 0; i < 10; i++) {
      const sessionFile = join(root, `cold-${i}.jsonl`);
      await writeFile(sessionFile, lines(user("small")));
      const other = directory.registerDesktopTarget({ ...target, endpointId: `cold-${i}` }, [], { sessionFile });
      await reading.window(other, { direction: "latest", limit: 1 });
    }
    for (let n = 0; page.nextCursor && n < 10; n++) page = await reading.search(target, { ...query, cursor: page.nextCursor });
    expect(page.matches[0]?.anchor.index).toBe(10);
    expect(page.nextCursor).toBeUndefined();
    const latest = await reading.window(target, { direction: "latest", limit: 1 });
    expect(page.matches[0]?.anchor).toEqual(latest.items[0]!.anchor);
  });

  it("项目只向获准 cwd 枚举并核实首行，拒绝其他项目与链接，命中后可只读打开", async () => {
    const cwd = join(root, "project");
    await expect(reading.search(cwd, { keyword: "needle" })).rejects.toThrow();
    await expect(reading.search(join(root, "other"), { keyword: "needle" })).rejects.toThrow();
    expect(catalog.listSessions).not.toHaveBeenCalled();
    directory.registerDesktopTarget({ ...target, normalizedCwd: cwd }, []);
    const path = join(root, "a.jsonl");
    const other = join(root, "bad.jsonl");
    const link = join(root, "link.jsonl");
    await writeFile(path, lines(header("good", cwd), user("needle")));
    await writeFile(other, lines(header("bad", root), user("private needle")));
    await symlink(path, link);
    catalog.listSessions.mockResolvedValue([
      { id: "wrong-cwd", cwd: root, path: other }, { id: "bad", cwd, path: other },
      { id: "link", cwd, path: link }, { id: "good", cwd, path, messageCount: 1 },
    ]);
    const page = await reading.search(cwd, { keyword: "needle" });
    expect(catalog.listSessions).toHaveBeenCalledWith(cwd);
    expect(page.matches).toHaveLength(1);
    const hit = page.matches[0]!;
    expect(hit.target).toEqual({ sessionId: "good", endpointId: "history", normalizedCwd: cwd, processGeneration: "persisted" });
    expect(directory.resolve(hit.target)).toMatchObject({ kind: "history", capabilities: [], sessionFile: path, messageCount: 1 });
    expect(directory.list().filter((item) => item.kind === "history")).toHaveLength(1);
    expect((await reading.window(hit.target, { direction: "around", anchor: hit.anchor, limit: 1 })).items[0]!.text).toBe("needle");
    await writeFile(path, lines(header("another", cwd), user("private needle")));
    await expect(reading.window(hit.target, { direction: "latest", limit: 2 })).rejects.toThrow("target_unavailable");
  });

  it("工具索引超限也只返回第一次结果，跨批次回查不会重复同一锚点", async () => {
    const ids = Array.from({ length: 31 }, (_, i) => `${i}${"z".repeat(80_000)}`);
    const tool = (id: string, text: string) => message("toolResult", text, { toolCallId: id });
    await writeFile(file, lines(...ids.map((id) => tool(id, "irrelevant")), ...Array.from({ length: 4100 }, () => user("test")),
      tool(ids.at(-1) + "late", "unique needle"), tool(ids.at(-1) + "late", "duplicate needle")));
    const query = { keyword: "needle" };
    let page = await reading.search(target, query);
    const matches = [...page.matches];
    for (let i = 0; page.nextCursor && i < 8; i++) {
      page = await reading.search(target, { ...query, cursor: page.nextCursor });
      matches.push(...page.matches);
    }
    expect(page.nextCursor).toBeUndefined();
    expect(matches.map((hit) => hit.text)).toEqual(["unique needle"]);
    expect(matches[0]!.anchor.index).toBe(ids.length + 4100);
  });

  it("按编码后字节裁剪命中页，续查从尚未交付的第一项开始", async () => {
    const verbose = directory.registerDesktopTarget({ ...target, endpointId: "窗口".repeat(900) }, [], { sessionFile: file });
    await writeFile(file, lines(...Array.from({ length: 30 }, () => user("查询".repeat(300)))));
    const first = await reading.search(verbose, { keyword: "查询" });
    expect(first.nextCursor).toBeTruthy();
    expect(Buffer.byteLength(JSON.stringify(first.matches))).toBeLessThanOrEqual(128 * 1024 + 2);
    const rest = await reading.search(verbose, { keyword: "查询", cursor: first.nextCursor });
    const all = [...first.matches, ...rest.matches];
    expect(all.map((hit) => hit.anchor.index)).toEqual(Array.from({ length: 30 }, (_, i) => i));
  });

  it("限制并发检索数，完成后释放名额", async () => {
    let release!: (value: unknown[]) => void;
    catalog.listSessions.mockReturnValue(new Promise((resolve) => { release = resolve; }));
    const query = { keyword: "needle" };
    const concurrent = [reading.search(root, query), reading.search(root, query)];
    await expect(reading.search(root, query)).rejects.toThrow("busy");
    release([]);
    await Promise.all(concurrent);
    await expect(reading.search(root, query)).resolves.toEqual({ matches: [] });
  });

  it("默认项目分批查多会话，前后页无重无漏，拒绝切换来源和伪游标", async () => {
    const records = await Promise.all(Array.from({ length: 17 }, async (_, i) => {
      const path = join(root, `${i}.jsonl`);
      await writeFile(path, lines(header(`s${i}`, root), user(`needle ${i}`)));
      return { id: `s${i}`, cwd: root, path };
    }));
    catalog.listSessions.mockResolvedValue(records);
    const query = { keyword: "needle" };
    let page = await reading.search(root, query);
    expect(page.nextCursor).toBeTruthy();
    const hits = [...page.matches];
    await expect(reading.search(target, { ...query, cursor: page.nextCursor })).rejects.toThrow();
    await expect(reading.search(root, { ...query, cursor: "../not-a-cursor" })).rejects.toThrow();
    while (page.nextCursor) {
      page = await reading.search(root, { ...query, cursor: page.nextCursor });
      hits.push(...page.matches);
    }
    expect(new Set(hits.map((hit) => hit.target.sessionId))).toEqual(new Set(records.map((record) => record.id)));
    expect(hits).toHaveLength(records.length);
    const first = hits[0]!;
    await expect(reading.window(first.target, { direction: "around", anchor: first.anchor, limit: 1 })).resolves.toMatchObject({ start: 0, end: 1 });
  });
});
