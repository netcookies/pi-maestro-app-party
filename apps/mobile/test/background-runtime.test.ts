import { createRequire, Module } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

import { beginGracePeriod, endGracePeriod, startBackgroundGuard, startBackgroundService, stopBackgroundService } from "../src/background-runtime";

const STOP_EVENT = "MaestroBackgroundGuardStopped";
const nodeRequire = createRequire(import.meta.url);
const runtimePath = nodeRequire.resolve("react-native");
const originalRuntime = nodeRequire.cache[runtimePath];

type StopListener = (id: unknown) => void;

function installRuntime(os = "android", legacyOnly = false) {
  const listeners = new Set<StopListener>();
  const addListener = vi.fn((_event: string, listener: StopListener) => {
    listeners.add(listener);
    return { remove: () => listeners.delete(listener) };
  });
  const legacy = {
    startBackgroundService: vi.fn(async (_url: string, _token?: string) => {}),
    stopBackgroundService: vi.fn(async () => {}),
    beginGracePeriod: vi.fn(async (_name: string) => {}),
    endGracePeriod: vi.fn(async () => {}),
  };
  const native = {
    startBackgroundGuard: vi.fn(async (_id: string) => {}),
    stopBackgroundGuard: vi.fn(async (_id: string) => {}),
  };
  // 保留生产代码的懒 require，在 Node 测试里不载入 RN 的 Flow 源码。
  const runtime = new Module(runtimePath);
  runtime.exports = {
    Platform: { OS: os },
    NativeModules: { MaestroBackgroundRuntime: legacyOnly ? legacy : { ...legacy, ...native } },
    DeviceEventEmitter: { addListener },
  };
  runtime.loaded = true;
  nodeRequire.cache[runtimePath] = runtime;
  return { listeners, addListener, legacy, native };
}

afterEach(() => {
  if (originalRuntime) nodeRequire.cache[runtimePath] = originalRuntime;
  else delete nodeRequire.cache[runtimePath];
});

describe("Android 后台保活桥接", () => {
  it("旧原生不允许把 Host URL 或 Token 传给旧 socket，保活降级为无操作", async () => {
    const { legacy, addListener } = installRuntime("android", true);
    await startBackgroundService("wss://example.test", "example-token");
    expect(legacy.startBackgroundService).not.toHaveBeenCalled();

    const onStop = vi.fn();
    const cleanup = await startBackgroundGuard(onStop);
    cleanup();
    expect(addListener).not.toHaveBeenCalled();
    expect(legacy.stopBackgroundService).not.toHaveBeenCalled();
    expect(onStop).not.toHaveBeenCalled();
  });

  it("先监听再启动无凭证的保活，且只响应本次手动停止一次", async () => {
    const { listeners, addListener, legacy, native } = installRuntime();
    const onStop = vi.fn();
    native.startBackgroundGuard.mockImplementationOnce(async (id) => {
      expect(addListener).toHaveBeenCalledExactlyOnceWith(STOP_EVENT, expect.any(Function));
      const listener = addListener.mock.calls[0][1];
      listener("stale-guard");
      expect(onStop).not.toHaveBeenCalled();
      listener(id);
      listener(id);
    });

    const cleanup = await startBackgroundGuard(onStop);
    cleanup();
    expect(native.startBackgroundGuard).toHaveBeenCalledExactlyOnceWith(expect.any(String));
    expect(legacy.startBackgroundService).not.toHaveBeenCalled();
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
    expect(native.stopBackgroundGuard).not.toHaveBeenCalled();
  });

  it("普通前台清理先移除监听，只停止对应一次保活，不触发手动停止", async () => {
    const { listeners, addListener, native } = installRuntime();
    const firstStop = vi.fn();
    const secondStop = vi.fn();
    const cleanupFirst = await startBackgroundGuard(firstStop);
    const cleanupSecond = await startBackgroundGuard(secondStop);
    const [[firstId], [secondId]] = native.startBackgroundGuard.mock.calls;
    expect(firstId).not.toBe(secondId);
    const firstListener = addListener.mock.calls[0][1];
    const secondListener = addListener.mock.calls[1][1];
    const listenerStatesAtStop: boolean[][] = [];
    native.stopBackgroundGuard.mockImplementationOnce(async (id) => {
      listenerStatesAtStop.push([listeners.has(firstListener), listeners.has(secondListener)]);
      firstListener(id);
      secondListener(id);
    });

    cleanupFirst();
    cleanupFirst();
    expect(listenerStatesAtStop).toEqual([[false, true]]);
    expect(native.stopBackgroundGuard).toHaveBeenCalledExactlyOnceWith(firstId);
    expect(firstStop).not.toHaveBeenCalled();
    expect(secondStop).not.toHaveBeenCalled();
    secondListener(secondId);
    expect(secondStop).toHaveBeenCalledTimes(1);
    cleanupSecond();
    expect(listeners.size).toBe(0);
  });

  it("Android 拒绝启动时移除监听，不伪造手动停止", async () => {
    const { listeners, native } = installRuntime();
    const onStop = vi.fn();
    const denied = new Error("Foreground service start not allowed");
    native.startBackgroundGuard.mockRejectedValueOnce(denied);
    await expect(startBackgroundGuard(onStop)).rejects.toBe(denied);
    expect(listeners.size).toBe(0);
    expect(onStop).not.toHaveBeenCalled();
    expect(native.stopBackgroundGuard).not.toHaveBeenCalled();
  });

  it("兼容旧启动与停止入口，但新版启动只传保活 ID", async () => {
    const { legacy, native } = installRuntime();
    await startBackgroundService("wss://example.test", "example-token");
    expect(native.startBackgroundGuard).toHaveBeenCalledExactlyOnceWith(expect.any(String));
    expect(legacy.startBackgroundService).not.toHaveBeenCalled();
    await stopBackgroundService();
    expect(legacy.stopBackgroundService).toHaveBeenCalledTimes(1);
  });

  it("iOS 保持原宽限期，不启用 Android 保活", async () => {
    const { legacy, native, addListener } = installRuntime("ios");
    await beginGracePeriod();
    await endGracePeriod();
    const cleanup = await startBackgroundGuard(vi.fn());
    cleanup();
    expect(legacy.beginGracePeriod).toHaveBeenCalledExactlyOnceWith("Maestro Mobile background sync");
    expect(legacy.endGracePeriod).toHaveBeenCalledTimes(1);
    expect(native.startBackgroundGuard).not.toHaveBeenCalled();
    expect(addListener).not.toHaveBeenCalled();
  });
});
