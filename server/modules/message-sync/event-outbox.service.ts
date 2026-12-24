import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import Database from 'better-sqlite3';

import type { NormalizedMessage } from '@/shared/types.js';

type ReplicatedEvent=Omit<NormalizedMessage,'kind'>&{kind:NormalizedMessage['kind']|'history_reverted'};
let outbox: Database.Database | undefined;
function database() {
  if (outbox) return outbox;
  const directory=path.join(os.homedir(),'.cloudcli','message-sync');
  fs.mkdirSync(directory,{recursive:true,mode:0o700});
  const backend=createHash('sha256').update(process.env.CLOUDCLI_BACKEND_ID??'default').digest('hex');
  const file=path.join(directory,`outbox-${backend}.sqlite`);
  outbox=new Database(file); fs.chmodSync(file,0o600);
  outbox.pragma('journal_mode = WAL'); outbox.pragma('synchronous = FULL');
  outbox.exec('CREATE TABLE IF NOT EXISTS events (ordinal INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, session TEXT NOT NULL, full TEXT NOT NULL, projected TEXT NOT NULL,item_key TEXT,generation INTEGER NOT NULL DEFAULT 0,canonical TEXT)');
  if(!(outbox.prepare('PRAGMA table_info(events)').all() as Array<{name:string}>).some(column=>column.name==='item_key'))outbox.exec('ALTER TABLE events ADD COLUMN item_key TEXT');
  const columns=outbox.prepare('PRAGMA table_info(events)').all() as Array<{name:string}>;
  if(!columns.some(column=>column.name==='generation'))outbox.exec('ALTER TABLE events ADD COLUMN generation INTEGER NOT NULL DEFAULT 0');
  if(!columns.some(column=>column.name==='canonical'))outbox.exec('ALTER TABLE events ADD COLUMN canonical TEXT');
  outbox.exec(`CREATE INDEX IF NOT EXISTS events_item ON events(item_key);
    CREATE TABLE IF NOT EXISTS generations(session TEXT PRIMARY KEY,value INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS reset_receipts(id TEXT PRIMARY KEY,generation INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS filing_inventory(id INTEGER PRIMARY KEY,value TEXT NOT NULL,version INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS run_generations(session TEXT NOT NULL,run TEXT NOT NULL,generation INTEGER NOT NULL,PRIMARY KEY(session,run));`);
  return outbox;
}
/** The WebSocket gateway records the full pre-projection payload before any
 * client-dependent forwarding. Large tools retain input/output here until
 * the Hub durably acknowledges their content-addressed event. */
export function recordMessageReplication(full: ReplicatedEvent, projected: ReplicatedEvent | null): void {
  const sessionId=projected?.sessionId??full.sessionId;
  if (!process.env.CLOUDCLI_HUB_REGISTRATION_KEY || !sessionId || ['stream_delta','loading_progress','status'].includes(full.kind)) return;
  const body=JSON.stringify({...full,sessionId,runId:projected?.runId??full.runId,runStartedAt:projected?.runStartedAt??full.runStartedAt,seq:projected?.seq??full.seq});
  const compact=JSON.stringify(projected);
  const receipt=createHash('sha256').update(body).update(compact).digest('hex');
  try {
    const db=database();
    // Provider item snapshots grow on every text/output delta. Keep the newest
    // unacknowledged snapshot of that same item, not thousands of prefixes.
    // Input and result have different keys so a result never erases its input.
    db.transaction(()=>{
      let generation=(db.prepare('SELECT value FROM generations WHERE session=?').get(sessionId) as {value:number}|undefined)?.value??0;
      if(full.kind==='history_reverted') {
        const previous=db.prepare('SELECT generation FROM reset_receipts WHERE id=?').get(receipt) as {generation:number}|undefined;
        if(previous)generation=previous.generation;
        else {
          generation++;
          db.prepare('INSERT INTO generations VALUES(?,?) ON CONFLICT(session) DO UPDATE SET value=excluded.value').run(sessionId,generation);
          db.prepare('INSERT INTO reset_receipts VALUES(?,?)').run(receipt,generation);
        }
      }
      const run=projected?.runId??full.runId;
      if(full.kind!=='history_reverted'&&typeof run==='string'&&run) {
        db.prepare('INSERT OR IGNORE INTO run_generations VALUES(?,?,?)').run(sessionId,run,generation);
        generation=(db.prepare('SELECT generation FROM run_generations WHERE session=? AND run=?').get(sessionId,run) as {generation:number}).generation;
      }
      const id=createHash('sha256').update(receipt).update(String(generation)).digest('hex');
      const item=Boolean(full.toolId??full.id)&&['text','thinking','tool_use','tool_result'].includes(full.kind)
        ? JSON.stringify([sessionId,generation,full.runId??projected?.runId,full.kind,full.role,full.toolId??full.id]) : null;
      if(item)db.prepare('DELETE FROM events WHERE item_key=? AND id<>?').run(item,id);
      db.prepare('INSERT OR IGNORE INTO events(id,session,full,projected,item_key,generation) VALUES(?,?,?,?,?,?)').run(id,sessionId,body,compact,item,generation);
    })();
  }
  catch(error) { console.error('[Message sync] Live journal write failed; native history retained for snapshot retry:',(error as Error).message); }
}
/** Publisher drains durable events in admission order, deleting only confirmed
 * IDs. Failure leaves every unacknowledged payload on disk for restart retry. */
export function messageReplicationOutbox() {
  const db=database();
  return {
    next() { return db.prepare('SELECT id,session,full,projected,generation,canonical FROM events ORDER BY ordinal LIMIT 1').get() as {id:string;session:string;full:string;projected:string;generation:number;canonical:string|null}|undefined; },
    generation(session:string) {return (db.prepare('SELECT value FROM generations WHERE session=?').get(session) as {value:number}|undefined)?.value??0;},
    capture(id:string,value:string) {
      return db.transaction(()=>{
        db.prepare('UPDATE events SET canonical=? WHERE id=? AND canonical IS NULL').run(value,id);
        return (db.prepare('SELECT canonical FROM events WHERE id=?').get(id) as {canonical:string}|undefined)?.canonical??value;
      })();
    },
    filingInventory(value:string,minimumVersion=0) {
      return db.transaction(()=>{
        const old=db.prepare('SELECT value,version FROM filing_inventory WHERE id=1').get() as {value:string;version:number}|undefined;
        if(old&&old.value===value&&old.version>=minimumVersion)return old.version;
        const version=Math.max(old?.version??0,minimumVersion)+1;
        db.prepare('INSERT INTO filing_inventory VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value,version=excluded.version').run(value,version);
        return version;
      })();
    },
    acknowledge(id:string) { db.prepare('DELETE FROM events WHERE id=?').run(id); },
  };
}
