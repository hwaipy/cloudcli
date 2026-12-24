import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import { SessionHistoryLoading } from '@/modules/chat/transcript/SessionHistoryLoading';
const mock = vi.hoisted(() => ({ history: vi.fn(), progress: vi.fn() }));
vi.mock('@/shared/api', () => ({ api: { providers: { sessionMessages: mock.history, sessionHistoryProgress: mock.progress } } }));
beforeEach(async () => { await i18n.changeLanguage('zh-CN'); mock.history.mockReset(); mock.progress.mockReset(); });
afterEach(() => vi.restoreAllMocks());
test('loading spinner stays indeterminate and keeps the same animation through every phase', () => {
    const view = render(<SessionHistoryLoading progress={{ stage: 'reading' }}/>);
    const originalSvg=screen.getByRole('progressbar').querySelector('svg');
    const spinner=originalSvg!.querySelector('.animate-spin');
    const spinnerOffset=spinner!.querySelector('circle')!.getAttribute('stroke-dashoffset');
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBeNull();
    view.rerender(<SessionHistoryLoading progress={{ stage: 'indexing', completed: 25, total: 100 }}/>);
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBeNull();
    expect(screen.getByRole('progressbar').querySelector('circle')).toBeTruthy();
    expect(screen.getByRole('progressbar').textContent).toBe('');
    view.rerender(<SessionHistoryLoading progress={{ stage: 'downloading', completed: 1024, total: 2048 }}/>);
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBeNull();
    expect(screen.queryByText(/KB|MB|25%/)).toBeNull();
    expect(screen.getByRole('progressbar').querySelector('.animate-spin')).toBe(spinner);
    expect(spinner!.querySelector('circle')!.getAttribute('stroke-dashoffset')).toBe(spinnerOffset);
    for (const stage of ['downloading', 'rendering', 'ready'] as const) {
      view.rerender(<SessionHistoryLoading progress={{ stage, completed: 2048, total: 2048 }}/>);
      const indicator = screen.getByRole('progressbar');
      expect(indicator.getAttribute('aria-valuenow')).toBeNull();
      expect(indicator.querySelector('.animate-spin')).toBeTruthy();
      expect(indicator.querySelectorAll('circle')).toHaveLength(2);
      expect(indicator.querySelector('.animate-spin')).toBe(spinner);
      expect(spinner!.querySelector('circle')!.getAttribute('stroke-dashoffset')).toBe(spinnerOffset);
      expect(indicator.querySelector('svg')).toBe(originalSvg);
      expect(indicator.querySelector('circle')?.getAttribute('r')).toBe('18');
    }
});
test('history spinner uses local stages without progress polling and preserves split UTF-8', async () => {
    let headers!: (response: Response) => void;
    mock.history.mockReturnValue(new Promise<Response>(resolve => { headers = resolve; }));
    mock.progress.mockResolvedValue(new Response(JSON.stringify({ data: { stage: 'indexing', completed: 40, total: 100 } })));
    const { result } = renderHook(() => useSessionStore());
    let load!: ReturnType<typeof result.current.fetchFromServer>;
    act(() => { load = result.current.fetchFromServer('progress-session'); });
    await waitFor(() => expect(result.current.getSessionSlot('progress-session')?.historyProgress?.stage).toBe('reading'));
    expect(mock.progress).not.toHaveBeenCalled();
    const body = new TextEncoder().encode(JSON.stringify({ data: { historyRevision: 'v', hasMore: false, total: 1, messages: [{ id: 'one', sessionId: 'progress-session', provider: 'codex', kind: 'text', role: 'assistant', timestamp: '2026-11-20T00:00:00Z', content: '中文回复完整显示' }] } }));
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }), { headers: { 'X-History-Bytes': String(body.byteLength), 'Content-Encoding': 'gzip', 'Content-Length': '12' } });
    await act(async () => { headers(response); });
    const split = body.length - 10;
    await act(async () => { stream.enqueue(body.slice(0, split)); });
    expect(result.current.getSessionSlot('progress-session')?.historyProgress).toEqual({ stage: 'downloading', completed: split, total: body.byteLength });
    await act(async () => { stream.enqueue(body.slice(split)); stream.close(); await load; });
    expect(result.current.getMessages('progress-session')[0].content).toBe('中文回复完整显示');
    expect(result.current.getSessionSlot('progress-session')?.historyProgress?.stage).toBe('ready');
});
