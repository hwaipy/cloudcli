import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { useSideChat } from '@/modules/chat/hooks/useSideChat';
import { SideChatPanel } from '@/modules/chat/SideChatPanel';
import { api } from '@/shared/api';
import type { Project } from '@/shared/types';

const project: Project = { projectId: 'side-project', displayName: 'Project', fullPath: '/work/project', __hubBackendId: 'side-backend' };
beforeEach(() => { localStorage.clear(); vi.spyOn(api, 'renameSession').mockResolvedValue(new Response('{}')); vi.spyOn(api, 'sideChat').mockImplementation(async () => new Response(JSON.stringify({ data: null }))); vi.spyOn(api, 'sideChatAction').mockImplementation(async () => new Response('{}')); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); localStorage.clear(); });

test('several selections create one independent session on the correct backend, without submitting to the main chat', async () => {
  let finish!: (response: Response) => void;
  const create = vi.spyOn(api.providers, 'createSession').mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const view = renderHook(({ parent }) => useSideChat(project, parent, 'codex', 'test-model'), { initialProps: { parent: 'main' } });
  let first!: Promise<void>; let second!: Promise<void>;
  act(() => { first = view.result.current.addSelection('first passage'); second = view.result.current.addSelection('second passage'); });
  await waitFor(() => expect(create).toHaveBeenCalledExactlyOnceWith({ provider: 'codex', projectPath: '/work/project', model: 'test-model', permissionMode: 'plan', sideChatParentId: 'main' }, 'side-backend'));
  await act(async () => { finish(new Response(JSON.stringify({ data: { sessionId: 'side-id' } }))); await first; await second; });
  expect(view.result.current.session?.id).toBe('side-id');
  expect(view.result.current.quotes.map(quote => quote.text)).toEqual(['first passage', 'second passage']);
  act(() => view.result.current.consumeQuotes());
  expect(view.result.current.quotes).toEqual([]);
  act(() => view.result.current.setOpen(false));
  view.rerender({ parent: 'other-main' });
  expect(view.result.current.session).toBeNull();
  view.rerender({ parent: 'main' });
  expect(view.result.current.session?.id).toBe('side-id');
  view.unmount();
  const restored = renderHook(() => useSideChat(project, 'main', 'codex', 'test-model'));
  expect(restored.result.current.session?.id).toBe('side-id');
});

test('a failed side creation preserves selected passages and exposes the failure', async () => {
  vi.spyOn(api.providers, 'createSession').mockResolvedValue(new Response(JSON.stringify({ message: 'backend unavailable' }), { status: 503 }));
  const view = renderHook(() => useSideChat(project, 'main', 'codex', 'model'));
  await act(async () => { await view.result.current.addSelection('keep this quote'); });
  expect(view.result.current.error).toBe('backend unavailable');
  expect(view.result.current.quotes[0].text).toBe('keep this quote');
  expect(view.result.current.creating).toBe(false);
});

test('collapsing the headerless side panel retains its mounted draft and provides an edge launcher', () => {
  const onOpenChange = vi.fn();
  const view = render(<SideChatPanel open onOpenChange={onOpenChange} creating={false}><textarea aria-label="draft" defaultValue="keep my question" /></SideChatPanel>);
  fireEvent.click(screen.getByRole('button', { name: '收起侧聊' }));
  expect(onOpenChange).toHaveBeenCalledWith(false);
  const draft = screen.getByRole('textbox');
  view.rerender(<SideChatPanel open={false} onOpenChange={onOpenChange} creating={false}><textarea aria-label="draft" defaultValue="keep my question" /></SideChatPanel>);
  expect(view.container.querySelector('textarea')).toBe(draft);
  expect(screen.queryByRole('banner')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '展开侧聊' }));
  expect(onOpenChange).toHaveBeenLastCalledWith(true);
});

test('closing retires the parent link and does not offer the old side as a recoverable entry', async () => {
  vi.spyOn(api.providers, 'createSession').mockResolvedValue(new Response(JSON.stringify({ data: { sessionId: 'close-side' } })));
  const view = renderHook(() => useSideChat(project, 'close-main', 'codex', 'model'));
  await act(async () => { await view.result.current.addSelection('quoted context'); });
  expect(view.result.current.session?.id).toBe('close-side');
  await act(async () => { await view.result.current.close(); });
  expect(api.sideChatAction).toHaveBeenCalledWith('close-main', 'close-side', 'close');
  expect(view.result.current.session).toBeNull();
  expect(view.result.current.open).toBe(false);
  expect([...Object.keys(localStorage)].some(key => key.includes('close-main'))).toBe(false);
});

test('dragging the edge handle moves it and persists position without opening the chat', () => {
  const onOpenChange = vi.fn();
  render(<SideChatPanel open={false} onOpenChange={onOpenChange} creating={false}><span>chat</span></SideChatPanel>);
  const button = screen.getByRole('button', { name: '展开侧聊' });
  vi.spyOn(button, 'getBoundingClientRect').mockReturnValue({ top: 384 } as DOMRect);
  const pointer = (name: string, y: number) => {
    const event = new Event(name, { bubbles: true });
    Object.defineProperties(event, { pointerId: { value: 1 }, clientY: { value: y } });
    fireEvent(button, event);
  };
  pointer('pointerdown', 400); pointer('pointermove', 600); pointer('pointerup', 600);
  fireEvent.click(button);
  expect(onOpenChange).not.toHaveBeenCalled();
  expect(Number(localStorage.getItem('cloudcli:side-chat-handle-position'))).toBeGreaterThan(0.5);
  expect(localStorage.getItem('cloudcli:side-chat-handle-position')).not.toBeNull();
  fireEvent.click(button);
  expect(onOpenChange).toHaveBeenCalledWith(true);
});

test('Close is distinct from minimize and requires acknowledgement that the entry cannot be recovered', () => {
  const onClose = vi.fn(async () => {});
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  render(<SideChatPanel open onOpenChange={() => {}} onClose={onClose} creating={false}><span>chat</span></SideChatPanel>);
  fireEvent.click(screen.getByRole('button', { name: '关闭侧聊' })); expect(onClose).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  fireEvent.click(screen.getByRole('button', { name: '关闭侧聊' })); expect(onClose).toHaveBeenCalledOnce();
});
