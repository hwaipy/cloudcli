import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesProvider';
vi.mock('@/modules/auth', () => ({ useOptionalAuth: () => ({ user: { id: 'me', username: 'Alice' } }) }));
afterEach(cleanup);
test('legacy unattributed input has no unknown label and never borrows the logged-in identity', () => {
    const view = render(<UiPreferencesProvider><MessageComponent message={{ type: 'user', content: 'legacy input', timestamp: '2026-11-20T00:00:00Z' }} prevMessage={null} createDiff={() => []} provider="codex"/></UiPreferencesProvider>);
    expect(screen.getByText('legacy input')).toBeTruthy();
    expect(view.container.querySelector('[data-message-send-identity]')).toBeNull();
    expect(screen.queryByText('Alice')).toBeNull();
    expect(screen.queryByText('发送人未知')).toBeNull();
});
test('authenticated authors keep their own name and avatar slot', () => {
    const view = render(<UiPreferencesProvider><MessageComponent message={{ type: 'user', content: 'new input', timestamp: '2026-11-20T00:00:00Z', sender: { userId: 'me', username: 'Alice' } }} prevMessage={null} createDiff={() => []} provider="codex"/></UiPreferencesProvider>);
    expect(view.container.querySelector('[data-message-send-identity]')?.textContent).toContain('Alice');
});
test('native Goal start bubbles show the concise command rather than the generated preamble', () => {
    render(<UiPreferencesProvider><MessageComponent message={{ type: 'user', content: '启动 Codex 原生 Goal：\n继续 直到达标', timestamp: '2026-11-20T00:00:00Z' }} prevMessage={null} createDiff={() => []} provider="codex"/></UiPreferencesProvider>);
    expect(screen.getByText('/goal 继续 直到达标')).toBeTruthy();
    expect(screen.queryByText(/启动 Codex 原生 Goal/)).toBeNull();
});
