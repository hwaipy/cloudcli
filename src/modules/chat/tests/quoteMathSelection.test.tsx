import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';

import { Markdown } from '@/modules/chat/transcript/Markdown';
import { readChatSelectionText } from '@/shared/utils';

afterEach(() => { window.getSelection()?.removeAllRanges(); cleanup(); });
function select(node: Node, partial = false) {
  const range = document.createRange();
  if (partial) { range.setStart(node, 0); range.setEnd(node, 1); } else range.selectNodeContents(node);
  const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
  return selection;
}

test('rendered inline formulas are quoted once as LaTeX, without MathML and visual-span duplicates', () => {
  const { container } = render(<Markdown>{String.raw`由 \(y/r=\sin\theta\sin\varphi\) 可知 \(p_z=z/r\)。`}</Markdown>);
  const quote = readChatSelectionText(select(container));
  expect(quote).toBe(String.raw`由 \(y/r=\sin\theta\sin\varphi\) 可知 \(p_z=z/r\)。`);
  expect(quote.match(/\\sin/g)).toHaveLength(2);
});

test('a partial visual formula selection expands to the complete source formula', () => {
  const { container } = render(<Markdown>{String.raw`\(\frac{y}{r}=\sin\theta\sin\varphi\)`}</Markdown>);
  const visual = container.querySelector('.katex-html')!;
  const walker = document.createTreeWalker(visual, NodeFilter.SHOW_TEXT);
  let node: Node | null = walker.nextNode();
  while (node && !node.textContent?.trim()) node = walker.nextNode();
  expect(node).not.toBeNull();
  expect(readChatSelectionText(select(node!, true))).toBe(String.raw`\(\frac{y}{r}=\sin\theta\sin\varphi\)`);
});

test('display formulas and surrounding paragraph boundaries survive selection and render back as math', () => {
  const { container } = render(<Markdown>{'上段\n\n$$\nz/r=\\cos\\theta\n$$\n\n下段'}</Markdown>);
  const quote = readChatSelectionText(select(container));
  expect(quote).toBe('上段\n\n$$\nz/r=\\cos\\theta\n$$\n\n下段');
  const preview = render(<Markdown>{quote}</Markdown>);
  expect(preview.container.querySelectorAll('.katex-display')).toHaveLength(1);
});

test('selected literal code remains code rather than turning dollar signs into a formula', () => {
  const { container } = render(<Markdown>{'代码 `$x$` 保持原样。'}</Markdown>);
  const quote = readChatSelectionText(select(container));
  const preview = render(<Markdown>{quote}</Markdown>);
  expect(preview.container.querySelector('.katex')).toBeNull();
  expect(preview.container.querySelector('code')?.textContent).toBe('$x$');
});
