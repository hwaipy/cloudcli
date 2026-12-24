import 'fake-indexeddb/auto';
import { expect, test } from 'vitest';

import { readSessionOutline, writeSessionOutline } from '@/modules/chat/utils/sessionOutlineCache';

test('global tier-one tool cache preserves references and categories but excludes tool bodies', async () => {
  await writeSessionOutline('global-tool-ref', { serverMessages: [{
    id: 'tool', sessionId: 's', provider: 'codex', timestamp: '2026-12-12T00:00:00Z', kind: 'tool_use',
    toolId: 'native', toolName: 'Bash', status: 'completed', content: 'PRIVATE_OUTPUT', toolInput: { command: 'PRIVATE_SCRIPT' },
    historyToolDetail: { sessionId: 's', revision: 'live', id: 'detail', version: 3 },
  }], realtimeMessages: [], fetchedAt: 1, total: 1, hasMore: false, offset: 1 });
  const saved = await readSessionOutline('global-tool-ref');
  expect(saved?.serverMessages[0].historyToolDetail?.version).toBe(3);
  expect(saved?.serverMessages[0].toolName).toBe('Bash');
  expect(JSON.stringify(saved)).not.toContain('PRIVATE_');
});
