/**
 * Locale dictionaries for the rolebox composer/panel surfaces.
 *
 * `rolebox.dock` follows the same derived-dictionary pattern as
 * `rolebox.suggest` / `rolebox.tools`: one copy table produces both the `en`
 * fallback dictionary and the `zh` dictionary, so a key can never exist in one
 * locale and be missing in the other. The role chip, roles/settings panel and
 * logs panel receive this namespace's `t` seat.
 *
 * @module
 */

/** Locale namespace registered for the rolebox dock and settings panels. */
export const DOCK_NS = "rolebox.dock";

/** One key's copy in both shipped languages. */
export interface DockCopyEntry {
  readonly en: string;
  readonly zh: string;
}

export const DOCK_COPY = {
  // ── Role chip / popover ────────────────────────────────────────────────
  "dock.status.loading": { en: "Loading roles…", zh: "正在加载角色…" },
  "dock.status.switching": { en: "Switching to {name}…", zh: "正在切换到 {name}…" },
  "dock.status.switched": { en: "{name} is now the active role", zh: "{name} 现在是当前角色" },
  "dock.status.switchFailed": {
    en: "Switch failed: {error} — retry below",
    zh: "切换失败：{error} — 可在下方重试",
  },
  "dock.status.clearing": { en: "Returning to base agent…", zh: "正在返回基础代理…" },
  "dock.status.clearFailed": {
    en: "Clear failed: {error} — retry below",
    zh: "清除失败：{error} — 可在下方重试",
  },
  "dock.status.cleared": { en: "Returned to the base agent", zh: "已返回基础代理" },
  "dock.status.loadFailed": {
    en: "Failed to load roles: {error}",
    zh: "加载角色失败：{error}",
  },
  "dock.error.invalidResponse": { en: "Invalid server response", zh: "服务器响应无效" },
  "dock.value.loading": { en: "Loading…", zh: "加载中…" },
  "dock.value.unknown": { en: "Unknown", zh: "未知" },
  "dock.value.base": { en: "Base agent", zh: "基础代理" },
  "dock.value.baseSpoken": { en: "base agent", zh: "基础代理" },
  "dock.chip.active": { en: "Active", zh: "激活" },
  "dock.header.picker": { en: "Role picker: {value}", zh: "角色选择器：{value}" },
  "dock.header.activeSuffix": { en: " is active", zh: " 处于激活状态" },
  "dock.header.expand": { en: ". Expand role list.", zh: "。展开角色列表。" },
  "dock.header.collapse": { en: ". Collapse role list.", zh: "。收起角色列表。" },
  "dock.filter.placeholder": { en: "Filter roles", zh: "筛选角色" },
  "dock.filter.clear": { en: "Clear filter", zh: "清除筛选" },
  "dock.list.label": { en: "Switchable roles", zh: "可切换角色" },
  "dock.count.filtered": { en: "{shown} of {total}", zh: "{shown}/{total}" },
  "dock.empty.noMatch": { en: "No roles match “{query}”", zh: "没有匹配“{query}”的角色" },
  "dock.empty.loadFailedTitle": { en: "Couldn't load roles", zh: "无法加载角色" },
  "dock.empty.none": {
    en: "No switchable roles in this project.",
    zh: "当前项目没有可切换的角色。",
  },
  "dock.action.reload": { en: "Reload", zh: "重新加载" },
  "dock.action.retry": { en: "Retry", zh: "重试" },
  "dock.action.clear": { en: "Return to base agent", zh: "返回基础代理" },
  "dock.action.clearMeta": { en: "clear active role", zh: "清除当前角色" },
  "dock.action.switchTo": { en: "Switch to {name}", zh: "切换到 {name}" },

  // ── Roles / settings page ───────────────────────────────────────────────
  "roles.title": { en: "Rolebox", zh: "Rolebox" },
  "roles.count.one": { en: "{count} role", zh: "{count} 个角色" },
  "roles.count.other": { en: "{count} roles", zh: "{count} 个角色" },
  "roles.action.refresh": { en: "Refresh", zh: "刷新" },
  "roles.action.retry": { en: "Retry", zh: "重试" },
  "roles.action.reload": { en: "Reload roles", zh: "重新加载角色" },
  "roles.action.openMonitor": { en: "Open monitor", zh: "打开监控" },
  "roles.description.monitorHint": {
    en: "Open the Rolebox tab next to Chat and Trajectory to monitor this session.",
    zh: "在 Chat 和 Trajectory 旁的 Rolebox 标签页中监控当前会话。",
  },
  "roles.status.loading": { en: "Loading roles…", zh: "正在加载角色…" },
  "roles.status.refreshing": { en: "Refreshing…", zh: "正在刷新…" },
  "roles.status.loadedOne": {
    en: "Loaded {count} role · {time}",
    zh: "已加载 {count} 个角色 · {time}",
  },
  "roles.status.loadedOther": {
    en: "Loaded {count} roles · {time}",
    zh: "已加载 {count} 个角色 · {time}",
  },
  "roles.status.loadFailed": { en: "Failed to load roles: {error}", zh: "加载角色失败：{error}" },
  "roles.status.reloading": { en: "Reloading roles…", zh: "正在重新加载角色…" },
  "roles.status.reloadFailed": {
    en: "Role reload failed: {error}",
    zh: "角色重新加载失败：{error}",
  },
  "roles.status.reloaded": {
    en: "Reloaded roles — {discovered} discovered, {resolved} resolved, {skipped} skipped",
    zh: "角色已重新加载 — 发现 {discovered}，解析 {resolved}，跳过 {skipped}",
  },
  "roles.state.empty": { en: "No roles loaded", zh: "未加载角色" },
  "roles.card.unnamed": { en: "Unnamed role", zh: "未命名角色" },
  "roles.card.noId": { en: "no id reported", zh: "未报告 id" },
  "roles.card.noDescription": { en: "No description", zh: "暂无描述" },
  "roles.kv.model": { en: "Model", zh: "模型" },
  "roles.kv.mode": { en: "Mode", zh: "模式" },
  "roles.kv.maxSteps": { en: "Max steps", zh: "最大步数" },
  "roles.kv.noMaxStepsTitle": {
    en: "No maxSteps declared on the definition",
    zh: "定义中未声明 maxSteps",
  },
  "roles.kv.notSet": { en: "not set", zh: "未设置" },
  "roles.value.default": { en: "default", zh: "默认" },
  "roles.value.primary": { en: "primary", zh: "主模式" },
  "roles.tools.title": { en: "Tool policy", zh: "工具策略" },
  "roles.tools.allow": { en: "Allow", zh: "允许" },
  "roles.tools.deny": { en: "Deny", zh: "拒绝" },
  "roles.tools.none": { en: "none", zh: "无" },
  "roles.tools.more": { en: "+{count} more", zh: "+{count} 个" },
  "roles.tools.noneDeclared": {
    en: "Tool policy: none declared",
    zh: "工具策略：未声明",
  },
  "roles.error.invalidResponse": { en: "Invalid server response", zh: "服务器响应无效" },

  // ── Logs panel ──────────────────────────────────────────────────────────
  "logs.title": { en: "Logs", zh: "日志" },
  "logs.live.paused": { en: "Paused", zh: "已暂停" },
  "logs.live.polling": { en: "Polling", zh: "轮询中" },
  "logs.live.hidden": { en: "Hidden", zh: "隐藏" },
  "logs.live.titlePaused": {
    en: "Polling is paused — Resume continues from the same cursor.",
    zh: "轮询已暂停 — 点击继续将从当前位置恢复。",
  },
  "logs.live.titlePolling": {
    en: "The view refreshes when the log source changes; while this tab is visible it also re-reads every {seconds}s as a fallback.",
    zh: "日志源变化时视图会自动刷新；标签页可见时还会每 {seconds} 秒作为兜底重新读取。",
  },
  "logs.live.titleHidden": {
    en: "This tab is hidden — refreshing stops until it is visible again.",
    zh: "标签页已隐藏 — 刷新会停止，直到重新可见。",
  },
  "logs.filter.channelLabel": { en: "Channel filter", zh: "通道筛选" },
  "logs.filter.allChannels": { en: "All channels", zh: "所有通道" },
  "logs.action.thisSession": { en: "This session", zh: "当前会话" },
  "logs.action.thisSessionTitle": {
    en: "Only records whose scope carries session {session}",
    zh: "仅显示作用域包含会话 {session} 的记录",
  },
  "logs.action.resume": { en: "Resume", zh: "继续" },
  "logs.action.pause": { en: "Pause", zh: "暂停" },
  "logs.action.refresh": { en: "Refresh", zh: "刷新" },
  "logs.action.retry": { en: "Retry", zh: "重试" },
  "logs.source.label": { en: "Source", zh: "来源" },
  "logs.source.notRead": { en: "not read yet", zh: "尚未读取" },
  "logs.fact.records": { en: "records", zh: "记录" },
  "logs.fact.skipped": { en: "skipped", zh: "跳过" },
  "logs.fact.dropped": { en: "dropped by buffer cap", zh: "超出缓冲上限" },
  "logs.morePending": {
    en: "More records are waiting at the cursor — the next poll continues from here.",
    zh: "游标后还有更多记录 — 下次轮询会继续读取。",
  },
  "logs.status.starting": { en: "Starting the log view…", zh: "正在启动日志视图…" },
  "logs.status.live": { en: "Log view live", zh: "日志视图已连接" },
  "logs.status.recovered": {
    en: "Log view recovered — live updates resumed",
    zh: "日志视图已恢复 — 实时更新继续",
  },
  "logs.status.readFailed": { en: "Read failed", zh: "读取失败" },
  "logs.status.failedRead": {
    en: "Failed to read the log view: {error}",
    zh: "读取日志视图失败：{error}",
  },
  "logs.empty.title": { en: "No records yet.", zh: "暂无记录。" },
  "logs.empty.waiting": {
    en: "Waiting for the first answer from the log view.",
    zh: "正在等待日志视图的首次响应。",
  },
  "logs.empty.reading": {
    en: "Reading {path}. Records appear here as the platform logs them; a process that has not logged yet leaves this pane empty.",
    zh: "正在读取 {path}。平台写入日志后会显示在这里；尚未写入日志的进程会让此面板保持为空。",
  },
  "logs.empty.skipped": {
    en: "{count} malformed line(s) were skipped at the source.",
    zh: "{count} 条格式错误的行已在源头跳过。",
  },
} as const satisfies Record<string, DockCopyEntry>;

export type DockKey = keyof typeof DOCK_COPY;

export const DOCK_KEYS = Object.keys(DOCK_COPY) as DockKey[];

function buildDictionary(locale: "en" | "zh"): Record<string, string> {
  const dictionary: Record<string, string> = {};
  for (const key of DOCK_KEYS) dictionary[key] = DOCK_COPY[key][locale];
  return dictionary;
}

export const en: Record<string, string> = buildDictionary("en");
export const zh: Record<string, string> = buildDictionary("zh");

/** A component's namespace-bound copy helper. */
export type DockTranslate = (key: DockKey, params?: Record<string, unknown>) => string;

/** Resolve one key through the optional slot `t` seat, falling back to English. */
export function dockCopy(
  t: ((key: string, params?: Record<string, unknown>) => string) | undefined,
  key: DockKey,
  params?: Record<string, unknown>,
): string {
  const template = t?.(key, params) ?? en[key] ?? key;
  if (params === undefined) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in params ? String(params[name]) : match);
}
