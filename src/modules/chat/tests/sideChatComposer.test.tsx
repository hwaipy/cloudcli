import { cloneElement, createRef } from 'react';
import { fireEvent, render } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import '@/modules/i18n';
import ChatComposer from '@/modules/chat/composer/ChatComposer';

vi.mock('@/modules/chat/hooks/useVoiceAvailable', () => ({ useVoiceAvailable: () => false }));
vi.mock('@/modules/chat/hooks/useVoiceInput', () => ({ useVoiceInput: () => ({ state: 'idle', toggle: () => {}, stop: () => {} }) }));

test('the actual compact composer exposes only a textarea and send button, despite available model and permission controls', () => {
  const submit = vi.fn(event => event.preventDefault());
  const noop = () => {};
  const element = <ChatComposer compact pendingPermissionRequests={[]} handlePermissionDecision={noop} handleGrantToolPermission={() => ({ success: true })}
    isLoading={false} onAbortSession={noop} permissionMode="plan" availablePermissionModes={['plan', 'bypassPermissions']} onSelectPermissionMode={noop}
    providerLabel="Codex" effort="high" availableEffortOptions={[{ value: 'low' }, { value: 'high' }]} onSelectEffort={noop} model="test-model"
    availableModelOptions={[{ value: 'test-model', label: 'Test model' }]} onSelectModel={noop} modelsLoading={false} tokenBudget={null} onShowTokenUsage={noop}
    onToggleCommandMenu={noop} onSubmit={submit} isDragActive={false} backgroundSendPrompt={null} onResolveBackgroundSendPrompt={noop} isEditingSentMessage={false}
    onCancelEditMessage={noop} scheduledMessages={[]} onCancelScheduledMessage={noop} attachedFiles={[]} onRemoveAttachment={noop} fileErrors={new Map()}
    showFileDropdown={false} filteredFiles={[]} selectedFileIndex={0} onSelectFile={noop} filteredCommands={[]} selectedCommandIndex={0} onCommandSelect={noop}
    onCloseCommandMenu={noop} isCommandMenuOpen={false} frequentCommands={[]} getRootProps={() => ({})} getInputProps={() => ({})} openAttachmentPicker={noop}
    inputHighlightRef={createRef<HTMLDivElement>()} renderInputWithMentions={text => text} textareaRef={createRef<HTMLTextAreaElement>()} input="Explain this quote"
    onInputChange={noop} onTextareaClick={noop} onTextareaKeyDown={noop} onTextareaPaste={noop} onTextareaScrollSync={noop} onTextareaInput={noop}
    placeholder="question" isTextareaExpanded={false} />;
  const view = render(element);
  expect(view.getByRole('textbox', { name: '侧聊问题' })).toBeTruthy();
  expect(view.getAllByRole('button')).toHaveLength(1);
  fireEvent.click(view.getByRole('button', { name: '发送侧聊问题' }));
  expect(submit).toHaveBeenCalledOnce();
  expect(view.queryByText('Test model')).toBeNull();
  view.rerender(cloneElement(element, { sendDisabled: true }));
  expect(view.getByRole('textbox', { name: '侧聊问题' }).hasAttribute('disabled')).toBe(false);
  expect(view.getByRole('button', { name: '发送侧聊问题' }).hasAttribute('disabled')).toBe(true);
  view.rerender(element);
  expect(view.getByRole('button', { name: '发送侧聊问题' }).hasAttribute('disabled')).toBe(false);
  view.rerender(cloneElement(element, { compact: false, sendDisabled: true }));
  expect(view.getByPlaceholderText('question').hasAttribute('disabled')).toBe(false);
  expect(view.container.querySelector('button[type="submit"]')?.hasAttribute('disabled')).toBe(true);
  view.rerender(cloneElement(element, { compact: false, sendDisabled: false }));
  expect(view.container.querySelector('button[type="submit"]')?.hasAttribute('disabled')).toBe(false);
});
