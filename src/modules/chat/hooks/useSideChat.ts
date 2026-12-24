import { useCallback, useEffect, useRef, useState } from 'react';

import { useOptionalAuth } from '@/modules/auth';
import { api } from '@/shared/api';
import type { LLMProvider, Project, ProjectSession, ServerEvent, SideChatQuoteRequest } from '@/shared/types';
import { getHubResourceBackend } from '@/shared/utils';

type SideChatState = { session: ProjectSession | null; model?: string; open: boolean; quotes: SideChatQuoteRequest[]; creating: boolean; closing?: boolean; error?: string };

/** ChatInterface owns parent-specific side panels; the backend is authoritative for their identity and closed state. */
export function useSideChat(project: Project | null, parentId: string | null, provider: LLMProvider, model: string, parentTitle?: string,
  options: { enabled?: boolean; subscribe?: (listener: (event: ServerEvent) => void) => () => void } = {}) {
  const account = useOptionalAuth()?.user?.id ?? 'anonymous';
  const backend = project?.__hubBackendId ?? getHubResourceBackend('project', project?.projectId) ?? '';
  const scope = JSON.stringify([account, backend, project?.projectId, parentId]);
  const enabled = options.enabled !== false;
  const subscribe = options.subscribe;
  // Keep each parent's draft separate, including across retained main-chat views.
  const [states, setStates] = useState<Record<string, SideChatState>>({});
  // Creation and authoritative lookups must not overwrite a newer close/create operation.
  const versions = useRef(new Map<string, number>());
  const pending = useRef(new Set<string>());
  const readLink = useCallback((): SideChatState => {
    try {
      const saved = JSON.parse(localStorage.getItem(`cloudcli:side-chat:${scope}`) || 'null');
      if (typeof saved?.id === 'string' && ['codex', 'claude'].includes(saved.provider)) return { session: { id: saved.id, __provider: saved.provider, summary: '侧聊' }, model: saved.model, open: false, quotes: [], creating: false };
    } catch { /* UI caching is optional. */ }
    return { session: null, open: false, quotes: [], creating: false };
  }, [scope]);
  const saveLink = useCallback((session: ProjectSession | null, selectedModel?: string) => {
    try {
      if (session) localStorage.setItem(`cloudcli:side-chat:${scope}`, JSON.stringify({ id: session.id, provider: session.__provider, model: selectedModel }));
      else localStorage.removeItem(`cloudcli:side-chat:${scope}`);
    } catch { /* The authoritative link is still saved on the backend. */ }
  }, [scope]);
  const state = states[scope] ?? readLink();
  const update = useCallback((change: (previous: SideChatState) => SideChatState) => {
    setStates(previous => ({ ...previous, [scope]: change(previous[scope] ?? readLink()) }));
  }, [scope, readLink]);
  const lookup = useCallback(async () => {
    if (!enabled || !parentId) return;
    const version = versions.current.get(scope) ?? 0;
    try {
      const response = await api.sideChat(parentId);
      if (!response.ok) return;
      let side = (await response.json()).data;
      const legacy = readLink();
      if (!side && legacy.session) {
        // Migrate only an explicit old per-parent link, never infer identity from the name “侧聊”.
        const adopted = await api.sideChatAction(parentId, legacy.session.id, 'adopt');
        if (adopted.ok) side = { id: legacy.session.id, provider: legacy.session.__provider, model: legacy.model };
      }
      if ((versions.current.get(scope) ?? 0) !== version) return;
      const session = side?.id ? { id: side.id, __provider: side.provider as LLMProvider, summary: '侧聊' } : null;
      saveLink(session, side?.model || legacy.model);
      update(previous => previous.creating || previous.closing ? previous : { ...previous, session, model: side?.model || legacy.model, open: session ? previous.open : false });
    } catch { /* Keep cached UI on transient failures; do not create a substitute thread. */ }
  }, [enabled, parentId, scope, readLink, saveLink, update]);
  useEffect(() => {
    if (!enabled) return;
    let mounted = true;
    queueMicrotask(() => { if (mounted) void lookup(); });
    const resume = () => { void lookup(); };
    window.addEventListener('focus', resume);
    const unsubscribe = subscribe?.(event => {
      if (event.kind === 'session_list_state_changed' || event.kind === 'websocket_reconnected') void lookup();
    });
    return () => { mounted = false; window.removeEventListener('focus', resume); unsubscribe?.(); };
  }, [enabled, lookup, subscribe]);
  const addSelection = useCallback(async (text: string) => {
    if (!enabled || !project || !parentId || state.closing || (!text.trim() && !state.quotes.length)) return;
    const quote = { id: crypto.randomUUID(), text, source: parentTitle };
    update(previous => ({ ...previous, open: true, error: undefined, quotes: text.trim() ? [...previous.quotes, quote] : previous.quotes }));
    if (state.session || pending.current.has(scope)) return;
    pending.current.add(scope);
    versions.current.set(scope, (versions.current.get(scope) ?? 0) + 1);
    update(previous => ({ ...previous, creating: true }));
    try {
      const ready = await api.sideChat(parentId);
      if (!ready.ok) throw new Error('后端尚未支持专属侧聊或连接失败，请检查连接并手动重启已部署的后端');
      const response = await api.providers.createSession({ provider, projectPath: project.fullPath || project.path || '', model, permissionMode: 'plan', sideChatParentId: parentId }, backend || undefined);
      const payload = await response.json();
      const id = payload?.data?.sessionId;
      if (!response.ok || typeof id !== 'string') throw new Error(payload?.message || `创建侧聊失败（HTTP ${response.status}）`);
      const session = { id, __provider: provider, summary: '侧聊' };
      saveLink(session, model);
      update(previous => ({ ...previous, session, model, creating: false }));
      void api.renameSession(id, '侧聊').catch(() => {});
    } catch (error) {
      update(previous => ({ ...previous, creating: false, error: error instanceof Error ? error.message : '创建侧聊失败' }));
    } finally { pending.current.delete(scope); }
  }, [enabled, project, parentId, parentTitle, provider, model, backend, scope, state.session, state.quotes.length, state.closing, update, saveLink]);
  const close = useCallback(async () => {
    if (!parentId || !state.session || state.creating || state.closing) return;
    update(previous => ({ ...previous, closing: true }));
    versions.current.set(scope, (versions.current.get(scope) ?? 0) + 1);
    try {
      // Validate/adopt legacy links before closing, so old cards also disappear from ordinary lists.
      const adopted = await api.sideChatAction(parentId, state.session.id, 'adopt');
      if (!adopted.ok) throw new Error('无法确认侧聊归属，请刷新后重试');
      const response = await api.sideChatAction(parentId, state.session.id, 'close');
      if (!response.ok) throw new Error(`关闭侧聊失败（HTTP ${response.status}）`);
      saveLink(null);
      update(() => ({ session: null, open: false, quotes: [], creating: false }));
    } catch (error) { update(previous => ({ ...previous, closing: false, error: error instanceof Error ? error.message : '关闭侧聊失败' })); }
  }, [parentId, state.session, state.creating, state.closing, update, scope, saveLink]);
  return { ...state, addSelection, close, setOpen: (open: boolean) => update(previous => ({ ...previous, open })), consumeQuotes: () => update(previous => ({ ...previous, quotes: [] })) };
}
