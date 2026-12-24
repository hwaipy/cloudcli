import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import BackupsSettingsTab from '@/modules/settings/tabs/BackupsSettingsTab';

const mock = vi.hoisted(() => ({ status: vi.fn(), save: vi.fn(), run: vi.fn() }));
vi.mock('@/shared/api', () => ({ api: { hub: { backups: mock.status, saveBackups: mock.save, runBackup: mock.run } }, readApiErrorMessage: async (r: Response) => (await r.json()).error }));
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const fixture = { settings: { enabled: false, intervalMinutes: 15, uploadMiBps: 1, stagingGiB: 20, remote: 'gdrive:CloudCLI Backups' }, running: false, recoveryKeyAvailable: false, tools: { restic: true, rclone: true, remotes: [] }, state: { phase: 'idle', transferredBytes: 1000, snapshot: { cursor: 7, capturedAt: '2026-12-11T00:00:00Z',objects:4,bytes:1000,publishers:[{backend:'ubuntu',seen:1796947200000,total:10,completed:8}],missingAttachmentSessions:0,warnings:['ubuntu: history backfill 8/10'] } } };
afterEach(() => { cleanup(); vi.clearAllMocks(); });
test('collected content is not shown as uploaded and missing cloud authorization is explicit', async () => {
  mock.status.mockImplementation(async () => response(fixture));
  render(<BackupsSettingsTab/>);
  await screen.findByText('会话备份');
  expect(screen.getByText('最近云端成功：尚未完成')).toBeTruthy();
  expect(screen.getByText('快照游标：7 · 云端已备份游标：尚未完成')).toBeTruthy();
  expect(screen.queryByText('后端 → Hub 总限速（MiB/s）')).toBeNull();
  expect(screen.getByText(/尚未配置。需要在 Hub/)).toBeTruthy();
});
test('manual backup rejection stays visible rather than pretending a cloud backup succeeded', async () => {
  mock.status.mockImplementation(async () => response(fixture));
  mock.run.mockResolvedValue(response({ error: 'Google Drive not authorized' }, 409));
  render(<BackupsSettingsTab/>);
  fireEvent.click(await screen.findByText('立即备份'));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Google Drive not authorized'));
  expect(screen.getByText('最近云端成功：尚未完成')).toBeTruthy();
});

test('running old worker explicitly reports missing telemetry rather than a fake upload percent',async()=>{
 mock.status.mockImplementation(async()=>response({...fixture,running:true,state:{...fixture.state,phase:'uploading'}}));
 render(<BackupsSettingsTab/>);
 await screen.findByText(/本次任务尚未提供实时进度/);
 expect(screen.queryByRole('progressbar')).toBeNull();
});
test('logical processing and cloud transfer remain separate until the snapshot is committed',async()=>{
 mock.status.mockImplementation(async()=>response({...fixture,running:true,state:{...fixture.state,phase:'uploading',progress:{updatedAt:new Date().toISOString(),processedBytes:500,totalBytes:1000,transferBytes:100,transferBytesPerSecond:20,transferUpdatedAt:new Date().toISOString()}}}));
 render(<BackupsSettingsTab/>);
 await screen.findByText('备份处理进度：50.0%');
 expect(screen.getByRole('progressbar').getAttribute('value')).toBe('50');
 expect(screen.getByText(/本轮云端传输/)).toBeTruthy();
 expect(screen.getByText('最近云端成功：尚未完成')).toBeTruthy();
});

test('unknown totals and stalled transfer are explicit instead of fabricated progress',async()=>{
 const old=new Date(Date.now()-60000).toISOString();
 mock.status.mockImplementation(async()=>response({...fixture,running:true,state:{...fixture.state,phase:'uploading',progress:{updatedAt:old,totalBytes:0,processedBytes:0,transferBytes:500,transferUpdatedAt:old,lastTransferAt:old}}}));
 render(<BackupsSettingsTab/>);
 await screen.findByText('正在扫描并准备备份');expect(screen.queryByRole('progressbar')).toBeNull();
 expect(screen.getByText(/速度暂不可知/)).toBeTruthy();expect(screen.getByText(/暂未观察到新传输/)).toBeTruthy();
});
