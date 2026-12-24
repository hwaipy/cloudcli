import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import { ApplicationResourceSettings } from '@/modules/app-updates/ApplicationResourceSettings';
import { forceApplicationResources } from '@/modules/app-updates/resourceUpdates';

vi.mock('@/modules/chat',()=>({countSessionOutlines:vi.fn(),clearSessionOutlines:vi.fn(),failedOutgoingIds:vi.fn().mockResolvedValue(['failed-one']),discardFailedOutgoing:vi.fn().mockResolvedValue(1)}));
vi.mock('@/modules/app-updates/resourceUpdates',()=>({forceApplicationResources:vi.fn()}));
afterEach(()=>vi.clearAllMocks());
test('force action disables duplicate downloads and displays retryable failures without touching user storage',async()=>{
  let reject!:(error:Error)=>void;
  vi.mocked(forceApplicationResources).mockReturnValue(new Promise((_resolve,fail)=>{reject=fail;}));
  localStorage.setItem('draft-test','keep');
  render(<ApplicationResourceSettings/>);
  fireEvent.click(screen.getByRole('button',{name:'强制更新程序资源'}));
  expect(screen.getByRole('button',{name:'正在下载并校验…'}).hasAttribute('disabled')).toBe(true);
  await act(async()=>{reject(Error('offline'));});
  await waitFor(()=>expect(screen.getByRole('alert').textContent).toBe('offline'));
  expect(localStorage.getItem('draft-test')).toBe('keep'); localStorage.removeItem('draft-test');
});


test('failed-message cleanup requires confirmation and reports the removed count',async()=>{
  const confirm=vi.spyOn(window,'confirm').mockReturnValue(true);
  render(<ApplicationResourceSettings/>);
  fireEvent.click(screen.getByRole('button',{name:'清理失败待发送消息'}));
  await waitFor(()=>expect(screen.getByRole('status').textContent).toContain('已清理 1 条'));
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining('1 条失败待发送消息'));
  confirm.mockRestore();
});
