import { useSyncExternalStore } from "react";

/** 只保留折叠动作和 ID；滚出虚拟列表不丢展开态，也不缓存任何工具正文。 */
export class ReaderExpansion {
  private entries = new Map<string, boolean>();
  private listeners = new Set<() => void>();

  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => { this.listeners.delete(notify); };
  };

  get(key: string, defaultValue = false): boolean { return this.entries.get(key) ?? defaultValue; }

  set(key: string, value: boolean): void {
    if (this.entries.get(key) === value) return;
    this.entries.delete(key);
    this.entries.set(key, value);
    while (this.entries.size > 800) this.entries.delete(this.entries.keys().next().value!);
    this.notify();
  }

  clear(keys: Iterable<string>): void {
    let changed = false;
    for (const key of keys) changed = this.entries.delete(key) || changed;
    if (changed) this.notify();
  }

  private notify(): void { for (const notify of this.listeners) notify(); }
}

export function useReaderExpansion(state: ReaderExpansion, key: string, defaultValue = false): boolean {
  const get = () => state.get(key, defaultValue);
  return useSyncExternalStore(state.subscribe, get, get);
}
