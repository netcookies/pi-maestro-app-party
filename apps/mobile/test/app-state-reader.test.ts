import { describe, expect, it } from "vitest";
import {
  sessionTargetKey,
  type HostEvent, type SessionState, type SessionTargetIdentity, type SessionWindow, type TimelineItem, type WindowQuery,
} from "@maestro-mobile/mobile-sdk/protocol";
import { createInitialState, reduceEvent, type AppState, type SessionWindowEvent } from "../src/app-state.js";
import { MAX_INACTIVE_TIMELINE_KEYS, MAX_LIVE_TIMELINE_ITEMS, MAX_READING_TIMELINE_ITEMS } from "../src/app-reader-state.js";
import { edgeReaderQuery } from "../src/session-detail-state.js";

const target: SessionTargetIdentity = { sessionId: "reader", endpointId: "desktop", normalizedCwd: "/work", processGeneration: "process-1" };
const sibling = { ...target, endpointId: "other-desktop", processGeneration: "process-2" };
const key = sessionTargetKey(target);
const generation = "file-1";
const session = (identity = target): SessionState => ({
  id: identity.sessionId, cwd: identity.normalizedCwd, sessionFile: "/work/session.jsonl", title: "阅读", runState: "idle",
  messageCount: 0, pendingMessageCount: 0, updatedAt: "",
});
const row = (id: string, text = id, kind: TimelineItem["kind"] = "assistant"): TimelineItem => ({ id, text, kind, createdAt: "" });
const anchored = (index: number, file = generation, id = `replay-assistant-${index}`): TimelineItem => ({
  ...row(id), anchor: { index, generation: file, itemId: id },
});
const page = (start: number, end: number, totalEntries: number, file = generation): SessionWindow => ({
  generation: file, start, end, totalEntries, items: Array.from({ length: end - start }, (_, i) => anchored(start + i, file)),
});
const snapshot = (state: AppState, { items, ...window }: SessionWindow, identity = target) => reduceEvent(state, {
  type: "__snapshot_load", target: identity, session: session(identity), items, window,
});
const mark = (state: AppState, mode: "follow" | "reading" = "follow", identity: SessionTargetIdentity | null = target) =>
  reduceEvent(state, { type: "__session_reader", target: identity, mode });
const windowEvent = (direction: WindowQuery["direction"], value: SessionWindow, identity = target): SessionWindowEvent => ({
  type: "__session_window", direction, page: value, target: identity,
});
const open = (start: number, end: number, totalEntries = end) => mark(snapshot(createInitialState(), page(start, end, totalEntries)));
const push = (item: TimelineItem, identity = target): HostEvent => ({
  type: "timeline_item", sessionId: identity.sessionId, target: identity, item, seq: 998_810,
});
const delta = (itemId: string, text: string, identity = target): HostEvent => ({
  type: "timeline_delta", sessionId: identity.sessionId, target: identity, itemId, delta: text, seq: 998_811,
});
const replay = (items: TimelineItem[]): HostEvent => ({ type: "timeline_snapshot", sessionId: target.sessionId, target, items, seq: 998_812 });

const bounds = (state: AppState) => state.sessionWindows.get(key)?.page;
const visible = (state: AppState) => state.sessionWindows.get(key)!.items;
const live = (state: AppState) => state.targetedTimelines.get(key)!;

describe("AppState 阅读窗口", () => {
  it("跟随时直接复用实时尾部；阅读时冻结范围并只修改命中的行", () => {
    const follow = open(600, 1000);
    expect(visible(follow)).toBe(live(follow));
    expect(bounds(follow)).toEqual({ generation, start: 600, end: 1000, totalEntries: 1000 });
    const reading = mark(follow, "reading");
    const frozen = reading.sessionWindows;
    const initial = visible(reading);
    const current = reduceEvent(reading, push(row("unpersisted", "流式")));
    expect(current.sessionWindows).toBe(frozen);
    expect(current.sessionAlerts).toBe(reading.sessionAlerts);
    expect(live(current)).toHaveLength(MAX_LIVE_TIMELINE_ITEMS);
    expect(live(current).at(-1)).toMatchObject({ id: "unpersisted" });
    expect(live(current).at(-1)?.anchor).toBeUndefined();
    expect(reduceEvent(current, delta("missing", "?"))).toBe(current);

    const changed = reduceEvent(current, delta(initial[270].id, " 增量"));
    expect(visible(changed)).not.toBe(initial);
    expect(bounds(changed)).toBe(bounds(reading));
    expect(visible(changed)[269]).toBe(initial[269]);
    expect(visible(changed)[271]).toBe(initial[271]);
    expect(visible(changed)[270]).toBe(live(changed)[269]);
    expect(visible(changed)[270]).toMatchObject({ text: `${initial[270].text} 增量`, anchor: initial[270].anchor });
    const covered = { ...anchored(650, generation, "late-covered"), text: "已覆盖位置的新行" };
    const duringRead = reduceEvent(changed, push(covered));
    expect(duringRead.sessionWindows).toBe(changed.sessionWindows);
    expect(live(duringRead)).toContain(covered);
    expect(visible(duringRead)).not.toContain(covered);
    expect(bounds(duringRead)).toBe(bounds(reading));
  });

  it("首次标记阅读但没有已加载内容时，推送不会占据视口，初始快照仍可建立范围", () => {
    const marked = mark(createInitialState(), "reading");
    const early = reduceEvent(marked, push(row("early-live")));
    expect(visible(early)).toBe(visible(marked));
    expect(live(early).map((item) => item.id)).toEqual(["early-live"]);
    const hydrating = snapshot(early, page(10, 20, 20));
    expect(hydrating.sessionWindows.get(key)?.mode).toBe("reading");
    expect(bounds(hydrating)).toEqual({ generation, start: 10, end: 20, totalEntries: 20 });
  });

  it("around 替换千页会话的可见区间，前后页只合并相连区间并裁掉相反边", () => {
    const initial = open(999_600, 1_000_000);
    const around = reduceEvent(initial, windowEvent("around", page(500_000, 500_600, 1_000_000)));
    expect(around.sessionWindows.get(key)?.mode).toBe("reading");
    expect(live(around)).toBe(live(initial));
    expect(visible(around)).toHaveLength(MAX_READING_TIMELINE_ITEMS);
    const before = reduceEvent(around, windowEvent("before", page(499_820, 500_020, 1_000_000)));
    expect(bounds(before)).toEqual({ generation, start: 499_820, end: 500_420, totalEntries: 1_000_000 });
    expect(visible(before)).toHaveLength(MAX_READING_TIMELINE_ITEMS);
    expect(visible(before)[180]).toBe(visible(around)[0]);
    expect(visible(before).at(-1)?.anchor?.index).toBe(500_419);
    const gap = windowEvent("after", page(500_421, 500_620, 1_000_000));
    expect(reduceEvent(before, gap)).toBe(before);
    const after = reduceEvent(before, windowEvent("after", page(500_400, 500_600, 1_000_003)));
    expect(bounds(after)).toEqual({ generation, start: 500_000, end: 500_600, totalEntries: 1_000_003 });
    expect(visible(after)).toHaveLength(MAX_READING_TIMELINE_ITEMS);
    expect(visible(after)[0]).toBe(visible(around)[0]);
    expect(visible(after).at(-1)?.anchor?.index).toBe(500_599);
    expect(live(after)).toBe(live(initial));
  });

  it("按原始界线处理空页与同序位多行，重复锚点不生成第二行", () => {
    const first = anchored(12);
    const tool = { ...anchored(12, generation, "replay-tool-12"), kind: "tool" as const };
    const duplicateByAnchor = { ...tool, id: "别名" };
    const initial = open(100, 101);
    const around = reduceEvent(initial, windowEvent("around", {
      generation, start: 10, end: 20, totalEntries: 101, items: [first, tool, tool, duplicateByAnchor],
    }));
    expect(visible(around)).toEqual([first, tool]);
    const emptyBefore = reduceEvent(around, windowEvent("before", { generation, start: 0, end: 10, totalEntries: 101, items: [] }));
    expect(bounds(emptyBefore)).toEqual({ generation, start: 0, end: 20, totalEntries: 101 });
    expect(visible(emptyBefore)).toEqual([first, tool]);
    const after = reduceEvent(emptyBefore, windowEvent("after", { generation, start: 20, end: 28, totalEntries: 101, items: [anchored(25)] }));
    expect(bounds(after)).toEqual({ generation, start: 0, end: 28, totalEntries: 101 });
    expect(visible(after).map((item) => item.anchor?.index)).toEqual([12, 12, 25]);
  });

  it.each(["snapshot", "latest", "replay", "push"] as const)("裁剪实时 %s 时整序位淘汰，向前翻页可恢复完整记录", (source) => {
    const first = anchored(600);
    const tool = { ...anchored(600, generation, "replay-toolcall-600"), kind: "tool" as const };
    const multi = (end: number) => {
      const value = page(600, end, end);
      return { ...value, items: [first, tool, ...value.items.slice(1)] };
    };
    const empty = createInitialState();
    let state = mark(snapshot(empty, multi(source === "snapshot" ? 1_000 : 999)));
    if (source === "latest") state = reduceEvent(state, windowEvent("latest", page(601, 1_000, 1_000)));
    if (source === "replay") state = reduceEvent(state, replay([anchored(999)]));
    if (source === "push") state = reduceEvent(state, push(row("tail-assistant-new")));

    expect(visible(state)).toBe(live(state));
    expect(live(state).length).toBeLessThanOrEqual(MAX_LIVE_TIMELINE_ITEMS);
    expect(live(state).some((item) => item.anchor?.index === 600)).toBe(false);
    const current = bounds(state)!;
    const before = edgeReaderQuery(current, "before")!;
    expect(before.anchor).toEqual({ generation, index: 601 });
    const earlier = page(401, before.anchor!.index, current.totalEntries);
    const recovered = reduceEvent(state, windowEvent("before", { ...earlier, items: [...earlier.items, tool] }));
    expect(visible(recovered).filter((item) => item.anchor?.index === 600)).toEqual([first, tool]);
    expect(visible(recovered).length).toBeLessThanOrEqual(MAX_READING_TIMELINE_ITEMS);
  });

  it("原始页产生千行时仍限制可见尺寸并保留精确命中", () => {
    const dense = (start: number, end: number) => page(start, end, 2_000).items.flatMap(({ anchor }) =>
      Array.from({ length: 5 }, (_, i) => anchored(anchor!.index, generation, `row-${anchor!.index}-${i}`)));
    const initial = open(1_800, 2_000);
    const around = reduceEvent(initial, windowEvent("around", page(200, 400, 2_000)));
    const older = reduceEvent(around, windowEvent("before", { generation, start: 0, end: 200, totalEntries: 2_000, items: dense(0, 200) }));
    expect(visible(older)).toHaveLength(MAX_READING_TIMELINE_ITEMS);
    expect(bounds(older)).toEqual({ generation, start: 0, end: 120, totalEntries: 2_000 });
    expect(visible(older).slice(0, 5).map((item) => item.anchor?.index)).toEqual([0, 0, 0, 0, 0]);
    const newer = reduceEvent(older, windowEvent("after", { generation, start: 120, end: 320, totalEntries: 2_000, items: dense(120, 320) }));
    expect(visible(newer)).toHaveLength(MAX_READING_TIMELINE_ITEMS);
    expect(bounds(newer)).toEqual({ generation, start: 200, end: 320, totalEntries: 2_000 });
    const exact = anchored(2, generation, "row-2-4").anchor;
    const focused = reduceEvent(newer, {
      ...windowEvent("around", { generation, start: 0, end: 600, totalEntries: 2_000, items: dense(0, 600) }), anchor: exact,
    });
    expect(visible(focused).length).toBeLessThanOrEqual(MAX_READING_TIMELINE_ITEMS);
    expect(visible(focused).find((item) => item.id === exact?.itemId)?.anchor).toEqual(exact);
  });

  it("同文本不同稳定 ID 均保留；精确更新继承锚点与工具截断标记", () => {
    const preview = { ...anchored(16, generation, "replay-tool-16"), kind: "tool" as const, text: "预览", bodyTruncated: true };
    const result = { ...page(16, 17, 17), items: [preview] };
    const reading = mark(snapshot(createInitialState(), result), "reading");
    const plainTool = { ...row(preview.id, "预览超长正文", "tool"), status: "completed" as const };
    const modified = reduceEvent(reading, push(plainTool));
    expect(visible(modified)[0]).toBe(live(modified)[0]);
    expect(visible(modified)[0]).toMatchObject({ anchor: preview.anchor, bodyTruncated: true, text: "预览", status: "completed" });
    const first = row("user-a", "同一条文本", "user");
    const second = row("user-b", first.text, "user");
    let state = reduceEvent(modified, { type: "__event_batch", events: [push(first), push(second), push({ ...second })] });
    expect(live(state).slice(1)).toEqual([first, second]);
    expect(visible(state)).toBe(visible(modified));
    state = reduceEvent(state, push({ ...plainTool, text: "已知完整正文", bodyTruncated: false }));
    expect(visible(state)[0]).toMatchObject({ anchor: preview.anchor, bodyTruncated: false, text: "已知完整正文" });
  });

  it("短重放只更新命中的稳定行；旧重放不会覆盖移动中的 400 行实时尾部", () => {
    let state = open(400, 800);
    const old = live(state);
    const reloaded = old.slice(180, 260).map(({ anchor: _anchor, ...item }) => ({ ...item }));
    state = reduceEvent(state, replay(reloaded));
    expect(live(state)).toBe(old);
    expect(live(state)[259].anchor).toBe(old[259].anchor);
    const disjoint = Array.from({ length: 80 }, (_, i) => row(`replay-assistant-${i}`));
    state = reduceEvent(state, replay(disjoint));
    expect(live(state)).toBe(old);

    state = reduceEvent(state, { type: "__event_batch", events: Array.from({ length: 410 }, (_, i) => push(row(`replay-assistant-${800 + i}`))) });
    const moved = live(state);
    expect(moved[0].id).toBe("replay-assistant-810");
    expect(moved.at(-1)?.id).toBe("replay-assistant-1209");
    state = reduceEvent(state, replay(reloaded));
    expect(live(state)).toBe(moved);
    expect(live(state).every(({ anchor }) => !anchor)).toBe(true);
  });

  it("latest 归位仍保留请求在途时的新推送，只有 Host 的确切行才补到锚点", () => {
    const initial = mark(open(600, 1000), "reading");
    const persisted = row("replay-assistant-1000", "已收到更新");
    const draft = row("live-draft", "仍在推送");
    const pushed = reduceEvent(initial, { type: "__event_batch", events: [push(persisted), push(draft)] });
    const latest = reduceEvent(pushed, windowEvent("latest", page(601, 1001, 1001)));
    expect(latest.sessionWindows.get(key)?.mode).toBe("follow");
    expect(visible(latest)).toBe(live(latest));
    expect(live(latest)).toHaveLength(MAX_LIVE_TIMELINE_ITEMS);
    expect(live(latest).slice(-2)).toMatchObject([{ ...persisted, anchor: { generation, index: 1000, itemId: persisted.id } }, draft]);
    expect(live(latest).at(-1)).toBe(draft);
    expect(draft.anchor).toBeUndefined();
    expect(bounds(latest)).toEqual({ generation, start: 602, end: 1001, totalEntries: 1001 });
  });

  it("首个权威快照一对一消除已覆盖的 watcher 回显，保留水位后的相同问题", () => {
    const createdAt = "2026-10-01T00:00:00.000Z";
    const question = { ...row("tail-user-1", "相同问题", "user"), createdAt };
    const answer = { ...row("tail-assistant-2", "回答"), createdAt };
    const later = { ...question, id: "tail-user-3" };
    const pushed = reduceEvent(reduceEvent(createInitialState(), { ...push(question), seq: 1 }), { ...push(answer), seq: 2 });
    const { items, ...window } = page(48, 50, 50);
    const persistedQuestion = { ...anchored(48, generation, "replay-user-48"), kind: question.kind, text: question.text, createdAt };
    const persistedAnswer = { ...items[1], text: answer.text, createdAt };
    const persisted = [persistedQuestion, persistedAnswer];
    const opened = reduceEvent(pushed, {
      type: "__snapshot_transaction",
      snapshot: { type: "__snapshot_load", target, session: session(), items: persisted, window, wireSeq: 3 },
      events: [{ ...push(later), seq: 3 }],
    });
    expect(live(opened)).toEqual([...persisted, later]);
    expect(live(snapshot(opened, { ...window, items: persisted }))).toEqual([...persisted, later]);
  });

  it("持久文件出现同一消息后只取代对应的 watcher 回显，不抢先合并相同文本的下一条", () => {
    const time = "2026-10-01T00:00:00.000Z";
    const initial = open(10, 80);
    const a = { ...row("tail-user-1", "相同问题", "user"), createdAt: time };
    const b = { ...a, id: "tail-user-2" };
    const persisted = (i: number) => ({ ...anchored(i, generation, `replay-user-${i}`), text: a.text, createdAt: time, kind: "user" as const });
    const pushed = reduceEvent(reduceEvent(initial, push(a)), push(b));
    const one = snapshot(pushed, { ...page(10, 81, 81), items: [persisted(80)] });
    expect(live(one).slice(-2).map((item) => item.id)).toEqual(["replay-user-80", "tail-user-2"]);
    expect(live(one).at(-1)?.anchor).toBeUndefined();
    const second = snapshot(one, { ...page(10, 82, 82), items: [persisted(80), persisted(81)] });
    expect(live(second).slice(-2).map((item) => item.id)).toEqual(["replay-user-80", "replay-user-81"]);
  });

  it("已截断工具不被 delta 扩大；有变化的无锚点重放需要重新验证文件", () => {
    const tool = { ...anchored(19, generation, "replay-tool-19"), kind: "tool" as const, text: "预览", bodyTruncated: true };
    const state = mark(snapshot(createInitialState(), { ...page(10, 20, 20), items: [tool] }), "reading");
    expect(reduceEvent(state, delta(tool.id, "全文追加"))).toBe(state);
    const changedReplay = reduceEvent(state, replay([{ ...tool, anchor: undefined, text: "内容变更" }]));
    expect(changedReplay.sessionFileWindows.get(key)?.unverifiedReplaySeq).toBe(998_812);
    expect(changedReplay.sessionWindows.get(key)?.mode).toBe("reading");
  });

  it.each(["disjoint", "empty"])("未改变窗口引用的 %s Compact 重放仍请求权威复核", (kind) => {
    const state = open(600, 1_000);
    const entries = kind === "empty" ? 0 : 20;
    const compact = replay(Array.from({ length: entries }, (_, i) => row(`replay-assistant-${i}`)));
    const suspect = reduceEvent(state, compact);
    expect(live(suspect)).toBe(live(state));
    expect(visible(suspect)).toBe(visible(state));
    expect(suspect.sessionFileWindows.get(key)?.unverifiedReplaySeq).toBe(compact.seq);
    expect(reduceEvent(suspect, compact)).toBe(suspect);

    const authoritative = page(0, entries, entries, "compacted");
    const verified = snapshot(suspect, authoritative);
    expect(verified.sessionFileWindows.get(key)).toMatchObject({ generation: "compacted", retired: [generation] });
    expect(live(verified)).toEqual(authoritative.items);
  });

  it("工具终态不会被较早的重放重新变成待处理交互", () => {
    const tool = { ...anchored(19, generation, "replay-ask-id"), kind: "tool" as const, toolName: "ask", status: "running" as const };
    const window = { generation, start: 19, end: 20, totalEntries: 20, items: [tool] };
    const reading = mark(snapshot(createInitialState(), window), "reading");
    const completed = { ...tool, status: "completed" as const };
    const state = reduceEvent(reading, windowEvent("latest", { ...window, items: [completed] }));
    expect(live(state)[0].status).toBe("completed");
    const { anchor: _anchor, ...earlier } = tool;
    const replayed = reduceEvent(state, replay([earlier]));
    expect(live(replayed)).toBe(live(state));
    expect(visible(replayed)).toBe(visible(state));
    expect(replayed.sessionFileWindows.get(key)?.unverifiedReplaySeq).toBe(998_812);
  });

  it("批量增量保留终态屏障、同会话兄弟隔离与不变行的引用", () => {
    const all = open(600, 1000);
    const same = anchored(999).id;
    const old = reduceEvent(mark(all, "reading"), push(row(same, "兄弟"), sibling));
    const unchanged = visible(old)[100];
    const events = [
      ...Array.from({ length: 80 }, () => [delta(same, "+"), delta(same, "*", sibling), delta(anchored(950).id, "z")]).flat(),
      push(row(same, "终态")), delta(same, "!"), delta("不存在", "ignored"),
    ];
    const result = reduceEvent(old, { type: "__event_batch", events });
    const sequential = events.reduce((state, event) => reduceEvent(state, event), old);
    expect(result).toEqual(sequential);
    expect(visible(result).at(-1)?.text).toBe("终态!");
    expect(visible(result)[100]).toBe(unchanged);
    expect(result.sessionAlerts).toBe(old.sessionAlerts);
    expect(result.targetedTimelines.get(sessionTargetKey(sibling))?.[0].text).toBe(`兄弟${"*".repeat(80)}`);
  });

  it("历史阅读保留视口引用，实时错误和恢复只更新尾部及精确提醒", () => {
    const nearTail = open(700, 1100);
    const old = reduceEvent(nearTail, windowEvent("around", page(40, 640, 1100)));
    const snapshotOfReading = old.sessionWindows.get(key);
    const failed = reduceEvent(old, { type: "session_error", target, sessionId: target.sessionId, seq: 5,
      error: { code: "failed", message: "失败", source: "provider" } });
    expect(failed.sessionWindows.get(key)).toBe(snapshotOfReading);
    expect(failed.sessionAlerts.get(key)).toEqual({ code: "failed", message: "失败" });
    expect(live(failed).at(-1)?.id).toBe("session-error-5");
    const resumed = reduceEvent(failed, push(row("live-ok", "恢复")));
    expect(resumed.sessionWindows.get(key)).toBe(snapshotOfReading);
    expect(resumed.sessionAlerts.has(key)).toBe(false);
    const newerSnapshot = snapshot(resumed, page(1020, 1100, 1100));
    expect(newerSnapshot.sessionWindows.get(key)).toBe(snapshotOfReading);
    expect(live(newerSnapshot)).toContain(live(resumed).at(-1));
  });

  it("会话列表默认目标不能接纳页面；释放、重连和同身份重新打开会隔离迟到结果", () => {
    const selectedBySnapshot = snapshot(createInitialState(), page(100, 500, 500));
    const request = windowEvent("around", page(0, 100, 500));
    expect(reduceEvent(selectedBySnapshot, request)).toBe(selectedBySnapshot);
    const reading = reduceEvent(mark(selectedBySnapshot), request);
    expect(reduceEvent(reading, windowEvent("around", page(0, 100, 500), sibling))).toBe(reading);
    const switched = mark(reading, "follow", sibling);
    expect(reduceEvent(switched, request)).toBe(switched);
    expect(switched.sessionWindows.get(key)?.mode).toBe("follow");
    expect(visible(switched)).toBe(live(switched));
    const released = mark(reading, "reading", null);
    expect(reduceEvent(released, request)).toBe(released);
    const reset = reduceEvent(reading, { type: "__connection_reset", connectionGeneration: 1 });
    expect(reset.activeSessionReaderKey).toBeNull();
    expect(reset.sessionWindows.size + reset.sessionFileWindows.size + reset.targetedTimelines.size + reset.sessionHistory.size).toBe(0);
    expect(reduceEvent(reset, request)).toBe(reset);
    const reopened = mark(reset, "reading");
    expect(reduceEvent(reopened, { ...request, connectionGeneration: 0 })).toBe(reopened);
    const restored = reduceEvent(reopened, { ...request, connectionGeneration: 1 });
    expect(bounds(restored)).toEqual({ generation, start: 0, end: 100, totalEntries: 500 });
    expect(visible(restored)).toContainEqual(anchored(20));
    expect(live(restored)).toHaveLength(0);
  });

  it("确切文件代次更新后丢弃旧页面、旧推送和过期快照事务", () => {
    const past = open(100, 500);
    const reading = reduceEvent(past, windowEvent("before", page(0, 100, 500)));
    const newFile = "rewritten";
    const resized = reduceEvent(reading, windowEvent("latest", page(0, 80, 80, newFile)));
    expect(resized.sessionWindows.get(key)?.mode).toBe("follow");
    expect(live(resized).every((item) => item.anchor?.generation === newFile)).toBe(true);
    for (const direction of ["around", "before", "after", "latest"] as const) {
      expect(reduceEvent(resized, windowEvent(direction, page(0, 80, 80)))).toBe(resized);
    }
    expect(reduceEvent(resized, push(anchored(10)))).toBe(resized);
    const { items, ...window } = page(0, 3, 3);
    const transaction = {
      type: "__snapshot_transaction" as const,
      snapshot: { type: "__snapshot_load" as const, session: session(), target, window, items },
      events: [delta(anchored(0).id, "不该重放")],
    };
    expect(reduceEvent(resized, transaction)).toBe(resized);
    const reset = mark(reduceEvent(resized, { type: "__connection_reset", connectionGeneration: 2 }));
    expect(reduceEvent(reset, { ...transaction, snapshot: { ...transaction.snapshot, connectionGeneration: 1 } })).toBe(reset);
  });

  it("限制后台精确目标缓存数量，阅读大页只属于当前窗口", () => {
    let state = reduceEvent(open(801, 1201), windowEvent("around", page(0, 600, 1201)));
    const retained = state.sessionWindows.get(key);
    for (let i = 0; i < MAX_INACTIVE_TIMELINE_KEYS + 9; i++) {
      const inactive = { ...target, sessionId: `inactive-${i}` };
      state = snapshot(state, page(0, 500, 500), inactive);
      expect(reduceEvent(state, windowEvent("around", page(0, 500, 500), inactive))).toBe(state);
    }
    expect(state.sessionWindows.get(key)).toBe(retained);
    expect(state.sessionWindows.size).toBe(MAX_INACTIVE_TIMELINE_KEYS + 1);
    expect(state.targetedTimelines.size).toBe(state.sessionWindows.size);
    expect(state.sessionFileWindows.size).toBe(state.sessionWindows.size);
    expect(state.sessionHistory.size).toBe(state.sessionWindows.size);
    const evicted = { ...target, sessionId: "inactive-0" };
    expect(state.sessionHistory.has(sessionTargetKey(evicted))).toBe(false);
    for (const [cachedKey, view] of state.sessionWindows) {
      if (cachedKey !== key) expect(view.items).toBe(state.targetedTimelines.get(cachedKey));
      expect(state.targetedTimelines.get(cachedKey)!.length).toBeLessThanOrEqual(MAX_LIVE_TIMELINE_ITEMS);
    }
    state = mark(state, "follow", null);
    expect(state.sessionWindows.size).toBe(MAX_INACTIVE_TIMELINE_KEYS);
    expect(visible(state)).toBe(live(state));
    expect(state.sessionWindows.get(key)?.mode).toBe("follow");
  });

  it("旧 Host 分页有界，离开旧游标后可重新加载且实时尾部不混入旧行", () => {
    const tail = Array.from({ length: 400 }, (_, i) => row(`legacy-tail-${i}`));
    let state = mark(reduceEvent(createInitialState(), { type: "__snapshot_load", session: session(), items: tail, target, hasMoreHistory: true }));
    const before = live(state);
    for (let i = 0; i < 4; i++) {
      const rows = Array.from({ length: 200 }, (_, j) => row(`legacy-old-${i}-${j}`));
      state = reduceEvent(state, { type: "__history_prepend", sessionId: target.sessionId, target, seq: 0, items: [rows[0], ...rows], hasMore: i < 3 });
      expect(visible(state)[0]).toBe(rows[0]);
      expect(visible(state).filter((item) => item.id === rows[0].id)).toHaveLength(1);
    }
    expect(bounds(state)).toBeUndefined();
    expect(visible(state)).toHaveLength(MAX_READING_TIMELINE_ITEMS);
    expect(live(state)).toBe(before);
    expect(state.sessionHistory.get(key)?.hasMore).toBe(false);
    const released = mark(state, "follow", null);
    expect(visible(released)).toBe(live(released));
    expect(released.sessionHistory.has(key)).toBe(false);
    const reloaded = reduceEvent(mark(released), { type: "__snapshot_load", session: session(), target, items: tail, hasMoreHistory: true });
    expect(reloaded.sessionHistory.get(key)?.hasMore).toBe(true);
    expect(visible(reloaded)).toBe(live(reloaded));
  });
});
