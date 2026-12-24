import { act, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import { MessageSyncStatus } from '@/modules/sidebar/MessageSyncStatus';
import { recordMessageTraffic, recordUnmeasuredTraffic, updateMessageSyncQueue } from '@/shared/utils';
vi.mock('@/modules/sidebar/ClientResourceStatus',()=>({ClientResourceStatus:()=> <div>CPU 内存</div>}));
test('metrics share one horizontally scrollable single-line footer without synchronization labels or estimates',()=>{
  vi.useFakeTimers();updateMessageSyncQueue(1,2,1);
  const view=render(<MessageSyncStatus />);
  recordMessageTraffic('up',1024);recordMessageTraffic('down',2048);
  act(()=>vi.advanceTimersByTime(1000));
  expect(screen.getByLabelText('上传速度').textContent).toBe('↑1.0KB/s');expect(screen.getByLabelText('下载速度').textContent).toBe('↓2.0KB/s');
  expect(screen.getByRole('status').textContent).not.toMatch(/同步|~|～/);
  expect(screen.getByRole('status').className).toContain('flex-nowrap');expect(screen.getByRole('status').className).toContain('overflow-x-auto');expect(screen.getByRole('status').className).toContain('scrollbar-hide');expect(screen.getByRole('status').tabIndex).toBe(0);expect(screen.getByRole('status').className).toContain('gap-x-1');expect(screen.getByLabelText('上传速度').className).not.toMatch(/w-\[/);
  recordUnmeasuredTraffic('down');act(()=>vi.advanceTimersByTime(1000));
  expect(screen.getByLabelText('下载速度').textContent).toBe('↓0.0KB/s');
  view.unmount();updateMessageSyncQueue(0,0);vi.useRealTimers();
});
