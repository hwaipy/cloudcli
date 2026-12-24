import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import ComposerAttachment from '@/modules/chat/composer/ComposerAttachment';
import ChatMessageFiles from '@/modules/chat/transcript/ChatMessageFiles';
import { api } from '@/shared/api';
import { isChatQuoteAttachment } from '@/shared/utils';

const name = 'cloudcli-quote-1795597026661-abc12345.md';
const text = '# 聊天引用\n\n来源会话：Original session\n\n> selected first line\n> 第二行全文\n';
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

test('a pending quote is text with a full-content dialog and remove action, not a file chip', async () => {
  const onRemove = vi.fn();
  render(<ComposerAttachment file={new File([text], name, { type: 'text/markdown' })} onRemove={onRemove} />);
  await screen.findByText(/selected first line/);
  expect(screen.queryByText(name)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '查看引用全文' }));
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByText(/selected first line/).textContent).toBe('selected first line\n第二行全文');
  expect(within(dialog).getByText('来源会话：Original session')).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭引用' }));
  fireEvent.click(screen.getByRole('button', { name: '移除引用' }));
  expect(onRemove).toHaveBeenCalledOnce();
});

test('history quotes lazily read through the authenticated asset API, then reuse their text when reopened', async () => {
  const read = vi.spyOn(api.assets, 'file').mockResolvedValue(new Response(text));
  render(<ChatMessageFiles files={[{ name, path: `/assets/123-${name}` }]} />);
  expect(read).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: /Download/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '查看引用全文' }));
  await waitFor(() => expect(within(screen.getByRole('dialog')).getByText(/第二行全文/)).toBeTruthy());
  expect(read).toHaveBeenCalledWith(`123-${name}`, undefined);
  fireEvent.click(screen.getByRole('button', { name: '关闭引用' }));
  fireEvent.click(screen.getByRole('button', { name: '查看引用全文' }));
  expect(read).toHaveBeenCalledTimes(1);
});

test('a failed history quote can be retried inside the dialog', async () => {
  const read = vi.spyOn(api.assets, 'file').mockResolvedValueOnce(new Response('', { status: 503 })).mockImplementation(async () => new Response(text));
  render(<ChatMessageFiles files={[{ name, path: `/assets/${name}` }]} />);
  fireEvent.click(screen.getByRole('button', { name: '查看引用全文' }));
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(within(screen.getByRole('dialog')).getByText(/第二行全文/)).toBeTruthy());
  expect(read).toHaveBeenCalledTimes(2);
});

test('legacy names and sanitized stored paths are quotes; ordinary Markdown remains a normal attachment', () => {
  expect(isChatQuoteAttachment({ name: '引用-1795597026661-abc12345.md' })).toBe(true);
  expect(isChatQuoteAttachment({ path: '/assets/123-456-__-1795597026661-abc12345.md' })).toBe(true);
  expect(isChatQuoteAttachment({ name: 'notes.md' })).toBe(false);
  render(<ChatMessageFiles files={[{ name: 'notes.md', path: '/assets/notes.md' }]} />);
  expect(screen.getByRole('button', { name: 'Download notes.md' })).toBeTruthy();
});


test('the quote dialog renders preserved LaTeX as one proper formula', async () => {
  render(<ComposerAttachment file={new File(['# 聊天引用\n\n来源会话：Math\n\n> \\(y/r=\\sin\\theta\\sin\\varphi\\)\n'], name, { type: 'text/markdown' })} onRemove={() => {}} />);
  await screen.findByText(/y\/r=/);
  fireEvent.click(screen.getByRole('button', { name: '查看引用全文' }));
  expect(screen.getByRole('dialog').querySelectorAll('.katex')).toHaveLength(1);
  expect(screen.getByRole('dialog').querySelector('annotation')?.textContent).toBe('y/r=\\sin\\theta\\sin\\varphi');
});
