import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

import { closeConnection, initializeDatabase, sessionDraftsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { handleChatConnection, runDetachedChatTurn } from '@/modules/websocket/services/chat-websocket.service.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

/**
 * A session's turn ends while its agents, workflow or backgrounded command are
 * still going. The run registry marks the run completed at the turn's
 * `complete`, but the runtime keeps producing events through that run's
 * writer — task progress, and the turn the CLI pushes when the task reports.
 * A tab opened during that work has to attach to the run to see them, and the
 * run has to still be there to attach to.
 */

const SESSION_ID = 'held-session';
const FIVE_MINUTES = 5 * 60 * 1000;

function createFakeSocket() {
  const socket = new EventEmitter() as EventEmitter & {
    readyState: number;
    frames: Array<Record<string, unknown>>;
    send: (data: string) => void;
  };
  socket.readyState = 1;
  socket.frames = [];
  socket.send = (data: string) => socket.frames.push(JSON.parse(data) as Record<string, unknown>);
  return socket;
}

async function withIsolatedDatabase(runTest: () => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'chat-background-subscribe-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  userDb.createUser('owner', 'test-hash');
  try {
    sessionsDb.createAppSession(SESSION_ID, 'claude', tempDirectory);
    await runTest();
  } finally {
    connectedClients.clear();
    chatRunRegistry.clearAll();
    chatRunRegistry.setRetentionGuard(() => false);
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

/** Starts a run for the session and ends its turn, leaving the run completed but registered. */
function startAndCompleteRun(connection: ReturnType<typeof createFakeSocket>) {
  const run = chatRunRegistry.startRun({
    appSessionId: SESSION_ID,
    provider: 'claude',
    providerSessionId: 'native-1',
    connection: connection as never,
    userId: 1,
  });
  assert.ok(run);
  run.writer.send({ kind: 'complete', provider: 'claude', sessionId: 'native-1', exitCode: 0 });
  assert.equal(chatRunRegistry.isProcessing(SESSION_ID), false);
  return run;
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 30); });

test('a tab that subscribes during background work receives the run\'s later events', async () => {
  await withIsolatedDatabase(async () => {
    const run = startAndCompleteRun(createFakeSocket());

    const newTab = createFakeSocket();
    handleChatConnection(
      newTab as never,
      { user: { id: 1 } } as never,
      { runtime: { hasBackgroundWork: (sessionId: string) => sessionId === SESSION_ID, getPendingApprovalsForSession: () => [] } as never },
    );
    newTab.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: SESSION_ID, lastSeq: 0 }] }));
    await settle();

    // Not processing — the composer stays usable — but attached.
    assert.equal(newTab.frames[0]?.kind, 'chat_subscribed');
    assert.equal(newTab.frames[0]?.isProcessing, false);

    run.writer.send({ kind: 'task_status', provider: 'claude', sessionId: 'native-1', event: 'notification', taskId: 't1', status: 'completed' } as never);
    assert.ok(
      newTab.frames.some((frame) => frame.kind === 'task_status'),
      'the task event must reach the tab that subscribed after the turn ended',
    );
  });
});

test('another account cannot subscribe to or send into an owned session', async () => {
  await withIsolatedDatabase(async () => {
    const otherUserId = Number(userDb.createUser('other', 'test-hash').id);
    const tab = createFakeSocket();
    handleChatConnection(tab as never, { user: { id: otherUserId } } as never, {
      runtime: {
        hasRuntime: () => true,
        hasBackgroundWork: () => false,
        getPendingApprovalsForSession: () => [],
      } as never,
    });
    tab.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: SESSION_ID }] }));
    tab.emit('message', JSON.stringify({ type: 'chat.send', sessionId: SESSION_ID, content: 'forged' }));
    await settle();
    assert.equal(tab.frames.filter((frame) => frame.kind === 'protocol_error').length, 2);
    assert.equal(tab.frames.some((frame) => frame.kind === 'chat_subscribed'), false);
    assert.equal(chatRunRegistry.getRun(SESSION_ID), undefined);
  });
});

test('a direct send cannot overtake an earlier queued turn', async () => {
  await withIsolatedDatabase(async () => {
    sessionDraftsDb.appendQueuedMessage(1, SESSION_ID, { content: 'queued first', attachments: [] });
    const tab = createFakeSocket();
    const runs: string[] = [];
    const runtime = {
      hasRuntime: () => true,
      hasBackgroundWork: () => false,
      getPendingApprovalsForSession: () => [],
      run: async (_provider: string, content: string) => { runs.push(content); },
    } as never;
    handleChatConnection(tab as never, { user: { id: 1 } } as never, { runtime });

    tab.emit('message', JSON.stringify({
      type: 'chat.send',
      sessionId: SESSION_ID,
      clientMessageId: 'later-send',
      content: 'later direct send',
    }));
    await settle();

    assert.ok(tab.frames.some((frame) => frame.kind === 'protocol_error'
      && frame.code === 'QUEUED_MESSAGES_PENDING'
      && frame.clientMessageId === 'later-send'));
    assert.deepEqual(runs, [], 'the later direct send is not dispatched');
    assert.deepEqual(
      (sessionDraftsDb.getDrafts(1)[0]!.queuedMessage as Array<{ content: string }>).map((item) => item.content),
      ['queued first'],
    );
    assert.equal(chatRunRegistry.getRun(SESSION_ID), undefined);
  });
});

test('a tab that subscribes to an idle session is not attached to its old run', async () => {
  await withIsolatedDatabase(async () => {
    const run = startAndCompleteRun(createFakeSocket());

    const newTab = createFakeSocket();
    handleChatConnection(
      newTab as never,
      { user: { id: 1 } } as never,
      { runtime: { hasBackgroundWork: () => false, getPendingApprovalsForSession: () => [] } as never },
    );
    newTab.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: SESSION_ID, lastSeq: 0 }] }));
    await settle();

    run.writer.send({ kind: 'task_status', provider: 'claude', sessionId: 'native-1', event: 'notification', taskId: 't1', status: 'completed' } as never);
    assert.ok(!newTab.frames.some((frame) => frame.kind === 'task_status'));
  });
});

test('a completed run stays registered while its session still has background work', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await withIsolatedDatabase(async () => {
      let working = true;
      chatRunRegistry.setRetentionGuard((sessionId) => sessionId === SESSION_ID && working);
      startAndCompleteRun(createFakeSocket());

      mock.timers.tick(FIVE_MINUTES);
      assert.ok(chatRunRegistry.getRun(SESSION_ID), 'the run must outlive the retention window while work is outstanding');

      working = false;
      mock.timers.tick(FIVE_MINUTES);
      assert.equal(chatRunRegistry.getRun(SESSION_ID), undefined, 'once the work is gone the run is evicted as before');
    });
  } finally {
    mock.timers.reset();
  }
});

test('a retained run\'s eviction timer cannot evict the session\'s next run early', async () => {
  // Run one completes with work outstanding and is re-armed at five minutes;
  // run two takes the slot and completes with two minutes of retention to
  // go. Run one's timer firing on the slot alone would evict run two.
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await withIsolatedDatabase(async () => {
      let working = true;
      chatRunRegistry.setRetentionGuard((sessionId) => sessionId === SESSION_ID && working);
      const first = startAndCompleteRun(createFakeSocket());
      mock.timers.tick(FIVE_MINUTES);
      assert.equal(chatRunRegistry.getRun(SESSION_ID), first);

      working = false;
      mock.timers.tick(FIVE_MINUTES - 2 * 60 * 1000);
      const second = startAndCompleteRun(createFakeSocket());
      assert.equal(chatRunRegistry.getRun(SESSION_ID), second);

      // Run one's re-armed timer fires now; run two's has two minutes left.
      mock.timers.tick(2 * 60 * 1000);
      assert.equal(chatRunRegistry.getRun(SESSION_ID), second, 'run two keeps its own retention window');
      mock.timers.tick(FIVE_MINUTES);
      assert.equal(chatRunRegistry.getRun(SESSION_ID), undefined);
    });
  } finally {
    mock.timers.reset();
  }
});


test('a previously subscribed tab sees a detached queued turn as a user message', async () => {
  await withIsolatedDatabase(async () => {
    const tab = createFakeSocket();
    const runtime = {
      hasRuntime: () => true,
      hasBackgroundWork: () => false,
      getPendingApprovalsForSession: () => [],
      run: async (_provider: string, _command: string, _options: unknown, writer: { send: (message: unknown) => void }) => {
        writer.send({ kind: 'text', role: 'assistant', provider: 'claude', sessionId: SESSION_ID, content: 'done' });
        writer.send({ kind: 'complete', provider: 'claude', sessionId: SESSION_ID, exitCode: 0 });
      },
    } as never;
    handleChatConnection(tab as never, { user: { id: 1 } } as never, { runtime });
    tab.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: SESSION_ID, lastSeq: 0 }] }));
    await settle();

    const result = await runDetachedChatTurn(
      { sessionId: SESSION_ID, userId: 1, content: 'queued request' }, { runtime },
    );
    assert.equal(result.started, true);
    const userFrame = tab.frames.find((frame) => frame.kind === 'text' && frame.role === 'user');
    assert.equal(userFrame?.content, 'queued request');
    assert.match(String(userFrame?.id), /^local_/);
    assert.ok(tab.frames.some((frame) => frame.kind === 'text' && frame.role === 'assistant'));
    tab.emit('close');
  });
});

test('steering a live Codex turn acknowledges and publishes the accepted text', async () => {
  await withIsolatedDatabase(async () => {
    const tab = createFakeSocket();
    const calls: unknown[] = [];
    const runtime = {
      steer: async (...args: unknown[]) => { calls.push(args); return true; },
      hasBackgroundWork: () => false,
      getPendingApprovalsForSession: () => [],
    } as never;
    handleChatConnection(tab as never, { user: { id: 1 } } as never, { runtime });
    chatRunRegistry.startRun({ appSessionId: SESSION_ID, provider: 'codex', providerSessionId: null, connection: tab as never, userId: 1 });
    tab.emit('message', JSON.stringify({ type: 'chat.steer', sessionId: SESSION_ID, clientMessageId: 'steer-1', content: 'change direction' }));
    await settle();
    assert.deepEqual(calls, [['codex', SESSION_ID, 'change direction']]);
    assert.ok(tab.frames.some((frame) => frame.kind === 'text' && frame.role === 'user' && frame.content === 'change direction'));
    assert.ok(tab.frames.some((frame) => frame.kind === 'chat_steer_accepted' && frame.clientMessageId === 'steer-1'));
  });
});

test('trial sharing lets a second account subscribe and send in an existing session', async () => {
  await withIsolatedDatabase(async () => {
    const previous = process.env.CLOUDCLI_SHARE_SESSIONS;
    process.env.CLOUDCLI_SHARE_SESSIONS = 'true';
    const tab = createFakeSocket();
    try {
      const userId = Number(userDb.createUser('collaborator', 'test-hash').id);
      const runtime = {
        hasRuntime: () => true,
        hasBackgroundWork: () => false,
        getPendingApprovalsForSession: () => [],
        run: async (_provider: string, _command: string, _options: unknown, writer: { send: (message: unknown) => void }) => {
          writer.send({ kind: 'complete', provider: 'claude', sessionId: SESSION_ID, exitCode: 0 });
        },
      } as never;
      handleChatConnection(tab as never, { user: { id: userId } } as never, { runtime });
      tab.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: SESSION_ID }] }));
      await settle();
      assert.equal(tab.frames[0]?.kind, 'chat_subscribed');
      tab.emit('message', JSON.stringify({ type: 'chat.send', sessionId: SESSION_ID, content: 'shared', clientMessageId: 'shared-send' }));
      await settle();
      assert.ok(tab.frames.some((frame) => frame.kind === 'chat_send_accepted'));
      assert.ok(tab.frames.some((frame) => frame.kind === 'complete'));
      assert.deepEqual(tab.frames.find((frame) => frame.role === 'user')?.sender, {
        userId: String(userId), username: 'collaborator',
      });
    } finally {
      tab.emit('close');
      if (previous === undefined) delete process.env.CLOUDCLI_SHARE_SESSIONS;
      else process.env.CLOUDCLI_SHARE_SESSIONS = previous;
    }
  });
});

test('steering a queued turn takes exactly that item and restores it when refused', async () => {
  await withIsolatedDatabase(async () => {
    const first = sessionDraftsDb.appendQueuedMessage(1, SESSION_ID, { content: 'first', attachments: [] });
    const second = sessionDraftsDb.appendQueuedMessage(1, SESSION_ID, { content: 'second', attachments: [] });
    const tab = createFakeSocket();
    let accept = false;
    const calls: string[] = [];
    const runtime = {
      steer: async (_provider: string, _sessionId: string, text: string) => { calls.push(text); return accept; },
      hasBackgroundWork: () => false,
      getPendingApprovalsForSession: () => [],
    } as never;
    handleChatConnection(tab as never, { user: { id: 1 } } as never, { runtime });
    chatRunRegistry.startRun({ appSessionId: SESSION_ID, provider: 'codex', providerSessionId: null, connection: tab as never, userId: 1 });

    tab.emit('message', JSON.stringify({ type: 'chat.steer', sessionId: SESSION_ID, clientMessageId: 'refuse', queuedMessageId: second.queuedMessage.id, content: 'forged' }));
    await settle();
    assert.deepEqual(calls, ['second']);
    assert.ok(tab.frames.some((frame) => frame.kind === 'protocol_error' && frame.clientMessageId === 'refuse'));
    assert.deepEqual((sessionDraftsDb.getDrafts(1)[0]!.queuedMessage as Array<{ content: string }>).map((item) => item.content), ['first', 'second']);

    accept = true;
    tab.emit('message', JSON.stringify({ type: 'chat.steer', sessionId: SESSION_ID, clientMessageId: 'accept', queuedMessageId: first.queuedMessage.id }));
    await settle();
    assert.deepEqual(calls, ['second', 'first']);
    assert.ok(tab.frames.some((frame) => frame.kind === 'chat_steer_accepted' && frame.clientMessageId === 'accept'));
    assert.deepEqual((sessionDraftsDb.getDrafts(1)[0]!.queuedMessage as Array<{ content: string }>).map((item) => item.content), ['second']);
  });
});

test('an idle session still replays a Codex question and accepts its answer with owner validation', async () => {
  await withIsolatedDatabase(async () => {
    const socket = createFakeSocket();
    const decisions: unknown[] = [];
    const pending = [{ requestId: 'codex-question-pending', sessionId: SESSION_ID, toolName: 'AskUserQuestion', input: { isBlocking: false, questions: [] } }];
    const runtime = {
      hasBackgroundWork: () => false,
      getPendingApprovalsForSession: (sessionId: string) => sessionId === SESSION_ID ? pending : [],
      resolveToolApproval: (id: string, decision: unknown) => { decisions.push({ id, decision }); },
    } as never;
    handleChatConnection(socket as never, { user: { id: 1 } } as never, { runtime });
    socket.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: SESSION_ID }] }));
    await settle();
    const ack = socket.frames.find((frame) => frame.kind === 'chat_subscribed');
    assert.equal(ack?.isProcessing, false);
    assert.ok(ack);
    assert.equal((ack.pendingPermissions as unknown[]).length, 1);
    socket.emit('message', JSON.stringify({ type: 'chat.permission-response', sessionId: 'not-owned', requestId: 'codex-question-pending', allow: true }));
    await settle();
    assert.equal(decisions.length, 0);
    socket.emit('message', JSON.stringify({ type: 'chat.permission-response', sessionId: SESSION_ID, requestId: 'unknown-question', allow: true }));
    await settle();
    assert.equal(decisions.length, 0);
    socket.emit('message', JSON.stringify({ type: 'chat.permission-response', sessionId: SESSION_ID, requestId: 'codex-question-pending', allow: true, updatedInput: { answers: { choice: 'Blue' } } }));
    await settle();
    assert.equal(decisions.length, 1);
  });
});

test('concurrent and late Steer retries reuse the accepted receipt without calling the provider twice', async () => {
  await withIsolatedDatabase(async () => {
    const tab = createFakeSocket();
    let release!: (value: boolean) => void;
    let calls = 0;
    const runtime = { steer: () => { calls++; return new Promise<boolean>(resolve => { release = resolve; }); }, hasBackgroundWork: () => false, getPendingApprovalsForSession: () => [] } as never;
    handleChatConnection(tab as never, { user: { id: 1 } } as never, { runtime });
    chatRunRegistry.startRun({ appSessionId: SESSION_ID, provider: 'codex', providerSessionId: null, connection: tab as never, userId: 1 });
    const frame = JSON.stringify({ type: 'chat.steer', sessionId: SESSION_ID, clientMessageId: 'retry-steer', content: 'once only' });
    tab.emit('message', frame); tab.emit('message', frame);
    await settle(); assert.equal(calls, 1);
    release(true); await settle();
    chatRunRegistry.clearAll();
    tab.emit('message', frame); await settle();
    assert.equal(calls, 1);
    assert.equal(tab.frames.filter(row => row.kind === 'text' && row.role === 'user').length, 1);
    assert.equal(tab.frames.filter(row => row.kind === 'chat_steer_accepted').length, 3);
  });
});

test('an unknown Steer result is never automatically re-executed or restored to the executable queue', async () => {
  await withIsolatedDatabase(async () => {
    const item = sessionDraftsDb.appendQueuedMessage(1, SESSION_ID, { id: 'unknown-queue', content: 'once only', attachments: [] });
    const tab = createFakeSocket(); let calls = 0;
    const runtime = { steer: async () => { calls++; throw new Error('RPC connection lost'); }, hasBackgroundWork: () => false, getPendingApprovalsForSession: () => [] } as never;
    handleChatConnection(tab as never, { user: { id: 1 } } as never, { runtime });
    chatRunRegistry.startRun({ appSessionId: SESSION_ID, provider: 'codex', providerSessionId: null, connection: tab as never, userId: 1 });
    const frame = JSON.stringify({ type: 'chat.steer', sessionId: SESSION_ID, clientMessageId: 'unknown-steer', queuedMessageId: item.queuedMessage.id });
    tab.emit('message', frame); await settle(); tab.emit('message', frame); await settle();
    assert.equal(calls, 1);
    assert.ok(tab.frames.some(row => row.code === 'STEER_RESULT_UNKNOWN'));
    assert.ok(!sessionDraftsDb.getDrafts(1).some(row => JSON.stringify(row.queuedMessage).includes('once only')));
  });
});

test('retrying an already consumed Queue ID cannot resurrect it after a lost HTTP response', async () => {
  await withIsolatedDatabase(async () => {
    sessionDraftsDb.appendQueuedMessage(1, SESSION_ID, { id: 'queue-receipt', content: 'once', attachments: [] });
    assert.ok(sessionDraftsDb.takeQueuedMessage(1, SESSION_ID, 'queue-receipt'));
    const result = sessionDraftsDb.appendQueuedMessage(1, SESSION_ID, { id: 'queue-receipt', content: 'once', attachments: [] });
    assert.equal(result.appended, false);
    assert.equal(result.queuedMessages.length, 0);
  });
});

test('leaving an open view detaches its writer without stopping the run and can subscribe again',async()=>{
  await withIsolatedDatabase(async()=>{
    const run=chatRunRegistry.startRun({appSessionId:SESSION_ID,provider:'claude',providerSessionId:'native-1',connection:null,userId:1})!;
    const tab=createFakeSocket();
    handleChatConnection(tab as never,{user:{id:1}} as never,{runtime:{hasBackgroundWork:()=>true,getPendingApprovalsForSession:()=>[]} as never});
    tab.emit('message',JSON.stringify({type:'chat.subscribe',sessions:[{sessionId:SESSION_ID}]}));await settle();
    tab.emit('message',JSON.stringify({type:'chat.unsubscribe',sessions:[{sessionId:SESSION_ID}]}));await settle();
    tab.frames.length=0;
    run.writer.send({kind:'text',role:'assistant',content:'hidden stream',sessionId:'native-1',provider:'claude'} as never);
    assert.equal(tab.frames.length,0);assert.equal(chatRunRegistry.getRun(SESSION_ID),run);
    tab.emit('message',JSON.stringify({type:'chat.subscribe',sessions:[{sessionId:SESSION_ID}]}));await settle();
    assert.ok(tab.frames.some(frame=>frame.content==='hidden stream'),'reopening recovers buffered stream');
    tab.emit('close');
  });
});
