import { appendFile, mkdtemp, realpath, rename, rm, stat, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HISTORY_CHANGED, isMessageAnchor } from "@maestro-mobile/shared";
import type { ReadingFile } from "../src/jsonl-pager-reading.js";

const loadReader = () => import("../src/jsonl-pager-reading.js");
const restartReader = () => { vi.resetModules(); return loadReader(); };
const message = (role: string, content: string) => JSON.stringify({ type: "message", message: { role, content } });
const user = (text: string) => message("user", text);
const rows = (...entries: string[]) => entries.join("\n") + "\n";
const latest = { direction: "latest", limit: 20 } as const;
const needle = { keyword: "needle" };

let dir: string;
let file: ReadingFile;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "pager-anchor-")));
  file = {
    path: join(dir, "session.jsonl"),
    target: { sessionId: "a", normalizedCwd: dir, endpointId: "history", processGeneration: "persisted" },
    history: false,
  };
});

afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function writeHistory(current: ReadingFile, ...entries: string[]) {
  await writeFile(current.path, rows(JSON.stringify({
    type: "session", id: current.target.sessionId, cwd: current.target.normalizedCwd, timestamp: "2026-01-01T00:00:00.000Z",
  }), ...entries));
}

describe("recoverable JSONL page anchors", () => {
  it("preserves window and search anchors and search continuation after the stamp LRU rolls over", async () => {
    file.history = true;
    const reader = await loadReader();
    await writeHistory(file, user("first needle"), user("second needle"));
    const { page } = await reader.readWindow(file, latest);
    const search = await reader.searchPage(file, needle, 1);
    const anchor = page.items[0]!.anchor!;
    expect(search.matches[0]!.anchor).toEqual(anchor);
    expect(search.next).toBeDefined();

    for (let i = 0; i < 129; i++) {
      const other = { ...file, path: join(dir, `${i}.jsonl`), target: { ...file.target, sessionId: `s${i}` } };
      await writeHistory(other, user("unrelated"));
      await reader.readWindow(other, latest);
    }

    await expect(reader.readWindow(file, { direction: "around", limit: 1, anchor })).resolves.toMatchObject({
      page: { generation: page.generation, items: [{ text: "first needle", anchor }] },
    });
    await expect(reader.readWindow(file, latest)).resolves.toMatchObject({ page });
    await expect(reader.searchPage(file, needle, 1, search.next)).resolves.toMatchObject({
      matches: [{ text: "second needle", anchor: page.items[1]!.anchor }],
    });
  });

  it("recomputes the same generation with fresh Host module state", async () => {
    file.history = true;
    const reader = await loadReader();
    await writeHistory(file, user("a"), message("toolResult", "needle body"));
    const { page } = await reader.readWindow(file, latest);
    const anchor = page.items[1]!.anchor!;
    expect(isMessageAnchor(anchor)).toBe(true);

    const fresh = await restartReader();
    await expect(fresh.readWindow(file, latest)).resolves.toMatchObject({ page });
    await expect(fresh.readWindow(file, { direction: "before", limit: 1, anchor })).resolves.toMatchObject({
      page: { generation: page.generation, items: [{ text: "a" }] },
    });
    await expect(fresh.readToolBody(file, anchor, 0)).resolves.toEqual({ text: "needle body" });
    await expect(fresh.searchPage(file, needle, 1)).resolves.toMatchObject({ matches: [{ anchor }] });
  });

  it.each(["replacement", "same-size rewrite", "larger rewrite", "truncate"])(
    "rejects %s from a cold index, even when the target and ordinal are still valid",
    async (change) => {
      const reader = await loadReader();
      // Change a line outside all three samples; restored mtime must not hide a same-size write.
      const entries = Array.from({ length: 9 }, (_, i) => user(`${i} original ${"x".repeat(1024)}`));
      const rewritten = entries.map((entry, i) => i === 2 ? entry.replace("original", "changed!") : entry);
      await writeFile(file.path, rows(...entries));
      await utimes(file.path, 1_750_000_000, 1_750_000_000);
      const { page } = await reader.readWindow(file, latest);
      const anchor = page.items[2]!.anchor!;
      const oldStat = await stat(file.path, { bigint: true });
      if (change === "replacement") {
        const next = join(dir, "replacement.jsonl");
        await writeFile(next, rows(...entries));
        await utimes(next, oldStat.atime, oldStat.mtime);
        await rename(next, file.path);
        expect((await stat(file.path, { bigint: true })).ino).not.toBe(oldStat.ino);
      } else if (change === "truncate") {
        await truncate(file.path, Buffer.byteLength(rows(...entries.slice(0, -1))));
      } else {
        await writeFile(file.path, change === "same-size rewrite" ? rows(...rewritten) : rows(...rewritten, user("new")));
        await utimes(file.path, oldStat.atime, oldStat.mtime);
        const newStat = await stat(file.path, { bigint: true });
        expect(newStat.ino).toBe(oldStat.ino);
        expect(newStat.mtimeNs).toBe(oldStat.mtimeNs);
        expect(newStat.ctimeNs).not.toBe(oldStat.ctimeNs);
        if (change === "same-size rewrite") expect(newStat.size).toBe(oldStat.size);
      }

      const fresh = await restartReader();
      await expect(fresh.readWindow(file, { direction: "around", limit: 1, anchor })).rejects.toThrow(HISTORY_CHANGED);
      const next = (await fresh.readWindow(file, latest)).page;
      expect(next.generation).not.toBe(page.generation);
      expect(next.items[2]!.id).toBe(anchor.itemId);
    },
  );

  it("binds all four target fields even with identical file bytes and file identity", async () => {
    const reader = await loadReader();
    await writeFile(file.path, rows(user("a")));
    const anchor = (await reader.readWindow(file, latest)).page.items[0]!.anchor!;
    const fresh = await restartReader();
    for (const field of ["sessionId", "normalizedCwd", "endpointId", "processGeneration"] as const) {
      const other = { ...file, target: { ...file.target, [field]: file.target[field] + "-other" } };
      await expect(fresh.readWindow(other, { direction: "around", limit: 1, anchor })).rejects.toThrow(HISTORY_CHANGED);
    }
    await expect(fresh.readWindow(file, { direction: "around", limit: 1, anchor })).resolves.toMatchObject({ page: { generation: anchor.generation } });
  });

  it("preserves generations across verifiable warm appends and recovers the rebased snapshot after restart", async () => {
    const reader = await loadReader();
    await writeFile(file.path, rows(user("first needle"), user("second needle")));
    const { page } = await reader.readWindow(file, latest);
    const anchor = page.items[0]!.anchor!;
    const cursor = (await reader.searchPage(file, needle, 1)).next;
    expect(cursor).toBeDefined();
    await appendFile(file.path, rows(user("third needle")));
    await expect(reader.readWindow(file, latest)).resolves.toMatchObject({ page: { generation: anchor.generation, totalEntries: 3 } });
    await expect(reader.readWindow(file, { direction: "after", limit: 2, anchor })).resolves.toMatchObject({
      page: { generation: anchor.generation, items: [{ text: "second needle" }, { text: "third needle" }] },
    });
    await expect(reader.searchPage(file, needle, 5, cursor)).resolves.toMatchObject({
      matches: [{ anchor: { generation: anchor.generation, index: 1 } }, { anchor: { generation: anchor.generation, index: 2 } }],
    });

    const fresh = await restartReader();
    await expect(fresh.readWindow(file, { direction: "around", limit: 1, anchor })).rejects.toThrow(HISTORY_CHANGED);
    const rebased = (await fresh.readWindow(file, latest)).page;
    expect(rebased.generation).not.toBe(anchor.generation);
    await expect((await restartReader()).readWindow(file, latest)).resolves.toMatchObject({ page: rebased });
  });

  it("cannot restore a tool anchor to a rewritten appended row even if the original prefix is unchanged", async () => {
    const reader = await loadReader();
    const prefix = rows(user("first"));
    await writeFile(file.path, prefix);
    const { page } = await reader.readWindow(file, latest);
    await appendFile(file.path, rows(message("toolResult", "original tool")));
    const anchor = (await reader.readWindow(file, latest)).page.items[1]!.anchor!;
    expect(anchor.generation).toBe(page.generation);
    await writeFile(file.path, prefix + rows(message("toolResult", "rewritten tool"), user("growth")));
    const fresh = await restartReader();
    await expect(fresh.readToolBody(file, anchor, 0)).rejects.toThrow(HISTORY_CHANGED);
  });

  it("does not reuse an anchor when growth changes a valid unterminated record", async () => {
    const reader = await loadReader();
    await writeFile(file.path, user("first") + "\n" + user("not LF-terminated"));
    const anchor = (await reader.readWindow(file, latest)).page.items[0]!.anchor!;
    await appendFile(file.path, "bad\n" + rows(user("new")));
    const fresh = await restartReader();
    await expect(fresh.readWindow(file, { direction: "around", limit: 1, anchor })).rejects.toThrow(HISTORY_CHANGED);
  });

  it("resumes a bounded cold index rebuild without skipping a search continuation", async () => {
    const reader = await loadReader();
    const large = user("填".repeat(700_000));
    await writeFile(file.path, rows(...Array(5).fill(large), user("last needle")));
    const first = await reader.searchPage(file, needle, 1);
    expect(first.matches).toEqual([]);
    expect(first.next).toBeDefined();

    const fresh = await restartReader();
    const catchUp = await fresh.searchPage(file, needle, 1, first.next);
    expect(catchUp).toEqual(first);
    const last = await fresh.searchPage(file, needle, 1, catchUp.next);
    expect(last.matches[0]).toMatchObject({ text: "last needle", anchor: { generation: first.next!.generation, index: 5 } });
    expect(last.next).toBeUndefined();
  });

  it("does not reaccept a generation after observing removal and return of an otherwise identical file", async () => {
    const reader = await loadReader();
    await writeFile(file.path, rows(user("original")));
    const alias = { ...file, path: join(dir, "live.jsonl") };
    await symlink(file.path, alias.path);
    const anchor = (await reader.readWindow(alias, latest)).page.items[0]!.anchor!;
    await rm(alias.path);
    await expect(reader.readWindow(alias, latest)).resolves.toMatchObject({ page: { items: [] } });
    await symlink(file.path, alias.path);
    await expect(reader.readWindow(alias, { direction: "around", limit: 1, anchor })).rejects.toThrow(HISTORY_CHANGED);
  });
});
