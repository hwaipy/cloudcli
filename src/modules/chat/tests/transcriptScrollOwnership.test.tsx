import assert from 'node:assert/strict';

import { useLayoutEffect, useEffect } from 'react';
import { act, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { NormalizedMessage, Project, ProjectSession } from '@/shared/types';

/**
 * The transcript's scroll position is written from five places coordinated by
 * refs and timers rather than by one owner. These are the two cases where that
 * coordination was observably wrong; both are timing bugs, so they are driven
 * on fake timers rather than by clicking.
 */

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionTokenUsage: () => Promise.resolve({ ok: false, json: async () => ({}) }),
    },
  },
}));

const SESSION_A = 'session-a';
const SESSION_B = 'session-b';

const project: Project = {
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'Repo',
  isStarred: false,
};

const buildMessage = (index: number, timestamp: string): NormalizedMessage => ({
  id: `m-${index}`,
  kind: 'text',
  role: index % 2 === 0 ? 'user' : 'assistant',
  provider: 'claude',
  sessionId: SESSION_A,
  content: `message ${index}`,
  timestamp,
} as NormalizedMessage);

/**
 * jsdom has no layout, so scrollHeight/clientHeight are always 0 and assigning
 * scrollTop emits nothing. These are the exact reads the scroll code makes.
 */
function createContainer(scrollHeight: number, clientHeight: number) {
  const element = document.createElement('div');
  const writes: number[] = [];
  let scrollTop = scrollHeight - clientHeight;

  Object.defineProperty(element, 'scrollHeight', { get: () => scrollHeight });
  Object.defineProperty(element, 'clientHeight', { get: () => clientHeight });
  Object.defineProperty(element, 'scrollTop', {
    get: () => scrollTop,
    set: (next: number) => {
      scrollTop = next;
      writes.push(next);
    },
  });

  return { element: element as HTMLDivElement, writes, scrollHeight };
}

function createStore(messagesBySession: Map<string, NormalizedMessage[]>) {
  // A hydrated slot, so the session-loading effect takes its early return
  // instead of re-fetching on every render.
  const slotFor = (sessionId: string) => ({
    fetchedAt: 1,
    status: 'idle' as const,
    total: messagesBySession.get(sessionId)?.length ?? 0,
    hasMore: false,
    offset: messagesBySession.get(sessionId)?.length ?? 0,
  });

  return {
    hydrateHubCache: vi.fn(async (_sessionId: string) => {}),
    fetchFromServer: vi.fn(async (sessionId: string) => slotFor(sessionId)),
    fetchMore: vi.fn(async (sessionId: string) => ({ slot: slotFor(sessionId), prependedCount: 0 })),
    appendRealtime: vi.fn(),
    refreshLatestFromServer: vi.fn(async (sessionId: string) => ({
      slot: slotFor(sessionId),
      applied: true,
      changed: false,
      deferred: false,
    })),
    setActiveSession: vi.fn(),
    isStale: vi.fn(() => false),
    updateStreaming: vi.fn(),
    finalizeStreaming: vi.fn(),
    getMessages: vi.fn((sessionId: string) => messagesBySession.get(sessionId) ?? []),
    getSessionSlot: vi.fn((sessionId: string) => slotFor(sessionId)),
  };
}

async function renderChatSessionState(options: {
  session: ProjectSession;
  store: ReturnType<typeof createStore>;
  refreshOnOpen?: boolean;
  backgroundSynced?: boolean;
}) {
  const { useChatSessionState } = await import('@/modules/chat/hooks/useChatSessionState');
  const sendMessage=vi.fn(),resetStreamingState=vi.fn();
  const statusCheckSentAtRef={current:new Map<string,number>()},lastSeqRef={current:new Map<string,number>()};

  return renderHook(
    ({ session }: { session: ProjectSession }) =>
      useChatSessionState({
        isActive: true,
        refreshOnOpen: options.refreshOnOpen,
        backgroundSynced: options.backgroundSynced,
        selectedProject: project,
        selectedSession: session,
        ws: null,
        sendMessage,
        resetStreamingState,
        statusCheckSentAtRef,
        lastSeqRef,
        sessionStore: options.store as never,
      }),
    { initialProps: { session: options.session } },
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  // The initial-scroll effect is a separate writer that re-scrolls to the
  // bottom every animation frame until the height settles. It would satisfy an
  // assertion meant for the deferred timer, so it is silenced here — these
  // tests are about which writer wins, and it is not one of the two.
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  vi.stubGlobal('localStorage', {
    clear: vi.fn(),
    getItem: vi.fn(() => null),
    setItem: vi.fn(),
    removeItem: vi.fn(),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.resetModules();
});

describe('deferred scroll-to-bottom', () => {
  it('does not yank the view back down when the user scrolls up inside the delay', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]],
    ]);
    const store = createStore(messages);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    // A new row lands while the user is at the bottom: a scroll is armed for +50ms.
    messages.set(SESSION_A, [
      ...messages.get(SESSION_A)!,
      buildMessage(1, '2026-01-01T00:00:01.000Z'),
    ]);
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession });
    });

    // ...and the user drags upward before it fires.
    act(() => {
      result.current.setIsUserScrolledUp(true);
    });
    container.writes.length = 0;

    act(() => {
      result.current.handleTranscriptReady();
      vi.advanceTimersByTime(200);
    });

    assert.deepEqual(
      container.writes,
      [],
      `live growth and an armed timer must respect the reader's position; got ${JSON.stringify(container.writes)}`,
    );
  });

  it('still sticks to the bottom when the user has not scrolled away', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]],
    ]);
    const store = createStore(messages);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    messages.set(SESSION_A, [
      ...messages.get(SESSION_A)!,
      buildMessage(1, '2026-01-01T00:00:01.000Z'),
    ]);
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession });
    });
    container.writes.length = 0;

    act(() => {
      vi.advanceTimersByTime(200);
    });

    expect(container.writes).toContain(container.scrollHeight);
  });
});

describe('older-message scroll restoration', () => {
  it('does not restore a stale anchor after the user keeps scrolling during the request', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]],
    ]);
    const store = createStore(messages);
    let resolveFetchMore!: (value: {
      slot: ReturnType<typeof store.getSessionSlot>;
      prependedCount: number;
    }) => void;
    const initialSlot = store.getSessionSlot(SESSION_A);
    store.getSessionSlot.mockReturnValue({ ...initialSlot, hasMore: true, total: 2 });
    store.fetchFromServer.mockImplementation(async () => ({ ...initialSlot, hasMore: true, total: 2 }));
    store.fetchMore.mockImplementation(() => new Promise((resolve) => {
      resolveFetchMore = resolve;
    }));

    const { result } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });
    await act(async () => {
      await Promise.resolve();
    });
    const container = createContainer(5000, 500);
    // Start at the top so the gesture begins loading older history.
    container.element.scrollTop = 0;
    container.writes.length = 0;
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    act(() => {
      result.current.handleScrollIntent();
    });
    expect(store.fetchMore).toHaveBeenCalledTimes(1);

    // The user continues scrolling while the request is still in flight.
    act(() => {
      container.element.scrollTop = 240;
      result.current.handleScrollIntent();
    });
    container.writes.length = 0;

    const prependedMessage = buildMessage(2, '2025-12-31T23:59:59.000Z');
    messages.set(SESSION_A, [prependedMessage, ...messages.get(SESSION_A)!]);
    await act(async () => {
      resolveFetchMore({
        slot: { ...initialSlot, hasMore: false, total: 2, offset: 0 },
        prependedCount: 1,
      });
      await Promise.resolve();
    });

    expect(container.writes).toEqual([]);
  });
});

describe('mobile momentum during older-history loading', () => {
  it('cancels a pending bottom correction before React commits a momentum scroll', async () => {
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, [buildMessage(0, '2026-01-01T00:00:00Z')]]]);
    const store = createStore(messages);
    const { result, rerender } = await renderChatSessionState({ session: { id: SESSION_A } as ProjectSession, store });
    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    messages.set(SESSION_A, [...messages.get(SESSION_A)!, buildMessage(1, '2026-01-01T00:00:01Z')]);
    act(() => rerender({ session: { id: SESSION_A } as ProjectSession }));
    act(() => {
      container.element.scrollTop = 2500;
      container.writes.length = 0;
      void result.current.handleScroll();
      vi.advanceTimersByTime(100);
    });
    expect(container.writes).toEqual([]);
    expect(container.element.scrollTop).toBe(2500);
  });

  it('does not restore the touch-start position after native momentum scroll events', async () => {
    const messages = new Map<string, NormalizedMessage[]>([[SESSION_A, [buildMessage(0, '2026-01-01T00:00:00Z')]]]);
    const store = createStore(messages);
    const slot = { ...store.getSessionSlot(SESSION_A), hasMore: true, total: 2 };
    store.getSessionSlot.mockReturnValue(slot);
    store.fetchFromServer.mockResolvedValue(slot);
    let finish!: (result: { slot: typeof slot; prependedCount: number }) => void;
    store.fetchMore.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const { result } = await renderChatSessionState({ session: { id: SESSION_A } as ProjectSession, store });
    await act(async () => {});
    const container = createContainer(5000, 500);
    container.element.scrollTop = 0;
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    act(() => result.current.handleScrollIntent());
    expect(store.fetchMore).toHaveBeenCalledTimes(1);
    // After the finger is released iOS emits scroll events, with no wheel/touchmove.
    act(() => { container.element.scrollTop = 240; void result.current.handleScroll(); });
    container.writes.length = 0;
    messages.set(SESSION_A, [buildMessage(2, '2025-12-31T23:59:59Z'), ...messages.get(SESSION_A)!]);
    await act(async () => { finish({ slot: { ...slot, hasMore: false }, prependedCount: 1 }); });
    expect(container.writes).toEqual([]);
    expect(container.element.scrollTop).toBe(240);
  });
});

describe('search jump ownership', () => {
  it('does not follow the user into the next session', { timeout: 20_000 }, async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]],
      [SESSION_B, [buildMessage(1, '2026-01-01T00:00:05.000Z')]],
    ]);
    const store = createStore(messages);
    const searchSession = {
      id: SESSION_A,
      __searchTargetSnippet: 'message 0',
      __searchTargetTimestamp: '2026-01-01T00:00:00.000Z',
    } as unknown as ProjectSession;

    const { result, rerender } = await renderChatSessionState({ session: searchSession, store });

    const container = createContainer(5000, 500);
    // The row session B renders. The jump requested against session A resolves
    // by timestamp, and on its last retry it accepts the nearest row it can
    // find — which, after the switch, is this one.
    const sessionBRow = document.createElement('div');
    sessionBRow.setAttribute('data-message-timestamp', '2026-01-01T00:00:05.000Z');
    container.element.appendChild(sessionBRow);

    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;

    // Let the jump arm and start retrying.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });

    // The user gives up waiting and opens a different session.
    await act(async () => {
      rerender({ session: { id: SESSION_B } as ProjectSession });
    });

    // Let the whole retry budget elapse (20 retries, 150ms apart).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3400);
    });

    assert.equal(
      scrollIntoView.mock.calls.length,
      0,
      'a jump requested in the previous session must not scroll the new one',
    );
    assert.equal(
      container.element.querySelectorAll('.search-highlight-flash').length,
      0,
      'and must not flash the search highlight on one of its rows',
    );
  });
});

describe('visited session history cache', () => {
  it('reveals a newly hydrated disk snapshot before the initial HTTP promise settles', async () => {
    const store = createStore(new Map([[SESSION_A, [buildMessage(0, '2026-01-01T00:00:00Z')]]]));
    const slot = store.getSessionSlot(SESSION_A);
    slot.fetchedAt = 0;
    store.getSessionSlot.mockImplementation(() => slot);
    let release!: (value: typeof slot) => void;
    store.fetchFromServer.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const { result, rerender } = await renderChatSessionState({ session: { id: SESSION_A }, store });
    expect(result.current.isLoadingSessionMessages).toBe(true);
    slot.fetchedAt = 1;
    act(() => rerender({ session: { id: SESSION_A } }));
    expect(result.current.isLoadingSessionMessages).toBe(false);
    expect(result.current.allMessagesLoaded).toBe(true);
    expect(result.current.totalMessages).toBe(1);
    await act(async () => { release(slot); await Promise.resolve(); });
  });

  it('reuses A after A → B → A without refetching the first page', async () => {
    const store = createStore(new Map([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00Z')]],
      [SESSION_B, [buildMessage(1, '2026-01-01T00:00:01Z')]],
    ]));
    const { result, rerender } = await renderChatSessionState({ session: { id: SESSION_A } as ProjectSession, store });
    act(() => rerender({ session: { id: SESSION_B } as ProjectSession }));
    act(() => rerender({ session: { id: SESSION_A } as ProjectSession }));
    expect(store.fetchFromServer).not.toHaveBeenCalled();
    expect(store.refreshLatestFromServer).not.toHaveBeenCalled();
    expect(result.current.isLoadingSessionMessages).toBe(false);
  });

  it('revalidates a freshly cached inactive session when opened while keeping its content visible', async () => {
    const store = createStore(new Map([[SESSION_A,[buildMessage(0,'2026-01-01T00:00:00Z')]]]));
    const {result}=await renderChatSessionState({session:{id:SESSION_A},store,refreshOnOpen:true});
    await act(async()=>{});
    expect(store.isStale()).toBe(false);expect(store.refreshLatestFromServer).toHaveBeenCalled();
    expect(result.current.isLoadingSessionMessages).toBe(false);
  });

  it('opens a synchronized disk cache without an HTTP history read', async () => {
    const store = createStore(new Map([[SESSION_A,[buildMessage(0,'2026-01-01T00:00:00Z')]]]));
    const slot = {...store.getSessionSlot(SESSION_A),fetchedAt:0,hubSync:{cursor:42,updatedAt:100,snapshotRevision:'snapshot'}};
    store.getSessionSlot.mockReturnValue(slot);
    store.hydrateHubCache.mockImplementation(async()=>{slot.fetchedAt=100;});
    const {result}=await renderChatSessionState({session:{id:SESSION_A},store,backgroundSynced:true});
    await act(async()=>{});
    expect(store.hydrateHubCache).toHaveBeenCalledWith(SESSION_A);expect(store.fetchFromServer).not.toHaveBeenCalled();
    expect(result.current.isLoadingSessionMessages).toBe(false);
  });

  it('loads missing Active history once instead of waiting indefinitely for background sync', async () => {
    const store = createStore(new Map([[SESSION_A,[]]]));
    const slot={...store.getSessionSlot(SESSION_A),fetchedAt:0};
    store.getSessionSlot.mockReturnValue(slot);
    store.fetchFromServer.mockImplementation(async()=>{slot.fetchedAt=100;return slot;});
    await renderChatSessionState({session:{id:SESSION_A},store,backgroundSynced:true});
    await act(async()=>{});
    expect(store.hydrateHubCache).toHaveBeenCalledWith(SESSION_A);expect(store.fetchFromServer).toHaveBeenCalledOnce();
  });

  it('does not refetch an old Active cache when global Hub sync owns freshness', async () => {
    const store = createStore(new Map([[SESSION_A,[buildMessage(0,'2026-01-01T00:00:00Z')]]]));
    store.isStale.mockReturnValue(true);
    const {result}=await renderChatSessionState({session:{id:SESSION_A},store,backgroundSynced:true});
    await act(async()=>{});
    expect(store.fetchFromServer).not.toHaveBeenCalled();expect(store.refreshLatestFromServer).not.toHaveBeenCalled();
    expect(result.current.isLoadingSessionMessages).toBe(false);
  });

  it('refreshes stale cached history in the background without a blocking first-page load', async () => {
    const store = createStore(new Map([[SESSION_A, [buildMessage(0, '2026-01-01T00:00:00Z')]]]));
    store.isStale.mockReturnValue(true);
    const { result } = await renderChatSessionState({ session: { id: SESSION_A } as ProjectSession, store });
    await act(async () => {});
    expect(store.fetchFromServer).not.toHaveBeenCalled();
    expect(store.refreshLatestFromServer).toHaveBeenCalled();
    expect(result.current.isLoadingSessionMessages).toBe(false);
  });
});


it('holding the native scrollbar cancels automatic scroll writes even while new messages render', async () => {
  const {useChatSessionState}=await import('@/modules/chat/hooks/useChatSessionState');
  const messages=new Map([[SESSION_A,[buildMessage(0,'2026-01-01T00:00:00Z')]]]);
  const store=createStore(messages);const session={id:SESSION_A} as ProjectSession;
  const container=createContainer(5000,500);const writes=container.writes;
  let chat!:ReturnType<typeof useChatSessionState>;
  function Fixture(){
    const state=useChatSessionState({isActive:true,selectedProject:project,selectedSession:session,ws:null,sendMessage:()=>{},resetStreamingState:()=>{},statusCheckSentAtRef:{current:new Map()},lastSeqRef:{current:new Map()},sessionStore:store as never});
    useEffect(()=>{chat=state;},[state]);
    useLayoutEffect(() => {
      const node = state.scrollContainerRef.current;
      if(!node)return;
      Object.defineProperty(node,'scrollHeight',{get:()=>5000,configurable:true});
      Object.defineProperty(node,'clientHeight',{get:()=>500,configurable:true});
      Object.defineProperty(node,'offsetWidth',{get:()=>400,configurable:true});
      Object.defineProperty(node,'clientWidth',{get:()=>384,configurable:true});
      Object.defineProperty(node,'scrollTop',{get:()=>container.element.scrollTop,set:(value:number)=>{container.element.scrollTop=value;},configurable:true});
      Object.defineProperty(node,'getBoundingClientRect',{value:()=>({left:0,right:400,top:0,bottom:500,width:400,height:500,x:0,y:0,toJSON:()=>({})}),configurable:true});
    }, [state]);
    // eslint-disable-next-line react/refs -- Pass the ref object to React; this does not read ref.current during render.
    return <div ref={state.scrollContainerRef} data-testid="scroll-drag" />;
  }
  const view=render(<Fixture />);const node=view.getByTestId('scroll-drag');writes.length=0;
  act(()=>node.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true,clientX:395,clientY:100})));
  messages.set(SESSION_A,[...messages.get(SESSION_A)!,buildMessage(1,'2026-01-01T00:00:01Z')]);
  act(()=>view.rerender(<Fixture />));
  act(()=>{chat.scrollToBottom();chat.handleTranscriptReady();vi.advanceTimersByTime(200);});
  expect(writes).toEqual([]);
  act(()=>window.dispatchEvent(new MouseEvent('mouseup',{bubbles:true})));
  view.unmount();
});
