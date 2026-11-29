import { parseRepository, repositoryLink } from './ui';
import type { Theme } from './types';

// This is an application-level vocabulary, not IPC, shell, or model tool calls.
export type AppCommand = { action: 'check_updates' } | { action: 'find'; query: string } | { action: 'subscribe'; repository: string } | { action: 'theme'; theme: Theme };
const themes = { light: '浅色', dark: '深色', system: '跟随系统' } as const;
const invalid = '没有生成可执行的应用命令。可以要求检查更新、查找资源、订阅仓库或切换外观。';
function safeText(v: unknown, max: number): v is string { return typeof v === 'string' && v.length <= max && !!v.trim() && !/[\p{Cc}\p{Cf}]/u.test(v); }
export function validateCommand(value: unknown): AppCommand {
  if (value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, 'action')) {
    const v = value as Record<string,unknown>, keys = Object.keys(v);
    if (v.action === 'check_updates' && keys.length === 1) return { action: v.action };
    if (keys.length === 2) {
      if (v.action === 'find' && safeText(v.query, 120)) return { action: v.action, query: v.query.trim() };
      if (v.action === 'theme' && typeof v.theme === 'string' && Object.hasOwn(themes, v.theme)) return { action: v.action, theme: v.theme as Theme };
      if (v.action === 'subscribe' && safeText(v.repository, 220)) {
        const link = repositoryLink(v.repository), repo = link && parseRepository(link);
        if (repo) return { action: v.action, repository: repo };
      }
    }
  }
  throw new Error(invalid);
}
export function parseCommandReply(raw: string): AppCommand {
  if (typeof raw !== 'string' || raw.length > 2400) throw new Error(invalid);
  const text = raw.trim(); const fenced = /^```(?:json)?\s*\n([\s\S]+?)\n```$/i.exec(text);
  let value: unknown; try { value = JSON.parse(fenced?.[1] ?? text); } catch { throw new Error(invalid); }
  return validateCommand(value);
}
export function instructionForCommand(request: string) {
  return `将用户的一条指令分类为 ReleaseHub 可显示的一条操作建议，不执行操作。只返回一个 JSON 对象，不要解释。允许的格式：\n{"action":"check_updates"} 检查全部已订阅仓库的版本；\n{"action":"find","query":"用户所说的资源名称"} 在本地资源库查找；\n{"action":"subscribe","repository":"owner/repo"} 订阅用户明确给出的 GitHub 仓库；\n{"action":"theme","theme":"dark"} 主题可为 dark、light、system。\n指令含糊、要求多步、指定的仓库不明确或不是这些功能时返回 {"action":"unsupported"}。不要猜测。以下是用户原话的 JSON 字符串：${JSON.stringify(request.trim())}`;
}
export function commandSummary(command: AppCommand): { title: string; detail: string } {
  switch (command.action) {
    case 'check_updates': return { title:'检查全部更新', detail:'检查资源库中未屏蔽更新的仓库，只读取版本信息，不下载安装包。' };
    case 'find': return { title:`在资源库查找「${command.query}」`, detail:'打开资源库，并用这个关键词筛选软件和文件。' };
    case 'subscribe': return { title:`订阅 ${command.repository}`, detail:'从 GitHub 读取仓库信息，按「软件 · 正式版」加入资源库。本次操作不会下载或安装软件。' };
    case 'theme': return { title:`外观：${themes[command.theme]}`, detail:'更改并保存追新的外观设置，不影响 Windows 主题。' };
  }
}
