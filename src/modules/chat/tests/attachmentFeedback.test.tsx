import { fireEvent, render } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import { AttachmentFeedback } from '@/modules/chat/composer/AttachmentFeedback';

test('rejected attachments have visible, dismissible reasons without an accepted attachment card', () => {
  const dismiss = vi.fn();
  const view = render(<AttachmentFeedback errors={new Map([['large.pdf', '文件过大，上限 10 MiB']])} fileCount={0} uploading={false} onDismiss={dismiss} />);
  expect(view.getByRole('alert').textContent).toContain('large.pdf：文件过大');
  fireEvent.click(view.getByRole('button', { name: '关闭附件错误' }));
  expect(dismiss).toHaveBeenCalledOnce();
});

test('pending files and in-progress uploads have distinct feedback', () => {
  const view = render(<AttachmentFeedback errors={new Map()} fileCount={1} uploading={false} />);
  expect(view.getByRole('status').textContent).toContain('点击发送后上传');
  view.rerender(<AttachmentFeedback errors={new Map()} fileCount={1} uploading />);
  expect(view.getByRole('status').textContent).toContain('正在上传');
  expect(view.getByRole('status').querySelector('.animate-spin')).not.toBeNull();
});

test('quote-only drafts use citation language instead of file-upload instructions', () => {
  const view = render(<AttachmentFeedback errors={new Map()} fileCount={1} quoteCount={1} uploading={false} />);
  expect(view.getByRole('status').textContent).toBe('引用已添加，将随下一条问题发送。');
  view.rerender(<AttachmentFeedback errors={new Map()} fileCount={1} quoteCount={1} uploading />);
  expect(view.getByRole('status').textContent).toBe('正在准备引用，请稍候…');
});
