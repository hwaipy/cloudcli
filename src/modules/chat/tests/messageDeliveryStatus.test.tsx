import { fireEvent, render } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import { MessageDeliveryStatus } from '@/modules/chat/transcript/MessageDeliveryStatus';
import { outgoingMessages } from '@/modules/chat/utils/outgoingMessages';
import type { MessageDelivery } from '@/shared/types';

const delivery: MessageDelivery = { id: 'message', mode: 'send', status: 'pending', slow: false, detail: '正在准备并上传附件…' };

test('fast sends stay silent, slow sends expose their stage through the icon on hover and tap', () => {
  const view = render(<MessageDeliveryStatus delivery={delivery} />);
  expect(view.queryByRole('button')).toBeNull();
  view.rerender(<MessageDeliveryStatus delivery={{ ...delivery, slow: true }} />);
  const button = view.getByRole('button', { name: delivery.detail });
  expect(button.title).toBe(delivery.detail);
  expect(view.queryByText(delivery.detail!)).toBeNull();
  fireEvent.click(button);
  expect(view.getByRole('dialog').textContent).toContain(delivery.detail);
  view.rerender(<MessageDeliveryStatus />);
  expect(view.queryByRole('dialog')).toBeNull();
});

test('a failed send shows one triangle and opens error details with an explicit retry', () => {
  const retry = vi.spyOn(outgoingMessages, 'retry').mockImplementation(() => {});
  const view = render(<MessageDeliveryStatus delivery={{ ...delivery, status: 'blocked', error: '附件过大', detail: '发送未成功，内容已保留。' }} />);
  expect(view.container.querySelector('.lucide-triangle-alert')).not.toBeNull();
  fireEvent.click(view.getByRole('button'));
  expect(view.getByRole('dialog').textContent).toContain('附件过大');
  fireEvent.click(view.getByRole('button', { name: '重试发送' }));
  expect(retry).toHaveBeenCalledWith('message');
  expect(view.queryByRole('dialog')).toBeNull();
  retry.mockRestore();
});
