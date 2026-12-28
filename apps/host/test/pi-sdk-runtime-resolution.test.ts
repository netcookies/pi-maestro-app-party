import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { PiSessionCatalog, loadPiSdk, findManagedPiSdkPackageDir } from "../src/pi/pi-sdk-runtime.js";

const fixtures: string[] = [];

async function fixtureDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-sdk-")));
  fixtures.push(dir);
  return dir;
}

/** 造一个最小可解析的 Pi 包目录（fakeEntry 省略时只有 manifest、没有可用入口） */
async function fakePiPackage(fakeEntry?: string, source?: string): Promise<string> {
  const dir = await fixtureDir();
  const exportsField = fakeEntry ? { ".": { import: `./${fakeEntry}` } } : undefined;
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module", exports: exportsField }),
  );
  if (fakeEntry) {
    await writeFile(
      join(dir, fakeEntry),
      source ?? "export const SessionManager = { list: async (cwd) => [{ id: \"injected\", cwd }] };\n",
    );
  }
  return dir;
}

beforeEach(() => vi.stubEnv("PI_PACKAGE_DIR", undefined));
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(fixtures.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("loadPiSdk", () => {
  it("优先使用宿主注入的 PI_PACKAGE_DIR", async () => {
    vi.stubEnv("PI_PACKAGE_DIR", await fakePiPackage("index.js"));

    const { SessionManager } = await loadPiSdk();

    await expect(SessionManager.list("/work/project")).resolves.toEqual([
      { id: "injected", cwd: "/work/project" },
    ]);
  });

  it("managed Pi installation 按 current-version 定位可导入 SDK", async () => {
    const agentDir = await fixtureDir();
    const packageDir = join(
      agentDir,
      "install",
      "releases",
      "1.4.0",
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
    );
    await mkdir(packageDir, { recursive: true });
    await writeFile(join(agentDir, "install", "current-version"), "1.4.0\n");
    await writeFile(
      join(packageDir, "package.json"),
      JSON.stringify({ exports: { ".": { import: "./dist/index.js" } } }),
    );
    await mkdir(join(packageDir, "dist"));
    await writeFile(join(packageDir, "dist", "index.js"), "export const SessionManager = {};\n");
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);

    await expect(findManagedPiSdkPackageDir()).resolves.toBe(packageDir);
  });

  it("忽略不安全或不合法的 managed current-version", async () => {
    const agentDir = await fixtureDir();
    await mkdir(join(agentDir, "install"), { recursive: true });
    await writeFile(join(agentDir, "install", "current-version"), "../outside\n");
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);

    await expect(findManagedPiSdkPackageDir()).resolves.toBeUndefined();
  });

  it("注入目录没有可用入口时回落到常规解析", async () => {
    vi.stubEnv("PI_PACKAGE_DIR", await fakePiPackage());

    const { SessionManager } = await loadPiSdk();

    expect(typeof SessionManager.list).toBe("function");
  });

  it("跳过能导入但没有 SessionManager.list 的注入包", async () => {
    vi.stubEnv("PI_PACKAGE_DIR", await fakePiPackage("index.js", "export const SessionManager = {};"));

    const { SessionManager } = await loadPiSdk();
    expect(SessionManager).toBe((await import("@earendil-works/pi-coding-agent")).SessionManager);
  });

  it("注入宿主目录与常规解析得到同一份 runtime（不产生第二份副本）", async () => {
    const resolvedNormally = await import("@earendil-works/pi-coding-agent");

    vi.stubEnv("PI_PACKAGE_DIR", getPackageDir());
    const injected = await loadPiSdk();

    expect(injected.SessionManager).toBe(resolvedNormally.SessionManager);
  });

  it("调用真实 SDK.list，只返回请求 cwd 的摘要，即使 Pi 目录命名碰撞", async () => {
    const root = await fixtureDir();
    const agentDir = join(root, "agent");
    const cwd = join(root, "team-a", "project");
    const collidingCwd = join(root, "team", "a-project");
    const dirName = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
    const dir = join(agentDir, "sessions", dirName);
    const path = join(dir, "session.jsonl");
    const timestamp = "2026-01-01T00:00:00.000Z";
    await mkdir(dir, { recursive: true });
    for (const [file, id, storedCwd] of [
      [path, "actual-sdk", cwd],
      [join(dir, "collision.jsonl"), "other-cwd", collidingCwd],
      [join(dir, "unknown.jsonl"), "unknown-cwd", ""],
    ]) {
      await writeFile(file, [
        { type: "session", version: 3, id, timestamp, cwd: storedCwd },
        { type: "message", timestamp, message: { role: "user", content: "SDK title" } },
      ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    }
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    const catalog = new PiSessionCatalog(cwd);
    expect(catalog.projectRoot).toBe(cwd);

    await expect(catalog.listSessions()).resolves.toEqual([{
      path, id: "actual-sdk", cwd, firstMessage: "SDK title", messageCount: 1,
      created: new Date(timestamp), modified: new Date(timestamp),
    }]);
    await expect(catalog.listSessions(collidingCwd)).resolves.toMatchObject([{ id: "other-cwd", cwd: collidingCwd }]);
  });

  it("保留真实 SDK.list 的文件系统异常", async () => {
    const agentDir = await fixtureDir();
    await writeFile(join(agentDir, "sessions"), "not a directory");
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);

    await expect(new PiSessionCatalog(join(agentDir, "project")).listSessions()).rejects.toMatchObject({
      code: "ENOTDIR", syscall: "mkdir",
    });
  });
});
