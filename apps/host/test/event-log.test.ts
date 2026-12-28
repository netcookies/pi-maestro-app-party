import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { EventLog } from "../src/event-log.js";
import type { HostEvent } from "@maestro-mobile/shared";

function makeEvent(overrides: Partial<HostEvent> = {}): HostEvent {
  return { type: "host_status", status: "idle", seq: 0, ...overrides } as HostEvent;
}

describe("EventLog", () => {
  let log: EventLog;

  beforeEach(() => {
    log = new EventLog(100);
  });

  it("starts at seq 1", () => {
    expect(log.nextSequence).toBe(1);
  });

  it("increments seq on each record", () => {
    const e1 = log.record(makeEvent({ type: "host_status", status: "a" }));
    expect(e1.seq).toBe(1);
    const e2 = log.record(makeEvent({ type: "host_status", status: "b" }));
    expect(e2.seq).toBe(2);
  });

  it("eventsSince returns only newer events", () => {
    log.record(makeEvent({ type: "host_status", status: "a" }));
    log.record(makeEvent({ type: "host_status", status: "b" }));
    const after = log.eventsSince(1);
    expect(after).toHaveLength(1);
    expect(after[0].seq).toBe(2);
  });

  it("eventsSince returns empty for latest seq", () => {
    log.record(makeEvent());
    expect(log.eventsSince(2)).toHaveLength(0);
  });

  it("returns only notifications with a bounded cursor, including gaps and instance changes", () => {
    const log = new EventLog(4);
    const notify = (id: string) => log.record({ type: "notification_event", kind: "agent_settled", sessionId: "s", title: "settled", body: "ok", eventId: id, dedupeKey: id, occurredAt: "now" });
    notify("a");
    log.record({ type: "host_status", status: "connected" });
    notify("b"); notify("c"); notify("d");
    const page = log.notificationHistory("host", 0, "host", 2);
    expect(page).toMatchObject({ through: 4, gap: true, hasMore: true, events: [{ eventId: "b" }, { eventId: "c" }] });
    expect(log.notificationHistory("host", page.through, "host")).toMatchObject({ through: 5, gap: false, hasMore: false, events: [{ eventId: "d" }] });
    expect(log.notificationHistory("host", 999, "old")).toMatchObject({ gap: true, through: 5 });
  });

  it("resolves a live tool chunk only for the exact target while retained", () => {
    const target = { sessionId: "s", endpointId: "desktop", normalizedCwd: "/work", processGeneration: "a" };
    const item = { id: "live-tool-1", kind: "tool" as const, text: "abc".repeat(20_000), createdAt: "now" };
    const event = log.record({ type: "timeline_item", target, item, sessionId: "s" });
    const anchor = { generation: "live:instance", index: event.seq, itemId: item.id };
    const first = log.toolBody(target, anchor, 0);
    expect(first.text).toHaveLength(24 * 1024);
    expect(log.toolBody(target, anchor, first.nextOffset!).text).toBe(item.text.slice(24 * 1024, 48 * 1024));
    expect(() => log.toolBody({ ...target, processGeneration: "b" }, anchor, 0)).toThrow("history_changed");
    for (let i = 0; i < 100; i++) log.record({ type: "host_status", status: "online" });
    expect(() => log.toolBody(target, anchor, 0)).toThrow("history_changed");
  });

  it("limits retained bytes as well as entry count", () => {
    const smallLog = new EventLog(100, 100);
    smallLog.record(makeEvent({ type: "host_status", status: "a".repeat(70) }));
    smallLog.record(makeEvent({ type: "host_status", status: "b" }));
    expect(smallLog.all).toHaveLength(1);
    expect(smallLog.all[0].status).toBe("b");
  });

  it("does not retain one event larger than the byte budget", () => {
    const smallLog = new EventLog(100, 10);
    const event = smallLog.record(makeEvent({ type: "host_status", status: "large" }));
    expect(event.seq).toBe(1);
    expect(smallLog.all).toEqual([]);
    expect(smallLog.nextSequence).toBe(2);
  });
});
