import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { list, create, open, continueRecent } = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  open: vi.fn(),
  continueRecent: vi.fn(),
}));

vi.mock("@earendil-works/pi-coding-agent", () => ({
  SessionManager: { list, create, open, continueRecent },
}));

import { PiSessionCatalog } from "../src/pi/pi-sdk-runtime.js";

describe("PiSessionCatalog", () => {
  beforeEach(() => {
    vi.stubEnv("PI_PACKAGE_DIR", undefined);
    list.mockReset();
    create.mockReset();
    open.mockReset();
    continueRecent.mockReset();
    list.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("lists existing sessions in the Host project root", async () => {
    const catalog = new PiSessionCatalog("/work/project");

    await expect(catalog.listSessions()).resolves.toEqual([]);
    expect(list).toHaveBeenCalledWith("/work/project");
    expect(create).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(continueRecent).not.toHaveBeenCalled();
  });

  it("passes an explicit cwd to SessionManager.list without opening a session", async () => {
    const catalog = new PiSessionCatalog("/work/project");

    await catalog.listSessions("/work/other");
    expect(list).toHaveBeenCalledWith("/work/other");
    expect(create).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(continueRecent).not.toHaveBeenCalled();
  });

  it("does not try the file reader when the available SDK fails to list", async () => {
    const failure = new Error("SDK list failed");
    list.mockRejectedValueOnce(failure);

    const catalog = new PiSessionCatalog("/work/project");
    await Promise.all([
      expect(catalog.listSessions()).rejects.toBe(failure),
      expect(catalog.listSessions()).rejects.toBe(failure),
    ]);
    expect(list).toHaveBeenCalledOnce();
    await expect(catalog.listSessions()).resolves.toEqual([]);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("合并并发与连续翻页，不因命中而延长摘要的有效期", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const cwd = resolve("/work/project");
    const catalog = new PiSessionCatalog(cwd);
    list.mockResolvedValueOnce([{ id: "first", cwd }]).mockResolvedValueOnce([{ id: "new", cwd }]);

    const [first, simultaneous] = await Promise.all([catalog.listSessions(), catalog.listSessions(`${cwd}/./`)]);
    expect(first).toEqual([{ id: "first", cwd }]);
    expect(simultaneous).toBe(first);
    vi.advanceTimersByTime(2_000);
    await expect(catalog.listSessions()).resolves.toBe(first);
    expect(list).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(3_000);
    await expect(catalog.listSessions()).resolves.toEqual([{ id: "new", cwd }]);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("按 SDK 环境、agent 根及完整项目路径区分摘要，即使 Pi 目录编码相同", async () => {
    const cwd = resolve("/work/team-a/project");
    const collision = resolve("/work/team/a-project");
    const catalog = new PiSessionCatalog(cwd);
    list.mockResolvedValue([
      { id: "ours", cwd: `${cwd}/./` }, { id: "theirs", cwd: collision }, { id: "unknown", cwd: "" },
    ]);
    await expect(catalog.listSessions()).resolves.toEqual([{ id: "ours", cwd }]);
    await expect(catalog.listSessions(collision)).resolves.toEqual([{ id: "theirs", cwd: collision }]);
    await expect(catalog.listSessions()).resolves.toEqual([{ id: "ours", cwd }]);
    expect(list).toHaveBeenCalledTimes(2);

    vi.stubEnv("PI_CODING_AGENT_DIR", resolve("/work/another-agent"));
    list.mockResolvedValueOnce([{ id: "other-agent", cwd }]);
    await expect(catalog.listSessions()).resolves.toEqual([{ id: "other-agent", cwd }]);
    vi.stubEnv("NODE_PATH", resolve("/work/another-sdk"));
    list.mockResolvedValueOnce([{ id: "other-sdk", cwd }]);
    await expect(catalog.listSessions()).resolves.toEqual([{ id: "other-sdk", cwd }]);
    expect(list).toHaveBeenCalledTimes(4);
  });

  it("目录缓存按最近使用淘汰；超出摘要容量的查询不截断结果", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const catalog = new PiSessionCatalog();
    const project = (index: number) => resolve(`/work/project-${index}`);
    for (let i = 0; i < 8; i++) await catalog.listSessions(project(i));
    await catalog.listSessions(project(0));
    await catalog.listSessions(project(8));
    await catalog.listSessions(project(1));
    expect(list).toHaveBeenCalledTimes(10);

    list.mockClear();
    const cwd = project(9);
    const records = Array.from({ length: 8_193 }, (_, i) => ({ id: String(i), cwd }));
    list.mockResolvedValue(records);
    await expect(catalog.listSessions(cwd)).resolves.toHaveLength(records.length);
    await expect(catalog.listSessions(cwd)).resolves.toHaveLength(records.length);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("单项目 5,000 条摘要可整体复用，多个项目共用 8,192 条额度", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const cwd = resolve("/work/large");
    const other = resolve("/work/other");
    const catalog = new PiSessionCatalog(cwd);
    list.mockImplementation((path: string) => Array.from({ length: path === cwd ? 5_000 : 3_193 }, (_, i) => ({
      id: String(i), cwd: path,
    })));
    const first = await catalog.listSessions();
    expect(first).toHaveLength(5_000);
    await expect(catalog.listSessions()).resolves.toBe(first);
    expect(list).toHaveBeenCalledOnce();
    await expect(catalog.listSessions(other)).resolves.toHaveLength(3_193);
    await expect(catalog.listSessions()).resolves.toHaveLength(5_000);
    expect(list).toHaveBeenCalledTimes(3);
  });

  it("不在 SDK 摘要中保留超长首条消息或未知的正文字段", async () => {
    const cwd = resolve("/work/project");
    const catalog = new PiSessionCatalog(cwd);
    const text = "x".repeat(100_000);
    list.mockResolvedValueOnce([{ id: "long", cwd, firstMessage: text, allMessagesText: text, messages: [text] }]);
    await expect(catalog.listSessions()).resolves.toEqual([{ id: "long", cwd, firstMessage: text.slice(0, 256) }]);
  });

  it("does not forward the SDK's concatenated transcript to the list consumer", async () => {
    const record = {
      id: "sdk-session", cwd: resolve("/work/project"), path: "/sessions/item.jsonl", messageCount: 3,
      created: new Date("2026-01-01T00:00:00Z"), modified: new Date("2026-01-02T00:00:00Z"),
      firstMessage: "First prompt", name: "Plan",
    };
    list.mockResolvedValueOnce([{ ...record, allMessagesText: "sensitive transcript" }]);

    await expect(new PiSessionCatalog(record.cwd).listSessions()).resolves.toEqual([record]);
  });
});
