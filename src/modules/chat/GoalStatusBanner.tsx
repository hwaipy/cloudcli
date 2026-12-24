import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CircleCheck, CirclePause, CircleAlert, LoaderCircle, Play, Pause, RefreshCw, Square, Target, Trash2, MessageSquarePlus, MoreHorizontal, Pencil, Eye } from 'lucide-react';

import { updateObservedGoalStatus, useObservedGoalMetadata } from '@/modules/chat/hooks/useObservedGoalStatus';
import { formatDuration, getHubStorageKey } from '@/shared/utils';
import { api, readApiJson } from '@/shared/api';
import { Dialog, DialogContent, DialogTitle, useAppContextMenu } from '@/shared/ui';

type GoalState = { checkedAt?: number; stale?: boolean; refreshError?: string; goal: { status: string; objective: string; tokensUsed?: number; tokenBudget?: number | null; timeUsedSeconds?: number } | null; busy: boolean; resumeError?: string };
type Props = { sessionId: string | null; enabled: boolean; running: boolean; latestReply: string; interrupted?: boolean; readOnly?: boolean; onStop?: () => void; onExplain?: () => void };
type Action = 'pause' | 'resume' | 'clear' | 'update';

/** ChatInterface presents native Goal state and the controls valid for that state. */
export function GoalStatusBanner({ sessionId, enabled, running, latestReply, interrupted = false, readOnly = false, onStop, onExplain }: Props) {
  const openMenu = useAppContextMenu();
  const details = useRef<HTMLDetailsElement>(null);
  // Drafts are scoped to the session/account and survive failed saves without touching the running Goal.
  const [editor, setEditor] = useState<{ key: string; original: string; text: string; error?: string } | null>(null);
  // Every result belongs to its original session/account, including mutation errors.
  const [snapshot, setSnapshot] = useState<{ id: string; account: string; data: GoalState } | null>(null);
  const [error, setError] = useState<{ id: string; account: string; message: string } | null>(null);
  // Refresh after controls, slash commands, visibility changes and runtime transitions.
  const [revision, setRevision] = useState(0);
  // Serialize user controls while a native RPC is awaiting acknowledgement.
  const [pending, setPending] = useState<{ key: string; action: Action } | null>(null);
  const lock = useRef(false);
  // A newer mutation/refresh invalidates an older state read in the same session.
  const generation = useRef(0);
  const meta = useObservedGoalMetadata(sessionId || '');
  const account = getHubStorageKey('goal-status');
  const key = `${account}:${sessionId}`;
  const activeKey = useRef(key);
  useLayoutEffect(() => { activeKey.current = key; }, [key]);
  useEffect(() => {
    if (!enabled || !sessionId) return;
    let cancelled = false;
    let reading = false;
    let followup: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      if (reading || lock.current || document.visibilityState === 'hidden') return;
      reading = true;
      const request = ++generation.current;
      try {
        const payload = await readApiJson<{ data: GoalState }>(await api.continuousTask.get(sessionId));
        if (!cancelled && request === generation.current) {
          setSnapshot({ id: sessionId, account, data: payload.data });
          setError(null);
          updateObservedGoalStatus(`${account}:${sessionId}`, payload.data.goal?.status || '');
          if (payload.data.stale && !payload.data.refreshError) followup = setTimeout(() => void refresh(), 1500);
        }
      } catch (failure) {
        if (!cancelled && request === generation.current) setError({ id: sessionId, account, message: failure instanceof Error ? failure.message : '状态读取失败' });
      } finally { reading = false; }
    };
    void refresh();
    const timer = running ? setInterval(() => void refresh(), 30000) : undefined;
    const shown = () => { if (document.visibilityState === 'visible') void refresh(); };
    const changed = (event: Event) => { if ((event as CustomEvent).detail === sessionId) void refresh(); };
    document.addEventListener('visibilitychange', shown);
    window.addEventListener('cloudcli-goal-changed', changed);
    return () => { cancelled = true; clearTimeout(followup); clearInterval(timer); document.removeEventListener('visibilitychange', shown); window.removeEventListener('cloudcli-goal-changed', changed); };
  }, [sessionId, enabled, running, revision, account]);
  const confirmed = snapshot?.id === sessionId && snapshot.account === account ? snapshot.data : null;
  // A compact observation can paint immediately. Unknown never fabricates a card,
  // and older catalog entries cannot overwrite a newer native confirmation.
  const useMeta = meta && meta.state !== 'unknown' && (meta.checkedAt ?? 0) >= (confirmed?.checkedAt ?? 0);
  const data = useMeta ? { ...confirmed, goal: meta.state === 'none' ? null : { ...confirmed?.goal, status: meta.state, objective: confirmed?.goal?.objective || '' }, busy: running, stale: meta.stale, checkedAt: meta.checkedAt ?? undefined } : confirmed;
  const failure = error?.id === sessionId && error.account === account ? error.message : '';
  const action = pending?.key === key ? pending.action : null;
  const refresh = () => setRevision(value => value + 1);
  const control = async (next: Exclude<Action, 'update'>) => {
    if (!sessionId || lock.current || readOnly || failure) return;
    lock.current = true;
    const request = ++generation.current;
    setPending({ key, action: next });
    try {
      await readApiJson(await api.continuousTask.action(sessionId, next));
      // Accepted does not imply running. Keep controls pending through the native read.
      const payload = await readApiJson<{ data: GoalState }>(await api.continuousTask.get(sessionId));
      if (activeKey.current === key && generation.current === request) {
        setSnapshot({ id: sessionId, account, data: payload.data });
        setError(null);
        updateObservedGoalStatus(key, payload.data.goal?.status || '');
      }
    } catch (problem) {
      if (activeKey.current === key) setError({ id: sessionId, account, message: problem instanceof Error ? problem.message : 'Goal 操作失败' });
    } finally { lock.current = false; setPending(null); if (activeKey.current !== key) setRevision(value => value + 1); }
  };
  const saveObjective = async (resume: boolean) => {
    if (!editor || editor.key !== key || !sessionId || lock.current || readOnly) return;
    const draft = editor;
    lock.current = true;
    const request = ++generation.current;
    setPending({ key, action: 'update' });
    try {
      const payload = await readApiJson<{ data: GoalState }>(await api.continuousTask.update(sessionId, {
        objective: draft.text.trim(), expectedObjective: draft.original, resume,
      }));
      if (activeKey.current !== key || generation.current !== request) return;
      if (payload.data.goal?.objective !== draft.text.trim()) throw new Error('新目标尚未确认保存，请刷新状态后重试。');
      setSnapshot({ id: sessionId, account, data: payload.data });
      setError(null);
      updateObservedGoalStatus(key, payload.data.goal.status);
      if (payload.data.resumeError) setEditor({ ...draft, original: draft.text.trim(), error: payload.data.resumeError });
      else { setEditor(null); refresh(); }
    } catch (problem) {
      if (activeKey.current === key) setEditor({ ...draft, error: problem instanceof Error ? problem.message : '保存失败，内容已保留。' });
    } finally { lock.current = false; setPending(null); }
  };
  if (!enabled || !sessionId) return null;
  // Unknown, unsupported and absent Goals stay invisible. Read errors must
  // not introduce a Goal UI until the backend has confirmed a goal exists.
  if (!data?.goal || data.goal.status === 'complete') return null;
  const goal = data.goal;
  const busy = running || data.busy;
  const wasInterrupted = goal.status === 'active' && !busy && interrupted;
  const idleActive = goal.status === 'active' && !busy;
  const stopped = idleActive || ['paused', 'blocked', 'budgetLimited', 'usageLimited'].includes(goal.status);
  const labels: Record<string, string> = { active: busy ? '运行中' : wasInterrupted ? '已中断' : '等待继续', paused: busy ? '暂停中（当前轮继续）' : '已暂停', blocked: '需要处理', complete: '已完成', budgetLimited: '预算已用尽', usageLimited: '用量受限' };
  const known = goal.status in labels;
  const canResume = ['active', 'paused', 'blocked', 'usageLimited'].includes(goal.status) && !busy;
  const canPause = goal.status === 'active';
  const disabled = Boolean(pending || failure || readOnly);
  const Icon = action ? LoaderCircle : goal.status === 'complete' ? CircleCheck : goal.status === 'paused' ? CirclePause : stopped ? CircleAlert : Target;
  const button = 'inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs hover:bg-accent disabled:opacity-40';
  return <section role="status" aria-label="Goal 控制" className="my-2 rounded-xl border border-border/60 bg-muted/25 px-3 py-2 text-sm text-foreground/85">
    <div title={data.stale ? '显示最近确认状态，后台正在更新' : undefined} className="flex flex-wrap items-center gap-1">
      <Icon aria-hidden className={`mr-1 h-4 w-4 text-muted-foreground ${action ? 'animate-spin' : ''}`} />
      <strong className="mr-auto font-medium">Goal · {action ? { pause: '暂停中…', resume: '继续中…', clear: '清除中…', update: '保存中…' }[action] : labels[goal.status] || '状态暂不可确认'}</strong>
      {canPause && <button className={button} disabled={disabled} onClick={() => void control('pause')}><Pause className="h-3.5 w-3.5" />暂停</button>}
      {canResume && <button className={button} disabled={disabled} onClick={() => void control('resume')}><Play className="h-3.5 w-3.5" />{goal.status === 'blocked' || goal.status === 'usageLimited' ? '尝试继续' : '继续'}</button>}
      {goal.status === 'blocked' && onExplain && <button className={button} disabled={disabled} onClick={onExplain}><MessageSquarePlus className="h-3.5 w-3.5" />补充说明</button>}
      <button className={button} disabled={disabled} aria-label="更多 Goal 操作" onClick={event => openMenu(event, [
        { key: 'goal-view', label: '查看完整目标', icon: Eye, onSelect: () => { if (details.current) details.current.open = true; } },
        { key: 'goal-edit', label: '编辑目标', icon: Pencil, disabled: !goal.objective || !confirmed?.goal?.objective, onSelect: () => setEditor({ key, original: goal.objective, text: goal.objective }) },
        { key: 'goal-clear', label: '清除目标', icon: Trash2, onSelect: () => { if (window.confirm('清除 Goal？聊天和文件会保留，当前执行轮次不会中断。')) void control('clear'); } },
      ], { includeGeneric: false })}><MoreHorizontal className="h-3.5 w-3.5" /></button>
      <button className={button} disabled={Boolean(action)} onClick={refresh} aria-label="刷新 Goal 状态"><RefreshCw className="h-3.5 w-3.5" /></button>
    </div>
    <details ref={details} className="mt-1">
      <summary className="cursor-pointer truncate text-muted-foreground" title={goal.objective}>{goal.objective ? '目标：' : '查看目标与详情'}{goal.objective.replace(/\s+/g, ' ').slice(0, 60)}{goal.objective.length > 60 ? '…' : ''}</summary>
      <div className="mt-2 max-h-48 space-y-2 overflow-y-auto whitespace-pre-wrap break-words">
        <p>{goal.objective}</p>
    {data.stale && <p className="mt-1 text-xs text-muted-foreground">显示最近确认的状态，后台正在更新。{data.refreshError || ''}</p>}
    {idleActive && !wasInterrupted && <p className="mt-1 text-xs text-muted-foreground">目标仍有效，但当前没有执行轮次。目标尚未完成，可点击“继续”恢复；暂未取得可确认的停止原因。</p>}
    {wasInterrupted && <p className="mt-1 text-xs text-muted-foreground">最近一轮被中断，目标仍保留，尚未完成。可点击“继续”恢复；中断记录本身无法区分手动停止与后端异常退出。</p>}
    {goal.status === 'paused' && busy && <p className="mt-1 text-xs text-muted-foreground">当前轮结束后不再自动续跑。</p>}
    {goal.status === 'blocked' && <p className="mt-1 text-xs text-muted-foreground">请查看最近回复中的阻塞原因；继续不会自动授予权限。</p>}
    {goal.status === 'budgetLimited' && <p className="mt-1 text-xs text-muted-foreground">预算已用尽。当前接口不支持单独调整已有目标预算，无法直接继续。</p>}
    {goal.status === 'usageLimited' && <p className="mt-1 text-xs text-muted-foreground">请等待服务商额度恢复，再尝试继续。</p>}

        {goal.timeUsedSeconds != null && <p className="text-xs text-muted-foreground">累计用时 {formatDuration(goal.timeUsedSeconds * 1000)}</p>}
        {goal.tokensUsed != null && <p className="text-xs text-muted-foreground">Token {goal.tokensUsed.toLocaleString()} / {goal.tokenBudget == null ? '不限额' : goal.tokenBudget.toLocaleString()}</p>}
        {latestReply && <p className="text-xs">最近助手回复：{latestReply}</p>}
        <p className="text-xs text-muted-foreground">暂停后当前轮继续执行；清除目标不会中断当前轮、删除聊天或恢复文件。</p>
        <div className="flex gap-1">
          {busy && onStop && <button className={button} disabled={disabled} onClick={onStop}><Square className="h-3.5 w-3.5" />停止当前轮</button>}
          {known && <button className={button} disabled={disabled} onClick={() => { if (window.confirm('清除 Goal？聊天和文件会保留，当前执行轮次不会中断。')) void control('clear'); }}><Trash2 className="h-3.5 w-3.5" />清除目标</button>}
        </div>
      </div>
    </details>
    {goal.status === 'blocked' && <p className="mt-1 text-xs text-muted-foreground">处理阻塞后再继续。</p>}
    {goal.status === 'budgetLimited' && <p className="mt-1 text-xs text-muted-foreground">需调整预算，暂不支持直接继续。</p>}
    {goal.status === 'usageLimited' && <p className="mt-1 text-xs text-muted-foreground">额度恢复后再继续。</p>}
    {failure && <p role="alert" className="mt-2 text-xs text-destructive">{failure}（保留最近已知状态）<button className="ml-2 underline" onClick={refresh}>重试</button></p>}
    <Dialog open={editor?.key === key} onOpenChange={open => { if (!open && !action) setEditor(null); }}>
      <DialogContent className="max-h-[85dvh] w-[calc(100%-2rem)] max-w-xl overflow-y-auto">
        <DialogTitle>编辑目标</DialogTitle>
        <p className="mt-2 text-xs text-muted-foreground">保存会修改当前 Goal。取消不会改变运行状态。</p>
        <label className="mt-4 block text-sm" htmlFor="goal-objective-editor">目标与验收标准</label>
        <textarea id="goal-objective-editor" autoFocus rows={9} maxLength={4000} disabled={Boolean(action)} className="mt-2 w-full resize-y rounded-lg border border-border bg-background p-3 text-sm leading-relaxed" value={editor?.key === key ? editor.text : ''} onChange={event => setEditor(value => value?.key === key ? { ...value, text: event.target.value, error: undefined } : value)} />
        {editor?.key === key && editor.error && <p role="alert" className="mt-2 text-sm text-destructive">{editor.error}</p>}
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <button className={button} disabled={Boolean(action)} onClick={() => setEditor(null)}>取消</button>
          <button className={button} disabled={Boolean(action) || readOnly || !editor?.text.trim()} onClick={() => void saveObjective(false)}>{action === 'update' && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}保存</button>
          {canResume && <button className={button} disabled={Boolean(action) || readOnly || !editor?.text.trim()} onClick={() => void saveObjective(true)}>保存并继续</button>}
        </div>
      </DialogContent>
    </Dialog>
  </section>;
}
