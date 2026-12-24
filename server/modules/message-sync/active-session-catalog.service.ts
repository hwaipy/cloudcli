import { createHash } from 'node:crypto';

import type Database from 'better-sqlite3';

import type { GoalSyncMetadata, MessageArchiveManifest } from '@/shared/types.js';

/** Archive store owns this compact per-session catalog. Message content never
 * enters the inventory response; filing state is published independently of
 * large history uploads so inactive sessions stop client prefetch promptly. */
export function createActiveSessionCatalog(db:Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS session_sync (
    backend TEXT NOT NULL, session TEXT NOT NULL, owner TEXT, state TEXT NOT NULL,
    cursor INTEGER NOT NULL, updated_at INTEGER NOT NULL, snapshot_revision TEXT,
    snapshot_cursor INTEGER, deleted INTEGER NOT NULL DEFAULT 0,generation INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(backend,session));
    CREATE TABLE IF NOT EXISTS filing_sources (backend TEXT PRIMARY KEY,version INTEGER NOT NULL,digest TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS session_sync_active ON session_sync(state,owner);
    CREATE TABLE IF NOT EXISTS session_goal_meta (backend TEXT NOT NULL,session TEXT NOT NULL,goal TEXT NOT NULL,PRIMARY KEY(backend,session));`);
  if(!(db.prepare('PRAGMA table_info(session_sync)').all() as Array<{name:string}>).some(row=>row.name==='generation'))db.exec('ALTER TABLE session_sync ADD COLUMN generation INTEGER NOT NULL DEFAULT 0');
  function goalMetadata(value: unknown): GoalSyncMetadata {
    if (value === undefined) return { state: 'unknown', checkedAt: null, stale: true };
    const row = value as GoalSyncMetadata;
    if (!row || !['unknown','none','active','paused','blocked','complete','budgetLimited','usageLimited'].includes(row.state)
      || (row.checkedAt !== null && (!Number.isFinite(row.checkedAt) || row.checkedAt < 0)) || typeof row.stale !== 'boolean') throw new Error('Invalid Goal metadata');
    return { state: row.stale ? 'unknown' : row.state, checkedAt: row.checkedAt, stale: row.stale };
  }
  function inferred(metadata:Record<string,unknown>) {
    if(metadata.side_chat_parent_id)return 'side';
    if(metadata.isArchived||metadata.projectArchived)return 'archived';
    if(metadata.isStashed||metadata.projectStashed)return 'stashed';
    if('isArchived' in metadata||'isStashed' in metadata)return 'active';
    return 'unknown';
  }
  function record(backend:string,manifest:MessageArchiveManifest,cursor:number,receivedAt=Date.now()) {
    const previous=db.prepare('SELECT * FROM session_sync WHERE backend=? AND session=?').get(backend,manifest.sessionId) as {owner:string|null;state:string;updated_at:number;snapshot_revision:string|null;snapshot_cursor:number|null;deleted:number;generation:number}|undefined;
    const authoritative=Boolean(db.prepare('SELECT 1 FROM filing_sources WHERE backend=?').get(backend));
    const candidate=inferred(manifest.metadata);
    const state=authoritative&&previous?previous.state:candidate==='unknown'?previous?.state??'unknown':candidate;
    const snapshot=!manifest.metadata.live&&!manifest.metadata.deleted;
    const generation=Number(manifest.metadata.generation??0),reset=generation>(previous?.generation??0);
    db.prepare(`INSERT INTO session_sync VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(backend,session) DO UPDATE SET
      owner=excluded.owner,state=excluded.state,cursor=excluded.cursor,updated_at=excluded.updated_at,
      snapshot_revision=excluded.snapshot_revision,snapshot_cursor=excluded.snapshot_cursor,deleted=excluded.deleted,generation=excluded.generation`)
      .run(backend,manifest.sessionId,authoritative&&previous?previous.owner:manifest.ownerId,state,cursor,
        receivedAt?Math.max(receivedAt,(previous?.updated_at??0)+1):previous?.updated_at??0,
        snapshot?manifest.revision:reset?null:previous?.snapshot_revision??null,snapshot?cursor:reset?null:previous?.snapshot_cursor??null,manifest.metadata.deleted?1:manifest.metadata.live?previous?.deleted??0:0,generation);
  }
  // Old releases did not record receive times. Version cursors still identify
  // their content; zero means that a historical receive timestamp is unknown.
  const missing=db.prepare(`SELECT c.* FROM changes c JOIN (SELECT backend,session,MAX(cursor) AS latest FROM changes GROUP BY backend,session) last
    ON c.cursor=last.latest LEFT JOIN session_sync s ON s.backend=c.backend AND s.session=c.session WHERE s.session IS NULL`).all() as Array<{backend:string;session:string;cursor:number;manifest:string}>;
  db.transaction(()=>{
    for(const row of missing) {
      const head=db.prepare('SELECT c.cursor,c.manifest FROM heads h JOIN changes c ON c.cursor=h.cursor WHERE h.backend=? AND h.session=?').get(row.backend,row.session) as {cursor:number;manifest:string}|undefined;
      if(head)record(row.backend,JSON.parse(head.manifest),head.cursor,0);
      record(row.backend,JSON.parse(row.manifest),row.cursor,0);
    }
  })();
  return {
    record,
    sourceVersion(backend:string) {return (db.prepare('SELECT version FROM filing_sources WHERE backend=?').get(backend) as {version:number}|undefined)?.version??0;},
    applyStates:db.transaction((backend:string,version:number,input:unknown)=>{
      if(!Number.isSafeInteger(version)||version<1||!Array.isArray(input)||input.length>10000)throw new Error('Invalid filing inventory');
      const ids=new Set<string>();
      const rows=input.map((value:unknown)=>{
        const row=value as {sessionId?:unknown;ownerId?:unknown;state?:unknown;goal?:unknown};
        if(!row||typeof row.sessionId!=='string'||!row.sessionId||row.sessionId.length>256||ids.has(row.sessionId)
          ||(row.ownerId!==null&&typeof row.ownerId!=='string')||!['active','stashed','archived','side'].includes(String(row.state)))throw new Error('Invalid session state');
        ids.add(row.sessionId);return {sessionId:row.sessionId,ownerId:row.ownerId as string|null,state:String(row.state),goal:goalMetadata(row.goal)};
      });
      const digest=createHash('sha256').update(JSON.stringify(rows)).digest('hex');
      const previous=db.prepare('SELECT version,digest FROM filing_sources WHERE backend=?').get(backend) as {version:number;digest:string}|undefined;
      if(previous&&version<=previous.version) {
        const legacyDigest=createHash('sha256').update(JSON.stringify(rows.map(({goal:_goal,...row})=>row))).digest('hex');
        if(version===previous.version&&digest!==previous.digest&&legacyDigest!==previous.digest)throw new Error('Filing version conflict');
        return;
      }
      const now=Date.now();
      for(const row of rows)db.prepare(`INSERT INTO session_sync VALUES(?,?,?,?,0,?,NULL,NULL,0,0)
        ON CONFLICT(backend,session) DO UPDATE SET owner=excluded.owner,state=excluded.state,
        updated_at=CASE WHEN session_sync.owner IS NOT excluded.owner OR session_sync.state<>excluded.state THEN MAX(excluded.updated_at,session_sync.updated_at+1) ELSE session_sync.updated_at END`)
        .run(backend,row.sessionId,row.ownerId,row.state,now);
      for(const row of rows)db.prepare('INSERT INTO session_goal_meta VALUES(?,?,?) ON CONFLICT(backend,session) DO UPDATE SET goal=excluded.goal').run(backend,row.sessionId,JSON.stringify(row.goal));
      const old=db.prepare('SELECT session FROM session_sync WHERE backend=?').all(backend) as Array<{session:string}>;
      for(const row of old)if(!ids.has(row.session))db.prepare("UPDATE session_sync SET state='deleted',updated_at=MAX(?,updated_at+1) WHERE backend=? AND session=? AND state<>'deleted'").run(now,backend,row.session);
      db.prepare('INSERT INTO filing_sources VALUES(?,?,?) ON CONFLICT(backend) DO UPDATE SET version=excluded.version,digest=excluded.digest').run(backend,version,digest);
    }),
    inventory(identity:{id:string;isAdmin:boolean},healthySources:ReadonlySet<string>=new Set()) {
      const rows = db.prepare(`SELECT s.backend AS backendId,s.session AS sessionId,s.cursor,s.updated_at AS updatedAt,
        s.snapshot_revision AS snapshotRevision,s.snapshot_cursor AS snapshotCursor,g.goal AS goalJson FROM session_sync s
        LEFT JOIN session_goal_meta g ON g.backend=s.backend AND g.session=s.session
        WHERE s.state='active' AND s.deleted=0 AND (? OR s.owner=?) ORDER BY s.backend,s.session`).all(identity.isAdmin?1:0,identity.id) as Array<{backendId:string;sessionId:string;cursor:number;updatedAt:number;snapshotRevision:string|null;snapshotCursor:number|null;goalJson:string|null}>;
      return rows.map(({goalJson,...row})=>{
        const goal:GoalSyncMetadata=goalJson?JSON.parse(goalJson):goalMetadata(undefined);
        if(goal.checkedAt!==null && Date.now()-goal.checkedAt>60000 && !healthySources.has(row.backendId)){goal.stale=true;goal.state='unknown';}
        return {...row,goal};
      });
    },
    summary(backend:string,session:string,identity:{id:string;isAdmin:boolean}) {
      return db.prepare(`SELECT cursor,updated_at AS updatedAt,snapshot_revision AS snapshotRevision,snapshot_cursor AS snapshotCursor,
        CASE WHEN state='active' AND deleted=0 THEN 1 ELSE 0 END AS active FROM session_sync WHERE backend=? AND session=? AND (? OR owner=?)`).get(backend,session,identity.isAdmin?1:0,identity.id) as {cursor:number;updatedAt:number;snapshotRevision:string|null;snapshotCursor:number|null;active:number}|undefined;
    },
    cursor(backend:string,session:string) {return (db.prepare('SELECT cursor FROM session_sync WHERE backend=? AND session=?').get(backend,session) as {cursor:number}|undefined)?.cursor??0;},
  };
}
