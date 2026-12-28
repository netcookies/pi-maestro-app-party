import React from "react";
import TestRenderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolBodyPage } from "@maestro-mobile/mobile-sdk/protocol";
import { CollapsibleTool, localToolBodyPage } from "../src/components/CollapsibleTool";

vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator", Modal: "Modal", ScrollView: "ScrollView", Text: "Text", TouchableOpacity: "Button", View: "View",
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock("../src/theme", () => ({ useTheme: () => ({ theme: {} }) }));
vi.mock("../src/i18n", () => ({ useI18n: () => ({ lang: "en", t: { tool: "Tool", error: "Error", expand: "Expand", collapse: "Collapse", close: "Close", toolOutputFullscreen: "Full screen" } }) }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const mounted: ReactTestRenderer[] = [];
const anchor = { generation: "a", index: 3, itemId: "tool-3" };

async function mount(element: React.ReactElement) {
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = TestRenderer.create(element); });
  mounted.push(renderer);
  return renderer;
}

async function press(view: ReactTestRenderer, label: string) {
  const button = view.root.findAll((node) => node.type === ("Button" as never) && node.props.accessibilityLabel === label)[0];
  expect(button, label).toBeDefined();
  await act(async () => { button.props.onPress(); });
}

afterEach(async () => { await act(async () => { mounted.splice(0).forEach((renderer) => renderer.unmount()); }); });

describe("paged tool output", () => {
  it("does not fetch collapsed previews; loads bounded pages, retries, and shares the page with full screen", async () => {
    const loader = vi.fn().mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce({ text: "first", nextOffset: 5 }).mockResolvedValueOnce({ text: "second" });
    const view = await mount(<CollapsibleTool toolName="read" text="preview" anchor={anchor} bodyTruncated loadBody={loader} />);
    expect(loader).not.toHaveBeenCalled();
    await press(view, "Tool read, Expand");
    expect(loader).toHaveBeenCalledWith(anchor, 0, expect.any(AbortSignal));
    expect(JSON.stringify(view.toJSON())).toContain("Couldn’t load");
    await press(view, "Retry");
    expect(JSON.stringify(view.toJSON())).toContain("first");
    await press(view, "Full screen");
    expect(loader).toHaveBeenCalledTimes(2);
    await press(view, "Next output page");
    expect(loader).toHaveBeenLastCalledWith(anchor, 5, expect.any(AbortSignal));
    expect(JSON.stringify(view.toJSON())).toContain("second");
    expect(JSON.stringify(view.toJSON())).not.toContain('"first"');
  });

  it("aborts an open page when collapsed or changed and never renders its stale result", async () => {
    let returnOld!: (value: ToolBodyPage) => void;
    const loader = vi.fn().mockReturnValueOnce(new Promise<ToolBodyPage>((resolve) => { returnOld = resolve; }))
      .mockResolvedValue({ text: "fresh" });
    const view = await mount(<CollapsibleTool toolName="read" text="preview" anchor={anchor} bodyTruncated loadBody={loader} />);
    await press(view, "Tool read, Expand");
    const oldSignal = loader.mock.calls[0]?.[2];
    await act(async () => { view.update(<CollapsibleTool toolName="read" text="new preview" anchor={{ ...anchor, generation: "b" }} bodyTruncated loadBody={loader} />); });
    expect(oldSignal?.aborted).toBe(true);
    await act(async () => { returnOld({ text: "old file" }); });
    expect(JSON.stringify(view.toJSON())).toContain("fresh");
    expect(JSON.stringify(view.toJSON())).not.toContain("old file");
    await press(view, "Tool read, Collapse");
    expect(JSON.stringify(view.toJSON())).not.toContain("fresh");
  });

  it("bounds even a legacy full body without splitting a UTF-16 surrogate pair", () => {
    const text = `${"x".repeat(24 * 1024 - 1)}🚀tail`;
    const first = localToolBodyPage(text, 0);
    expect(first.text).toHaveLength(24 * 1024 - 1);
    expect(first.nextOffset).toBe(first.text.length);
    expect(localToolBodyPage(text, first.nextOffset!).text).toBe("🚀tail");
  });
});
