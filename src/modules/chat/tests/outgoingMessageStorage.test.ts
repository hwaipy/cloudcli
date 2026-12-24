import 'fake-indexeddb/auto';
import { File as NodeFile } from 'node:buffer';

import { expect, test } from 'vitest';

import { persistOutgoingMessage, readOutgoingMessages, removeOutgoingMessage } from '@/modules/chat/utils/outgoingMessageStorage';
import type { OutgoingMessage } from '@/shared/types';

test('pending submissions retain attachment bytes across reloads and remain isolated by account', async () => {
  const make = (id: string, account: string): OutgoingMessage => ({ id, account, scope: 'session', sessionId: 'session', clientSessionId: crypto.randomUUID(), project: {projectId:'p', displayName:'Fixture', fullPath:'/fixture'}, provider:'codex', content:'pending', attachments:[new NodeFile(['original attachment'], 'input.txt', {type:'text/plain'}) as unknown as File], options:{model:'fixture'}, createdAt:Date.now(), delivery:{id,mode:'queue',status:'retrying',slow:true} });
  await persistOutgoingMessage(make('storage-a', 'account-a'));
  await persistOutgoingMessage(make('storage-b', 'account-b'));
  const a = await readOutgoingMessages('account-a');
  expect(a.map(item => item.id)).toEqual(['storage-a']);
  expect(await a[0].attachments[0].text()).toBe('original attachment');
  await removeOutgoingMessage('storage-a');
  expect(await readOutgoingMessages('account-a')).toEqual([]);
  expect((await readOutgoingMessages('account-b')).map(item => item.id)).toEqual(['storage-b']);
  await removeOutgoingMessage('storage-b');
});
