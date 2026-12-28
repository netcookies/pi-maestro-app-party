import { describe, expect, it } from "vitest";
import { selectActiveAskWizard } from "../src/ask-wizard.js";
import { edgeReaderQuery, findReaderItem, findReaderRequestItem, isObservedReaderTail, isSessionDetailHydrated, parseReaderAnchor, readerAskTimeline, ReaderRequestGate, shouldFollowBottomAfterViewportResize, validReaderPage } from "../src/session-detail-state.js";

describe("session detail state", () => {
  it("keeps an exact-target snapshot hydrated while interaction state is transient", () => {
    expect(isSessionDetailHydrated({
      targetKey: "[\"session\",\"desktop\",\"/work\",\"generation\"]",
      targetProjectionReady: true,
      hasTimelineSnapshot: true,
    })).toBe(true);
  });

  it("does not treat an unresolved target or missing snapshot as hydrated", () => {
    expect(isSessionDetailHydrated({ targetProjectionReady: true, hasTimelineSnapshot: true })).toBe(false);
    expect(isSessionDetailHydrated({ targetKey: "target", targetProjectionReady: false, hasTimelineSnapshot: true })).toBe(false);
    expect(isSessionDetailHydrated({ targetKey: "target", targetProjectionReady: true, hasTimelineSnapshot: false })).toBe(false);
  });

  it("keeps the latest messages visible when the viewport shrinks while already at the bottom", () => {
    expect(shouldFollowBottomAfterViewportResize(700, 380, true)).toBe(true);
  });

  it("does not override a user's scroll position or react to initial/growing layouts", () => {
    expect(shouldFollowBottomAfterViewportResize(700, 380, false)).toBe(false);
    expect(shouldFollowBottomAfterViewportResize(0, 380, true)).toBe(false);
    expect(shouldFollowBottomAfterViewportResize(380, 700, true)).toBe(false);
    expect(shouldFollowBottomAfterViewportResize(380, 380, true)).toBe(false);
  });

  it("validates navigation against inclusive/exclusive raw boundaries, not projected row counts", () => {
    const metadata = { generation: "f1", start: 500, end: 900, totalEntries: 3_000 };
    const before = edgeReaderQuery(metadata, "before")!;
    const after = edgeReaderQuery(metadata, "after")!;
    expect(before.anchor).toEqual({ generation: "f1", index: 500 });
    expect(after.anchor).toEqual({ generation: "f1", index: 899 });
    expect(validReaderPage({ ...metadata, start: 300, end: 500, items: [] }, before)).toBe(true);
    expect(validReaderPage({ ...metadata, start: 900, end: 1100, items: [] }, after)).toBe(true);
    expect(validReaderPage({ ...metadata, start: 899, end: 1099, items: [] }, after)).toBe(false);
    expect(edgeReaderQuery({ ...metadata, start: 0 }, "before")).toBeUndefined();
    expect(edgeReaderQuery({ ...metadata, totalEntries: 900 }, "after")).toBeUndefined();
  });

  it("strictly matches an exact deep-link item even if another row shares its ordinal", () => {
    const anchor = { generation: "f", index: 70, itemId: "exact" };
    const row = { id: "other", kind: "assistant" as const, text: "Hello", createdAt: "", anchor: { ...anchor, itemId: "other" } };
    expect(parseReaderAnchor(JSON.stringify(anchor))).toEqual(anchor);
    for (const raw of ["70", "null", '{"generation":"f","index":-2}', '{"index":70}']) expect(parseReaderAnchor(raw)).toBeUndefined();
    expect(findReaderItem([row], anchor)).toBeUndefined();
    expect(findReaderItem([row], { ...anchor, itemId: undefined })).toBe(row);
    expect(validReaderPage({ generation: "f", start: 0, end: 300, totalEntries: 300, items: [row] }, { direction: "around", limit: 600, anchor })).toBe(false);
  });

  it("does not substitute another exact-target Ask or a substring Plan request", () => {
    const target = { sessionId: "s", endpointId: "e", normalizedCwd: "/x", processGeneration: "p" };
    const row = { id: "row", kind: "tool" as const, text: "plan:ab", createdAt: "", toolCallId: "call-42", toolArgs: { requestId: "plan:abc" } };
    expect(findReaderRequestItem([row], JSON.stringify(["s\u0000e\u0000/x\u0000p", "call-42"]), target)).toBe(row);
    expect(findReaderRequestItem([row], JSON.stringify(["s\u0000e\u0000/x\u0000other", "call-42"]), target)).toBeUndefined();
    expect(findReaderRequestItem([row], "plan:abc", target)).toBe(row);
    expect(findReaderRequestItem([row], "plan:ab", target)).toBeUndefined();
  });

  it("uses only the addressed Ask or its direct questions when the same session holds a different newer wizard", () => {
    const target = { sessionId: "s", endpointId: "e", normalizedCwd: "/x", processGeneration: "p" };
    const requestId = JSON.stringify(["s\u0000e\u0000/x\u0000p", "wanted-call"]);
    const direct = { id: requestId, sessionId: "s", method: "editor" as const };
    const call = (id: string, question: string) => ({
      id: `live-toolcall-${id}`, kind: "tool" as const, text: "", createdAt: "", toolName: "ask-user-question", toolCallId: id,
      toolArgs: { questions: [{ question }] },
    });
    const other = call("different-call", "Other question in the same session");
    const wanted = call("wanted-call", "Addressed question");
    expect(selectActiveAskWizard(readerAskTimeline([other], requestId, target), direct, new Set())).toBeNull();
    expect(selectActiveAskWizard(readerAskTimeline([wanted, other], requestId, target), direct, new Set())).toMatchObject({
      questions: [{ question: "Addressed question" }], dismissIds: [requestId, "wanted-call"],
    });
    expect(selectActiveAskWizard(readerAskTimeline([other], requestId, target), {
      ...direct, questions: [{ question: "Exact direct questions" }],
    }, new Set())).toMatchObject({ questions: [{ question: "Exact direct questions" }], dismissIds: [requestId] });
  });

  it("does not count near-bottom or offscreen content as read", () => {
    const metrics = { offset: 599, content: 1_000, viewport: 400, lastVisible: true, currentEnd: true };
    expect(isObservedReaderTail(metrics)).toBe(true);
    expect(isObservedReaderTail({ ...metrics, offset: 540 })).toBe(false);
    expect(isObservedReaderTail({ ...metrics, lastVisible: false })).toBe(false);
    expect(isObservedReaderTail({ ...metrics, currentEnd: false })).toBe(false);
    expect(isObservedReaderTail({ ...metrics, viewport: 0 })).toBe(false);
  });

  it("aborts superseded async work and prevents its finally from releasing the current ticket", () => {
    const requests = new ReaderRequestGate();
    const a = requests.begin();
    const b = requests.begin();
    expect(a.signal.aborted).toBe(true);
    a.finish();
    expect(b.isCurrent()).toBe(true);
    requests.cancel();
    expect(b.isCurrent()).toBe(false);
  });
});
