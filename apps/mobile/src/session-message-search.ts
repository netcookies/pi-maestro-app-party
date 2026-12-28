import { isMessageAnchor, isSessionTargetIdentity, sessionTargetKey, type HistoryHit, type HistoryMatches } from "@maestro-mobile/shared";

export const MAX_MESSAGE_SEARCH_HITS = 500;
export const MAX_AUTO_EMPTY_MESSAGE_PAGES = 4;
const MAX_MESSAGE_SEARCH_PAGES = 128;

export interface MessageSearchProgress {
  hits: HistoryHit[];
  cursor?: string;
  usedCursors: ReadonlySet<string>;
  pages: number;
  limited: boolean;
}

export function emptyMessageSearch(): MessageSearchProgress {
  return { hits: [], usedCursors: new Set(), pages: 0, limited: false };
}

export function messageHitKey(hit: HistoryHit): string {
  return JSON.stringify([sessionTargetKey(hit.target), hit.anchor.generation, hit.anchor.index]);
}

export function isProjectMessageHit(hit: HistoryHit, cwd: string): boolean {
  return Boolean(hit && isSessionTargetIdentity(hit.target) && hit.target.normalizedCwd === cwd
    && isMessageAnchor(hit.anchor) && typeof hit.text === "string");
}

export function appendMessageSearchPage(current: MessageSearchProgress, response: HistoryMatches, cwd: string): MessageSearchProgress {
  const cursor = response.nextCursor;
  if (cursor !== undefined && (!cursor || cursor === current.cursor || current.usedCursors.has(cursor))) {
    throw new Error("message_search_pagination_stalled");
  }
  const usedCursors = new Set(current.usedCursors);
  if (current.cursor) usedCursors.add(current.cursor);
  const hits = [...current.hits];
  const seen = new Set(hits.map(messageHitKey));
  let overflow = false;
  for (const hit of response.matches) {
    // 不能从结果文案、列表 ID 或 cwd 回填缺失的目标。
    if (!isProjectMessageHit(hit, cwd)) continue;
    const key = messageHitKey(hit);
    if (seen.has(key)) continue;
    if (hits.length >= MAX_MESSAGE_SEARCH_HITS) { overflow = true; break; }
    hits.push(hit.text.length > 256 ? { ...hit, text: hit.text.slice(0, 256) } : hit);
    seen.add(key);
  }
  const pages = current.pages + 1;
  const limited = overflow || Boolean(cursor && (hits.length >= MAX_MESSAGE_SEARCH_HITS || pages >= MAX_MESSAGE_SEARCH_PAGES));
  return { hits, cursor: limited ? undefined : cursor, usedCursors, pages, limited };
}
