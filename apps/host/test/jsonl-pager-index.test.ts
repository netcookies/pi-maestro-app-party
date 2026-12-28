import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFile, mkdtemp, realpath, rename, rm, stat, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseMessageLine, replayPageBeforeJsonl, replayPageFromJsonl, replayTailFromJsonl, searchInJsonl } from "../src/jsonl-pager.js";

const io = vi.hoisted(() => ({
  reads: [] as { path: string; at: number; bytes: number }[],
  shortRead: Infinity,
  unavailable: undefined as string | undefined,
  afterRead: undefined as ((path: string) => Promise<void>) | undefined,
}));
const images = vi.hoisted(() => ({ materialize: vi.fn((blocks: unknown[]) => blocks.map(() => "/fixture/image.png")) }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    async open(...args: Parameters<typeof fs.open>) {
      const path = String(args[0]);
      if (path === io.unavailable) throw Object.assign(new Error("not found"), { code: "ENOENT" });
      const fd = await fs.open(...args);
      const read = fd.read.bind(fd);
      fd.read = (async (buffer: Buffer, offset: number, length: number, position: number) => {
        const result = await read(buffer, offset, Math.min(length, io.shortRead), position);
        io.reads.push({ path, at: position, bytes: result.bytesRead });
        await io.afterRead?.(path);
        return result;
      }) as typeof fd.read;
      return fd;
    },
  };
});

vi.mock("../src/image-cache.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/image-cache.js")>()),
  materializeImages: images.materialize,
}));

const message = (role: string, content: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({
  type: "message", message: { role, content, timestamp: 1000, ...extra },
});
const user = (text: string) => message("user", text);
const ask = (id: string) => message("assistant", [{ type: "toolCall", name: "maestro_ask", id, arguments: { question: "continue?" } }]);
const result = (id: string, text = "ok") => message("toolResult", text, { toolCallId: id });
const textOf = (page: Awaited<ReturnType<typeof replayTailFromJsonl>>) => page.items.map((item) => item.text);
const bytes = (path: string) => io.reads.filter((read) => read.path === path).reduce((sum, read) => sum + read.bytes, 0);
const offsetsOf = (lines: string[]) => {
  const offsets = [0];
  for (const line of lines) offsets.push(offsets.at(-1)! + Buffer.byteLength(line) + 1);
  return offsets;
};

let dir: string;
let path: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pager-index-"));
  path = join(dir, "session.jsonl");
  io.reads.length = 0;
  io.shortRead = Infinity;
  io.unavailable = undefined;
  io.afterRead = undefined;
  images.materialize.mockClear();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

async function write(lines: string[], where = path) {
  await writeFile(where, lines.join("\n") + "\n");
}

describe("JSONL pager indexed production reads", () => {
  it.each(["snapshot", "search"])("rejects in-place rewrites after the history header read (%s)", async (operation) => {
    const target = { sessionId: "A", normalizedCwd: "/project" };
    const header = (id: string) => JSON.stringify({ type: "session", version: 3, id, cwd: target.normalizedCwd, timestamp: new Date().toISOString() });
    await write([header("A"), user("original")]);
    const file = await realpath(path);
    io.afterRead = async () => {
      io.afterRead = undefined;
      await write([header("B"), user("different session")]);
    };
    const request = operation === "snapshot" ? replayTailFromJsonl(file, 80, target) : searchInJsonl(file, "session", 10, target);
    await expect(request).rejects.toThrow("target_unavailable");
  });
  it("builds once on a cold tail, then absolute and end-relative pages read only their byte ranges", async () => {
    const labels = Array.from({ length: 4600 }, (_, i) => `会話-${i}-🧪-${"x".repeat(1150 + (i % 5))}`);
    const lines = labels.map(user);
    const offsets = offsetsOf(lines);
    const fileBytes = offsets.at(-1)!;
    await write(lines);

    const tail = await replayTailFromJsonl(path, 12);
    expect(textOf(tail)).toEqual(labels.slice(-12));
    expect(tail).toMatchObject({ hasMore: true, cursor: 12, totalEntries: labels.length });
    expect(bytes(path)).toBe(fileBytes + (fileBytes - offsets.at(-13)!) + 3 * 512);

    for (const [start, end, readPage] of [
      [4576, 4588, () => replayPageFromJsonl(path, tail.cursor, 12)],
      [1713, 1725, () => replayPageBeforeJsonl(path, 1725, 12)],
      [1701, 1713, () => replayPageBeforeJsonl(path, 1713, 12)],
    ] as const) {
      io.reads.length = 0;
      const page = await readPage();
      expect(textOf(page)).toEqual(labels.slice(start, end));
      expect(page.items.map((item) => item.id)).toEqual(labels.slice(start, end).map((_, i) => `replay-user-${start + i}`));
      expect(bytes(path)).toBe(offsets[end] - offsets[start]);
      expect(io.reads.every((read) => read.at >= offsets[start] && read.at + read.bytes <= offsets[end])).toBe(true);
    }
  });

  it("does not read a giant ignored gap between the messages in a warm page", async () => {
    const lines = [user("first"), `{"type":"model_change","note":"${"x".repeat(5 * 1024 * 1024)}"}`, user("last")];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await write(lines);
    await replayTailFromJsonl(path, 1);
    io.reads.length = 0;

    const page = await replayPageBeforeJsonl(path, 2, 2);
    expect(textOf(page)).toEqual(["first", "last"]);
    expect(bytes(path)).toBe(Buffer.byteLength(`${lines[0]}\n${lines[2]}\n`));
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("shares a concurrent cold build for the same file, but not identity or tool state between files", async () => {
    const lines = [ask("same"), ...Array.from({ length: 2300 }, () => user("x".repeat(1000))), result("same")];
    const fileBytes = offsetsOf(lines).at(-1)!;
    const other = join(dir, "other.jsonl");
    await Promise.all([write(lines), write([ask("same")], other)]);
    const [tail, old, otherTail] = await Promise.all([
      replayTailFromJsonl(path, 1),
      replayPageBeforeJsonl(path, 1, 1),
      replayTailFromJsonl(other, 1),
    ]);
    expect(old.items[0].status).toBe("completed");
    expect(otherTail.items[0].status).toBe("running");
    expect(bytes(path)).toBeLessThan(fileBytes + 16 * 1024);
    expect(tail.fileGeneration).toEqual(expect.any(String));
    expect(old.fileGeneration).toBe(tail.fileGeneration);
    expect(otherTail.fileGeneration).not.toBe(tail.fileGeneration);
  });

  it("updates only the appended range and leaves stored absolute boundaries stable", async () => {
    const entries = Array.from({ length: 2700 }, (_, i) => user(`原=${i}-${"x".repeat(1200)}`));
    await write(entries);
    const tail = await replayTailFromJsonl(path, 10);
    const boundary = tail.totalEntries - tail.cursor;
    const appended = `${user("new-1")}\n${user("new-2")}\n`;
    await appendFile(path, appended);
    io.reads.length = 0;

    const page = await replayPageBeforeJsonl(path, boundary, 5, tail.fileGeneration);
    expect(page).toMatchObject({ totalEntries: 2702, cursor: boundary - 5, fileGeneration: tail.fileGeneration });
    expect(page.items.map((item) => item.id)).toEqual([2685, 2686, 2687, 2688, 2689].map((i) => `replay-user-${i}`));
    const pageBytes = offsetsOf(entries.slice(boundary - 5, boundary)).at(-1)!;
    expect(bytes(path)).toBe(pageBytes + Buffer.byteLength(appended) + 2 * 3 * 512);
    io.reads.length = 0;
    const newTail = await replayTailFromJsonl(path, 2);
    expect(textOf(newTail)).toEqual(["new-1", "new-2"]);
    expect(newTail.fileGeneration).toBe(tail.fileGeneration);
    expect(bytes(path)).toBe(Buffer.byteLength(appended));
  });

  it("keeps the first tool result across pages and materializes images only in the requested window", async () => {
    const image = { type: "image", data: "AQID", mimeType: "image/png" };
    await write([
      message("user", [image]), ask("remote"), user("middle"), ask("late"),
      result("remote", "first"), user("between"), result("remote", "duplicate"), user("last"),
    ]);
    const tail = await replayTailFromJsonl(path, 2);
    expect(tail).toMatchObject({ cursor: 2, totalEntries: 8, hasMore: true });
    expect(textOf(tail)).toEqual(["last"]);
    expect(images.materialize).not.toHaveBeenCalledWith([image]);

    const resultsPage = await replayPageBeforeJsonl(path, 6, 2);
    expect(resultsPage.items[0]).toMatchObject({ id: "replay-tool-4", text: "first", status: "completed" });
    const callsPage = await replayPageBeforeJsonl(path, 4, 3);
    expect(callsPage.items[0]).toMatchObject({ id: "replay-ask-remote", status: "completed" });
    expect(callsPage.items.at(-1)).toMatchObject({ id: "replay-ask-late", status: "running" });
    expect(images.materialize).not.toHaveBeenCalledWith([image]);

    await appendFile(path, `${result("late", "")}\n${result("late", "duplicate of empty result")}\n`);
    expect((await replayPageBeforeJsonl(path, 4, 1)).items[0].status).toBe("completed");
    expect((await replayTailFromJsonl(path, 2)).items).toEqual([]);
    const imagePage = await replayPageBeforeJsonl(path, 1, 1);
    expect(imagePage.items[0]).toMatchObject({ id: "replay-user-0", images: ["/fixture/image.png"] });
    expect(images.materialize.mock.calls.filter(([blocks]) => blocks.length > 0)).toEqual([[[image]]]);
    const seen = new Set<string>();
    expect(parseMessageLine(result("same"), 0, seen)?.id).toBe("replay-tool-0");
    expect(parseMessageLine(result("same"), 1, seen)).toBeUndefined();
    expect(parseMessageLine(ask("same"), 2, seen)?.status).toBe("completed");
  });

  it("uses sparse checkpoints above the range budget without shifting absolute ordinals", async () => {
    const before = 131_072 - 2;
    await writeFile(path, '{"type":"message"}\n'.repeat(before) + [user("a"), user("b"), user("c"), user("d"), user("e"), ""].join("\n"));
    expect((await replayTailFromJsonl(path, 2)).totalEntries).toBe(before + 5);
    io.reads.length = 0;
    const page = await replayPageBeforeJsonl(path, before + 4, 3);
    expect(page.items.map((item) => item.id)).toEqual([before + 1, before + 2, before + 3].map((ordinal) => `replay-user-${ordinal}`));
    expect(textOf(page)).toEqual(["b", "c", "d"]);
    expect(bytes(path)).toBeLessThan(1024);
  });

  it("still finds the first result and completion for IDs beyond the tool-index byte budget", async () => {
    const ids = Array.from({ length: 30 }, (_, i) => `${i}-${"q".repeat(80_000)}`);
    const late = ids.at(-1)!;
    await write([ask(late), ...ids.map((id, i) => result(id, `result-${i}`)), result(late, "duplicate")]);
    expect(textOf(await replayTailFromJsonl(path, 2))).toEqual(["result-29"]);
    expect((await replayPageBeforeJsonl(path, 1, 1)).items[0].status).toBe("completed");
  });
});

describe("JSONL pager file generations and byte/line boundaries", () => {
  it.each(["truncate", "same-size rewrite", "in-place larger rewrite", "rename replacement", "observed removal"])(
    "%s invalidates a saved absolute boundary without emitting the wrong generation's page",
    async (change) => {
      const original = Array.from({ length: 500 }, (_, i) => user(`before ${i.toString().padStart(3, "0")}`));
      const rewritten = original.map((line) => line.replace("before", "after!"));
      await write(original);
      if (change === "same-size rewrite") await utimes(path, 1_750_000_000, 1_750_000_000);
      const previous = await replayTailFromJsonl(path, 10);
      const oldStat = await stat(path, { bigint: true });
      if (change === "truncate") {
        await truncate(path, Buffer.byteLength(original.slice(0, 35).join("\n") + "\n"));
      } else if (change === "same-size rewrite") {
        await write(rewritten);
        await utimes(path, 1_750_000_000, 1_750_000_000);
        expect(await stat(path, { bigint: true })).toMatchObject({ ino: oldStat.ino, size: oldStat.size, mtimeNs: oldStat.mtimeNs });
      } else if (change === "in-place larger rewrite") {
        await write([...rewritten, user("extra")]);
      } else if (change === "rename replacement") {
        const next = join(dir, "next.jsonl");
        await write(rewritten, next);
        await utimes(next, oldStat.atime, oldStat.mtime);
        await rename(next, path);
      } else {
        await rm(path);
        expect(await replayTailFromJsonl(path, 1)).toEqual({ items: [], hasMore: false, cursor: 0, totalEntries: 0 });
        await write(original);
      }

      const stale = await replayPageBeforeJsonl(path, 490, 3, previous.fileGeneration);
      expect(stale).toMatchObject({ items: [], hasMore: false, cursor: 0 });
      expect(stale.fileGeneration).toEqual(expect.any(String));
      expect(stale.fileGeneration).not.toBe(previous.fileGeneration);
      expect(stale.totalEntries).toBe(change === "truncate" ? 35 : change === "in-place larger rewrite" ? 501 : 500);
      const fresh = await replayTailFromJsonl(path, 1);
      expect(fresh.fileGeneration).toBe(stale.fileGeneration);
      expect(textOf(fresh)).toEqual([change === "truncate" ? "before 034" : change === "observed removal" ? "before 499" : change === "in-place larger rewrite" ? "extra" : "after! 499"]);
    },
  );

  it("drops the generation after a missing-file observation even if the same file returns", async () => {
    await write([user("original")]);
    const first = await replayTailFromJsonl(path, 1);
    io.unavailable = path;
    expect((await replayTailFromJsonl(path, 1)).fileGeneration).toBeUndefined();
    io.unavailable = undefined;
    const stale = await replayPageBeforeJsonl(path, 1, 1, first.fileGeneration);
    expect(stale.items).toEqual([]);
    expect(stale.fileGeneration).not.toBe(first.fileGeneration);
  });

  it("retains a saved boundary across data-index eviction for an unchanged file", async () => {
    await write([user("a"), user("b")]);
    const tail = await replayTailFromJsonl(path, 1);
    await Promise.all(Array.from({ length: 10 }, async (_, i) => {
      const other = join(dir, `other-${i}.jsonl`);
      await write([user(String(i))], other);
      return replayTailFromJsonl(other, 1);
    }));
    io.reads.length = 0;
    const old = await replayPageBeforeJsonl(path, 1, 1, tail.fileGeneration);
    expect(old.fileGeneration).toBe(tail.fileGeneration);
    expect(textOf(old)).toEqual(["a"]);
    expect(bytes(path)).toBeGreaterThan(Buffer.byteLength(user("a")) + 1); // rebuilt after eviction
  });

  it("does not serve the old generation if a rewrite races the page read", async () => {
    await write([user("was A"), user("was B")]);
    const tail = await replayTailFromJsonl(path, 1);
    io.afterRead = async (source) => {
      if (source !== path) return;
      io.afterRead = undefined;
      await write([user("now A"), user("now B")]);
    };
    const stale = await replayPageBeforeJsonl(path, 1, 1, tail.fileGeneration);
    expect(stale.items).toEqual([]);
    expect(stale.fileGeneration).not.toBe(tail.fileGeneration);
    expect(textOf(await replayTailFromJsonl(path, 2))).toEqual(["now A", "now B"]);
  });

  it("does not accept a grow-by-rewrite during cold indexing as an append", async () => {
    const original = Array.from({ length: 850 }, (_, i) => user(`was ${i}${"x".repeat(990)}`));
    await write(original);
    io.afterRead = async (source) => {
      if (source !== path || io.reads.at(-1)!.bytes <= 512) return;
      io.afterRead = undefined;
      await write([...original.map((line) => line.replace("was ", "now ")), user("rewritten tail")]);
    };
    const tail = await replayTailFromJsonl(path, 1);
    expect(tail.totalEntries).toBe(original.length + 1);
    expect(textOf(tail)).toEqual(["rewritten tail"]);
  });

  it("checks the generation of an exhausted absolute boundary", async () => {
    await write([user("old")]);
    const previous = await replayTailFromJsonl(path, 10);
    await write([user("new")]);
    expect((await replayPageBeforeJsonl(path, 0, 10, previous.fileGeneration)).fileGeneration).not.toBe(previous.fileGeneration);
  });

  it("decodes UTF-8 byte splits, short reads, CRLF, legacy malformed slots and a final record without LF", async () => {
    const marker = user("界🧪");
    const prefixBytes = Buffer.byteLength(marker.slice(0, marker.indexOf("界")));
    const filler = "x".repeat(512 * 1024 - prefixBytes - 1);
    const content = `${user(filler + "界🧪")}\r\n{"type":"message","message":broken}\n${user("完整 🧪")}`;
    await writeFile(path, content);

    const page = await replayTailFromJsonl(path, 3);
    expect(page).toMatchObject({ totalEntries: 3, cursor: 3, hasMore: false });
    expect(page.items.map((item) => item.id)).toEqual(["replay-user-0", "replay-user-2"]);
    expect(textOf(page)).toEqual([filler + "界🧪", "完整 🧪"]);
    io.shortRead = 127_371;
    expect(textOf(await replayPageBeforeJsonl(path, 1, 1))).toEqual([filler + "界🧪"]);
    expect(await searchInJsonl(path, "完整")).toEqual({ matches: [{ index: 2, text: "完整 🧪", kind: "user" }], totalEntries: 3 });
  });

  it("resumes an unfinished UTF-8 record and only consumes newly appended bytes plus page/fence reads", async () => {
    const history = Array.from({ length: 1000 }, (_, i) => user(`${i}-${"y".repeat(2200)}`));
    await write(history);
    const next = Buffer.from(user("界 🧪"));
    const split = next.indexOf(Buffer.from("界")) + 1;
    await appendFile(path, next.subarray(0, split));
    const previous = await replayTailFromJsonl(path, 2);
    await appendFile(path, next.subarray(split));
    io.reads.length = 0;

    const current = await replayTailFromJsonl(path, 1);
    expect(textOf(current)).toEqual(["界 🧪"]);
    expect(current.totalEntries).toBe(history.length + 1);
    expect(current.fileGeneration).toBe(previous.fileGeneration);
    expect(bytes(path)).toBeLessThan(16 * 1024);
    await appendFile(path, `\n${user("next after LF")}\n`);
    const afterLF = await replayTailFromJsonl(path, 2);
    expect(textOf(afterLF)).toEqual(["界 🧪", "next after LF"]);
    expect(afterLF.fileGeneration).toBe(previous.fileGeneration);
  });

  it("handles invalid timestamp and content fields without losing surrounding messages", async () => {
    await write([user("a"), message("toolResult", [null, { text: "valid text block" }], {
      toolCallId: "x", toolName: { toString: null }, timestamp: 1e30,
    }), user("b")]);
    const page = await replayTailFromJsonl(path, 3);
    expect(textOf(page)).toEqual(["a", "valid text block", "b"]);
    expect(page.items[1]).toMatchObject({ createdAt: "", toolName: "tool", status: "completed" });
  });

  it("preserves a valid unterminated entry across whitespace growth but invalidates an altered entry", async () => {
    await writeFile(path, user("unterminated"));
    const prior = await replayTailFromJsonl(path, 1);
    await appendFile(path, " \r");
    const whitespace = await replayTailFromJsonl(path, 1);
    expect(whitespace.fileGeneration).toBe(prior.fileGeneration);
    expect(textOf(whitespace)).toEqual(["unterminated"]);
    await appendFile(path, `not JSON\n${user("fresh")}\n`);
    const stale = await replayPageBeforeJsonl(path, 1, 1, prior.fileGeneration);
    expect(stale.items).toEqual([]);
    expect(stale.fileGeneration).not.toBe(prior.fileGeneration);
  });

  it("discards an oversized multibyte unterminated line and does not reread it on growth", async () => {
    const oversized = user("界".repeat(1_500_000));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(Buffer.byteLength(oversized)).toBeGreaterThan(4 * 1024 * 1024);
    await writeFile(path, `${user("before")}\n${oversized}`);
    const previous = await replayTailFromJsonl(path, 1);
    expect(textOf(previous)).toEqual(["before"]);
    expect(previous.totalEntries).toBe(1);
    await appendFile(path, `\n${user("after")}`);
    io.reads.length = 0;

    const current = await replayTailFromJsonl(path, 2);
    expect(textOf(current)).toEqual(["before", "after"]);
    expect(current.totalEntries).toBe(2);
    expect(bytes(path)).toBeLessThan(16 * 1024);
    expect(warn).toHaveBeenCalledTimes(1);
    expect((await searchInJsonl(path, "after")).matches[0].index).toBe(1);
  });
});
