import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import { WeeklyQuotaStatus } from '@/modules/sidebar/WeeklyQuotaStatus';

const mocks = vi.hoisted(() => ({ codex: vi.fn(), claude: vi.fn() }));
vi.mock('@/shared/api', () => ({ api: { providers: { codexPlanUsage: mocks.codex, claudePlanUsage: mocks.claude } }, readApiJson: async (value: unknown) => value }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); mocks.codex.mockReset(); mocks.claude.mockReset(); });
const now = 1800000000000;
const quota = (usedPercent: number, hours: number) => ({ usedPercent, windowDurationMins: 10080, resetsAt: (now + hours * 3600000) / 1000 });
test.each([[25, 100, '+26h'], [75, 100, '-58h'], [50, 84.9, '+0h']])('weekly balance truncates %s percent against %s hours', async (used, hours, expected) => {
  vi.spyOn(Date, 'now').mockReturnValue(now);
  mocks.codex.mockResolvedValue({ data: { buckets: [{ primary: null, secondary: quota(used, hours) }] } });
  render(<WeeklyQuotaStatus backendId="ubuntu" />);
  await waitFor(() => expect(screen.getByLabelText('相对用量').textContent).toBe(expected));
  expect(screen.getByLabelText('相对用量').className).toContain(expected.startsWith('-') ? 'text-red-600' : 'text-muted-foreground');
  expect(screen.getByLabelText('距重置剩余时间').textContent).toBe(`${Math.floor((hours as number) / 24)}d${Math.trunc(hours as number) % 24}h`);
  expect(screen.getByLabelText('套餐用量').textContent).toBe(`${Math.floor((hours as number) / 24)}d${Math.trunc(hours as number) % 24}h/${expected}`);
  expect(mocks.codex).toHaveBeenCalledWith('ubuntu');
});
test('uses the restrictive weekly limit and ignores short windows', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now);
  mocks.codex.mockResolvedValue({ data: { buckets: [{ primary: { ...quota(100, 2), windowDurationMins: 300 }, secondary: quota(25, 100) }, { primary: null, secondary: quota(75, 100) }] } });
  render(<WeeklyQuotaStatus />);
  await waitFor(() => expect(screen.getByLabelText('相对用量').textContent).toBe('-58h'));
});
test.each<[number, number, string, boolean]>([
  [50, 40, '+44h', true],
  [50, 42, '+42h', false],
  [50, 43, '+41h', false],
  [(1 - 83.1 / 168) * 100, 41.5, '+41h', true],
  [75, 100, '-58h', false],
])('underlines only when the unrounded advance exceeds time to reset (%s, %s)', async (used, resetHours, expected, underlined) => {
  vi.spyOn(Date, 'now').mockReturnValue(now);
  mocks.codex.mockResolvedValue({ data: { buckets: [{ primary: null, secondary: quota(used, resetHours) }] } });
  render(<WeeklyQuotaStatus backendId="mac" />);
  await waitFor(() => expect(screen.getByLabelText('相对用量').textContent).toBe(expected));
  expect(screen.getByLabelText('相对用量').classList.contains('underline')).toBe(underlined);
  expect(screen.getByLabelText('距重置剩余时间').classList.contains('underline')).toBe(false);
});
test('switching provider removes the previous quota and handles unavailable usage', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now);
  mocks.claude.mockResolvedValue({ data: { windows: [{ key: 'seven_day', usedPercent: 25, resetsAt: new Date(now + 100 * 3600000).toISOString() }] } });
  const view = render(<WeeklyQuotaStatus backendId="mac" provider="claude" />);
  await waitFor(() => expect(screen.getByLabelText('相对用量').textContent).toBe('+26h'));
  mocks.codex.mockRejectedValue(new Error('offline'));
  view.rerender(<WeeklyQuotaStatus backendId="ubuntu" provider="codex" />);
  expect(screen.getByLabelText('相对用量').textContent).toBe('—');
  expect(screen.getByLabelText('相对用量').className).toContain('text-muted-foreground');
  expect(screen.getByLabelText('相对用量').classList.contains('underline')).toBe(false);
  expect(screen.getByLabelText('套餐用量').textContent).toBe('—/—');
  await waitFor(() => expect(mocks.codex).toHaveBeenCalledWith('ubuntu'));
});

test.each([[51.9, '2d3h'], [24, '1d0h'], [23.9, '0d23h'], [0.5, '0d0h']])('formats reset duration as days and whole remaining hours (%s)', async (resetHours, expected) => {
  vi.spyOn(Date, 'now').mockReturnValue(now);
  mocks.codex.mockResolvedValue({ data: { buckets: [{ primary: null, secondary: quota(50, resetHours as number) }] } });
  render(<WeeklyQuotaStatus backendId="mac" />);
  await waitFor(() => expect(screen.getByLabelText('距重置剩余时间').textContent).toBe(expected));
});
