import { isSessionTargetIdentity, sessionTargetKey, type HostSessionSummary, type SessionTargetIdentity } from "@maestro-mobile/shared";
import { hostSessionRowKey } from "./host-session-pagination";
import type { ProjectLocalPreferences, SessionLocalPreferences, SessionPreferences, SessionSort } from "./session-preferences";

export type SessionListView = "current" | "all" | "unread" | "archived";

export type SessionListItem = {
  type: "session";
  key: string;
  session: HostSessionSummary;
  target?: SessionTargetIdentity;
  local: SessionLocalPreferences;
  title: string;
  unread: boolean;
  pending: boolean;
  muted: boolean;
};

export type SessionGroupRow = {
  type: "group";
  key: string;
  cwd: string;
  count: number;
  project: ProjectLocalPreferences;
};

export type SessionListRow = SessionGroupRow | SessionListItem;
type RowPreferences = Pick<SessionPreferences, "getProject" | "getSession" | "isUnread">;

export function sessionListTarget(session: HostSessionSummary): SessionTargetIdentity | undefined {
  const { target } = session;
  return isSessionTargetIdentity(target) && target.sessionId === session.sessionId && target.endpointId === session.endpointId ? target : undefined;
}

export function pendingSessionKeys(entries: Iterable<{ status: string; target?: SessionTargetIdentity }>): Set<string> {
  const keys = new Set<string>();
  for (const entry of entries) {
    if (entry.status === "pending" && isSessionTargetIdentity(entry.target)) keys.add(sessionTargetKey(entry.target));
  }
  return keys;
}

export function inSessionListView(
  session: HostSessionSummary, view: SessionListView, preferences: RowPreferences, pending: ReadonlySet<string>,
): boolean {
  const target = sessionListTarget(session);
  const archived = preferences.getSession(target).archived === true;
  if (view === "archived") return archived;
  // 归档仅改变本机列表组织，不能遮住仍待处理的 Ask 或计划。
  if (archived && !(target && pending.has(sessionTargetKey(target)))) return false;
  return view !== "unread" || (target !== undefined && preferences.isUnread(session));
}

function timeValue(value?: string): number {
  const timestamp = value ? Date.parse(value) : NaN;
  return Number.isFinite(timestamp) ? timestamp : -Infinity;
}

export function lastSessionInteraction(session: HostSessionSummary): string | undefined {
  const latest = Math.max(timeValue(session.lastUserMessageAt), timeValue(session.desktopInputAt));
  // 新 Host 的真实人类交互优先，活动遥测仅作为旧 Host 的降级。
  if (Number.isFinite(latest)) return timeValue(session.desktopInputAt) === latest ? session.desktopInputAt : session.lastUserMessageAt;
  return [session.lastActivityAt, session.updatedAt, session.createdAt].find((value) => Number.isFinite(timeValue(value)));
}

export function sessionPreview(message?: string): string {
  return typeof message === "string" ? message.slice(0, 256).replace(/\s+/g, " ").trim() : "";
}

export function sessionProjectName(cwd: string): string {
  return cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd;
}

type RankedItem = {
  item: SessionListItem;
  ordinal: number;
  interaction: number;
  created: number;
  activeRank: number;
};

const ACTIVE_RANK = { running: 3, idle: 2, sleeping: 1, history: 0 };

/** 单层虚拟行；先计算排序键，再对已加载的整组排序，不按页单独排序。 */
export function buildSessionListRows(
  sessions: readonly HostSessionSummary[], preferences: RowPreferences, pendingKeys: ReadonlySet<string>, sort: SessionSort,
): SessionListRow[] {
  const groups = new Map<string, { rows: RankedItem[]; project: ProjectLocalPreferences }>();
  for (const [ordinal, session] of sessions.entries()) {
    let group = groups.get(session.cwd);
    if (!group) {
      group = { rows: [], project: preferences.getProject(session.cwd) };
      groups.set(session.cwd, group);
    }
    const target = sessionListTarget(session);
    const key = target ? sessionTargetKey(target) : hostSessionRowKey(session);
    const local = preferences.getSession(target);
    group.rows.push({
      item: {
        type: "session", key: `s:${key}`, session, target, local,
        title: local.alias || session.name || session.title || session.cwdName || session.id,
        unread: target !== undefined && preferences.isUnread(session),
        pending: target !== undefined && pendingKeys.has(key),
        muted: Boolean(local.muted || group.project.muted),
      },
      ordinal,
      interaction: timeValue(lastSessionInteraction(session)),
      created: timeValue(session.createdAt),
      activeRank: ACTIVE_RANK[session.runtimeStatus] ?? 0,
    });
  }
  const compare = (a: RankedItem, b: RankedItem) => {
    const selected = sort === "active" ? b.activeRank - a.activeRank
      : sort === "created" ? b.created - a.created
      : sort === "name" ? a.item.title.localeCompare(b.item.title)
      : sort === "lastViewed" ? (b.item.local.lastViewedAt ?? 0) - (a.item.local.lastViewedAt ?? 0)
      : sort === "unread" ? Number(b.item.unread) - Number(a.item.unread) : 0;
    return Number(b.item.pending) - Number(a.item.pending)
      || Number(Boolean(b.item.local.pinned)) - Number(Boolean(a.item.local.pinned))
      || selected || b.interaction - a.interaction || a.ordinal - b.ordinal;
  };
  const ordered = [...groups.entries()];
  for (const [, { rows }] of ordered) rows.sort(compare);
  ordered.sort(([, a], [, b]) => Number(b.rows[0]!.item.pending) - Number(a.rows[0]!.item.pending)
    || Number(Boolean(b.project.pinned)) - Number(Boolean(a.project.pinned))
    || compare(a.rows[0]!, b.rows[0]!));
  const rows: SessionListRow[] = [];
  for (const [cwd, group] of ordered) {
    rows.push({ type: "group", key: `g:${cwd}`, cwd, count: group.rows.length, project: group.project });
    for (const { item } of group.rows) {
      if (!group.project.collapsed || item.pending) rows.push(item);
    }
  }
  return rows;
}
