import { formatDuration } from '@/shared/utils';
import { api } from '@/shared/api';

/** Used by the composer to execute /goal as native control RPCs, never as a chat prompt. */
export async function executeCodexGoalCommand(input: string, sessionId: string | null): Promise<string> {
  if (!sessionId) throw new Error('请先创建或打开一个 Codex 会话，再使用 /goal。');
  const match = input.trim().match(/^\/goal(?:\s+([\s\S]*))?$/);
  if (!match) throw new Error('无效的 /goal 命令。');
  const args = (match[1] ?? '').trim();
  const response = !args ? await api.continuousTask.get(sessionId)
    : ['pause', 'resume', 'clear'].includes(args) ? await api.continuousTask.action(sessionId, args as 'pause' | 'resume' | 'clear')
      : await api.continuousTask.start(sessionId, { objective: args });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload?.error?.message || payload?.message || 'Goal 操作失败。');
  const data = payload.data;
  if (data?.supported === false) throw new Error(data.reason || '当前后端不支持原生 Goal。');
  if (args) window.dispatchEvent(new CustomEvent('cloudcli-goal-changed', { detail: sessionId }));
  if (args) return args === 'pause' ? '原生 Goal 已暂停，当前轮结束后不再续跑。'
    : args === 'clear' ? '原生 Goal 已清除，当前轮不会被中断。'
      : args === 'resume' ? '已接受继续原生 Goal 的请求。' : '已接受设置原生 Goal 的请求。';
  if (!data?.goal) return '当前没有原生 Goal。用 `/goal <目标及验收标准>` 创建；用 `/goal pause`、`/goal resume`、`/goal clear` 控制。';
  const goal = data.goal;
  const labels: Record<string, string> = { active: '进行中', paused: '已暂停', complete: '已完成', blocked: '遇到阻塞', budgetLimited: '预算已用尽', usageLimited: '用量受限' };
  const status = goal.status === 'active' && !data.busy ? '等待继续' : labels[goal.status] || goal.status;
  return `**原生 Goal：${status}**\n\n${goal.objective}\n\nToken：${Number(goal.tokensUsed).toLocaleString()} / ${goal.tokenBudget == null ? '不限额' : Number(goal.tokenBudget).toLocaleString()}；累计用时 ${formatDuration(Number(goal.timeUsedSeconds) * 1000)}。`;
}
