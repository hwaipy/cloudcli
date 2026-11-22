import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import LazyMessageRow from '@/modules/chat/transcript/LazyMessageRow';

const observers: Array<{ callback: ResizeObserverCallback; elements: Set<Element> }> = [];
class Observer {
  elements = new Set<Element>();
  constructor(readonly callback: ResizeObserverCallback) { observers.push(this); }
  observe(node: Element) { this.elements.add(node); }
  unobserve(node: Element) { this.elements.delete(node); }
  disconnect() { this.elements.clear(); }
}
vi.stubGlobal('ResizeObserver', Observer);
afterEach(cleanup);
function fixture(source: object, width = 500) {
  const callbacks: Array<(near: boolean) => void> = [];
  const observer = { observe: vi.fn((_node: Element, callback: (near: boolean) => void) => { callbacks.push(callback); return () => {}; }) };
  const view = render(<LazyMessageRow stableLayout rowWidth={width} geometryKey={source} lazyRows={observer} timestamp="2026-11-20T00:00:00Z" initiallyNearViewport={false}><p>Full text</p></LazyMessageRow>);
  return { ...view, observer, callbacks };
}
function record(node: Element, width: number, height: number) {
  act(() => { for (const observer of observers) if (observer.elements.has(node)) observer.callback([{ target: node, contentRect: { width, height } } as ResizeObserverEntry], observer as unknown as ResizeObserver); });
}
test('cold outlines mount full text; revisits can reuse only measured exact-width geometry', () => {
  const source = {};
  const cold = fixture(source);
  expect(cold.getByText('Full text')).toBeTruthy();expect(cold.observer.observe).not.toHaveBeenCalled();
  record(cold.container.firstElementChild!, 500, 123.25);cold.unmount();
  const cached = fixture(source);
  expect(cached.queryByText('Full text')).toBeNull();
  expect((cached.container.firstElementChild as HTMLElement).style.height).toBe('123.25px');
  act(() => cached.callbacks[0](true));expect(cached.getByText('Full text')).toBeTruthy();
});
test('a resized viewport or changed message renders native content instead of guessed heights', () => {
  const source = {};
  const cold = fixture(source);record(cold.container.firstElementChild!, 500, 187.5);cold.unmount();
  const resized = fixture(source, 400);expect(resized.getByText('Full text')).toBeTruthy();expect(resized.observer.observe).not.toHaveBeenCalled();resized.unmount();
  const changed = fixture({});expect(changed.getByText('Full text')).toBeTruthy();expect(changed.observer.observe).not.toHaveBeenCalled();
});
