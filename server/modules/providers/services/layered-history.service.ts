import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { createGzip, gzipSync, gunzipSync } from 'node:zlib';

import { sessionsDb } from '@/modules/database/index.js';
import { createCodexRolloutReadStream } from '@/shared/index.js';
import type { FetchHistoryResult, NormalizedMessage } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';
type Stamp = {
    path: string;
    size: number;
    mtime: number;
    inode: number;
    device: number;
};
type Pointer = {
    offset: number;
    length: number;
};
type Call = {
    id: string;
    name: string;
    preview: string;
    timestamp: string;
    isError: boolean;
    status?: string;
};
type Manifest = {
    generation: number;
    version: number;
    revision: string;
    stamps: Stamp[];
    groups: Record<string, Call[]>;
    pointers: Record<string, Pointer>;
    createdAt: number;
};
type SourceCatalog = Map<string, Map<string, string[]>>;
type LoadHistory = (sessionId: string) => Promise<FetchHistoryResult>;
const VERSION = 4;
const INTERACTIVE = new Set(['AskUserQuestion', 'request_user_input', 'ExitPlanMode', 'TodoWrite', 'TodoRead', 'Workflow']);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const category = (name: string) => ['Edit', 'Write', 'ApplyPatch', 'apply_patch'].includes(name) ? 'file_edit'
    : ['Read', 'read_file'].includes(name) ? 'file_read'
        : ['Bash', 'exec_command', 'shell_command', 'shell'].includes(name) ? 'script'
            : ['Grep', 'Glob'].includes(name) ? 'file_search'
                : ['WebSearch', 'WebFetch'].includes(name) ? 'web' : 'other';
function unavailable(): never {
    throw new AppError('This history snapshot expired. Refresh the conversation and try again.', { code: 'HISTORY_SNAPSHOT_EXPIRED', statusCode: 410 });
}
async function stamp(file: string): Promise<Stamp> {
    const s = await fs.stat(file);
    if (!s.isFile())
        throw new Error('History source is not a file');
    return { path: file, size: s.size, mtime: s.mtimeMs, inode: s.ino, device: s.dev };
}
async function valid(stamps: Stamp[]) {
    if (!stamps.length)
        return false;
    const results = await Promise.all(stamps.map(async (saved) => {
        try {
            const current = await stamp(saved.path);
            return current.size === saved.size && current.mtime === saved.mtime && current.inode === saved.inode && current.device === saved.device;
        }
        catch {
            return false;
        }
    }));
    return results.every(Boolean);
}
async function resolveSource(current: string, id: string, catalog: SourceCatalog): Promise<string | undefined> {
    let nativeRoot = path.dirname(current);
    while (path.dirname(nativeRoot) !== nativeRoot && !['sessions', 'archived_sessions'].includes(path.basename(nativeRoot)))
        nativeRoot = path.dirname(nativeRoot);
    const nativeHome = path.dirname(nativeRoot) !== nativeRoot ? path.dirname(nativeRoot) : null;
    let files = nativeHome ? catalog.get(nativeHome) : new Map<string, string[]>();
    if (!files && nativeHome) {
        files = new Map();
        catalog.set(nativeHome, files);
        async function scan(directory: string, depth: number): Promise<void> {
            if (depth > 4)
                return;
            for (const entry of await fs.readdir(directory, { withFileTypes: true }).catch(() => [])) {
                const file = path.join(directory, entry.name);
                if (entry.isDirectory()) {
                    await scan(file, depth + 1);
                    continue;
                }
                const match = /[-_]([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.jsonl(?:\.zst)?$/.exec(entry.name);
                if (entry.isFile() && match) {
                    const candidates = files!.get(match[1]) ?? [];
                    candidates.push(file);
                    files!.set(match[1], candidates);
                }
            }
        }
        await scan(path.join(nativeHome, 'sessions'), 0);
        await scan(path.join(nativeHome, 'archived_sessions'), 0);
        for (const candidates of files.values())
            candidates.sort((a, b) => {
                const cost = (p: string) => (p.includes(path.sep + 'archived_sessions' + path.sep) ? 2 : 0) + (p.endsWith('.zst') ? 1 : 0);
                return cost(a) - cost(b);
            });
    }
    // Frozen segment identity takes precedence over the mutable thread index.
    const frozen = files?.get(id)?.find(file => file !== current);
    if (frozen) return frozen;
    const indexed = sessionsDb.getSessionByProviderSessionId(id)?.jsonl_path;
    for (const candidate of indexed ? [indexed, indexed.endsWith('.zst') ? indexed.slice(0, -4) : indexed + '.zst'] : []) {
        try {
            if ((!nativeHome || candidate.startsWith(nativeHome + path.sep)) && (await fs.stat(candidate)).isFile() && candidate !== current)
                return candidate;
        }
        catch { /* relocated native history */ }
    }
    return;
}
async function sourceStamps(file: string, seen = new Set<string>(), catalog: SourceCatalog = new Map()): Promise<Stamp[]> {
    if (seen.has(file) || seen.size >= 128)
        throw new Error('Invalid history dependency chain');
    seen.add(file);
    const result = [await stamp(file)];
    if (!/\.jsonl(?:\.zst)?$/.test(file))
        return result;
    const stream = createCodexRolloutReadStream(file);
    const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    try {
        for await (const line of lines) {
            const row = JSON.parse(line);
            const base = row?.type === 'session_meta' ? row.payload?.history_base : null;
            if (base?.thread_id) {
                const parent = await resolveSource(file, String(base.thread_id), catalog);
                if (!parent)
                    throw new Error('History dependency unavailable');
                result.push(...await sourceStamps(parent, seen, catalog));
            }
            break;
        }
    }
    finally {
        lines.close();
        stream.destroy();
    }
    return result;
}
function preview(message: NormalizedMessage): string {
    let input = message.toolInput;
    if (typeof input === 'string') {
        try {
            input = JSON.parse(input);
        }
        catch {
            return String(input).slice(0, 200);
        }
    }
    const object = input && typeof input === 'object' ? input as Record<string, unknown> : {};
    // Never return the complete script, patch or output in the call-list layer.
    return String(object.description ?? object.justification ?? object.command ?? object.cmd ?? object.file_path ?? object.path ?? message.subagent?.description ?? '').replace(/\s+/g, ' ').slice(0, 200);
}
/** Providers uses this disposable, private disk index for full prose, call headers and on-demand payloads. */
export function createLayeredHistoryService(loadHistory: LoadHistory, directory?: string, generationFor: (sessionId: string) => number = () => 0) {
    const root = directory ?? path.join(process.env.DATABASE_PATH ? path.dirname(process.env.DATABASE_PATH) : path.join(os.homedir(), '.cloudcli'), 'cache', 'layered-history');
    let lastPruneAt = 0;
    const progress = new Map<string, {stage:'reading'|'indexing'|'ready';completed?:number;total?:number}>();
    const pending = new Map<string, Promise<{
        directory: string;
        manifest: Manifest;
    }>>();
    const sessionDirectory = (id: string) => path.join(root, hash(id));
    async function prune(keep: string) {
        const entries = await fs.readdir(root, { withFileTypes: true });
        const costs = [];
        for (const entry of entries.filter(e => e.isDirectory() && /^[a-f0-9]{64}$/.test(e.name))) {
            const dir = path.join(root, entry.name);
            let bytes = 0;
            for (const revision of await fs.readdir(dir, { withFileTypes: true })) {
                if (!revision.isDirectory() || !/^[a-f0-9]{64}$/.test(revision.name))
                    continue;
                for (const file of ['details.pack', 'index.gz', 'outline.gz', 'full.gz'])
                    bytes += (await fs.stat(path.join(dir, revision.name, file)).catch(() => ({ size: 0 }))).size;
            }
            costs.push({ dir, bytes, time: (await fs.stat(dir)).mtimeMs });
        }
        let total = costs.reduce((n, x) => n + x.bytes, 0), count = costs.length;
        for (const entry of costs.sort((a, b) => a.time - b.time)) {
            if (total <= 512 * 1024 * 1024 && count <= 128)
                break;
            if (entry.dir === keep)
                continue;
            await fs.rm(entry.dir, { recursive: true, force: true });
            total -= entry.bytes;
            count--;
        }
    }
    async function readManifest(dir: string): Promise<Manifest> {
        return JSON.parse(gunzipSync(await fs.readFile(path.join(dir, 'index.gz'))).toString());
    }
    async function build(sessionId: string) {
        const base = sessionDirectory(sessionId);
        const session = sessionsDb.getSessionById(sessionId);
        await fs.mkdir(base, { recursive: true, mode: 0o700 });
        try {
            const revision = (await fs.readFile(path.join(base, 'current'), 'utf8')).trim();
            if (/^[a-f0-9]{64}$/.test(revision)) {
                const dir = path.join(base, revision), manifest = await readManifest(dir);
                if (manifest.version === VERSION && manifest.generation === generationFor(sessionId) && manifest.stamps[0]?.path === session?.jsonl_path && await valid(manifest.stamps)) {
                    await fs.utimes(base, new Date(), new Date());
                    return { directory: dir, manifest };
                }
            }
        }
        catch { /* cache miss, damaged cache, or independent CLI update */ }
        const catalog: SourceCatalog = new Map();
        const stamps = session?.jsonl_path && ['codex', 'claude'].includes(session.provider) ? await sourceStamps(session.jsonl_path, new Set(), catalog) : [];
        progress.set(sessionId,{stage:'reading'});
        const generation = generationFor(sessionId);
        const full = await loadHistory(sessionId);
        if (session?.provider === 'codex' && session.jsonl_path) {
            for (const message of full.messages) {
                if (!message.subagent?.id)
                    continue;
                const child = await resolveSource(session.jsonl_path, message.subagent.id, catalog);
                if (child && !stamps.some(s => s.path === child))
                    stamps.push(...await sourceStamps(child, new Set(), catalog));
            }
        }
        // Never publish a snapshot parsed across a concurrent rewind/write. The
        // client can retry; no stale detail is ever served under a newer revision.
        if (stamps.length && !await valid(stamps)) {
            // Append-only transcripts can grow while being read. Publish the parsed
            // prefix under its own version; its pre-read stamp forces a fresh index
            // next time. Rewrites and session repoints must instead retry.
            const after = await Promise.all(stamps.map(s => stamp(s.path)));
            if (sessionsDb.getSessionById(sessionId)?.jsonl_path !== session?.jsonl_path
                || after.some((s, i) => s.inode !== stamps[i].inode || s.device !== stamps[i].device || s.size < stamps[i].size
                    || (s.size === stamps[i].size && s.mtime !== stamps[i].mtime))) {
                throw new AppError('History changed while loading. Please retry.', { code: 'HISTORY_CHANGED', statusCode: 409 });
            }
        }
        const revision = hash(JSON.stringify([VERSION, sessionId, stamps, randomUUID()]));
        const dir = path.join(base, revision), temporary = path.join(base, `.building-${randomUUID()}`);
        await fs.mkdir(temporary, { recursive: true, mode: 0o700 });
        const manifest: Manifest = { generation, version: VERSION, revision, stamps, groups: {}, pointers: {}, createdAt: Date.now() };
        const messages: NormalizedMessage[] = [];
        const pack = await fs.open(path.join(temporary, 'details.pack'), 'wx', 0o600);
        let offset = 0;
        async function store(id: string, value: unknown) {
            const data = gzipSync(Buffer.from(JSON.stringify(value)));
            manifest.pointers[id] = { offset, length: data.length };
            const position = offset;
            offset += data.length;
            let written = 0;
            while (written < data.length) {
                const result = await pack.write(data, written, data.length - written, position + written);
                written += result.bytesWritten;
            }
        }
        progress.set(sessionId,{stage:'indexing',completed:0,total:full.messages.length});
        let group: NormalizedMessage | null = null;
        try {
            for (let index = 0; index < full.messages.length; index++) {
                progress.set(sessionId,{stage:'indexing',completed:index,total:full.messages.length});
                const original = full.messages[index];
                // Derived rows in an agent timeline belong to their lazy parent card.
                if (original.parentToolUseId)
                    continue;
                const ordinaryTool = original.kind === 'tool_use' && !INTERACTIVE.has(original.toolName ?? '');
                if (original.kind === 'tool_result' && !INTERACTIVE.has(original.toolName ?? ''))
                    continue;
                if (ordinaryTool) {
                    if (!group) {
                        const id = hash(`${sessionId}:${index}:${original.timestamp}`);
                        group = { id: `history_${id}`, sessionId, provider: original.provider, kind: 'tool_use', timestamp: original.timestamp, toolId: id, toolName: 'HistoryToolGroup', toolInput: {}, historyToolGroup: { sessionId, revision, groupId: id, count: 0, counts: {}, toolIds: [], startTimestamp: original.timestamp, endTimestamp: original.timestamp } };
                        messages.push(group);
                        manifest.groups[id] = [];
                    }
                    const info = group.historyToolGroup!;
                    const id = hash(`${sessionId}:${index}:${original.toolId ?? ''}:${original.timestamp}`);
                    const name = original.toolName ?? 'Tool';
                    info.count++;
                    const key = category(name);
                    info.counts[key] = (info.counts[key] ?? 0) + 1;
                    info.endTimestamp = original.timestamp;
                    if (original.toolId && !info.toolIds!.includes(original.toolId))
                        info.toolIds!.push(original.toolId);
                    manifest.groups[info.groupId].push({ id, name, preview: preview(original), timestamp: original.timestamp, isError: Boolean(original.isError || original.toolResult?.isError), status: original.status });
                    await store(id, { ...original, id: `detail_${id}`, sessionId });
                    continue;
                }
                group = null;
                const message = { ...original };
                // Inline images otherwise dominate the outline. Authenticated blob
                // reads remain lazy and carry the same session access checks.
                if (Array.isArray(message.images)) {
                    message.images = await Promise.all(message.images.map(async (image: unknown, imageIndex: number) => {
                        if (!image || typeof image !== 'object' || !('data' in image) || typeof image.data !== 'string' || !/^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,/i.test(image.data))
                            return image;
                        const id = hash(`${sessionId}:image:${index}:${imageIndex}`);
                        await store(id, image.data);
                        const { data: _data, ...rest } = image;
                        return { ...rest, historyAsset: { sessionId, revision, id } };
                    }));
                }
                messages.push(message);
            }
            await pack.close();
            async function* fullRows() {
                yield '{"messages":[';
                for (let i=0;i<full.messages.length;i++) {
                    yield (i?',':'')+JSON.stringify(full.messages[i]);
                    if(i%50===0)await new Promise<void>(resolve=>setImmediate(resolve));
                }
                const {messages:_messages,...metadata}=full;
                const suffix=JSON.stringify(metadata).slice(1);
                yield ']'+(suffix==='}'?'':',')+suffix;
            }
            await pipeline(Readable.from(fullRows()),createGzip(),createWriteStream(path.join(temporary,'full.gz'),{mode:0o600}));
            await fs.writeFile(path.join(temporary, 'outline.gz'), gzipSync(Buffer.from(JSON.stringify({ ...full, messages, total: messages.length, offset: 0, limit: null, hasMore: false, historyRevision: revision }))), { mode: 0o600 });
            await fs.writeFile(path.join(temporary, 'index.gz'), gzipSync(Buffer.from(JSON.stringify(manifest))), { mode: 0o600 });
            await fs.rename(temporary, dir);
            const pointer = path.join(base, `.current-${randomUUID()}`);
            await fs.writeFile(pointer, revision, { mode: 0o600 });
            await fs.rename(pointer, path.join(base, 'current'));
            // Keep one older immutable snapshot for a group opened during a refresh.
            const old = (await fs.readdir(base, { withFileTypes: true })).filter(e => e.isDirectory() && /^[a-f0-9]{64}$/.test(e.name));
            const dated = await Promise.all(old.map(async (e) => ({ name: e.name, time: (await fs.stat(path.join(base, e.name))).mtimeMs })));
            for (const entry of dated.sort((a, b) => b.time - a.time).slice(2))
                await fs.rm(path.join(base, entry.name), { recursive: true, force: true });
            if (Date.now() - lastPruneAt > 60000) {
                lastPruneAt = Date.now();
                void prune(base).catch(() => { });
            }
            progress.set(sessionId,{stage:'ready'});
            if(progress.size>128){for(const key of progress.keys()){if(progress.size<=128)break;if(!pending.has(key))progress.delete(key);}}
            return { directory: dir, manifest };
        }
        catch (error) {
            await pack.close().catch(() => { });
            await fs.rm(temporary, { recursive: true, force: true });
            throw error;
        }
    }
    async function snapshot(sessionId: string) {
        const existing = pending.get(sessionId);
        if (existing)
            return existing;
        const job = build(sessionId);
        pending.set(sessionId, job);
        try {
            return await job;
        }
        finally {
            pending.delete(sessionId);
        }
    }
    async function indexed(sessionId: string, revision: string) {
        if (!/^[a-f0-9]{64}$/.test(revision))
            unavailable();
        const dir = path.join(sessionDirectory(sessionId), revision);
        try {
            return { directory: dir, manifest: await readManifest(dir) };
        }
        catch {
            unavailable();
        }
    }
    async function payload(sessionId: string, revision: string, id: string) {
        const { directory: dir, manifest } = await indexed(sessionId, revision);
        if (!/^[a-f0-9]{64}$/.test(id)) unavailable();
        const pointer = manifest.pointers[id];
        if (!pointer)
            unavailable();
        const file = await fs.open(path.join(dir, 'details.pack'), 'r');
        try {
            const bytes = Buffer.alloc(pointer.length);
            const result = await file.read(bytes, 0, pointer.length, pointer.offset);
            if (result.bytesRead !== pointer.length)
                unavailable();
            return JSON.parse(gunzipSync(bytes).toString());
        }
        finally {
            await file.close();
        }
    }
    return {
        progress(sessionId: string) { return progress.get(sessionId) ?? {stage:'reading' as const}; },
        // Conditional validation checks source stamps without decoding the outline.
        // Message replication exports immutable files, including otherwise-hidden
        // nested/tool-result rows. No provider work runs on the Hub.
        async archive(sessionId: string) {
            return (await snapshot(sessionId)).directory;
        },
        async matchesRevision(sessionId: string, revision: string): Promise<boolean> {
            if (!/^[a-f0-9]{64}$/.test(revision)) return false;
            return (await snapshot(sessionId)).manifest.revision === revision;
        },
        async outline(sessionId: string): Promise<FetchHistoryResult> {
            let current = await snapshot(sessionId);
            try {
                return JSON.parse(gunzipSync(await fs.readFile(path.join(current.directory, 'outline.gz'))).toString());
            }
            catch {
                // A corrupt disposable outline is rebuilt, never mistaken for empty history.
                await fs.rm(path.join(sessionDirectory(sessionId), 'current'), { force: true });
                current = await snapshot(sessionId);
                return JSON.parse(gunzipSync(await fs.readFile(path.join(current.directory, 'outline.gz'))).toString());
            }
        },
        async calls(sessionId: string, revision: string, groupId: string, offset = 0, at?: string) {
            const { manifest } = await indexed(sessionId, revision);
            if (!/^[a-f0-9]{64}$/.test(groupId)) unavailable();
            const list = manifest.groups[groupId];
            if (!list)
                unavailable();
            const target = Date.parse(at ?? '');
            if (Number.isFinite(target) && list.length) {
                let nearest = 0;
                for (let i = 1; i < list.length; i++)
                    if (Math.abs(Date.parse(list[i].timestamp) - target) < Math.abs(Date.parse(list[nearest].timestamp) - target))
                        nearest = i;
                offset = Math.floor(nearest / 100) * 100;
            }
            return { calls: list.slice(offset, offset + 100), offset, total: list.length, hasMore: offset + 100 < list.length };
        },
        async detail(sessionId: string, revision: string, id: string): Promise<NormalizedMessage> {
            const message = await payload(sessionId, revision, id);
            if (typeof message !== 'object' || !message?.kind)
                unavailable();
            return message;
        },
        async asset(sessionId: string, revision: string, id: string) {
            const data = await payload(sessionId, revision, id);
            if (typeof data !== 'string' || !/^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,/i.test(data))
                unavailable();
            const comma = data.indexOf(',');
            return { mime: data.slice(5, data.indexOf(';')), body: Buffer.from(data.slice(comma + 1), 'base64') };
        },
    };
}
