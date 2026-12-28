interface BackgroundRuntimeModule {
  beginGracePeriod?: (name: string) => Promise<void>;
  endGracePeriod?: () => Promise<void>;
  startBackgroundGuard?: (guardId: string) => Promise<void>;
  stopBackgroundGuard?: (guardId: string) => Promise<void>;
  stopBackgroundService?: () => Promise<void>;
}

interface ReactNativeRuntime {
  Platform?: { OS?: string };
  NativeModules?: { MaestroBackgroundRuntime?: BackgroundRuntimeModule };
  DeviceEventEmitter?: {
    addListener(event: string, listener: (guardId: unknown) => void): { remove(): void };
  };
}

const GUARD_STOPPED = "MaestroBackgroundGuardStopped";
const guardPrefix = Math.random().toString(36).slice(2);
let guardSequence = 0;

function newGuardId(): string {
  return `${guardPrefix}-${++guardSequence}`;
}

function runtime(): ReactNativeRuntime | undefined {
  try {
    // 让 Node/Vitest 能导入 Store，而无需解析 React Native 的 Flow 源码。
    return require("react-native") as ReactNativeRuntime;
  } catch {
    return undefined;
  }
}

function nativeModule(): BackgroundRuntimeModule | undefined {
  return runtime()?.NativeModules?.MaestroBackgroundRuntime;
}

export function isAndroidRuntime(): boolean {
  return runtime()?.Platform?.OS === "android";
}

export function isIosRuntime(): boolean {
  return runtime()?.Platform?.OS === "ios";
}

export async function beginGracePeriod(name = "Maestro Mobile background sync"): Promise<void> {
  await nativeModule()?.beginGracePeriod?.(name);
}

export async function endGracePeriod(): Promise<void> {
  await nativeModule()?.endGracePeriod?.();
}

export async function startBackgroundGuard(onStop: () => void): Promise<() => void> {
  const rn = runtime();
  const native = rn?.NativeModules?.MaestroBackgroundRuntime;
  if (rn?.Platform?.OS !== "android" || !rn.DeviceEventEmitter || !native?.startBackgroundGuard || !native.stopBackgroundGuard) {
    // 旧原生没有纯保活能力时不走旧 socket，连接仍完全由 App 的 SDK 管理。
    return () => {};
  }

  const guardId = newGuardId();
  let listening = true;
  const subscription = rn.DeviceEventEmitter.addListener(GUARD_STOPPED, (stoppedId) => {
    if (stoppedId === guardId && detach()) onStop();
  });
  function detach(): boolean {
    if (!listening) return false;
    listening = false;
    subscription.remove();
    return true;
  }

  try {
    await native.startBackgroundGuard(guardId);
  } catch (error) {
    detach();
    throw error;
  }
  return () => {
    // 普通清理先撤监听，只释放这一轮保活，避免迟到事件或清理影响下一轮。
    if (detach()) void native.stopBackgroundGuard?.(guardId).catch(() => {});
  };
}

export async function startBackgroundService(_url: string, _token?: string): Promise<void> {
  // 兼容旧调用签名，凭证不得传给任何版本的原生保活服务。
  const rn = runtime();
  if (rn?.Platform?.OS === "android") {
    await rn.NativeModules?.MaestroBackgroundRuntime?.startBackgroundGuard?.(newGuardId());
  }
}

export async function stopBackgroundService(): Promise<void> {
  await nativeModule()?.stopBackgroundService?.();
}
