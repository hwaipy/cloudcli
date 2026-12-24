import { readFileSync } from 'node:fs';

import ts from 'typescript';
import { expect, test, vi } from 'vitest';
import { waitFor } from '@testing-library/react';

test('the same static spinner survives auth and workspace preparation, then disappears on readiness', async () => {
  const html = readFileSync('index.html', 'utf8');
  document.body.innerHTML = new DOMParser().parseFromString(html, 'text/html').body.innerHTML;
  const screen = document.getElementById('boot-screen')!;
  const spinner = document.getElementById('boot-spinner');
  expect(spinner).not.toBeNull();
  expect(document.getElementById('boot-logo')).toBeNull();
  expect(document.getElementById('boot-name')).toBeNull();
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => { callback(0); return 0; });
  const source = readFileSync('src/bootstrap.ts', 'utf8')
    .split('import.meta.env.DEV').join('false')
    .split('import.meta.env.PROD').join('false')
    .split('import.meta.env.BASE_URL').join("'/'")
    .split('import.meta.url').join("'http://localhost/bootstrap.js'")
    .replace("import('@/main')", 'Promise.resolve()');
  const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText.replace('export {};', '');
  new Function(code)();
  const root = document.getElementById('root')!;
  root.innerHTML = '<div data-startup-loading>Auth</div>';
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(screen.isConnected).toBe(true);
  root.innerHTML = '<div data-startup-loading>Workspace</div>';
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(document.getElementById('boot-spinner')).toBe(spinner);
  root.innerHTML = '<main>Ready</main>';
  await waitFor(() => expect(screen.isConnected).toBe(false));
  root.remove();
});
