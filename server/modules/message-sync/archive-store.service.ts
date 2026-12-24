import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

import Database from 'better-sqlite3';

import { createActiveSessionCatalog } from '@/modules/message-sync/active-session-catalog.service.js';
import type { MessageArchiveManifest, NormalizedMessage, NotificationReadTarget } from '@/shared/types.js';

const hashPattern = /^[a-f0-9]{64}$/;
const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

/** Hub owns this independent SQLite archive. Registered backends upload
 * content-addressed chunks before committing; commit and cursor publication
 * share a transaction, so a reader never observes an incomplete snapshot. */
export function createMessageArchiveStore(directory: string) {
  fs.mkdirSync(path.join(directory, 'objects'), { recursive: true, mode: 0o700 });
  const db = new Database(path.join(directory, 'messages.sqlite'));
  fs.chmodSync(path.join(directory, 'messages.sqlite'), 0o600);
  db.pragma('journal_mode = WAL'); db.pragma('synchronous = FULL');
  db.exec(`CREATE TABLE IF NOT EXISTS archive_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS publishers (backend TEXT PRIMARY KEY, seen INTEGER NOT NULL, total INTEGER NOT NULL, completed INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS changes (
    cursor INTEGER PRIMARY KEY AUTOINCREMENT, backend TEXT NOT NULL, session TEXT NOT NULL,
    owner TEXT, revision TEXT NOT NULL, manifest TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
    UNIQUE(backend,session,revision));
    CREATE TABLE IF NOT EXISTS generations (backend TEXT NOT NULL,session TEXT NOT NULL,value INTEGER NOT NULL,cursor INTEGER NOT NULL,PRIMARY KEY(backend,session));
    CREATE TABLE IF NOT EXISTS heads (backend TEXT NOT NULL, session TEXT NOT NULL, cursor INTEGER NOT NULL,
    PRIMARY KEY(backend,session));
    CREATE INDEX IF NOT EXISTS changes_owner_cursor ON changes(owner,cursor);
    CREATE INDEX IF NOT EXISTS changes_item_cursor ON changes(backend,session,json_extract(manifest,'$.metadata.itemKey'),cursor);`);
  db.prepare("INSERT OR IGNORE INTO archive_state VALUES('epoch',?)").run(randomUUID());
  const catalog=createActiveSessionCatalog(db);
  db.exec('CREATE TABLE IF NOT EXISTS notification_reads (account TEXT NOT NULL,backend TEXT NOT NULL,session TEXT NOT NULL,cursor INTEGER NOT NULL,read_at INTEGER NOT NULL,PRIMARY KEY(account,backend,session))');
  function objectPath(hash: string) {
    if (!hashPattern.test(hash)) throw new Error('Invalid object hash');
    return path.join(directory, 'objects', hash);
  }
  function put(hash: string, bytes: Buffer) {
    if (bytes.length > 256 * 1024 || digest(bytes) !== hash) throw new Error('Invalid archive chunk');
    const file = objectPath(hash);
    if (!fs.existsSync(file)) {
      const temporary = `${file}.${process.pid}.tmp`;
      const handle=fs.openSync(temporary,'w',0o600);
      try {fs.writeFileSync(handle,bytes);fs.fsyncSync(handle);}finally{fs.closeSync(handle);}
      fs.renameSync(temporary,file);
      const parent=fs.openSync(path.dirname(file),'r');try{fs.fsyncSync(parent);}finally{fs.closeSync(parent);}
    }
  }
  function validate(manifest: MessageArchiveManifest) {
    if (!manifest || typeof manifest.sessionId !== 'string' || !manifest.sessionId || manifest.sessionId.length > 256
      || (manifest.ownerId !== null && typeof manifest.ownerId !== 'string') || !hashPattern.test(manifest.revision)
      || !manifest.files || typeof manifest.files !== 'object' || !manifest.metadata || typeof manifest.metadata !== 'object'
      || !Array.isArray(manifest.missingAttachments)) throw new Error('Invalid archive manifest');
    if(!Number.isSafeInteger(manifest.metadata.generation??0)||Number(manifest.metadata.generation??0)<0)throw new Error('Invalid history generation');
    for (const [name, file] of Object.entries(manifest.files)) {
      if (!['outline.gz', 'index.gz', 'details.pack', 'full.gz', 'event.json', 'projected.json', 'detail.json'].includes(name) && !/^assets\/[a-f0-9]{64}\/[^/\\]{1,255}$/.test(name) && !/^native\/[a-f0-9]{64}\/[^/\\]{1,255}\.jsonl\.(?:gz|zst)$/.test(name)) throw new Error('Invalid archive filename');
      if (!file || !Array.isArray(file.chunks) || !Number.isSafeInteger(file.bytes) || file.bytes < 0 || file.chunks.length > 100000) throw new Error('Invalid file manifest');
      let total = 0;
      for (const hash of file.chunks) total += fs.statSync(objectPath(hash)).size;
      if (total !== file.bytes) throw new Error('Incomplete archive file');
    }
    if (manifest.metadata.live && (!manifest.files['event.json'] || !manifest.files['projected.json'])) throw new Error('Missing event layers');
    if (!manifest.metadata.deleted && !manifest.metadata.live) for (const name of ['outline.gz', 'index.gz', 'details.pack', 'full.gz']) {
      if (!manifest.files[name]) throw new Error('Missing history layer');
    }
  }
  const commit = db.transaction((backend: string, manifest: MessageArchiveManifest) => {
    validate(manifest);
    const generation=Number(manifest.metadata.generation??0);
    const barrier=db.prepare('SELECT value,cursor FROM generations WHERE backend=? AND session=?').get(backend,manifest.sessionId) as {value:number;cursor:number}|undefined;
    if(barrier&&generation<barrier.value)return barrier.cursor; // Acknowledge superseded work without publishing it.
    const serialized = JSON.stringify(manifest);
    const existing = db.prepare('SELECT cursor,manifest FROM changes WHERE backend=? AND session=? AND revision=?').get(backend, manifest.sessionId, manifest.revision) as { cursor: number; manifest: string } | undefined;
    if (existing) {
      if (existing.manifest !== serialized) throw new Error('Revision conflict');
      return existing.cursor; // Lost ACK retry must not move a newer head backwards.
    }
    const row = db.prepare('INSERT INTO changes(backend,session,owner,revision,manifest,deleted) VALUES(?,?,?,?,?,?)').run(backend, manifest.sessionId, manifest.ownerId, manifest.revision, serialized, manifest.metadata.deleted ? 1 : 0);
    const cursor = Number(row.lastInsertRowid);
    if(!barrier||generation>barrier.value)db.prepare('INSERT INTO generations VALUES(?,?,?,?) ON CONFLICT(backend,session) DO UPDATE SET value=excluded.value,cursor=excluded.cursor').run(backend,manifest.sessionId,generation,cursor);
    if (!manifest.metadata.live) db.prepare('INSERT INTO heads VALUES(?,?,?) ON CONFLICT(backend,session) DO UPDATE SET cursor=excluded.cursor').run(backend, manifest.sessionId, cursor);
    catalog.record(backend,manifest,cursor);
    return cursor;
  });
  function manifestFor(backend: string, session: string, identity: { id: string; isAdmin: boolean }, revision?: string) {
    const row = revision
      ? db.prepare(`SELECT manifest,owner FROM changes WHERE backend=? AND session=? AND (revision=? OR json_extract(manifest,'$.metadata.historyRevision')=?) ORDER BY cursor DESC LIMIT 1`).get(backend, session, revision, revision)
      : db.prepare('SELECT c.manifest,c.owner FROM heads h JOIN changes c ON c.cursor=h.cursor WHERE h.backend=? AND h.session=?').get(backend, session);
    const value = row as { manifest: string; owner: string | null } | undefined;
    if (!value || (!identity.isAdmin && value.owner !== identity.id)) return null;
    // A deleted/re-owned current head revokes access to older immutable layers too.
    const head = db.prepare('SELECT c.owner,c.deleted FROM heads h JOIN changes c ON c.cursor=h.cursor WHERE h.backend=? AND h.session=?').get(backend, session) as {owner:string|null;deleted:number} | undefined;
    if (head && (head.deleted || (!identity.isAdmin && head.owner !== identity.id))) return null;
    const manifest=JSON.parse(value.manifest) as MessageArchiveManifest;
    const barrier=db.prepare('SELECT value FROM generations WHERE backend=? AND session=?').get(backend,session) as {value:number}|undefined;
    if(Number(manifest.metadata.generation??0)<(barrier?.value??0))return null;
    return manifest;
  }
  function read(manifest: MessageArchiveManifest, name: string, offset = 0, length?: number): Buffer {
    const file = manifest.files[name]; if (!file) throw new Error('Archive file missing');
    const end = length === undefined ? file.bytes : Math.min(file.bytes, offset + length);
    const chunks: Buffer[] = []; let position = 0;
    for (const hash of file.chunks) {
      const size = fs.statSync(objectPath(hash)).size;
      if (position + size > offset && position < end) chunks.push(fs.readFileSync(objectPath(hash)).subarray(Math.max(0, offset - position), Math.min(size, end - position)));
      position += size; if (position >= end) break;
    }
    return Buffer.concat(chunks);
  }
  function index(manifest: MessageArchiveManifest) {
    return JSON.parse(gunzipSync(read(manifest, 'index.gz')).toString()) as {
      groups: Record<string, Array<Record<string, unknown>>>;
      pointers: Record<string, { offset: number; length: number }>;
    };
  }
  return {
    put, commit, read, manifestFor,
    notificationStates(identity:{id:string;isAdmin:boolean},targets:NotificationReadTarget[],markRead=false) {
      return db.transaction(() => targets.map(target => {
        const row=db.prepare('SELECT owner,state,deleted,cursor,snapshot_cursor FROM session_sync WHERE backend=? AND session=?').get(target.backendId,target.sessionId) as {owner:string|null;state:string;deleted:number;cursor:number;snapshot_cursor:number|null}|undefined;
        if(!row||(!identity.isAdmin&&row.owner!==identity.id))return {backendId:target.backendId,sessionId:target.sessionId,known:false};
        const snapshot=target.historyRevision?manifestFor(target.backendId,target.sessionId,identity):null;
        const renderedCursor=target.cursor||((snapshot?.metadata.historyRevision===target.historyRevision)?row.snapshot_cursor??0:0);
        if(markRead&&Number.isSafeInteger(renderedCursor)&&renderedCursor>0&&renderedCursor<=row.cursor) {
          db.prepare(`INSERT INTO notification_reads VALUES(?,?,?,?,?) ON CONFLICT(account,backend,session) DO UPDATE SET cursor=excluded.cursor,read_at=excluded.read_at WHERE excluded.cursor>notification_reads.cursor`).run(identity.id,target.backendId,target.sessionId,renderedCursor,Date.now());
        }
        const read=db.prepare('SELECT cursor,read_at FROM notification_reads WHERE account=? AND backend=? AND session=?').get(identity.id,target.backendId,target.sessionId) as {cursor:number;read_at:number}|undefined;
        return {backendId:target.backendId,sessionId:target.sessionId,known:true,retired:Boolean(row.deleted)||(row.state==='archived'||row.state==='side'),cursor:row.cursor,readCursor:read?.cursor??0,readAt:read?.read_at??0};
      }))();
    },
    activeInventory:catalog.inventory,
    applyStates:catalog.applyStates,
    // A small publisher heartbeat never changes history cursors or progress totals.
    publisherHeartbeat(backend:string) { db.prepare('UPDATE publishers SET seen=? WHERE backend=?').run(Date.now(),backend); },
    publishers() {return db.prepare('SELECT backend,seen,total,completed FROM publishers').all() as Array<{backend:string;seen:number;total:number;completed:number}>;},
    status(backend:string,report?:{total:number;completed:number}) {
      if(report) {
        if(!Number.isSafeInteger(report.total)||!Number.isSafeInteger(report.completed)||report.total<0||report.completed<0)throw new Error('Invalid publisher status');
        db.prepare('INSERT INTO publishers VALUES(?,?,?,?) ON CONFLICT(backend) DO UPDATE SET seen=excluded.seen,total=excluded.total,completed=excluded.completed').run(backend,Date.now(),report.total,report.completed);
      }
      const heads=db.prepare('SELECT c.session,c.revision FROM heads h JOIN changes c ON c.cursor=h.cursor WHERE h.backend=?').all(backend) as Array<{session:string;revision:string}>;
      return {stateVersion:catalog.sourceVersion(backend),epoch:(db.prepare("SELECT value FROM archive_state WHERE key='epoch'").get() as {value:string}).value,heads:Object.fromEntries(heads.map(row=>[row.session,row.revision]))};
    },
    has(hash: string) { return fs.existsSync(objectPath(hash)); },
    changes(after: number, identity: {id:string;isAdmin:boolean},target?:{backend:string;session:string;activeOnly?:boolean}) {
      const upper=target?catalog.cursor(target.backend,target.session):Number((db.prepare('SELECT MAX(cursor) AS value FROM changes').get() as {value:number|null}).value??0);
      const rows = db.prepare(`SELECT c.cursor,c.backend,c.session,c.revision,c.manifest,c.deleted FROM changes c
        WHERE c.cursor>? AND c.cursor<=? AND (? OR c.owner=?)
        AND (? IS NULL OR (c.backend=? AND c.session=?))
        AND (?=0 OR EXISTS(SELECT 1 FROM session_sync a WHERE a.backend=c.backend AND a.session=c.session AND a.state='active' AND a.deleted=0))
        AND COALESCE(json_extract(c.manifest,'$.metadata.hidden'),0)=0
        AND (c.deleted=1 OR COALESCE(json_extract(c.manifest,'$.metadata.generation'),0)>=COALESCE((SELECT g.value FROM generations g WHERE g.backend=c.backend AND g.session=c.session),0))
        AND (json_extract(c.manifest,'$.metadata.itemKey') IS NULL OR NOT EXISTS(
          SELECT 1 FROM changes newer WHERE newer.backend=c.backend AND newer.session=c.session
          AND json_extract(newer.manifest,'$.metadata.itemKey')=json_extract(c.manifest,'$.metadata.itemKey') AND newer.cursor>c.cursor)) AND (c.deleted=1 OR NOT EXISTS(SELECT 1 FROM heads revoked JOIN changes latest ON latest.cursor=revoked.cursor WHERE revoked.backend=c.backend AND revoked.session=c.session AND (latest.deleted=1 OR latest.owner IS NOT c.owner))) AND (json_extract(c.manifest,'$.metadata.live')=1
        OR c.deleted=1 OR EXISTS(SELECT 1 FROM heads h WHERE h.cursor=c.cursor)) ORDER BY c.cursor LIMIT 101`).all(after,upper,identity.isAdmin ? 1 : 0,identity.id,target?.backend??null,target?.backend??null,target?.session??null,target?.activeOnly?1:0) as Array<{cursor:number;backend:string;session:string;revision:string;manifest:string;deleted:number}>;
      const page = rows.slice(0,100);
      return { cursor: rows.length>100?page.at(-1)!.cursor:Math.max(after,upper), hasMore: rows.length > 100, ...(target?{session:catalog.summary(target.backend,target.session,identity)}:{}), changes: page.map(row => {
        const manifest = JSON.parse(row.manifest) as MessageArchiveManifest;
        return { cursor:row.cursor,backendId:row.backend,sessionId:row.session,revision:row.revision,deleted:Boolean(row.deleted),metadata:manifest.metadata,missingAttachments:manifest.missingAttachments, ...(manifest.metadata.live ? { event:JSON.parse(read(manifest,'projected.json').toString()) } : {}) };
      }) };
    },
    calls(manifest: MessageArchiveManifest, group: string, offset: number, at?: string) {
      const rows = index(manifest).groups[group]; if (!rows) throw new Error('Unknown history group');
      const target = Date.parse(at ?? '');
      if (Number.isFinite(target) && rows.length) {
        let nearest = 0;
        for (let i=1;i<rows.length;i++) if (Math.abs(Date.parse(String(rows[i].timestamp))-target)<Math.abs(Date.parse(String(rows[nearest].timestamp))-target)) nearest=i;
        offset=Math.floor(nearest/100)*100;
      }
      return {calls:rows.slice(offset,offset+100),offset,total:rows.length,hasMore:offset+100<rows.length};
    },
    detail(manifest: MessageArchiveManifest, id: string): NormalizedMessage | string {
      const ref = index(manifest).pointers[id]; if (!ref) throw new Error('Unknown history detail');
      return JSON.parse(gunzipSync(read(manifest, 'details.pack', ref.offset, ref.length)).toString());
    },
    hasLiveRevision(backend:string,session:string,revision:string,identity:{id:string;isAdmin:boolean}) {
      const row=db.prepare(`SELECT revision FROM changes WHERE backend=? AND session=?
        AND json_extract(manifest,'$.metadata.live')=1 AND json_extract(manifest,'$.metadata.detailRevision')=? ORDER BY cursor DESC LIMIT 1`).get(backend,session,revision) as {revision:string}|undefined;
      return Boolean(row&&manifestFor(backend,session,identity,row.revision));
    },
    live(backend:string, session:string, revision:string, id:string, identity:{id:string;isAdmin:boolean}) {
      const rows=db.prepare(`SELECT revision FROM changes WHERE backend=? AND session=?
        AND json_extract(manifest,'$.metadata.live')=1 AND json_extract(manifest,'$.metadata.detailRevision')=?
        AND json_extract(manifest,'$.metadata.detailId')=? ORDER BY cursor`).all(backend,session,revision,id) as Array<{revision:string}>;
      let merged:NormalizedMessage|null=null;
      for(const row of rows) {
        const manifest=manifestFor(backend,session,identity,row.revision);if(!manifest)continue;
        if(manifest.files['detail.json']) {merged=JSON.parse(read(manifest,'detail.json').toString()) as NormalizedMessage;continue;}
        const full=JSON.parse(read(manifest,'event.json').toString()) as NormalizedMessage;
        const projected=JSON.parse(read(manifest,'projected.json').toString()) as NormalizedMessage;
        const result=full.kind==='tool_result'?{content:full.content??'',isError:Boolean(full.isError),toolUseResult:full.toolUseResult}:full.toolResult;
        merged={...merged,...full,kind:'tool_use',id:projected.id,sessionId:session,
          toolName:full.toolName??merged?.toolName,toolInput:full.toolInput??merged?.toolInput,
          toolResult:result??merged?.toolResult,status:projected.status,historyToolDetail:projected.historyToolDetail};
      }
      return merged;
    },
    liveImage(backend:string, session:string, revision:string, id:string, identity:{id:string;isAdmin:boolean}) {
      const row=db.prepare(`SELECT c.revision FROM changes c,json_each(c.manifest,'$.metadata.assetIds') images
        WHERE c.backend=? AND c.session=? AND json_extract(c.manifest,'$.metadata.assetRevision')=? AND images.value=? ORDER BY c.cursor DESC LIMIT 1`).get(backend,session,revision,id) as {revision:string}|undefined;
      const manifest=row?manifestFor(backend,session,identity,row.revision):null;
      if(!manifest)return null;
      const projected=JSON.parse(read(manifest,'projected.json').toString()) as NormalizedMessage;
      const full=JSON.parse(read(manifest,'event.json').toString()) as NormalizedMessage;
      const images=(Array.isArray(projected.images)?projected.images:[]) as Array<{historyAsset?:{id:string}}> ;
      const originals=(Array.isArray(full.images)?full.images:[]) as Array<{data?:string}>;
      const index=images.findIndex(image=>image.historyAsset?.id===id);
      return index>=0?originals[index]?.data??null:null;
    },
    asset(backend:string, filename:string, identity:{id:string;isAdmin:boolean}) {
      const rows=db.prepare('SELECT c.session FROM heads h JOIN changes c ON c.cursor=h.cursor WHERE h.backend=? AND (? OR c.owner=?) AND c.deleted=0').all(backend,identity.isAdmin?1:0,identity.id) as Array<{session:string}>;
      for(const row of rows) {
        const manifest=manifestFor(backend,row.session,identity); if(!manifest)continue;
        const name=Object.keys(manifest.files).find(name=>name.startsWith('assets/')&&name.endsWith('/'+filename));
        if(name)return {manifest,name};
      }
      return null;
    },
    *fileChunks(manifest:MessageArchiveManifest,name:string) {
      for(const hash of manifest.files[name]?.chunks??[]) yield fs.readFileSync(objectPath(hash));
    },
    close() { db.close(); },
  };
}
