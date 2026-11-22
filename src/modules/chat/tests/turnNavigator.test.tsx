import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import { TurnNavigator } from '@/modules/chat/transcript/TurnNavigator';
import type { ChatMessage } from '@/shared/types';

const messages: ChatMessage[] = [0, 1, 2].map(index => ({ id: `turn-${index}`, type: 'user', content: `Question ${index + 1}`, timestamp: '2026-11-20T00:00:00Z' }));
const key = (message: ChatMessage) => String(message.id);
function setup(rows = messages) {
  const container = document.createElement('div');
  container.dataset.testScroll = 'true';
  Object.defineProperties(container, { clientHeight: { value: 200 }, scrollHeight: { value: 2000 } });
  container.getBoundingClientRect = () => ({ top: 20 } as DOMRect);
  const content = document.createElement('div');content.dataset.transcriptContent = '';
  const measurements = rows.map((message, index) => {
    const node = document.createElement('div');node.dataset.turnKey = key(message);
    const measure = vi.fn(() => ({ top: 20 + index * 300 - container.scrollTop } as DOMRect));node.getBoundingClientRect = measure;content.append(node);return measure;
  });
  container.append(content);document.body.append(container);
  const scroll = vi.fn((options: ScrollToOptions) => { container.scrollTop = options.top ?? 0;container.dispatchEvent(new Event('scroll')); });
  Object.defineProperty(container, 'scrollTo', { value: scroll, configurable: true });
  const intent = vi.fn();
  const view = render(<TurnNavigator messages={rows} getMessageKey={key} scrollContainerRef={{ current: container }} onNavigateIntent={intent} />);
  return { ...view, container, scroll, intent, measurements };
}
beforeEach(async () => { await i18n.changeLanguage('zh-CN'); });
afterEach(() => { cleanup();document.querySelectorAll('[data-test-scroll]').forEach(node => node.remove());vi.unstubAllGlobals(); });

test('scrolling tracks the current user turn without remeasuring every anchor', async () => {
  const fixture = setup();
  await waitFor(() => expect(fixture.measurements[0]).toHaveBeenCalled());
  fixture.measurements.forEach(measure => measure.mockClear());
  fixture.container.scrollTop = 350;fireEvent.scroll(fixture.container);
  await waitFor(() => expect(screen.getByRole('slider').getAttribute('aria-valuenow')).toBe('2'));
  expect(fixture.measurements.every(measure => measure.mock.calls.length === 0)).toBe(true);
  fixture.container.scrollTop = 1800;fireEvent.scroll(fixture.container);
  await waitFor(() => expect(screen.getByRole('slider').getAttribute('aria-valuenow')).toBe('3'));
});

test('keyboard navigation jumps to exact anchors and records manual navigation intent', async () => {
  const fixture = setup();const slider = screen.getByRole('slider');
  fireEvent.keyDown(slider, { key: 'End' });
  expect(fixture.intent).toHaveBeenCalledTimes(1);
  expect(fixture.scroll).toHaveBeenLastCalledWith({ top: 588, behavior: 'smooth' });
  expect(screen.getByRole('tooltip').textContent).toContain('Question 3');
  fireEvent.keyDown(slider, { key: 'ArrowUp' });
  expect(fixture.scroll).toHaveBeenLastCalledWith({ top: 288, behavior: 'smooth' });
  fireEvent.keyDown(slider, { key: 'Home' });
  expect(fixture.scroll).toHaveBeenLastCalledWith({ top: 0, behavior: 'smooth' });
});

test('touch/pointer position previews and selects a turn; reduced motion skips smooth scrolling', () => {
  vi.stubGlobal('PointerEvent', MouseEvent);
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const fixture = setup();const slider = screen.getByRole('slider');
  slider.getBoundingClientRect = () => ({ top: 0, height: 100 } as DOMRect);
  fireEvent.pointerMove(slider, { clientY: 50 });
  expect(screen.getByRole('tooltip').textContent).toContain('Question 2');
  expect(fixture.scroll).not.toHaveBeenCalled();
  fireEvent.pointerDown(slider, { clientY: 50 });
  expect(fixture.scroll).toHaveBeenLastCalledWith({ top: 288, behavior: 'auto' });
  fireEvent.pointerUp(slider);fireEvent.pointerLeave(slider);
  expect(screen.queryByRole('tooltip')).toBeNull();
});

test('long histories keep a bounded marker DOM while all turns remain keyboard-addressable', () => {
  const rows = Array.from({ length: 1000 }, (_, index) => ({ ...messages[0], id: `large-${index}`, content: `Prompt ${index}` }));
  const fixture = setup(rows);const slider = screen.getByRole('slider');
  expect(slider.getAttribute('aria-valuemax')).toBe('1000');
  expect(slider.querySelectorAll('span').length).toBeLessThanOrEqual(65);
  fireEvent.keyDown(slider, { key: 'End' });
  expect(fixture.scroll).toHaveBeenLastCalledWith({ top: 999 * 300 - 12, behavior: 'smooth' });
});

test('a single user turn needs no navigation rail', () => {
  setup(messages.slice(0, 1));expect(screen.queryByRole('slider')).toBeNull();
});
