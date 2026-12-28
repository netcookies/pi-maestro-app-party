import type { HostEvent } from "@maestro-mobile/shared";

export type HostEventListener = (event: HostEvent) => void;

/** Host 只允许通过只读 catalog 枚举已存在的持久化会话。 */
export interface SessionCatalog {
  /** 用于限定默认历史查询范围的 Host 项目目录。 */
  readonly projectRoot?: string;
  listSessions(cwd?: string): Promise<unknown[]>;
}
