import { createRef } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import { TranscriptSelectionQuote } from '@/modules/chat/transcript/TranscriptSelectionQuote';

afterEach(() => { window.getSelection()?.removeAllRanges(); cleanup(); vi.restoreAllMocks(); });

function setup(onSideChat?: (text: string) => void) {
  const containerRef = createRef<HTMLDivElement>();
  const onQuote = vi.fn();
  render(<><div ref={containerRef}><div className="chat-message">{'Selected first line\n第二行引用'}</div></div><div>Outside transcript</div><TranscriptSelectionQuote containerRef={containerRef} onQuote={onQuote} onSideChat={onSideChat} /></>);
  return { containerRef, onQuote };
}
function select(node: Node) {
  const range = document.createRange(); range.selectNodeContents(node);
  range.getBoundingClientRect = () => ({ left: 20, bottom: 90 } as DOMRect);
  const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
  fireEvent(document, new Event('selectionchange'));
}

test('touch and mouse selections offer a quote action that captures text without submitting', () => {
  const { onQuote } = setup();
  select(screen.getByText(/Selected first line/));
  const button = screen.getByRole('button', { name: '添加到问题' });
  fireEvent.pointerDown(button); fireEvent.click(button);
  expect(onQuote).toHaveBeenCalledExactlyOnceWith('Selected first line\\n第二行引用'.replace('\\n', '\n'));
  expect(screen.queryByRole('button', { name: '添加到问题' })).toBeNull();
});

test('selections outside transcript messages never attach unrelated text, scrolling dismisses the action', () => {
  const { containerRef, onQuote } = setup();
  select(screen.getByText('Outside transcript'));
  expect(screen.queryByRole('button', { name: '添加到问题' })).toBeNull();
  select(screen.getByText(/Selected first line/));
  fireEvent.scroll(containerRef.current!);
  expect(screen.queryByRole('button', { name: '添加到问题' })).toBeNull();
  expect(onQuote).not.toHaveBeenCalled();
});


test('the side-chat action captures the same passage without adding it to the main question', () => {
  const side = vi.fn();
  const { onQuote } = setup(side);
  select(screen.getByText(/Selected first line/));
  fireEvent.click(screen.getByRole('button', { name: '添加到侧聊' }));
  expect(side).toHaveBeenCalledOnce();
  expect(side.mock.calls[0][0]).toContain('第二行引用');
  expect(onQuote).not.toHaveBeenCalled();
});

test('outside taps dismiss a retained browser selection and pointerup cannot reopen its menu', () => {
  setup();
  select(screen.getByText(/Selected first line/));
  const outside=screen.getByText('Outside transcript');
  fireEvent.pointerDown(outside);fireEvent.pointerUp(outside);
  expect(screen.queryByRole('button',{name:'添加到问题'})).toBeNull();
});

test('Escape dismisses the menu even when the browser retains the selected range', () => {
  setup();select(screen.getByText(/Selected first line/));
  fireEvent.keyDown(document,{key:'Escape'});
  expect(screen.queryByRole('button',{name:'添加到问题'})).toBeNull();
});

test('scroll dismissal is not undone by an unrelated pointerup with an unchanged range', () => {
  const {containerRef}=setup();select(screen.getByText(/Selected first line/));
  fireEvent.scroll(containerRef.current!);
  fireEvent.pointerUp(screen.getByText('Outside transcript'));
  expect(screen.queryByRole('button',{name:'添加到问题'})).toBeNull();
});

test('close button clears the native selection and a fresh selection remains usable', () => {
  const {onQuote}=setup();const message=screen.getByText(/Selected first line/);
  select(message);
  fireEvent.click(screen.getByRole('button',{name:'关闭选中文字菜单'}));
  expect(screen.queryByRole('toolbar')).toBeNull();
  expect(window.getSelection()?.rangeCount).toBe(0);
  select(message);
  fireEvent.click(screen.getByRole('button',{name:'添加到问题'}));
  expect(onQuote).toHaveBeenCalledOnce();
});

test('a selection dismissed by scrolling stays dismissed even for pointerup inside the old range', () => {
  const {containerRef}=setup();const message=screen.getByText(/Selected first line/);
  select(message);fireEvent.scroll(containerRef.current!);fireEvent.pointerUp(message);
  expect(screen.queryByRole('toolbar')).toBeNull();
});

test('opening a context menu and leaving the window dismiss the floating quote actions', () => {
  setup();const message=screen.getByText(/Selected first line/);
  select(message);fireEvent.contextMenu(message);expect(screen.queryByRole('toolbar')).toBeNull();
  window.getSelection()?.removeAllRanges();fireEvent(document,new Event('selectionchange'));
  select(message);fireEvent(window,new Event('blur'));expect(screen.queryByRole('toolbar')).toBeNull();
});

test('no floating menu must not interfere with unrelated text selections', () => {
  setup();const outside=screen.getByText('Outside transcript');select(outside);
  const text=window.getSelection()?.toString();fireEvent.pointerDown(outside);
  expect(window.getSelection()?.toString()).toBe(text);
});

test('closing still works if WebKit invalidates the selected range', () => {
  setup();select(screen.getByText(/Selected first line/));
  vi.spyOn(window.getSelection()!,'getRangeAt').mockImplementation(()=>{throw new DOMException('Range is detached');});
  fireEvent.click(screen.getByRole('button',{name:'关闭选中文字菜单'}));
  expect(screen.queryByRole('toolbar')).toBeNull();
});
