import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { TranscriptSessionContext } from '@/modules/chat/context/TranscriptSessionContext';
import { LazyHistoryToolGroup, LiveHistoryToolGroup } from '@/modules/chat/transcript/LazyHistoryToolGroup';
import { i18n } from '@/modules/i18n';
import type { ChatMessage, HistoryToolGroup, NormalizedMessage } from '@/shared/types';
const mocks = vi.hoisted(() => ({ calls: vi.fn(), liveCalls: vi.fn(), detail: vi.fn() }));
vi.mock('@/shared/api', () => ({ api: { providers: { historyCalls: mocks.calls, liveHistoryCalls: mocks.liveCalls, historyDetail: mocks.detail } }, readApiJson: async (response: Response) => {
        const value = await response.json();
        if (!response.ok)
            throw Object.assign(new Error(value.error), { code: value.code });
        return value;
    } }));
vi.mock('@/modules/chat/transcript/MessageComponent', () => ({ default: ({ message }: {
        message: {
            toolInput?: string;
            toolResult?: {
                content?: string;
            };
        };
    }) => <div data-testid="detail">{message.toolInput}{message.toolResult?.content}</div> }));
const group: HistoryToolGroup = { sessionId: 'one', revision: 'revision-a', groupId: 'group-a', count: 2, counts: { script: 2 }, endTimestamp: '2026-11-19T00:00:02Z' };
const header = { id: 'call-a', name: 'Bash', preview: 'short command', timestamp: '2026-11-19T00:00:01Z', isError: false };
const detail: NormalizedMessage = { id: 'detail-a', sessionId: 'one', provider: 'codex', timestamp: header.timestamp, kind: 'tool_use', toolName: 'Bash', toolId: 'native-a', toolInput: { command: 'complete script' }, toolResult: { content: 'complete output', isError: false } };
const response = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200 });
const mount = (value = group) => render(<LazyHistoryToolGroup group={value} createDiff={() => []} provider="codex"/>);
beforeEach(async () => { await i18n.changeLanguage('zh-CN'); mocks.calls.mockReset(); mocks.liveCalls.mockReset(); mocks.detail.mockReset(); });
afterEach(cleanup);
test('three layers fetch nothing until requested, with visible loading and reusable details', async () => {
    let headersReady!: (r: Response) => void;
    let bodyReady!: (r: Response) => void;
    mocks.calls.mockReturnValue(new Promise<Response>(resolve => { headersReady = resolve; }));
    mocks.detail.mockReturnValue(new Promise<Response>(resolve => { bodyReady = resolve; }));
    mount();
    expect(mocks.calls).not.toHaveBeenCalled();
    expect(mocks.detail).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '运行脚本 2 次' }));
    expect(screen.getByRole('status')).toBeTruthy();
    expect(mocks.calls).toHaveBeenCalledTimes(1);
    await act(async () => headersReady(response({ calls: [header], hasMore: false })));
    expect(screen.getByText('short command')).toBeTruthy();
    expect(mocks.detail).not.toHaveBeenCalled();
    expect(screen.queryByText('complete output')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Bash short command' }));
    expect(screen.getByRole('status')).toBeTruthy();
    await act(async () => bodyReady(response(detail)));
    expect(screen.getByTestId('detail').textContent).toContain('complete output');
    fireEvent.click(screen.getByRole('button', { name: 'Bash short command' }));
    fireEvent.click(screen.getByRole('button', { name: 'Bash short command' }));
    expect(mocks.detail).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '运行脚本 2 次' }));
    fireEvent.click(screen.getByRole('button', { name: '运行脚本 2 次' }));
    expect(mocks.calls).toHaveBeenCalledTimes(1);
});
test('aborted header responses cannot populate a collapsed or different snapshot', async () => {
    let ready!: (r: Response) => void;
    mocks.calls.mockReturnValue(new Promise<Response>(resolve => { ready = resolve; }));
    mount();
    fireEvent.click(screen.getByRole('button', { name: '运行脚本 2 次' }));
    const signal = mocks.calls.mock.calls[0][2].signal as AbortSignal;
    fireEvent.click(screen.getByRole('button', { name: '运行脚本 2 次' }));
    expect(signal.aborted).toBe(true);
    await act(async () => ready(response({ calls: [header], hasMore: false })));
    expect(screen.queryByText('short command')).toBeNull();
});
test('failures are local and retryable, without discarding the summary', async () => {
    mocks.calls.mockRejectedValueOnce(new Error('snapshot expired')).mockResolvedValueOnce(response({ calls: [header], hasMore: false }));
    mount();
    fireEvent.click(screen.getByRole('button', { name: '运行脚本 2 次' }));
    await screen.findByRole('alert');
    expect(screen.getByRole('button', { name: '运行脚本 2 次' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByText('short command');
    expect(mocks.calls).toHaveBeenCalledTimes(2);
});
test('header pagination never requests tool bodies', async () => {
    mocks.calls.mockResolvedValueOnce(response({ calls: [header], hasMore: true })).mockResolvedValueOnce(response({ calls: [{ ...header, id: 'call-b', preview: 'another command' }], hasMore: false }));
    mount();
    fireEvent.click(screen.getByRole('button', { name: '运行脚本 2 次' }));
    await screen.findByText('short command');
    fireEvent.click(screen.getByRole('button', { name: '加载更多工具' }));
    await screen.findByText('another command');
    await waitFor(() => expect(mocks.calls).toHaveBeenCalledTimes(2));
    expect(mocks.calls.mock.calls[1][1]).toBe(1);
    expect(mocks.detail).not.toHaveBeenCalled();
});
test('a sidebar search hit loads only its group and matching tool body', async () => {
    mocks.calls.mockResolvedValue(response({ calls: [header], hasMore: false, offset: 0 }));
    mocks.detail.mockResolvedValue(response(detail));
    render(<TranscriptSessionContext.Provider value={{ sessionId: 'one', searchTimestamp: header.timestamp }}><LazyHistoryToolGroup group={{ ...group, startTimestamp: header.timestamp }} createDiff={() => []} provider="codex"/></TranscriptSessionContext.Provider>);
    await screen.findByTestId('detail');
    expect(mocks.calls.mock.calls[0][3]).toBe(header.timestamp);
    expect(mocks.detail).toHaveBeenCalledTimes(1);
});
test('expired tool details refresh the outline before retrying the header list', async () => {
    const reload = vi.fn(async () => { });
    mocks.calls.mockImplementation(async () => response({ calls: [header], hasMore: false, offset: 0 }));
    mocks.detail.mockResolvedValue(new Response(JSON.stringify({ error: 'snapshot expired', code: 'HISTORY_SNAPSHOT_EXPIRED' }), { status: 410 }));
    render(<TranscriptSessionContext.Provider value={{ sessionId: 'one', reloadHistory: reload }}><LazyHistoryToolGroup group={group} createDiff={() => []} provider="codex"/></TranscriptSessionContext.Provider>);
    fireEvent.click(screen.getByRole('button', { name: '运行脚本 2 次' }));
    await screen.findByText('short command');
    fireEvent.click(screen.getByRole('button', { name: 'Bash short command' }));
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.calls).toHaveBeenCalledTimes(2));
});
test('live tools request headers and versioned bodies only while their corresponding level is expanded', async () => {
    const ref = { sessionId: 'one', revision: 'live_run', id: 'call-a', version: 1 };
    const message: ChatMessage = { id: 'compact', type: 'assistant', content: '', timestamp: new Date(header.timestamp), isToolUse: true, toolName: 'Bash', toolInput: '{}', historyToolDetail: ref };
    let version = 1;
    mocks.liveCalls.mockImplementation(async () => response({ calls: [{ ...header, version }], hasMore: false }));
    mocks.detail.mockImplementation(async () => response({ ...detail, historyToolDetail: { ...ref, version } }));
    const view = render(<LiveHistoryToolGroup messages={[message]} createDiff={() => []} provider="codex"/>);
    expect(mocks.liveCalls).not.toHaveBeenCalled();
    expect(mocks.detail).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '运行脚本 1 次' }));
    await screen.findByText('short command');
    expect(mocks.detail).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Bash short command' }));
    await screen.findByTestId('detail');
    expect(mocks.detail).toHaveBeenCalledTimes(1);
    version = 2;
    view.rerender(<LiveHistoryToolGroup messages={[{ ...message, historyToolDetail: { ...ref, version } }]} createDiff={() => []} provider="codex"/>);
    await waitFor(() => expect(mocks.detail).toHaveBeenCalledTimes(2), { timeout: 2500 });
    fireEvent.click(screen.getByRole('button', { name: '运行脚本 1 次' }));
    const headers = mocks.liveCalls.mock.calls.length, bodies = mocks.detail.mock.calls.length;
    version = 3;
    view.rerender(<LiveHistoryToolGroup messages={[{ ...message, historyToolDetail: { ...ref, version } }]} createDiff={() => []} provider="codex"/>);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 900)); });
    expect(mocks.liveCalls).toHaveBeenCalledTimes(headers);
    expect(mocks.detail).toHaveBeenCalledTimes(bodies);
});
