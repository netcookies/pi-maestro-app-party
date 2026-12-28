import { describe, expect, it } from "vitest";
import { isClientCommand, isHostEvent, isTimelineItem } from "../src/protocol.js";

const target = { sessionId: "s", endpointId: "e", normalizedCwd: "/work", processGeneration: "1" };
const anchor = { index: 11, generation: "g1", itemId: "tool-11" };
const latest = { type: "read_session_window", target, sessionId: "s", direction: "latest", limit: 80 };

describe("bounded reading contract", () => {
  it("requires an exact matching target, generation and bounded windows", () => {
    expect(isClientCommand(latest)).toBe(true);
    for (const direction of ["before", "after", "around"]) {
      expect(isClientCommand({ ...latest, direction, anchor })).toBe(true);
      expect(isClientCommand({ ...latest, direction })).toBe(false);
    }
    for (const patch of [{ target: undefined }, { sessionId: "other" }, { limit: 0 }, { limit: 501 }, { limit: 1.3 }, { direction: "unknown" }, { anchor }]) {
      expect(isClientCommand({ ...latest, ...patch })).toBe(false);
    }
    const read = { type: "read_tool_body", sessionId: "s", target, anchor, offset: 0 };
    expect(isClientCommand(read)).toBe(true);
    expect(isClientCommand({ ...read, anchor: { index: 11, generation: "g1" } })).toBe(false);
    expect(isClientCommand({ ...read, offset: -1 })).toBe(false);
  });
  it("accepts scoped search and bounded notification recovery only", () => {
    expect(isClientCommand({ type: "search_project_history", cwd: "/work", keyword: "needle" })).toBe(true);
    expect(isClientCommand({ type: "search_project_history", cwd: "/work", keyword: "  " })).toBe(false);
    expect(isClientCommand({ type: "search_project_history", cwd: "/work", keyword: "x".repeat(501) })).toBe(false);
    expect(isClientCommand({ type: "get_notification_history", after: 3, instanceId: "host" })).toBe(true);
    expect(isClientCommand({ type: "get_notification_history", after: -1 })).toBe(false);
    expect(isTimelineItem({ id: "a", text: "x", createdAt: "now", kind: "tool", anchor: { index: -1 } })).toBe(false);
    expect(isHostEvent({ type: "session_summary_updated", target, revision: 1, seq: 3, patch: { lastMessage: "preview", lastUserMessageAt: "now" } })).toBe(true);
    expect(isHostEvent({ type: "session_summary_updated", target, revision: 1, seq: 4, patch: { messageCount: 3, lastMessage: "x".repeat(257) } })).toBe(false);
  });
});
