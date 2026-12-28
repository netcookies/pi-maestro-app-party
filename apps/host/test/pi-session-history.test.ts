import { appendFile, mkdir, mkdtemp, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { open, readdir } = vi.hoisted(() => ({ open: vi.fn(), readdir: vi.fn() }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, open: open.mockImplementation(fs.open), readdir: readdir.mockImplementation(fs.readdir) };
});
vi.mock("@earendil-works/pi-coding-agent", () => {
  throw new Error("No importable SDK in the Node Host fixture");
});

import { SessionQueryService } from "../src/application/session-query-service.js";
import { SessionDirectory } from "../src/control/SessionDirectory.js";
import { PiSessionCatalog } from "../src/pi/pi-sdk-runtime.js";

const created = "2026-01-01T00:00:00.000Z";
const activity = "2026-01-02T00:00:00.123Z";
const jsonl = (...entries: object[]): string => entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
const header = (id: string, cwd: string): object => ({ type: "session", version: 3, id, cwd, timestamp: created });
const text = (content: unknown, timestamp = activity): object => ({
  type: "message", timestamp, message: { role: "user", content },
});

let root: string;
let agentDir: string;
let cwd: string;

function sessionDir(project = cwd, agent = agentDir): string {
  // Pi 1.12: both path separators and Windows' drive colon encode as hyphens.
  return join(agent, "sessions", `--${project.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
}

async function fixture(id: string, project = cwd, agent = agentDir, first = id): Promise<string> {
  const dir = sessionDir(project, agent);
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${id}.jsonl`);
  await writeFile(path, jsonl(header(id, project), text(first)));
  return path;
}

async function sdkFixture(nodeModules: string, id: string): Promise<void> {
  const packageDir = join(nodeModules, "@earendil-works", "pi-coding-agent");
  await mkdir(packageDir, { recursive: true });
  await writeFile(join(packageDir, "package.json"), JSON.stringify({ exports: { ".": { import: "./index.mjs" } } }));
  await writeFile(join(packageDir, "index.mjs"), `export const SessionManager = { list: async (cwd) => [{ id: ${JSON.stringify(id)}, cwd }] };`);
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "pi-history-")));
  agentDir = join(root, "agent");
  cwd = join(root, "projects", "a-b", "c");
  vi.stubEnv("PI_PACKAGE_DIR", undefined);
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  vi.stubEnv("PATH", join(root, "empty-bin"));
  vi.stubEnv("NODE_PATH", undefined);
  open.mockClear();
  readdir.mockClear();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe("PiSessionCatalog without an importable Pi SDK", () => {
  it("prefers global SDKs before the managed release when regular Node resolution fails", async () => {
    const prefix = join(root, "global-prefix");
    const nodePath = join(root, "node-path");
    const install = join(agentDir, "install");
    await sdkFixture(nodePath, "via-node-path");
    await sdkFixture(join(prefix, "lib", "node_modules"), "via-path");
    await sdkFixture(join(install, "releases", "1.12.0", "node_modules"), "managed");
    await writeFile(join(install, "current-version"), "1.12.0\n");
    vi.stubEnv("NODE_PATH", nodePath);
    vi.stubEnv("PATH", join(prefix, "bin"));
    const catalog = new PiSessionCatalog(cwd);
    await expect(catalog.listSessions()).resolves.toEqual([{ id: "via-node-path", cwd }]);
    vi.stubEnv("NODE_PATH", undefined);
    await expect(catalog.listSessions()).resolves.toEqual([{ id: "via-path", cwd }]);
    vi.stubEnv("PATH", join(root, "empty-bin"));
    await expect(catalog.listSessions()).resolves.toEqual([{ id: "managed", cwd }]);
    expect(readdir).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it("reads exactly the selected Pi 1.12 directory and only returns bounded, compatible summaries", async () => {
    const path = await fixture("project.session-1");
    await writeFile(path, jsonl(
      header("project.session-1", cwd),
      { type: "session_info", name: " Previous " },
      text([{ type: "image", data: "not projected" }, { type: "text", text: "First prompt" }, { type: "text", text: "continued" }]),
      { type: "message", timestamp: created, message: { role: "assistant", content: "SECRET".repeat(15_000) } },
      { type: "message", timestamp: created, message: { role: "toolResult", content: [{ type: "text", text: "not a title" }] } },
      { type: "model_change", provider: "provider", modelId: "model" },
      { type: "session_info", name: " Current name " },
    ) + "{unfinished");
    await fixture("other", join(root, "other"));
    await mkdir(join(sessionDir(), "nested"));
    await writeFile(join(sessionDir(), "nested", "not-a-child.jsonl"), jsonl(header("nested", cwd)));

    await expect(new PiSessionCatalog(cwd).listSessions()).resolves.toEqual([{
      path, id: "project.session-1", cwd, name: "Current name", model: "provider/model",
      messageCount: 3, firstMessage: "First prompt continued", created, modified: activity,
      lastMessage: "SECRET".repeat(43).slice(0, 256), lastUserMessageAt: activity,
    }]);
    expect(readdir.mock.calls.map(([dir]) => dir)).toEqual([sessionDir()]);
    expect(open.mock.calls.map(([file]) => file)).toEqual([path]);
  });

  it("validates the physical header and partitions the cache even when two cwds encode to one directory", async () => {
    const colliding = join(root, "projects", "a", "b-c");
    expect(sessionDir(colliding)).toBe(sessionDir());
    await fixture("first", cwd);
    await fixture("second", colliding);
    const folder = sessionDir();
    await writeFile(join(folder, "bad-id.jsonl"), jsonl(header("../../escape", cwd), text("unsafe ID")));
    await writeFile(join(folder, "bad-header.jsonl"), "{invalid header\n" + jsonl(header("not-the-header", cwd), text("secret")));
    await writeFile(join(folder, "no-cwd.jsonl"), jsonl({ type: "session", id: "legacy", timestamp: created }, text("wrong scope")));
    await writeFile(join(folder, "bad-type.jsonl"), jsonl({ type: "message", id: "not-session", cwd, timestamp: created }));
    const catalog = new PiSessionCatalog(cwd);

    await expect(catalog.listSessions()).resolves.toMatchObject([{ id: "first", cwd }]);
    await expect(catalog.listSessions(colliding)).resolves.toMatchObject([{ id: "second", cwd: colliding }]);
    await expect(catalog.listSessions()).resolves.toMatchObject([{ id: "first", cwd }]);
    await expect(catalog.listSessions("../outside")).rejects.toThrow(/cwd/i);
    await expect(catalog.listSessions(cwd + "\0extra")).rejects.toThrow(/cwd/i);
  });

  it("reads the default home-based agent root and never returns a full-size first message", async () => {
    vi.stubEnv("PI_CODING_AGENT_DIR", undefined);
    const home = join(root, "home");
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    await fixture("default-root", cwd, join(home, ".pi", "agent"), "x".repeat(100_000));

    const [record] = await new PiSessionCatalog(cwd).listSessions() as { id: string; firstMessage: string }[];
    expect(record.id).toBe("default-root");
    expect(record.firstMessage).toMatch(/^x+$/);
    expect(record.firstMessage.length).toBeLessThanOrEqual(256);
  });

  it("rejects a changed file, cwd or symlink after a history target was listed", async () => {
    const file = await fixture("listed");
    const directory = new SessionDirectory();
    const service = new SessionQueryService(new PiSessionCatalog(cwd), directory);
    const getListed = async () => (await service.list()).sessions[0]!.target!;
    const target = await getListed();
    expect((await service.snapshot(target)).value?.timeline[0]?.text).toBe("listed");
    await writeFile(file, jsonl(header("another", cwd), text("not listed")));
    await expect(service.snapshot(target)).rejects.toThrow("target_unavailable");
    await fixture("listed");
    await getListed();
    await writeFile(file, jsonl(header("listed", join(root, "elsewhere")), text("not listed")));
    await expect(service.history(target)).rejects.toThrow("target_unavailable");
    if (process.platform !== "win32") {
      await fixture("listed");
      await getListed();
      const outside = join(root, "outside.jsonl");
      await rename(file, outside);
      await symlink(outside, file);
      await expect(service.snapshot(target)).rejects.toThrow("target_unavailable");
    }
  });

  it("returns an empty list for a missing project directory without creating it", async () => {
    await mkdir(join(agentDir, "sessions"), { recursive: true });
    await expect(new PiSessionCatalog(cwd).listSessions()).resolves.toEqual([]);
    await expect(stat(sessionDir())).rejects.toMatchObject({ code: "ENOENT" });
    expect(readdir).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it("surfaces directory and file I/O errors and retries on a later query", async () => {
    await mkdir(join(agentDir, "sessions"), { recursive: true });
    await writeFile(sessionDir(), "not a directory");
    const catalog = new PiSessionCatalog(cwd);
    await expect(catalog.listSessions()).rejects.toThrow(/directory/i);
    await rm(sessionDir());
    await fixture("readable");
    const permissionError = Object.assign(new Error("directory unreadable"), { code: "EACCES" });
    const fileError = Object.assign(new Error("file unreadable"), { code: "EIO" });
    readdir.mockRejectedValueOnce(permissionError);
    await expect(catalog.listSessions()).rejects.toBe(permissionError);
    open.mockRejectedValueOnce(fileError);
    await expect(catalog.listSessions()).rejects.toBe(fileError);
    await expect(catalog.listSessions()).resolves.toMatchObject([{ id: "readable" }]);
  });

  it.skipIf(process.platform === "win32")("never follows a project or JSONL symlink out of its directory", async () => {
    const outside = join(root, "outside");
    const external = join(outside, "external.jsonl");
    await mkdir(outside);
    await writeFile(external, jsonl(header("external", cwd), text("must not be read")));
    const catalog = new PiSessionCatalog(cwd);
    await mkdir(join(agentDir, "sessions"), { recursive: true });
    await symlink(outside, sessionDir(), "dir");
    await expect(catalog.listSessions()).rejects.toThrow(/directory/i);
    expect(readdir).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    await rm(sessionDir());
    const legitimate = await fixture("real");
    await symlink(external, join(sessionDir(), "file-link.jsonl"), "file");
    await expect(catalog.listSessions()).resolves.toMatchObject([{ id: "real" }]);
    expect(open.mock.calls.map(([path]) => path)).toEqual([legitimate]);
  });

  it("coalesces simultaneous queries and does not enumerate or open transcripts for the next page", async () => {
    await fixture("a");
    const newer = await fixture("b");
    await appendFile(newer, jsonl(text("newest", "2026-01-03T00:00:00.000Z")));
    const catalog = new PiSessionCatalog(cwd);
    const service = new SessionQueryService(catalog, new SessionDirectory());
    const [first, simultaneous] = await Promise.all([service.list({ limit: 1 }), catalog.listSessions()]);
    expect(simultaneous).toHaveLength(2);
    expect(first.sessions.map((session) => [session.id, session.runtimeStatus, session.presentation?.control.mode]))
      .toEqual([["b", "history", "readonly"]]);
    expect(first.sessions[0]).toMatchObject({ lastMessage: "newest", lastUserMessageAt: "2026-01-03T00:00:00.000Z" });
    expect(first.sessions[0]).not.toHaveProperty("desktopInputAt");
    expect(first.nextCursor).toBeDefined();
    const second = await service.list({ limit: 1, cursor: first.nextCursor });
    expect(second.sessions.map((session) => session.id)).toEqual(["a"]);
    expect(second.sessions[0]).toMatchObject({ lastMessage: "a", lastUserMessageAt: activity });
    expect(readdir).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("evicts stale summaries across append, add, same-mtime replacement and removal", async () => {
    const changing = await fixture("change", cwd, agentDir, "old");
    await fixture("unchanged");
    const catalog = new PiSessionCatalog(cwd);
    await catalog.listSessions();
    open.mockClear();
    await appendFile(changing, jsonl({ type: "session_info", name: "renamed" }, text("Another")));
    await expect(catalog.listSessions()).resolves.toContainEqual(expect.objectContaining({ id: "change", name: "renamed", messageCount: 2 }));
    expect(open.mock.calls.map(([path]) => path)).toEqual([changing]);

    open.mockClear();
    const oldStat = await stat(changing);
    const next = changing + ".tmp";
    const contents = jsonl(header("change", cwd), text("new"));
    await writeFile(next, contents.padEnd(oldStat.size));
    await utimes(next, oldStat.atime, oldStat.mtime);
    await rename(next, changing);
    const added = await fixture("added");
    await rm(join(sessionDir(), "unchanged.jsonl"));
    const records = await catalog.listSessions();
    expect(records).toHaveLength(2);
    expect(records).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "change", firstMessage: "new", messageCount: 1 }),
      expect.objectContaining({ id: "added" }),
    ]));
    expect(new Set(open.mock.calls.map(([path]) => path))).toEqual(new Set([changing, added]));
  });

  it("snapshots the configured agent root before waiting for SDK resolution", async () => {
    const secondAgent = join(root, "concurrent-agent");
    await fixture("first", cwd, agentDir);
    await fixture("second", cwd, secondAgent);
    const catalog = new PiSessionCatalog(cwd);

    const firstRequest = catalog.listSessions();
    vi.stubEnv("PI_CODING_AGENT_DIR", secondAgent);
    const secondRequest = catalog.listSessions();

    await expect(Promise.all([firstRequest, secondRequest])).resolves.toMatchObject([
      [{ id: "first" }], [{ id: "second" }],
    ]);
  });

  it("partitions by agent root and evicts the least recently used directory cache", async () => {
    const original = await fixture("first-agent");
    const catalog = new PiSessionCatalog(cwd);
    await expect(catalog.listSessions()).resolves.toMatchObject([{ id: "first-agent" }]);
    const secondAgent = join(root, "another-agent");
    await fixture("second-agent", cwd, secondAgent);
    vi.stubEnv("PI_CODING_AGENT_DIR", secondAgent);
    await expect(catalog.listSessions()).resolves.toMatchObject([{ id: "second-agent" }]);
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    open.mockClear();
    await expect(catalog.listSessions()).resolves.toMatchObject([{ id: "first-agent" }]);
    expect(open).not.toHaveBeenCalled();
    for (let i = 0; i < 8; i++) {
      const project = join(root, `project-${i}`);
      await fixture(`session-${i}`, project);
      await catalog.listSessions(project);
    }
    open.mockClear();
    await expect(catalog.listSessions()).resolves.toMatchObject([{ id: "first-agent" }]);
    expect(open.mock.calls.map(([path]) => path)).toEqual([original]);
  });
});
