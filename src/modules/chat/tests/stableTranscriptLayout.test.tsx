import { readFileSync } from 'node:fs';

import { act, cleanup, render } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, expect, test, vi } from 'vitest';

import ChatMessagesPane from '@/modules/chat/transcript/ChatMessagesPane';
import '@/modules/i18n';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesProvider';

const css = readFileSync('src/index.css', 'utf8');
const observer = vi.hoisted(() => ({ observe: vi.fn((_node: Element, callback: (near: boolean) => void) => { callback(false); return () => { }; }) }));
vi.mock('@/modules/chat/hooks/useLazyRowObserver', () => ({ useLazyRowObserver: () => observer }));
vi.mock('@/modules/chat/transcript/MessageComponent', () => ({ default: ({ message }: {
        message: {
            content: string;
        };
    }) => <div className="chat-message assistant" data-testid="message">{message.content}</div> }));
const noop = () => { };
const messages = Array.from({ length: 180 }, (_, i) => ({ type: 'assistant', content: `answer ${i}`, timestamp: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() }));
function fixture(stableLayout: boolean, loading = false, extra: Partial<React.ComponentProps<typeof ChatMessagesPane>> = {}) { return <UiPreferencesProvider><ChatMessagesPane {...({ stableLayout, scrollContainerRef: createRef<HTMLDivElement>(), textareaRef: createRef(), selectedSession: { id: 'stable' }, selectedProject: { projectId: 'project', fullPath: '/fixture' }, provider: 'claude', providerModels: {}, providerModelCatalog: {}, providerModelActions: {}, createDiff: () => [], onWheel: noop, onTouchMove: noop, isLoadingSessionMessages: loading, sessionHistoryStatus: 'idle', onRetrySessionHistory: noop, chatMessages: messages, currentSessionId: 'stable', setProvider: noop, setProviderModel: noop, providerModelsLoading: false, tasksEnabled: false, isTaskMasterInstalled: false, setInput: noop, isLoadingMoreMessages: false, hasMoreMessages: false, totalMessages: messages.length, sessionMessagesCount: messages.length, visibleMessageCount: messages.length, visibleMessages: messages, queuedDrafts: [], canSteerQueuedDrafts: false, onEditQueuedDraft: noop, onDeleteQueuedDraft: noop, onReorderQueuedDraft: noop, onSteerQueuedDraft: noop, loadEarlierMessages: noop, revealMessage: noop, sendMessage: noop, loadAllMessages: noop, allMessagesLoaded: true, isLoadingAllMessages: false, loadAllJustFinished: false, showLoadAllOverlay: false, ...extra } as unknown as React.ComponentProps<typeof ChatMessagesPane>)}/></UiPreferencesProvider>; }
afterEach(() => { cleanup(); observer.observe.mockClear(); });
test('complete outlines use real row geometry and disable CSS intrinsic-size substitution', () => {
    const rule = css.match(/\.chat-messages-pane\[data-stable-layout="true"\] \.chat-message\s*\{[^}]+\}/)?.[0];
    expect(rule).toBeTruthy();
    const style = document.createElement('style');
    style.textContent = `.chat-message{content-visibility:auto;contain-intrinsic-size:auto 180px;}\n${rule}`;
    document.head.appendChild(style);
    try {
        const view = render(fixture(true));
        expect(view.getAllByTestId('message')).toHaveLength(180);
        expect(observer.observe).not.toHaveBeenCalled();
        const row = view.getAllByTestId('message')[90];
        expect(getComputedStyle(row).getPropertyValue('content-visibility')).toBe('visible');
        expect(getComputedStyle(row).getPropertyValue('contain-intrinsic-size')).toBe('none');
    }
    finally {
        style.remove();
    }
});

test('loading replaces all transcript content and toolbar with a centered progress indicator',()=>{
 const view=render(fixture(true,true));
 expect(view.queryAllByTestId('message')).toHaveLength(0);
 expect(view.getByRole('progressbar')).toBeTruthy();
 expect(view.container.querySelectorAll('button')).toHaveLength(0);
 const center=view.getByRole('progressbar').parentElement!;
 expect(center.className).toContain('h-full');expect(center.className).toContain('items-center');expect(center.className).toContain('justify-center');
 view.rerender(fixture(true,false));expect(view.queryByRole('progressbar')).toBeNull();expect(view.getAllByTestId('message')).toHaveLength(180);
});

test('deferred history restores the viewport only after real message rows have committed',()=>{
 const ready=vi.fn(()=>expect(document.querySelectorAll('[data-testid="message"]')).toHaveLength(180));
 const view=render(fixture(true,true,{onTranscriptReady:ready}));expect(ready).not.toHaveBeenCalled();
 view.rerender(fixture(true,false,{onTranscriptReady:ready}));expect(ready).toHaveBeenCalledTimes(1);
 view.rerender(fixture(true,false,{onTranscriptReady:ready}));expect(ready).toHaveBeenCalledTimes(1);
});

test('a growing live reply requests tail follow without adding a message', () => {
    const observers: Array<{ callback: ResizeObserverCallback; targets: Element[]; disconnect: ReturnType<typeof vi.fn> }> = [];
    vi.stubGlobal('ResizeObserver', class {
        private readonly targets: Element[] = [];
        readonly disconnect = vi.fn();

        constructor(callback: ResizeObserverCallback) {
            observers.push({ callback, targets: this.targets, disconnect: this.disconnect });
        }

        observe(target: Element) {
            this.targets.push(target);
        }

        unobserve(target: Element) {
            const index = this.targets.indexOf(target);
            if (index >= 0) this.targets.splice(index, 1);
        }
    });
    try {
        const ready = vi.fn();
        const scrollContainerRef = createRef<HTMLDivElement>();
        const activity = { startedAt: 1, statusText: null, canInterrupt: true };
        const props = { onTranscriptReady: ready, activity, scrollContainerRef };
        const view = render(fixture(false, false, props));
        const content = view.container.querySelector('[data-transcript-content]')!;
        const resize = observers.filter(entry => entry.targets.includes(content)).at(-1)!;
        ready.mockClear();

        const reportHeight = (height: number) => {
            act(() => resize.callback([{ target: content, contentRect: { height } } as ResizeObserverEntry], {} as ResizeObserver));
        };
        reportHeight(600);
        reportHeight(600);
        reportHeight(656);
        expect(ready).toHaveBeenCalledTimes(2);

        view.rerender(fixture(false, false, { ...props, activity: null }));
        expect(resize.disconnect).toHaveBeenCalledTimes(1);
        view.unmount();
    } finally {
        vi.unstubAllGlobals();
    }
});

test('turn navigation anchors belong to user messages and disappear while history is loading',()=>{
 const rows=messages.slice(0,4).map((message,index)=>({...message,id:`turn-row-${index}`,type:index%2===0?'user':'assistant'}));
 const view=render(fixture(true,false,{chatMessages:rows,visibleMessages:rows}));
 expect(view.getByRole('slider').getAttribute('aria-valuemax')).toBe('2');
 expect(view.container.querySelectorAll('[data-turn-key]')).toHaveLength(2);
 view.rerender(fixture(true,true,{chatMessages:rows,visibleMessages:rows}));
 expect(view.queryByRole('slider')).toBeNull();expect(view.getByRole('progressbar')).toBeTruthy();
});

test('running sessions show available rows while history downloads, then append live content without remounting existing rows', () => {
  const activity = { statusText: 'Thinking', startedAt: Date.now(), canInterrupt: true };
  const extra = { activity, sessionHistoryStatus: 'loading' as const };
  const view = render(fixture(true, true, extra));
  expect(view.queryByRole('progressbar')).toBeNull();
  expect(view.getAllByTestId('message')).toHaveLength(180);
  const existing = view.getAllByTestId('message')[0];
  const updated = [...messages, { type: 'assistant', content: 'new streaming content', timestamp: '2026-12-05T01:00:00Z' }];
  view.rerender(fixture(true, true, { ...extra, chatMessages: updated, visibleMessages: updated }));
  expect(view.getByText('new streaming content')).toBeTruthy();
  expect(view.getAllByTestId('message')[0]).toBe(existing);
  // A completion event can arrive before HTTP finishes; keep the replay visible.
  view.rerender(fixture(true, true, { sessionHistoryStatus: 'streaming', chatMessages: updated, visibleMessages: updated }));
  expect(view.queryByRole('progressbar')).toBeNull();
  expect(view.getAllByTestId('message')[0]).toBe(existing);
  view.rerender(fixture(true, false, { chatMessages: updated, visibleMessages: updated }));
  expect(view.getAllByTestId('message')).toHaveLength(181);
  expect(view.getAllByTestId('message')[0]).toBe(existing);
});

test('a running session without available content still shows the loading indicator', () => {
  const view = render(fixture(true, true, { activity: { statusText: 'Thinking', startedAt: Date.now(), canInterrupt: true }, chatMessages: [], visibleMessages: [] }));
  expect(view.getByRole('progressbar')).toBeTruthy();
  expect(view.queryAllByTestId('message')).toHaveLength(0);
});


test('completed cached session keeps rows visible without a synchronization banner while history is reconciled', () => {
  const view = render(fixture(true, false, { historyProgress: { stage: 'reading' } }));
  expect(view.queryByText('正在同步最新回复…')).toBeNull();
  const existing = view.getAllByTestId('message')[0];
  view.rerender(fixture(true, false, { historyProgress: { stage: 'downloading', completed: 1, total: 100 } }));
  expect(view.queryByText('正在同步最新回复…')).toBeNull();
  expect(view.getAllByTestId('message')[0]).toBe(existing);
  view.rerender(fixture(true, false, { historyProgress: { stage: 'ready' } }));
  expect(view.queryByText('正在同步最新回复…')).toBeNull();
  expect(view.getAllByTestId('message')[0]).toBe(existing);
});


test('a cold multi-thousand-row outline keeps every round addressable without mounting all Markdown',()=>{
  const large=Array.from({length:6000},(_,i)=>({type:'assistant',content:`large reply ${i}`,timestamp:new Date(1700000000000+i*1000).toISOString()}));
  // Keep first-commit intersection state unchanged to inspect the bounded tail.
  observer.observe.mockImplementation(()=>()=>{});
  const view=render(fixture(true,false,{chatMessages:large,visibleMessages:large,visibleMessageCount:6000}));
  expect(view.container.querySelectorAll('[data-message-timestamp]')).toHaveLength(6000);
  expect(view.getAllByTestId('message').length).toBeLessThanOrEqual(30);
  expect(view.container.querySelector('[data-message-timestamp]')?.getAttribute('style')).toContain('height: 100px');
  expect(observer.observe).toHaveBeenCalled();
  observer.observe.mockImplementation((_node,callback)=>{callback(false);return()=>{};});
});
