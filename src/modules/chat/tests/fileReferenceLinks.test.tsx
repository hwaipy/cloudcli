import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import { test, vi } from 'vitest';

/**
 * Regression guard: what a file reference in a chat message hands to the
 * editor. Both suffix helpers are anchored at the end of the string, so a
 * reference picked up from the link text — which, unlike the href, keeps the
 * whitespace around it — used to reach the API with `:12 ` still attached and
 * answer a 404.
 */

const openFileInEditor = vi.fn();
const openDirectory = vi.fn();

vi.mock('@/modules/command-palette', () => ({
  usePaletteOps: () => ({ openFileInEditor, openDirectory }),
}));

const { Markdown } = await import('@/modules/chat/transcript/Markdown');

const clickReference = (markdown: string, linkText: string) => {
  openFileInEditor.mockReset();
  openDirectory.mockReset();
  render(<Markdown>{markdown}</Markdown>);
  fireEvent.click(screen.getByText(linkText));
};

test('a `path:line` reference opens the path without its suffix, at that line', () => {
  clickReference('See [src/foo.ts:130](src/foo.ts:130).', 'src/foo.ts:130');
  assert.deepEqual(openFileInEditor.mock.calls[0], ['src/foo.ts', 130]);
});

test('whitespace around a reference taken from the link text is dropped', () => {
  clickReference('See [`src/foo.ts:12` ]().', 'src/foo.ts:12');
  assert.deepEqual(openFileInEditor.mock.calls[0], ['src/foo.ts', 12]);
});

test('a directory reference goes to the file tree, not the editor', () => {
  clickReference('See [decisions/](decisions/).', 'decisions/');
  assert.equal(openFileInEditor.mock.calls.length, 0);
  assert.deepEqual(openDirectory.mock.calls[0], ['decisions/']);
});

test('a plain file reference opens with no line', () => {
  clickReference('See [src/foo.ts](src/foo.ts).', 'src/foo.ts');
  assert.deepEqual(openFileInEditor.mock.calls[0], ['src/foo.ts', null]);
});

test('local Markdown links with spaces and Unicode open the filesystem path, not its encoded URL', () => {
  const path = '/workspace/审稿 示例/final report.md';
  clickReference(`[Unicode report](<${path}>)`, 'Unicode report');
  assert.deepEqual(openFileInEditor.mock.calls[0], [path, null]);
});

test('encoded local links decode once while retaining a literal percent escape in the filename', () => {
  clickReference('[Encoded file](</workspace/space%20here/literal%2520.md:18>)', 'Encoded file');
  assert.deepEqual(openFileInEditor.mock.calls[0], ['/workspace/space here/literal%20.md', 18]);
});

test('Unicode directory references are decoded before opening the file tree', () => {
  clickReference('[Unicode folder](</workspace/文件 示例/>)', 'Unicode folder');
  assert.deepEqual(openDirectory.mock.calls[0], ['/workspace/文件 示例/']);
});

test('literal fallback paths preserve percent sequences instead of decoding them twice', () => {
  clickReference('[literal%20.md]()', 'literal%20.md');
  assert.deepEqual(openFileInEditor.mock.calls[0], ['literal%20.md', null]);
});

test('external URLs retain normal browser navigation', () => {
  clickReference('[External report](https://example.com/space%20here/report.md)', 'External report');
  assert.equal(openFileInEditor.mock.calls.length, 0);
  assert.equal(openDirectory.mock.calls.length, 0);
  assert.equal(screen.getByText('External report').getAttribute('href'), 'https://example.com/space%20here/report.md');
});
