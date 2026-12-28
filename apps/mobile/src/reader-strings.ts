import type { Language } from "./i18n";

// 阅读器新增文案独立于全局字典，跟随同一个用户语言。
const en = {
  toolbar: "Conversation navigation", search: "Search", searchPlaceholder: "Search this conversation…", questions: "Question index",
  previousTurn: "Previous turn", nextTurn: "Next turn", dialogueOnly: "Dialogue + errors", allMessages: "All messages",
  important: "Errors & key events", noImportant: "No errors or key events in this window",
  thinking: "Thinking", collapseThinking: "Collapse thinking", expandThinking: "Expand thinking",
  bookmarks: "Bookmarks", addBookmark: "Add bookmark", removeBookmark: "Remove bookmark", noBookmarks: "No bookmarks yet. Use the star on a message to add one.",
  more: "Load more results", noMatches: "No matches", noQuestions: "No questions on this page", noDialogue: "No dialogue or errors in this window",
  earlier: "Load earlier messages", later: "Load newer messages", retry: "Retry", loading: "Loading…", close: "Close", dismiss: "Dismiss message",
  latest: "Back to latest", reloadLatest: "Reload latest", newMessages: (count: number) => `${count} new ${count === 1 ? "message" : "messages"}`,
  messageAt: (index: number) => `Message at entry ${index + 1}`, copied: "Copied",
  exactUnavailable: "Exact message navigation isn’t available on this host. You can reload the latest messages.",
  historyChanged: "The conversation file changed. This position is no longer available. Reload the latest messages to continue.",
  loadFailed: "Couldn’t load this part of the conversation. Try again.",
  requestUnavailable: "This Ask or Plan request is no longer available for this session.",
  atFirstTurn: "No earlier question found.", atLastTurn: "No later question found.",
  toolPreview: "Preview", toolPrevious: "Previous output page", toolNext: "Next output page", toolFirst: "First output page",
  toolPage: (offset: number) => `Output from character ${offset + 1}`,
};

const zh: typeof en = {
  toolbar: "会话导航", search: "搜索", searchPlaceholder: "搜索本会话…", questions: "提问目录",
  previousTurn: "上一轮", nextTurn: "下一轮", dialogueOnly: "仅对话及错误", allMessages: "全部消息",
  important: "错误与重要事件", noImportant: "此窗口没有错误或重要事件",
  thinking: "思考", collapseThinking: "折叠思考", expandThinking: "展开思考",
  bookmarks: "书签", addBookmark: "添加书签", removeBookmark: "移除书签", noBookmarks: "还没有书签。可点击消息旁的星标添加。",
  more: "加载更多结果", noMatches: "未找到匹配项", noQuestions: "此页没有提问", noDialogue: "此窗口没有对话或错误",
  earlier: "加载更早消息", later: "加载更新消息", retry: "重试", loading: "正在加载…", close: "关闭", dismiss: "关闭提示",
  latest: "回到最新", reloadLatest: "重载最新", newMessages: (count) => `${count} 条新增消息`,
  messageAt: (index) => `记录 ${index + 1} 的消息`, copied: "已复制",
  exactUnavailable: "当前 Host 不支持精确定位。可重新加载最新消息。",
  historyChanged: "会话文件已变更，此位置已失效。请重新加载最新消息后继续。",
  loadFailed: "未能加载这段会话，请重试。",
  requestUnavailable: "此会话的 Ask 或 Plan 请求已不可用。",
  atFirstTurn: "未找到更早的提问。", atLastTurn: "未找到更晚的提问。",
  toolPreview: "预览", toolPrevious: "上一页输出", toolNext: "下一页输出", toolFirst: "输出首页",
  toolPage: (offset) => `从字符 ${offset + 1} 开始的输出`,
};

export type ReaderStrings = typeof en;
export const readerStrings = (language: Language): ReaderStrings => language === "en" ? en : zh;
