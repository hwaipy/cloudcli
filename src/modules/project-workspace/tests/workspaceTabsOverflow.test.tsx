import assert from 'node:assert/strict';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, test, vi } from 'vitest';

import '@/modules/i18n';
import type { AppTab } from '@/shared/types';
import WorkspaceTabs from '@/modules/project-workspace/WorkspaceTabs';

vi.mock('@/modules/plugins', () => ({
  usePlugins: () => ({ plugins: [] }),
  PluginIcon: () => null,
}));

let resize: (() => void) | null = null;
vi.stubGlobal('ResizeObserver', class {
  constructor(callback: () => void) { resize = callback; }
  observe() {}
  disconnect() {}
});

afterEach(() => { resize = null; });

function TabsHarness() {
  const [activeTab, setActiveTab] = useState<AppTab>('chat');
  return <WorkspaceTabs activeTab={activeTab} setActiveTab={setActiveTab} shouldShowTasksTab={false} shouldShowBrowserTab={false} />;
}

test('tab strip becomes a dropdown only when its content exceeds the available width', () => {
  const view = render(<TabsHarness />);
  const container = view.container.firstElementChild as HTMLDivElement;
  const strip = container.firstElementChild as HTMLDivElement;
  Object.defineProperty(container, 'clientWidth', { configurable: true, value: 500 });
  Object.defineProperty(strip, 'scrollWidth', { configurable: true, value: 400 });
  act(() => resize?.());
  assert.equal(screen.queryByRole('button', { name: 'Workspace views' }), null);

  Object.defineProperty(container, 'clientWidth', { configurable: true, value: 180 });
  act(() => resize?.());
  fireEvent.click(screen.getByRole('button', { name: 'Workspace views' }));
  assert.equal(screen.queryByRole('menuitemradio', { name: /Shell|Terminal/i }), null);
  fireEvent.click(screen.getByRole('menuitemradio', { name: /Files/i }));
  assert.equal(screen.getByRole('button', { name: 'Workspace views' }).textContent, '');

  Object.defineProperty(container, 'clientWidth', { configurable: true, value: 500 });
  act(() => resize?.());
  assert.equal(screen.queryByRole('button', { name: 'Workspace views' }), null);
});

test('strict workspace offers only chat and files even when host workflow flags are enabled', () => {
  render(<WorkspaceTabs activeTab="chat" setActiveTab={() => {}} containerOnly shouldShowTasksTab shouldShowBrowserTab />);
  const buttons = screen.getAllByRole('tab');
  assert.equal(buttons.length, 2);
  assert.ok(buttons.every((button) => !/Shell|Terminal/i.test(button.textContent ?? '')));
  assert.ok(buttons.every((button) => !/Git|Tasks|Browser/i.test(button.textContent ?? '')));
});

test('tabs use icons only, omit Browser, and hide source control until a repository is known', () => {
 const view = render(<WorkspaceTabs activeTab="chat" setActiveTab={() => {}} shouldShowTasksTab={false} shouldShowBrowserTab />);
 assert.equal(screen.getAllByRole('tab').length, 2);
 assert.ok(screen.getAllByRole('tab').every(tab => tab.textContent === ''));
 view.rerender(<WorkspaceTabs activeTab="chat" setActiveTab={() => {}} shouldShowTasksTab={false} shouldShowBrowserTab gitSummary={{isRepository:true,changedFiles:3,ahead:2}} />);
 const tabs = screen.getAllByRole('tab');
 assert.equal(tabs.length, 3);
 assert.equal(tabs[2].textContent, '3↑2');
 assert.ok(tabs.every(tab => !/Browser|Chat|Files/.test(tab.textContent ?? '')));
 view.rerender(<WorkspaceTabs activeTab="chat" setActiveTab={() => {}} shouldShowTasksTab={false} gitSummary={{isRepository:false,changedFiles:0,ahead:0}} />);
 assert.equal(screen.getAllByRole('tab').length, 2);
});

test('strict workspace exposes container Git when the project is a repository', () => {
 render(<WorkspaceTabs activeTab="chat" setActiveTab={() => {}} containerOnly shouldShowTasksTab shouldShowBrowserTab gitSummary={{isRepository:true,changedFiles:1,ahead:1}} />);
 assert.equal(screen.getAllByRole('tab').length, 3);
 assert.equal(screen.getAllByRole('tab')[2].textContent, '1↑1');
});
