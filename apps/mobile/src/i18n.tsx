import React, { createContext, useContext, useEffect, useState, useCallback } from "react";
import { Platform, NativeModules } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";

export type Language = "zh" | "en";
export type LanguageChoice = "auto" | "zh" | "en";

export interface I18nDictionary {
  tabWorkbench: string;
  tabSessions: string;
  tabMonitor: string;
  tabSettings: string;
  filterCurrent: string;
  filterAll: string;
  searchPlaceholder: string;
  statusStreaming: string;
  statusActive: string;
  statusIdle: string;
  statusSleeping: string;
  statusHistory: string;
  contextLabel: string;
  tokensLabel: string;
  cacheLabel: string;
  cacheTokensLabel: string;
  messagesAndTime: string;
  msgCount: string;
  accentPalette: string;
  output: string;
  cost: string;
  pairedCode: string;
  retestLink: string;
  running: string;
  readyLabel: string;
  timeUnknown: string;
  justNow: string;
  minutesAgo: string;
  hoursAgo: string;
  daysAgo: string;
  activeStatusLabel: string;
  reasoningLabel: string;
  visionLabel: string;
  thinkLevelTitle: string;
  planModeTitle: string;
  compactTitle: string;
  compactDesc: string;
  compactConfirm: string;
  paramHistoryPageSize: string;
  paramThreshold: string;
  paramInterval: string;
  paramPreview: string;
  unitItems: string;
  unitChars: string;
  versionPiSummary: string;
  versionFlowSummary: string;
  versionCompatSummary: string;
  showAfterConnect: string;
  runningTime: string;
  sessionsCount: string;
  hubBackpressureVal: string;
  onlineBadge: string;
  offlineBadge: string;
  hostConnected: string;
  hubTitle: string;
  hubDesc: string;
  hubNode: string;
  hubHeartbeat: string;
  hubHeartbeatVal: string;
  hubBackpressure: string;
  btnRefresh: string;
  btnScan: string;
  btnCode: string;
  backBtn: string;
  swipeBackHint: string;
  nowRunningTitle: string;
  heroTitle: string;
  metric1: string;
  metric2: string;
  metric3: string;
  metric4: string;
  askTitle: string;
  askDesc: string;
  askConfirm: string;
  askReject: string;
  attentionTitle: string;
  steerPlaceholder: string;
  steerBtn: string;
  secAppearance: string;
  appearanceAuto: string;
  appearanceLight: string;
  appearanceDark: string;
  secLanguage: string;
  secHub: string;
  secParams: string;
  secVersion: string;
  diagnosticsTitle: string;
  diagnosticsEntryCount: string;
  diagnosticsEmpty: string;
  diagnosticsClear: string;
  diagnosticsKindConnection: string;
  diagnosticsKindNotification: string;
  diagnosticsKindAsk: string;
  diagnosticsKindPlan: string;
  diagnosticsKindLocal: string;
  reconnecting: string;
  protocolIncompatible: string;
  versionApp: string;
  versionHost: string;
  versionPi: string;
  versionFlow: string;
  versionCli: string;
  versionCompat: string;
  versionCompatVal: string;
  notificationAskTitle: string;
  notificationAskSummary: string;
  notificationSettledTitle: string;
  notificationSettledSummary: string;
  backgroundConnectionTitle: string;
  iosBackgroundConnectionTitle: string;
  androidBackgroundConnectionSummary: string;
  iosBackgroundConnectionSummary: string;
  backgroundConnectionAccessibility: string;
  thirdPartyNotificationChannels: string;
  noNotificationProviders: string;
  testNotification: string;
  providerLabel: string;
  notConnected: string;
  notDetected: string;
  notInstalled: string;
  hostReady: string;
  allWindows: string;
  noWindows: string;
  waitingHostPush: string;
  noAlerts: string;
  alertCount: string;
  confirm: string;
  cancel: string;
  apply: string;
  selectModel: string;
  linesOutput: string;
  fullscreen: string;
  close: string;
  tool: string;
  error: string;
  collapse: string;
  toolOutputFullscreen: string;
  toolCalls: (count: number) => string;
  viewAllCalls: (count: number) => string;
  closeToolDetails: string;
  statusRunning: string;
  statusFailed: string;
  statusCompleted: string;
  statusPending: string;
  hasFailedCalls: string;
  enterPairCode: string;
  pairCodeHint: string;
  scanQrTitle: string;
  alignQrHint: string;
  cameraPermRequired: string;
  cameraPermHint: string;
  grantCamera: string;
  goToSettings: string;
  selectIpTitle: string;
  selectIpHint: string;
  btnNext: string;
  btnRescan: string;
  connectingHost: string;
  reconnectingHost: string;
  reconnect: string;
  goToPair: string;
  openSessionHint: string;
  savingHost: string;
  saveParams: string;
  notifAttentionLabel: string;
  notifAttentionDesc: string;
  wifiOnlyLabel: string;
  wifiOnlyDesc: string;
  confirmConnect: string;
  sendTo: string;
  sendSupervisionMsg: string;
  unnamedWindow: string;
  unknownPath: string;
  noWindowsDesc: string;
  modelWindow: string;
  filterSessions: string;
  clearSearch: string;
  herdrReady: string;
  herdrNotInstalled: string;
  herdrNotRunning: string;
  herdrIncompatible: string;
  herdrUnavailable: string;
  herdrUnknown: string;
  herdrFailed: string;
  secNotifications: string;
  secHerdrLaunch: string;
  herdrStatusRow: string;
  herdrRuntime: string;
  herdrRuntimeAuto: string;
  herdrRuntimePiBolt: string;
  herdrRuntimePi: string;
  herdrRuntimePinned: string;
  herdrResumeHistoryTitle: string;
  herdrResumeHistorySummary: string;
  herdrAutoCleanupTitle: string;
  herdrAutoCleanupSummary: string;
  herdrFavoriteDirs: string;
  herdrFavoriteDirsEmpty: string;
  herdrFavoriteDirsAdd: string;
  herdrFavoriteDirsRemove: string;
  herdrFavoriteDirsCurrent: string;
  herdrFavoriteDirsPrompt: string;
  herdrNewSession: string;
  herdrNewSessionTitle: string;
  herdrNewSessionLaunch: string;
  herdrNewSessionLabel: string;
  herdrNewSessionPick: string;
  herdrNewSessionCustomCwd: string;
  herdrCloseSession: string;
  herdrCloseConfirmTitle: string;
  herdrCloseConfirmMessage: string;
  herdrCloseAll: string;
  herdrCloseAllConfirm: string;
  herdrSessionBusy: string;
  herdrCloseTimeout: string;
  herdrNotOwned: string;
  herdrCloseSuccess: string;
  herdrSessionRunning: string;
  herdrResumeSession: string;
  herdrImmediateHint: string;
  retry: string;
  loadingSessions: string;
  loadingSessionDetail: string;
  loadEarlierMessages: string;
  openPendingAsk: string;
  openPendingPlan: string;
  retrySessionDetail: string;
  noSessionMessages: string;
  noSessionMessagesDesc: string;
  noMatchingSessions: string;
  filterProjects: string;
  allProjects: string;
  canPrompt: string;
  readOnly: string;
  readOnlyComposer: string;
  monitorReadOnly: string;
  noMonitorSessions: string;
  noMonitorSessionsDesc: string;
  openSessionDetail: string;
  connectionError: string;
  promptCapability: string;
  steerCapability: string;
  followUpCapability: string;
  abortCapability: string;
  followUp: string;
  followUpFailed: string;
  followUpSubmitting: string;
  followUpQueued: string;
  followUpUnknown: string;
  executionRowExpand: string;
  executionRowCollapse: string;
  toolbarExpand: string;
  toolbarCollapse: string;
  labelThinkLevel: string;
  labelPlanMode: string;
  labelCompactContext: string;
  labelScrollToBottom: string;
  labelFastCopy: string;
  labelBackToSessions: string;
  labelCopySnippet: string;
  labelCopyAllBtn: string;
  labelCopyAll: string;
  selectionTip: string;
  removeImage: string;
  addImage: string;
  expandFullscreen: string;
  collapseFullscreen: string;
  stopRunning: string;
  sendMessage: string;
  planActMode: string;
  retryLoadModels: string;
  planConfirmTitle: string;
  planReviewTitle: string;
  planRevision: string;
  planCancel: string;
  dialogMinimize: string;
  dialogRestore: string;
  dialogAskPill: string;
  dialogPlanPill: string;
  noticeLabel: string;
  noticePrefixPeer: string;
  noticePrefixTeammate: string;
  noticePrefixBackground: string;
  noticePrefixLoop: string;
  noticePrefixSystem: string;
  planEditor: string;
  planDiscussionInput: string;
  planDiscussionPlaceholder: string;
  planSaveEdit: string;
  planSendDiscussion: string;
  planBackPreview: string;
  planActionExecute: string;
  planActionModify: string;
  planActionContinue: string;
  planActionRefine: string;
  planRefineOpened: string;
  planRefineUnavailable: string;
  planRefineRoleReviewer: string;
  planRefineRoleDecomposer: string;
  planRefineRoleOptimizer: string;
  planRefineRoleBrainstormer: string;
  planRefineRun: string;
  planRefineRunning: string;
  planRefineApply: string;
  planRefineDiscard: string;
  planRefineCancel: string;
  planRefineInputPlaceholder: string;
  planRefineOutput: string;
  planRefineHistory: string;
  planRefineConflict: string;
  planRefineApplyDraft: string;
  planRefineApplyFeedback: string;
  planRefineBack: string;
  planRefineRoleLabel: string;
  planRefineModelLabel: string;
  planRefineModelNone: string;
  planRefineModelPicker: string;
  planRefineModelSearch: string;
  planRefineNoModels: string;
  planRefineTurns: string;
  planRefineRowInput: string;
  planActionRollback: string;
  planActionExit: string;
  planActionClose: string;
  executionTitle: string;
  executionTodo: string;
  executionTeammate: string;
  executionBackground: string;
  executionWorkspace: string;
  executionOffline: string;
  executionEmptyTodo: string;
  executionEmptyTeammate: string;
  executionEmptyBackground: string;
  executionShowAll: string;
  executionRunning: string;
  executionDone: string;
  executionGoal: string;
  executionGoalPause: string;
  executionGoalResume: string;
  executionGoalPaused: string;
  executionGoalEmpty: string;
  executionGoalBudget: string;
  executionGoalElapsed: string;
  executionGoalIterations: string;
  executionGoalPauseReason: string;
  executionGoalAcceptance: string;
  executionGoalVerificationFailures: string;
  executionLoop: string;
  executionLoopEmpty: string;
  executionLoopCount: string;
  executionLoopRuns: string;
  executionLoopInterval: string;
  executionTodoDuration: string;
  executionTodoSummaryToggle: string;
  executionStatusLabels: Record<string, string>;
  expand: string;
  code: string;
  table: string;
  copy: string;
  copied: string;
  copyCode: string;
  expandCode: string;
  expandTable: string;
  closeExpandedContent: string;
  rotateContent: string;
  restoreContent: string;
}

export const DICTIONARIES: Record<Language, I18nDictionary> = {
  zh: {
    tabWorkbench: "工作台",
    tabSessions: "会话",
    tabMonitor: "监控",
    tabSettings: "设置",
    filterCurrent: "当前会话",
    filterAll: "全部会话",
    searchPlaceholder: "输入关键词搜索标题、ID、路径...",
    statusStreaming: "流式生成中",
    statusActive: "活跃在线",
    statusIdle: "空闲",
    statusSleeping: "睡眠",
    statusHistory: "历史",
    contextLabel: "上下文视窗",
    tokensLabel: "Token 消耗",
    cacheLabel: "缓存命中",
    cacheTokensLabel: "缓存",
    messagesAndTime: "对话与时间",
    msgCount: "条对话",
    accentPalette: "高光主题色",
    output: "输出",
    cost: "成本",
    pairedCode: "配对码",
    retestLink: "重测链路",
    running: "运行中",
    readyLabel: "就绪",
    timeUnknown: "时间未知",
    justNow: "刚刚",
    minutesAgo: "分钟前",
    hoursAgo: "小时前",
    daysAgo: "天前",
    activeStatusLabel: "活跃状态",
    reasoningLabel: "深度思考",
    visionLabel: "视觉感知",
    thinkLevelTitle: "思考深度等级",
    planModeTitle: "计划模式",
    compactTitle: "压缩上下文确认",
    compactDesc: "此操作将对当前会话的历史上下文生成阶段性总结，并修剪超出视窗的对话记录，以降低 Token 消耗并提升响应速度。是否立即执行？",
    compactConfirm: "确认压缩",
    paramHistoryPageSize: "每页消息数",
    paramThreshold: "自动加载阈值",
    paramInterval: "活跃轮询间隔",
    paramPreview: "消息预览长度",
    unitItems: "条",
    unitChars: "字符",
    versionPiSummary: "桌面会话智能体引擎",
    versionFlowSummary: "工作流闭环策略",
    versionCompatSummary: "协议兼容状态",
    showAfterConnect: "连接后显示",
    runningTime: "运行",
    sessionsCount: "会话",
    hubBackpressureVal: "32MB 有界隔离 (1013)",
    onlineBadge: "在线",
    offlineBadge: "离线",
    hostConnected: "已连接主机",
    hubTitle: "通信与配对中枢",
    hubDesc: "经由 WebSocket (ws://) 安全隧道与桌面主机进程双向同步",
    hubNode: "主机节点",
    hubHeartbeat: "应用层心跳",
    hubHeartbeatVal: "20秒保活运行中",
    hubBackpressure: "出站背压",
    btnRefresh: "测速重测",
    btnScan: "扫码配对",
    btnCode: "输入配对码",
    backBtn: "返回",
    swipeBackHint: "← 屏幕左侧边缘右滑返回",
    nowRunningTitle: "现在运行中的会话",
    heroTitle: "当前活跃会话 Token 总用量",
    metric1: "活跃窗口",
    metric2: "今日 Run 完成",
    metric3: "协作者工作中 (Teammates)",
    metric4: "待决交互确认 (Ask)",
    askTitle: "待决交互确认 (Ask)",
    askDesc: "来自桌面插件界面的交互确认请求：",
    askConfirm: "批准执行",
    askReject: "拒绝",
    attentionTitle: "系统关注警告",
    steerPlaceholder: "输入协同干预指令 (Steer)...",
    steerBtn: "协同介入",
    secAppearance: "外观模式",
    appearanceAuto: "跟随系统",
    appearanceLight: "浅色白昼",
    appearanceDark: "深色黑夜",
    secLanguage: "系统语言 / Language",
    secHub: "服务器管理",
    secParams: "性能参数",
    secVersion: "版本信息",
    diagnosticsTitle: "诊断日志",
    diagnosticsEntryCount: "条记录",
    diagnosticsEmpty: "暂无诊断记录",
    diagnosticsClear: "清空日志",
    diagnosticsKindConnection: "连接错误",
    diagnosticsKindNotification: "通知",
    diagnosticsKindAsk: "Ask",
    diagnosticsKindPlan: "Plan",
    diagnosticsKindLocal: "本地事件",
    reconnecting: "正在重连",
    protocolIncompatible: "协议不兼容",
    versionApp: "Maestro Mobile 客户端",
    versionHost: "桌面主机服务 (Host)",
    versionPi: "Pi 智能体会话引擎",
    versionFlow: "pi-maestro-flow 编排扩展",
    versionCli: "Maestro CLI 核心工具",
    versionCompat: "协议版本兼容性",
    versionCompatVal: "已兼容 (v3.0.0)",
    notificationAskTitle: "Ask 待办提问通知",
    notificationAskSummary: "收到决策或操作确认时弹出系统横幅与震动",
    notificationSettledTitle: "Agent 轮次完成通知",
    notificationSettledSummary: "本轮任务思考、输出或工具执行全部结束时提醒",
    backgroundConnectionTitle: "后台连接",
    iosBackgroundConnectionTitle: "iOS 后台策略",
    androidBackgroundConnectionSummary: "后台保持连接会显示常驻通知并增加耗电，系统或厂商策略仍可能停止服务。",
    iosBackgroundConnectionSummary: "iOS 不保证后台常驻；尽力保持只使用系统允许的短时后台机会。",
    backgroundConnectionAccessibility: "后台连接策略",
    thirdPartyNotificationChannels: "第三方通知渠道",
    noNotificationProviders: "未配置 Provider；可在 Host 端配置 PushDeer、ntfy、Bark、Gotify、Telegram 或 Webhook。",
    testNotification: "测试",
    providerLabel: "Provider",
    notConnected: "未连接",
    notDetected: "未检测到",
    notInstalled: "未安装",
    hostReady: "Host 直通就绪",
    allWindows: "全部窗口",
    noWindows: "暂无窗口数据",
    waitingHostPush: "等待 Host 推送",
    noAlerts: "暂无告警",
    alertCount: "条告警",
    confirm: "确认",
    cancel: "取消",
    apply: "应用",
    selectModel: "选择会话模型",
    linesOutput: "行输出",
    fullscreen: "全屏",
    close: "关闭",
    tool: "工具",
    error: "错误",
    collapse: "收起",
    toolOutputFullscreen: "全屏查看工具输出",
    toolCalls: (count: number) => `工具调用 ${count} 次`,
    viewAllCalls: (count: number) => `查看全部 ${count} 次调用`,
    closeToolDetails: "关闭工具详情",
    statusRunning: "运行中",
    statusFailed: "失败",
    statusCompleted: "已完成",
    statusPending: "处理中",
    hasFailedCalls: "，有失败调用",
    enterPairCode: "输入 8 位配对码",
    pairCodeHint: "在 Mac 终端运行 /maestro-mobile qr 后的 8 位字符",
    scanQrTitle: "扫描配对二维码",
    alignQrHint: "对准 PC 终端上的二维码",
    cameraPermRequired: "需要相机权限来扫描配对码",
    cameraPermHint: "二维码在 PC 终端执行 /maestro-mobile qr 后显示",
    grantCamera: "授权相机",
    goToSettings: "去系统设置开启",
    selectIpTitle: "选择要连接的地址",
    selectIpHint: "请选择一个地址，然后点下一步。",
    btnNext: "下一步",
    btnRescan: "重新扫描",
    connectingHost: "正在连接主机…",
    reconnectingHost: "正在重新连接主机…",
    reconnect: "重新连接",
    goToPair: "请前往设置页面配对",
    openSessionHint: "在会话页打开一个会话后显示实时用量",
    savingHost: "正在保存配对…",
    saveParams: "保存参数",
    notifAttentionLabel: "高优先级关注通知",
    notifAttentionDesc: "收到 Ask 审核提问时轻震动",
    wifiOnlyLabel: "仅 Wi-Fi 下拉取超长历史",
    wifiOnlyDesc: "节约移动蜂窝数据流量",
    confirmConnect: "确认连接",
    sendTo: "发送到",
    sendSupervisionMsg: "发送监督消息",
    unnamedWindow: "未命名窗口",
    unknownPath: "未知路径",
    noWindowsDesc: "等待 Host 推送 monitor 状态",
    modelWindow: "视窗上限",
    filterSessions: "筛选会话",
    clearSearch: "清除搜索",
    herdrReady: "Herdr 已就绪",
    herdrNotInstalled: "未安装 Herdr",
    herdrNotRunning: "Herdr 服务未运行",
    herdrIncompatible: "Herdr 版本不兼容",
    herdrUnavailable: "Herdr 状态不可用",
    herdrUnknown: "启动结果未知，请检查 Herdr 窗格；不要重复请求",
    herdrFailed: "启动失败",
    secNotifications: "通知",
    secHerdrLaunch: "Herdr 会话启动",
    herdrStatusRow: "Herdr 状态",
    herdrRuntime: "运行时",
    herdrRuntimeAuto: "自动",
    herdrRuntimePiBolt: "Pi-bolt",
    herdrRuntimePi: "Pi",
    herdrRuntimePinned: "未检测到 Pi-bolt，已锁定 Pi",
    herdrResumeHistoryTitle: "从历史会话恢复",
    herdrResumeHistorySummary: "开启后，历史会话详情页可一键在新窗口恢复该会话",
    herdrAutoCleanupTitle: "自动清理空窗口",
    herdrAutoCleanupSummary: "会话退出后，若其所在窗口无其他任务则自动关闭该窗口",
    herdrFavoriteDirs: "常用工作目录",
    herdrFavoriteDirsEmpty: "暂无常用目录，可在此添加或在 TUI 执行 /maestro-mobile manager-fav",
    herdrFavoriteDirsAdd: "添加",
    herdrFavoriteDirsRemove: "删除",
    herdrFavoriteDirsCurrent: "添加当前常用目录",
    herdrFavoriteDirsPrompt: "输入工作目录绝对路径",
    herdrNewSession: "新建会话",
    herdrNewSessionTitle: "新建 Herdr 会话",
    herdrNewSessionLaunch: "启动会话",
    herdrNewSessionLabel: "窗口名称（可选）",
    herdrNewSessionPick: "选择常用工作目录",
    herdrNewSessionCustomCwd: "或手动输入目录绝对路径",
    herdrCloseSession: "结束会话",
    herdrCloseConfirmTitle: "结束此会话？",
    herdrCloseConfirmMessage: "将退出该 Pi 会话并关闭对应窗口；历史记录保留，可从历史会话恢复。",
    herdrCloseAll: "结束全部 Mobile 会话",
    herdrCloseAllConfirm: "将退出全部由 Mobile 经 Herdr 启动的 Pi 会话，历史记录保留。确定继续？",
    herdrSessionBusy: "会话正在运行，请先中断当前任务再结束",
    herdrCloseTimeout: "结束超时，会话可能仍在退出中，可重试",
    herdrNotOwned: "该会话不是由 Mobile 启动，无法在此结束",
    herdrCloseSuccess: "会话已结束",
    herdrSessionRunning: "会话仍在运行，无需恢复",
    herdrResumeSession: "恢复会话",
    herdrImmediateHint: "修改即时生效",
    retry: "重试",
    loadingSessions: "加载会话列表中...",
    loadingSessionDetail: "正在加载会话详情...",
    loadEarlierMessages: "⬆ 加载更早消息",
    openPendingAsk: "查看会话与作答",
    openPendingPlan: "查看并处理计划",
    retrySessionDetail: "会话详情加载失败，点击重试",
    noSessionMessages: "暂无消息",
    noSessionMessagesDesc: "发送第一条指令开始对话",
    noMatchingSessions: "没有匹配的会话",
    filterProjects: "按项目筛选",
    allProjects: "全部项目",
    canPrompt: "可对话",
    readOnly: "只读",
    readOnlyComposer: "会话只读，Host 未授予输入权限",
    monitorReadOnly: "只读监督视图",
    noMonitorSessions: "暂无监督会话",
    noMonitorSessionsDesc: "Host 标记为监督视图 (monitor_tab) 的会话会出现在这里",
    openSessionDetail: "打开会话详情",
    connectionError: "连接错误",
    promptCapability: "对话",
    steerCapability: "介入",
    followUpCapability: "追问",
    abortCapability: "中止",
    labelThinkLevel: "思考等级",
    labelPlanMode: "计划模式",
    labelCompactContext: "压缩上下文",
    labelScrollToBottom: "回到底部",
    labelFastCopy: "快捷复制全文",
    labelBackToSessions: "返回会话列表",
    labelCopySnippet: "选择与复制文字",
    labelCopyAllBtn: "一键复制全部",
    labelCopyAll: "复制全文",
    selectionTip: "提示：按住顶部手柄可上下拖动调整大小；长按文字可自由选中",
    removeImage: "移除图片",
    addImage: "添加图片",
    expandFullscreen: "展开全屏编辑",
    collapseFullscreen: "收起全屏编辑",
    stopRunning: "停止运行",
    followUp: "后续发送",
    followUpFailed: "后续消息发送失败",
    followUpSubmitting: "正在提交到后台…",
    followUpQueued: "后续消息已提交到后台队列",
    followUpUnknown: "提交状态未知，请检查消息列表后再决定是否重发",
    executionRowExpand: "展开执行状态",
    executionRowCollapse: "折叠执行状态",
    toolbarExpand: "展开悬浮状态栏",
    toolbarCollapse: "折叠悬浮状态栏",
    sendMessage: "发送消息",
    planActMode: "Plan / Act 模式",
    retryLoadModels: "重试加载模型列表",
    planConfirmTitle: "确认计划",
    planReviewTitle: "审阅计划",
    planRevision: "版本",
    planCancel: "取消计划",
    dialogMinimize: "最小化",
    dialogRestore: "展开弹窗",
    dialogAskPill: "待答复",
    dialogPlanPill: "待确认 Plan",
    noticeLabel: "通知",
    noticePrefixPeer: "来自协作会话",
    noticePrefixTeammate: "子代理",
    noticePrefixBackground: "后台任务",
    noticePrefixLoop: "循环",
    noticePrefixSystem: "系统",
    planEditor: "计划编辑器",
    planDiscussionInput: "计划讨论内容",
    planDiscussionPlaceholder: "输入反馈或问题，继续讨论当前计划",
    planSaveEdit: "保存编辑",
    planSendDiscussion: "发送讨论",
    planBackPreview: "返回预览",
    planActionExecute: "执行计划",
    planActionModify: "查看 / 修改计划",
    planActionContinue: "继续讨论",
    planActionRefine: "评审并优化",
    planRefineOpened: "已在 Pi TUI 中打开 Review & Refine；此计划面板会保持打开。",
    planRefineUnavailable: "当前连接不支持移动端 Review & Refine",
    planRefineRoleReviewer: "审核官",
    planRefineRoleDecomposer: "拆解官",
    planRefineRoleOptimizer: "优化官",
    planRefineRoleBrainstormer: "脑暴官",
    planRefineRun: "运行",
    planRefineRunning: "运行中…",
    planRefineApply: "采纳结果",
    planRefineDiscard: "放弃结果",
    planRefineCancel: "取消",
    planRefineInputPlaceholder: "追加指令（选填）…",
    planRefineOutput: "输出",
    planRefineHistory: "历史输出",
    planRefineConflict: "计划版本已变更，需重新生成",
    planRefineApplyDraft: "优化官将覆盖计划草稿",
    planRefineApplyFeedback: "结果将作为讨论意见返回",
    planRefineBack: "返回计划",
    planRefineRoleLabel: "角色",
    planRefineModelLabel: "模型",
    planRefineModelNone: "未选择",
    planRefineModelPicker: "选择模型",
    planRefineModelSearch: "搜索模型…",
    planRefineNoModels: "没有可用模型",
    planRefineTurns: "轮",
    planRefineRowInput: "指令（选填）",
    planActionRollback: "回滚到历史草稿",
    planActionExit: "退出计划模式",
    planActionClose: "关闭",
    executionTitle: "会话执行状态",
    executionTodo: "待办",
    executionTeammate: "子代理",
    executionBackground: "后台任务",
    executionWorkspace: "工作区",
    executionOffline: "已断开 · 显示最后一次收到的状态",
    executionEmptyTodo: "暂无待办任务",
    executionEmptyTeammate: "暂无子代理",
    executionEmptyBackground: "暂无后台任务",
    executionShowAll: "查看全部",
    executionRunning: "运行中",
    executionDone: "已完成",
    executionGoal: "目标",
    executionGoalPause: "暂停",
    executionGoalResume: "恢复",
    executionGoalPaused: "·暂停",
    executionGoalEmpty: "暂无目标",
    executionGoalBudget: "Token 预算",
    executionGoalElapsed: "已用时长",
    executionGoalIterations: "迭代",
    executionGoalPauseReason: "暂停原因",
    executionGoalAcceptance: "验收命令",
    executionGoalVerificationFailures: "验收失败",
    executionLoop: "循环",
    executionLoopEmpty: "暂无循环任务",
    executionLoopCount: "循环",
    executionLoopRuns: "轮次",
    executionLoopInterval: "间隔",
    executionTodoDuration: "耗时",
    executionTodoSummaryToggle: "展开或收起总结",
    executionStatusLabels: {
      completed: "已完成",
      in_progress: "进行中",
      running: "运行中",
      blocked: "已阻塞",
      pending: "等待中",
      retrying: "重试中",
      sleeping: "休眠中",
      failed: "失败",
      terminated: "已终止",
      queued: "排队中",
      cancelled: "已取消",
      unknown: "未知",
      active: "进行中",
      paused: "已暂停",
      scheduled: "已排期",
    },
    expand: "展开",
    code: "代码",
    table: "表格",
    copy: "复制",
    copied: "已复制",
    copyCode: "复制代码",
    expandCode: "展开代码",
    expandTable: "展开表格",
    closeExpandedContent: "关闭展开内容",
    rotateContent: "旋转横屏",
    restoreContent: "恢复竖屏",
  },
  en: {
    tabWorkbench: "Workbench",
    tabSessions: "Sessions",
    tabMonitor: "Monitor",
    tabSettings: "Settings",
    filterCurrent: "Current",
    filterAll: "All",
    searchPlaceholder: "Search project, ID, model, path...",
    statusStreaming: "Streaming",
    statusActive: "Active Ready",
    statusIdle: "Idle",
    statusSleeping: "Sleeping",
    statusHistory: "History",
    contextLabel: "Context Window",
    tokensLabel: "Token Usage",
    cacheLabel: "Cache Hit",
    cacheTokensLabel: "Cache",
    messagesAndTime: "Messages & Time",
    msgCount: "messages",
    accentPalette: "Accent Palette",
    output: "Output",
    cost: "Cost",
    pairedCode: "Code",
    retestLink: "Retest",
    running: "Running",
    readyLabel: "Ready",
    timeUnknown: "Unknown",
    justNow: "Just now",
    minutesAgo: "m ago",
    hoursAgo: "h ago",
    daysAgo: "d ago",
    activeStatusLabel: "Status",
    reasoningLabel: "Reasoning",
    visionLabel: "Vision",
    thinkLevelTitle: "Thinking Depth",
    planModeTitle: "Plan Mode",
    compactTitle: "Compact Session",
    compactDesc: "This will create a stage summary of session history and prune truncated context to reduce token usage. Proceed?",
    compactConfirm: "Confirm Compact",
    paramHistoryPageSize: "Page Size",
    paramThreshold: "Preload Threshold",
    paramInterval: "Poll Interval",
    paramPreview: "Preview Length",
    unitItems: "items",
    unitChars: "chars",
    versionPiSummary: "Desktop Agent Engine",
    versionFlowSummary: "Workflow Loop Policy",
    versionCompatSummary: "Protocol Status",
    showAfterConnect: "Connected to show",
    runningTime: "Uptime",
    sessionsCount: "sessions",
    hubBackpressureVal: "32MB Bounded (1013)",
    onlineBadge: "ONLINE",
    offlineBadge: "OFFLINE",
    hostConnected: "Connected",
    hubTitle: "Host Connection & Pairing Hub",
    hubDesc: "Bidirectional real-time sync via authenticated WebSocket tunnel",
    hubNode: "Host Node",
    hubHeartbeat: "App-Ping Heartbeat",
    hubHeartbeatVal: "20s Keep-Alive Active",
    hubBackpressure: "Backpressure Guard",
    btnRefresh: "Ping Host",
    btnScan: "Scan QR",
    btnCode: "Enter Code",
    backBtn: "Back",
    swipeBackHint: "← Swipe from edge to return",
    nowRunningTitle: "Now Running Sessions",
    heroTitle: "Active Session Token Usage",
    metric1: "Active Windows",
    metric2: "Runs Completed",
    metric3: "Teammates Working",
    metric4: "Pending Actions (Ask)",
    askTitle: "Pending Approval (Ask)",
    askDesc: "Extension UI request requiring review:",
    askConfirm: "Approve",
    askReject: "Reject",
    attentionTitle: "System Attention",
    steerPlaceholder: "Steer selected window...",
    steerBtn: "Steer Window",
    secAppearance: "Appearance Mode",
    appearanceAuto: "Auto",
    appearanceLight: "Light",
    appearanceDark: "Dark",
    secLanguage: "System Language",
    secHub: "Server Management",
    secParams: "Performance",
    secVersion: "Version",
    diagnosticsTitle: "Diagnostics",
    diagnosticsEntryCount: "entries",
    diagnosticsEmpty: "No diagnostic entries",
    diagnosticsClear: "Clear logs",
    diagnosticsKindConnection: "Connection error",
    diagnosticsKindNotification: "Notification",
    diagnosticsKindAsk: "Ask",
    diagnosticsKindPlan: "Plan",
    diagnosticsKindLocal: "Local event",
    reconnecting: "Reconnecting",
    protocolIncompatible: "Protocol incompatible",
    versionApp: "Maestro Mobile Client",
    versionHost: "Desktop Host Server",
    versionPi: "Pi Agent Session Engine",
    versionFlow: "pi-maestro-flow Extension",
    versionCli: "Maestro CLI Tool",
    versionCompat: "Protocol Compatibility",
    versionCompatVal: "Compatible (v3.0.0)",
    notificationAskTitle: "Ask confirmation notifications",
    notificationAskSummary: "Show a system banner and vibration for decisions or confirmations",
    notificationSettledTitle: "Agent turn completion notifications",
    notificationSettledSummary: "Notify when the turn's thinking, output, and tools are complete",
    backgroundConnectionTitle: "Background connection",
    iosBackgroundConnectionTitle: "iOS background policy",
    androidBackgroundConnectionSummary: "Keeping the connection active shows a persistent notification and uses more power; system or vendor policies may still stop the service.",
    iosBackgroundConnectionSummary: "iOS does not guarantee persistent background execution; the app uses only the short background opportunities allowed by the system.",
    backgroundConnectionAccessibility: "Background connection policy",
    thirdPartyNotificationChannels: "Third-party notification channels",
    noNotificationProviders: "No Provider configured; configure PushDeer, ntfy, Bark, Gotify, Telegram, or Webhook on the Host.",
    testNotification: "Test",
    providerLabel: "Provider",
    notConnected: "Disconnected",
    notDetected: "Not detected",
    notInstalled: "Not installed",
    hostReady: "Host ready",
    allWindows: "All Windows",
    noWindows: "No window data",
    waitingHostPush: "Waiting for host push",
    noAlerts: "No alerts",
    alertCount: "alerts",
    confirm: "Confirm",
    cancel: "Cancel",
    apply: "Apply",
    selectModel: "Select Model",
    linesOutput: "lines",
    fullscreen: "Fullscreen",
    close: "Close",
    tool: "Tool",
    error: "Error",
    collapse: "Collapse",
    toolOutputFullscreen: "View tool output in fullscreen",
    toolCalls: (count: number) => `${count} Tool Call${count === 1 ? "" : "s"}`,
    viewAllCalls: (count: number) => `View all ${count} calls`,
    closeToolDetails: "Close tool details",
    statusRunning: "Running",
    statusFailed: "Failed",
    statusCompleted: "Completed",
    statusPending: "Pending",
    hasFailedCalls: ", with failed calls",
    enterPairCode: "Enter 8-digit Pair Code",
    pairCodeHint: "Run /maestro-mobile qr on Mac terminal to get 8-digit code",
    scanQrTitle: "Scan Pairing QR Code",
    alignQrHint: "Point camera at QR code on PC terminal",
    cameraPermRequired: "Camera permission required to scan QR code",
    cameraPermHint: "QR code is shown after running /maestro-mobile qr on PC",
    grantCamera: "Grant Permission",
    goToSettings: "Open Settings",
    selectIpTitle: "Select Address to Connect",
    selectIpHint: "Select an IP address and tap next.",
    btnNext: "Next",
    btnRescan: "Rescan",
    connectingHost: "Connecting to host...",
    reconnectingHost: "Reconnecting to host...",
    reconnect: "Reconnect",
    goToPair: "Please pair on Settings tab",
    openSessionHint: "Open a session to display live usage",
    savingHost: "Saving pairing...",
    saveParams: "Save Settings",
    notifAttentionLabel: "Attention Haptic Feedback",
    notifAttentionDesc: "Gentle vibration when Ask review arrives",
    wifiOnlyLabel: "Large History on Wi-Fi Only",
    wifiOnlyDesc: "Save mobile cellular data",
    confirmConnect: "Connect",
    sendTo: "Send to",
    sendSupervisionMsg: "Send supervisor message",
    unnamedWindow: "Unnamed Window",
    unknownPath: "Unknown path",
    noWindowsDesc: "Waiting for host monitor telemetry",
    modelWindow: "Max Window",
    filterSessions: "Filter sessions",
    clearSearch: "Clear search",
    herdrReady: "Herdr is ready",
    herdrNotInstalled: "Herdr is not installed",
    herdrNotRunning: "Herdr server is not running",
    herdrIncompatible: "Herdr version is incompatible",
    herdrUnavailable: "Herdr status unavailable",
    herdrUnknown: "Launch outcome is unknown. Check the Herdr pane; do not retry",
    herdrFailed: "Launch failed",
    secNotifications: "Notifications",
    secHerdrLaunch: "Herdr Session Launch",
    herdrStatusRow: "Herdr status",
    herdrRuntime: "Runtime",
    herdrRuntimeAuto: "Auto",
    herdrRuntimePiBolt: "Pi-bolt",
    herdrRuntimePi: "Pi",
    herdrRuntimePinned: "Pi-bolt not detected; locked to Pi",
    herdrResumeHistoryTitle: "Resume from history",
    herdrResumeHistorySummary: "Allow one-tap resume of a history session into a new pane from its detail page",
    herdrAutoCleanupTitle: "Auto-clean empty spaces",
    herdrAutoCleanupSummary: "After a session exits, close its space automatically when no other tasks remain",
    herdrFavoriteDirs: "Favorite directories",
    herdrFavoriteDirsEmpty: "No favorites yet. Add here or run /maestro-mobile manager-fav in TUI",
    herdrFavoriteDirsAdd: "Add",
    herdrFavoriteDirsRemove: "Remove",
    herdrFavoriteDirsCurrent: "Add current directory",
    herdrFavoriteDirsPrompt: "Enter an absolute working directory path",
    herdrNewSession: "New session",
    herdrNewSessionTitle: "New Herdr Session",
    herdrNewSessionLaunch: "Launch session",
    herdrNewSessionLabel: "Pane label (optional)",
    herdrNewSessionPick: "Pick a favorite directory",
    herdrNewSessionCustomCwd: "Or enter an absolute directory path",
    herdrCloseSession: "End session",
    herdrCloseConfirmTitle: "End this session?",
    herdrCloseConfirmMessage: "The Pi session will exit and its pane closes. History is kept and can be resumed later.",
    herdrCloseAll: "End all Mobile sessions",
    herdrCloseAllConfirm: "This exits every Pi session started via Herdr by Mobile. History is kept. Continue?",
    herdrSessionBusy: "Session is busy. Abort the running task before ending",
    herdrCloseTimeout: "Close timed out. The session may still be exiting; you can retry",
    herdrNotOwned: "This session was not started by Mobile and cannot be ended here",
    herdrCloseSuccess: "Session ended",
    herdrSessionRunning: "Session is still running; no need to resume",
    herdrResumeSession: "Resume session",
    herdrImmediateHint: "Changes apply immediately",
    retry: "Retry",
    loadingSessions: "Loading sessions...",
    loadingSessionDetail: "Loading session...",
    loadEarlierMessages: "⬆ Load earlier messages",
    openPendingAsk: "Open session and answer",
    openPendingPlan: "Review plan",
    retrySessionDetail: "Session failed to load. Tap to retry",
    noSessionMessages: "No messages",
    noSessionMessagesDesc: "Send the first prompt to start",
    noMatchingSessions: "No matching sessions",
    filterProjects: "Filter by project",
    allProjects: "All projects",
    canPrompt: "Can prompt",
    readOnly: "Read-only",
    readOnlyComposer: "Read-only session, input not granted by host",
    monitorReadOnly: "Read-only supervision",
    noMonitorSessions: "No monitored sessions",
    noMonitorSessionsDesc: "Sessions the host marks monitor_tab appear here",
    openSessionDetail: "Open session detail",
    connectionError: "Connection error",
    promptCapability: "Prompt",
    steerCapability: "Steer",
    followUpCapability: "Follow-up",
    abortCapability: "Abort",
    labelThinkLevel: "Thinking Level",
    labelPlanMode: "Plan Mode",
    labelCompactContext: "Compact Context",
    labelScrollToBottom: "Scroll to bottom",
    labelFastCopy: "Copy text quickly",
    labelBackToSessions: "Back to sessions",
    labelCopySnippet: "Select & Copy Text",
    labelCopyAllBtn: "Copy all text",
    labelCopyAll: "Copy all",
    selectionTip: "Tip: Drag top handle to resize; long press text to select freely",
    removeImage: "Remove image",
    addImage: "Add image",
    expandFullscreen: "Expand fullscreen edit",
    collapseFullscreen: "Collapse fullscreen edit",
    stopRunning: "Stop running",
    followUp: "Follow-up",
    followUpFailed: "Failed to queue follow-up",
    followUpSubmitting: "Submitting to the background…",
    followUpQueued: "Follow-up queued in the background",
    followUpUnknown: "Submission status unknown. Check the timeline before resending.",
    executionRowExpand: "Expand execution status",
    executionRowCollapse: "Collapse execution status",
    toolbarExpand: "Expand floating toolbar",
    toolbarCollapse: "Collapse floating toolbar",
    sendMessage: "Send message",
    planActMode: "Plan / Act Mode",
    retryLoadModels: "Retry loading models",
    planConfirmTitle: "Confirm Plan",
    planReviewTitle: "Review Plan",
    planRevision: "Revision",
    planCancel: "Cancel Plan",
    dialogMinimize: "Minimize",
    dialogRestore: "Restore dialog",
    dialogAskPill: "Needs answer",
    dialogPlanPill: "Plan pending",
    noticeLabel: "Notice",
    noticePrefixPeer: "From peer session",
    noticePrefixTeammate: "Sub-agent",
    noticePrefixBackground: "Background task",
    noticePrefixLoop: "Loop",
    noticePrefixSystem: "System",
    planEditor: "Plan editor",
    planDiscussionInput: "Plan discussion",
    planDiscussionPlaceholder: "Enter feedback or a question about the current Plan",
    planSaveEdit: "Save Changes",
    planSendDiscussion: "Send Discussion",
    planBackPreview: "Back to Preview",
    planActionExecute: "Execute Plan",
    planActionModify: "View / Modify Plan",
    planActionContinue: "Continue Discussion",
    planActionRefine: "Review & Refine",
    planRefineOpened: "Review & Refine is open in the Pi TUI; this Plan panel will stay open.",
    planRefineUnavailable: "Current connection does not support Mobile Review & Refine",
    planRefineRoleReviewer: "Reviewer",
    planRefineRoleDecomposer: "Decomposer",
    planRefineRoleOptimizer: "Optimizer",
    planRefineRoleBrainstormer: "Brainstormer",
    planRefineRun: "Run",
    planRefineRunning: "Running…",
    planRefineApply: "Apply Result",
    planRefineDiscard: "Discard",
    planRefineCancel: "Cancel",
    planRefineInputPlaceholder: "Additional instructions (optional)…",
    planRefineOutput: "Output",
    planRefineHistory: "History",
    planRefineConflict: "Plan revision changed; rerun required",
    planRefineApplyDraft: "Optimizer output will replace the Plan draft",
    planRefineApplyFeedback: "Result will be sent as discussion feedback",
    planRefineBack: "Back to Plan",
    planRefineRoleLabel: "Role",
    planRefineModelLabel: "Model",
    planRefineModelNone: "Not selected",
    planRefineModelPicker: "Select model",
    planRefineModelSearch: "Search models…",
    planRefineNoModels: "No models available",
    planRefineTurns: "turns",
    planRefineRowInput: "Instruction (optional)",
    planActionRollback: "Rollback to Draft",
    planActionExit: "Exit Plan Mode",
    planActionClose: "Close",
    executionTitle: "Session execution",
    executionTodo: "Todo",
    executionTeammate: "Teammate",
    executionBackground: "Background",
    executionWorkspace: "Workspace",
    executionOffline: "Disconnected · showing the last received summary",
    executionEmptyTodo: "No todo tasks",
    executionEmptyTeammate: "No teammates",
    executionEmptyBackground: "No background jobs",
    executionShowAll: "Show all",
    executionRunning: "running",
    executionDone: "done",
    executionGoal: "Goal",
    executionGoalPause: "Pause",
    executionGoalResume: "Resume",
    executionGoalPaused: "·paused",
    executionGoalEmpty: "No goal",
    executionGoalBudget: "Token budget",
    executionGoalElapsed: "Elapsed",
    executionGoalIterations: "Iterations",
    executionGoalPauseReason: "Pause reason",
    executionGoalAcceptance: "Acceptance commands",
    executionGoalVerificationFailures: "Verification failures",
    executionLoop: "Loop",
    executionLoopEmpty: "No loops",
    executionLoopCount: "loops",
    executionLoopRuns: "Runs",
    executionLoopInterval: "Interval",
    executionTodoDuration: "Duration",
    executionTodoSummaryToggle: "Toggle summary",
    executionStatusLabels: {
      completed: "completed",
      in_progress: "in progress",
      running: "running",
      blocked: "blocked",
      pending: "pending",
      retrying: "retrying",
      sleeping: "sleeping",
      failed: "failed",
      terminated: "terminated",
      queued: "queued",
      cancelled: "cancelled",
      unknown: "unknown",
      active: "active",
      paused: "paused",
      scheduled: "scheduled",
    },
    expand: "Expand",
    code: "Code",
    table: "Table",
    copy: "Copy",
    copied: "Copied",
    copyCode: "Copy code",
    expandCode: "Expand code",
    expandTable: "Expand table",
    closeExpandedContent: "Close expanded content",
    rotateContent: "Rotate to landscape",
    restoreContent: "Restore portrait",
  },
};

function detectSystemLanguage(): Language {
  try {
    const localeStr = Intl.DateTimeFormat().resolvedOptions().locale;
    if (localeStr) {
      const lower = localeStr.toLowerCase();
      if (lower.startsWith("en")) return "en";
      if (lower.startsWith("zh")) return "zh";
    }
  } catch {}
  return "zh"; // 默认中文友好
}

const LANG_KEY = "maestro-mobile.language";

interface I18nContextValue {
  lang: Language;
  langChoice: LanguageChoice;
  t: I18nDictionary;
  setLanguageChoice: (choice: LanguageChoice) => void;
  toggleLanguage: () => void;
}

const I18nContext = createContext<I18nContextValue>({
  lang: "zh",
  langChoice: "auto",
  t: DICTIONARIES.zh,
  setLanguageChoice: () => {},
  toggleLanguage: () => {},
});

export function I18nProvider({ children }: { children: React.ReactNode }) {
  const [langChoice, setLangChoice] = useState<LanguageChoice>("auto");
  const [lang, setLang] = useState<Language>(detectSystemLanguage());

  useEffect(() => {
    void AsyncStorage.getItem(LANG_KEY).then((saved) => {
      if (saved === "auto" || saved === "zh" || saved === "en") {
        setLangChoice(saved as LanguageChoice);
        if (saved === "auto") {
          setLang(detectSystemLanguage());
        } else {
          setLang(saved as Language);
        }
      }
    });
  }, []);

  const setLanguageChoice = useCallback((choice: LanguageChoice) => {
    setLangChoice(choice);
    if (choice === "auto") {
      setLang(detectSystemLanguage());
    } else {
      setLang(choice);
    }
    void AsyncStorage.setItem(LANG_KEY, choice);
  }, []);

  const toggleLanguage = useCallback(() => {
    const next = lang === "zh" ? "en" : "zh";
    setLanguageChoice(next);
  }, [lang, setLanguageChoice]);

  const value = {
    lang,
    langChoice,
    t: DICTIONARIES[lang],
    setLanguageChoice,
    toggleLanguage,
  };

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}

/** 通用双语相对时间格式化：刚刚 / {m} 分钟前 / {h} 小时前 / {d} 天前 */
export function formatRelativeTime(dateStr: string | undefined | null, t: I18nDictionary): string {
  if (!dateStr) return t.timeUnknown;
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return t.timeUnknown;
  const diffSec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
  if (diffSec < 60) return t.justNow;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} ${t.minutesAgo}`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} ${t.hoursAgo}`;
  const diffDay = Math.floor(diffHour / 24);
  return `${diffDay} ${t.daysAgo}`;
}
