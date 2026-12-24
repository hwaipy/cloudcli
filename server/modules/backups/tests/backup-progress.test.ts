import test from 'node:test';
import assert from 'node:assert/strict';

import type { BackupState } from '@/shared/index.js';

import { applyBackupProgressLine } from '../backup-progress.service.js';

test('logical backup progress and cloud transfer are distinct, whitelisted counters',()=>{
 const state:BackupState={phase:'uploading',transferredBytes:9000};
 assert.equal(applyBackupProgressLine(state,JSON.stringify({message_type:'status',bytes_done:200,total_bytes:1000,files_done:2,total_files:10,seconds_remaining:5,current_files:['private/path']}),'2026-12-14T00:00:00Z'),true);
 assert.equal(state.progress?.processedBytes,200);assert.equal(state.progress?.transferBytes,undefined);
 applyBackupProgressLine(state,'rclone: '+JSON.stringify({stats:{bytes:80,speed:10,transferring:[{name:'private'}]}}),'2026-12-14T00:00:02Z');
 assert.equal(state.progress?.transferBytes,80);assert.equal(state.progress?.lastTransferAt,'2026-12-14T00:00:02Z');
 applyBackupProgressLine(state,JSON.stringify({stats:{bytes:80,speed:0}}),'2026-12-14T00:00:04Z');
 assert.equal(state.progress?.lastTransferAt,'2026-12-14T00:00:02Z');
 assert.equal(state.progress?.transferUpdatedAt,'2026-12-14T00:00:04Z');
 assert.ok(!JSON.stringify(state).includes('private'));assert.equal(state.lastCloudSuccess,undefined);
});
test('malformed metrics are ignored; processing completion never confirms cloud success',()=>{
 const state:BackupState={phase:'uploading',transferredBytes:1000};
 for(const line of ['truncated {','null','{"stats":null}','{"stats":{"bytes":-1}}'])assert.equal(applyBackupProgressLine(state,line),false);
 applyBackupProgressLine(state,JSON.stringify({message_type:'status',bytes_done:1000,total_bytes:1000,seconds_remaining:-1}));
 assert.equal(state.progress?.committing,true);assert.equal(state.progress?.secondsRemaining,undefined);
 applyBackupProgressLine(state,JSON.stringify({message_type:'summary',total_bytes_processed:1000}));
 assert.equal(state.lastCloudSuccess,undefined);assert.equal(state.phase,'uploading');
});
