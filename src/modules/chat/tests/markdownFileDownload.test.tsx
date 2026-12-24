import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { Markdown } from '@/modules/chat/transcript/Markdown';
import { MarkdownWorkspaceContext } from '@/modules/chat/context/MarkdownWorkspaceContext';
import { ContextMenuProvider } from '@/shared/ui';

const { readFileBlob, openFileInEditor, openDirectory } = vi.hoisted(() => ({ readFileBlob: vi.fn(), openFileInEditor: vi.fn(), openDirectory: vi.fn() }));
vi.mock('@/shared/api', () => ({ api: { readFileBlob } }));
vi.mock('@/modules/command-palette', () => ({ usePaletteOps: () => ({ openFileInEditor, openDirectory }) }));
const createObjectURL = vi.fn(() => 'blob:original-binary');
URL.createObjectURL = createObjectURL;
URL.revokeObjectURL = vi.fn();
beforeEach(() => { readFileBlob.mockReset(); openFileInEditor.mockReset(); openDirectory.mockReset(); createObjectURL.mockClear(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function renderFile(markdown: string, projectId: string | null = 'ubuntu-project') {
  return render(<ContextMenuProvider><MarkdownWorkspaceContext.Provider value={{ projectId }}><Markdown>{markdown}</Markdown></MarkdownWorkspaceContext.Provider></ContextMenuProvider>);
}

test.each([
  ['[结果](outputs/data.bin)', 'outputs/data.bin', 'data.bin'],
  ['[结果](outputs/archive.zip)', 'outputs/archive.zip', 'archive.zip'],
  [':codex-file-citation{path="/workspace/中文 100%20/报告.pdf" purpose="output"}', '/workspace/中文 100%20/报告.pdf', '报告.pdf'],
  ['[结果](<outputs/report final.xlsx>)', 'outputs/report final.xlsx', 'report final.xlsx'],
])('file references download their original bytes only after selecting the context action: %s', async (markdown, path, filename) => {
  const bytes = new Blob([new Uint8Array([0, 255, 128, 0, 17])], { type: 'application/octet-stream' });
  readFileBlob.mockResolvedValue({ ok: true, blob: async () => bytes });
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  renderFile(markdown);
  expect(readFileBlob).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: '下载文件' })).toBeNull();
  fireEvent.contextMenu(screen.getByRole('link'));
  const download = screen.getByRole('menuitem', { name: '下载文件' });
  expect(download.querySelector('svg')).not.toBeNull();
  expect(readFileBlob).not.toHaveBeenCalled();
  fireEvent.click(download);
  await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
  expect(readFileBlob).toHaveBeenCalledWith('ubuntu-project', path);
  expect(createObjectURL).toHaveBeenCalledWith(bytes);
  const anchor = click.mock.instances[0] as unknown as HTMLAnchorElement;
  expect(anchor.download).toBe(filename);
  expect(anchor.getAttribute('href')).toBe('blob:original-binary');
});

test('line references retain editor navigation but strip the suffix for downloading', async () => {
  readFileBlob.mockResolvedValue({ ok: true, blob: async () => new Blob(['code']) });
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  renderFile('[code](src/example.ts:12:3)');
  fireEvent.click(screen.getByRole('link'));
  expect(openFileInEditor).toHaveBeenCalledWith('src/example.ts', 12);
  fireEvent.contextMenu(screen.getByRole('link'));
  fireEvent.click(screen.getByRole('menuitem', { name: '下载文件' }));
  await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
  expect(readFileBlob).toHaveBeenCalledWith('ubuntu-project', 'src/example.ts');
  expect((click.mock.instances[0] as unknown as HTMLAnchorElement).download).toBe('example.ts');
});

test('directories keep navigation and do not offer a single-file download', () => {
  renderFile('[输出目录](outputs/)');
  fireEvent.contextMenu(screen.getByRole('link'));
  expect(screen.queryByRole('menuitem', { name: '下载文件' })).toBeNull();
  fireEvent.click(screen.getByRole('menuitem', { name: '打开文件夹' }));
  expect(openDirectory).toHaveBeenCalledWith('outputs/');
  expect(readFileBlob).not.toHaveBeenCalled();
});

test('without project ownership, downloading is disabled instead of calling a default backend', () => {
  renderFile('[binary](output.bin)', null);
  fireEvent.contextMenu(screen.getByRole('link'));
  const download = screen.getByRole('menuitem', { name: '下载文件' });
  expect((download as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(download);
  expect(readFileBlob).not.toHaveBeenCalled();
});

test('failed downloads show an actionable error and allow retrying', async () => {
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  readFileBlob.mockResolvedValueOnce({ ok: false, status: 403 }).mockResolvedValue({ ok: true, blob: async () => new Blob(['binary']) });
  renderFile('[binary](output.bin)');
  fireEvent.contextMenu(screen.getByRole('link'));
  fireEvent.click(screen.getByRole('menuitem', { name: '下载文件' }));
  expect((await screen.findByRole('alert')).textContent).toContain('文件下载失败，请重试。');
  expect(click).not.toHaveBeenCalled();
  expect(createObjectURL).not.toHaveBeenCalled();
  fireEvent.contextMenu(screen.getByRole('link'));
  fireEvent.click(screen.getByRole('menuitem', { name: '下载文件' }));
  await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
  expect(readFileBlob).toHaveBeenCalledTimes(2);
});

test('opening the menu again during a download cannot start another request', async () => {
  let finish!: (value: unknown) => void;
  readFileBlob.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  renderFile('[binary](output.bin)');
  fireEvent.contextMenu(screen.getByRole('link'));
  fireEvent.click(screen.getByRole('menuitem', { name: '下载文件' }));
  fireEvent.contextMenu(screen.getByRole('link'));
  const download = screen.getByRole('menuitem', { name: '下载文件' });
  expect((download as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(download);
  expect(readFileBlob).toHaveBeenCalledTimes(1);
  await act(async () => finish({ ok: true, blob: async () => new Blob(['binary']) }));
  expect(click).toHaveBeenCalledTimes(1);
});
