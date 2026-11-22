import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';

import type { NormalizedMessage } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';
const compress = promisify(gzip), decompress = promisify(gunzip);
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const INTERACTIVE = new Set(['AskUserQuestion', 'request_user_input', 'ExitPlanMode', 'exit_plan_mode', 'TodoWrite', 'TodoRead']);
type Header = {
    id: string;
    name: string;
    preview: string;
    timestamp: string;
    isError: boolean;
    status?: string;
    version: number;
};
type Entry = {
    explicitStatus: boolean;
    header: Header;
    nativeId: string;
    messageId: string;
    provider: NormalizedMessage['provider'];
    parent?: string;
    children: Set<string>;
};
type Pending = {
    value?: {
        version: number;
        value: unknown;
    };
    writing?: Promise<void>;
    committed: number;
    failed?: boolean;
    warned?: boolean;
    timer?: ReturnType<typeof setTimeout>;
};
type Run = {
    sessionId: string;
    revision: string;
    directory: string;
    entries: Map<string, Entry>;
    byNative: Map<string, string>;
    interactive: Map<string, string>;
    retained: boolean;
    touched: number;
};
const category = (name: string) => ['Bash', 'exec_command', 'shell_command', 'shell'].includes(name) ? 'Bash'
    : ['Edit', 'Write', 'ApplyPatch', 'apply_patch'].includes(name) ? 'Edit'
        : ['Read', 'read_file'].includes(name) ? 'Read'
            : ['Grep', 'Glob'].includes(name) ? 'Grep'
                : ['WebSearch', 'WebFetch'].includes(name) ? 'WebSearch' : 'OtherTool';
function preview(input: unknown): string {
    if (typeof input === 'string') {
        try {
            input = JSON.parse(input);
        }
        catch {
            return '';
        }
    }
    const data = input && typeof input === 'object' ? input as Record<string, unknown> : {};
    return String(data.description ?? data.justification ?? data.command ?? data.cmd ?? data.file_path ?? data.path ?? '').replace(/\s+/g, ' ').slice(0, 200);
}
function expired(): never { throw new AppError('Live tool details expired. Refresh the conversation to use its persisted history.', { code: 'HISTORY_SNAPSHOT_EXPIRED', statusCode: 410 }); }
/** WebSocket registry projects tools before broadcasting/replay; Providers serves their private on-demand payloads. */
export function createLiveToolHistory(directory?: string) {
    const root = directory ?? path.join(process.env.DATABASE_PATH ? path.dirname(process.env.DATABASE_PATH) : path.join(os.homedir(), '.cloudcli'), 'cache', 'live-tool-history');
    const runs = new Map<string, Run>(), writes = new Map<string, Pending>();
    let lastPrune = 0;
    const runKey = (session: string, revision: string) => `${session}:${revision}`;
    function location(session: string, revision: string, id?: string) {
        if (!/^live_[a-f0-9]{64}$/.test(revision) || (id !== undefined && !/^[a-f0-9]{64}$/.test(id)))
            expired();
        return path.join(root, digest(session), revision, ...(id ? [id] : []));
    }
    async function flush(file: string): Promise<void> {
        const entry = writes.get(file);
        if (!entry)
            return;
        if (entry.writing)
            return entry.writing;
        const pending = entry.value;
        if (!pending)
            return;
        entry.value = undefined;
        if (entry.timer) {
            clearTimeout(entry.timer);
            entry.timer = undefined;
        }
        const job = (async () => {
            const data = await compress(Buffer.from(JSON.stringify(pending)));
            await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
            const temporary = `${file}.${randomUUID()}.tmp`;
            try {
                await fs.writeFile(temporary, data, { mode: 0o600 });
                await fs.rename(temporary, file);
                entry.committed = pending.version;
            }
            finally {
                await fs.rm(temporary, { force: true }).catch(() => { });
            }
        })();
        entry.writing = job;
        try {
            await job;
            entry.failed = false;
        }
        catch (error) {
            entry.failed = true;
            entry.value ??= pending;
            throw error;
        }
        finally {
            entry.writing = undefined;
            if (entry.value && !entry.failed)
                schedule(file, entry);
        }
    }
    function schedule(file: string, entry: Pending) {
        if (entry.timer || entry.writing)
            return;
        entry.timer = setTimeout(() => { entry.timer = undefined; void flush(file).catch(() => { if (!entry.warned) {
            entry.warned = true;
            console.warn('[LiveToolHistory] Could not persist a lazy tool payload');
        } }); }, 80);
        entry.timer.unref();
    }
    function queue(file: string, version: number, value: unknown) {
        let entry = writes.get(file);
        if (!entry) {
            entry = { committed: 0 };
            writes.set(file, entry);
        }
        entry.value = { version, value };
        entry.failed = false;
        schedule(file, entry);
    }
    async function ensure(file: string) {
        const entry = writes.get(file);
        if (!entry)
            return;
        const target = entry.value?.version ?? entry.committed;
        // Chase only the snapshot that existed when this read began, not an endless
        // stream of newer stdout updates. Coalesced writes may safely supersede it.
        if (entry.writing)
            await entry.writing;
        while (entry.committed < target && entry.value)
            await flush(file);
    }
    async function read(file: string): Promise<{
        version: number;
        value: any;
    } | null> {
        try {
            await ensure(file);
            return JSON.parse((await decompress(await fs.readFile(file))).toString());
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT')
                return null;
            throw new AppError('Live tool details are temporarily unavailable.', { code: 'LIVE_TOOL_HISTORY_UNAVAILABLE', statusCode: 503 });
        }
    }
    function runFor(sessionId: string, runId: string): Run {
        const revision = `live_${digest(runId)}`, key = runKey(sessionId, revision);
        let run = runs.get(key);
        if (!run) {
            run = { sessionId, revision, directory: location(sessionId, revision), entries: new Map(), byNative: new Map(), interactive: new Map(), retained: true, touched: Date.now() };
            runs.set(key, run);
        }
        run.touched = Date.now();
        return run;
    }
    function files(run: Run, id: string) { return path.join(run.directory, id); }
    function wire(run: Run, entry: Entry): NormalizedMessage {
        return { id: entry.messageId, kind: 'tool_use', sessionId: run.sessionId, provider: entry.provider, timestamp: entry.header.timestamp,
            toolId: entry.nativeId, toolName: category(entry.header.name), toolInput: {}, status: entry.header.status,
            ...(entry.header.status === 'completed' || entry.header.status === 'failed' ? { toolResult: { content: '', isError: entry.header.isError } } : {}),
            historyToolDetail: { sessionId: run.sessionId, revision: run.revision, id: entry.header.id, version: entry.header.version } };
    }
    function persistHeader(run: Run, entry: Entry) { queue(path.join(files(run, entry.header.id), 'header.gz'), entry.header.version, entry.header); }
    async function prune() {
        const now = Date.now();
        for (const [key, run] of runs)
            if (!run.retained && now - run.touched > 30 * 60000) {
                runs.delete(key);
                for (const file of writes.keys())
                    if (file.startsWith(run.directory + path.sep)) {
                        const pending = writes.get(file)!;
                        if (!pending.value && !pending.writing) {
                            if (pending.timer)
                                clearTimeout(pending.timer);
                            writes.delete(file);
                        }
                    }
            }
        const candidates: Array<{
            dir: string;
            time: number;
            bytes: number;
        }> = [];
        for (const session of await fs.readdir(root, { withFileTypes: true }).catch(() => [])) {
            if (!session.isDirectory())
                continue;
            for (const revision of await fs.readdir(path.join(root, session.name), { withFileTypes: true })) {
                if (!revision.isDirectory())
                    continue;
                const dir = path.join(root, session.name, revision.name);
                let bytes = 0;
                for (const tool of await fs.readdir(dir, { withFileTypes: true })) {
                    if (!tool.isDirectory())
                        continue;
                    for (const name of ['input.gz', 'output.gz', 'header.gz', 'children.gz', 'asset.gz'])
                        bytes += (await fs.stat(path.join(dir, tool.name, name)).catch(() => ({ size: 0 }))).size;
                }
                candidates.push({ dir, time: (await fs.stat(dir)).mtimeMs, bytes });
            }
        }
        let total = candidates.reduce((n, x) => n + x.bytes, 0);
        for (const item of candidates.sort((a, b) => a.time - b.time)) {
            if (now - item.time < 24 * 60 * 60000 && total <= 512 * 1024 * 1024)
                continue;
            if ([...runs.values()].some(run => run.directory === item.dir && (run.retained || now - run.touched < 30 * 60000)))
                continue;
            await fs.rm(item.dir, { recursive: true, force: true });
            total -= item.bytes;
        }
    }
    function project(sessionId: string, runId: string, message: NormalizedMessage): NormalizedMessage | null {
        const tool = message.kind === 'tool_use' || message.kind === 'tool_result';
        const childProse = Boolean(message.parentToolUseId && message.role !== 'user' && (message.kind === 'text' || message.kind === 'thinking'));
        if (!tool && !childProse) {
            if (!Array.isArray(message.images))
                return message;
            const run = runFor(sessionId, runId);
            const images = message.images.map((image: unknown, index: number) => {
                if (!image || typeof image !== 'object' || !('data' in image) || typeof image.data !== 'string' || !/^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,/i.test(image.data))
                    return image;
                const id = digest(`${runId}:image:${message.id}:${index}`);
                queue(path.join(files(run, id), 'asset.gz'), 1, image.data);
                const { data: _data, ...rest } = image;
                return { ...rest, historyAsset: { sessionId, revision: run.revision, id } };
            });
            return { ...message, images };
        }
        const run = runFor(sessionId, runId), nativeId = message.toolId ?? message.id;
        const knownId = run.byNative.get(nativeId), known = knownId ? run.entries.get(knownId) : undefined;
        const interactiveName = message.toolName ?? run.interactive.get(nativeId) ?? known?.header.name ?? '';
        if (INTERACTIVE.has(interactiveName)) {
            run.interactive.set(nativeId, interactiveName);
            return ['AskUserQuestion', 'request_user_input'].includes(interactiveName) ? { ...message, parentToolUseId: undefined } : message;
        }
        const id = knownId ?? digest(`${runId}:${nativeId}`);
        let entry = known;
        if (!entry) {
            entry = { explicitStatus: false, nativeId, messageId: `live_${id}`, provider: message.provider, children: new Set(), parent: typeof message.parentToolUseId === 'string' ? message.parentToolUseId : undefined, header: { id, name: message.toolName ?? 'Tool', preview: '', timestamp: message.timestamp, isError: false, status: 'in_progress', version: 0 } };
            run.entries.set(id, entry);
            run.byNative.set(nativeId, id);
        }
        entry.header.version++;
        const version = entry.header.version, base = files(run, id);
        if (childProse) {
            queue(path.join(base, 'input.gz'), version, message);
            entry.header.name = 'Assistant';
            entry.header.status = 'completed';
        }
        else if (message.kind === 'tool_use') {
            entry.header.name = message.toolName ?? entry.header.name;
            entry.header.preview = preview(message.toolInput);
            const { toolResult: result, ...input } = message;
            queue(path.join(base, 'input.gz'), version, input);
            if (result)
                queue(path.join(base, 'output.gz'), version, result);
            if (message.status)
                entry.explicitStatus = true;
            entry.header.status = message.status ?? (result ? (result.isError ? 'failed' : 'completed') : entry.header.status);
            entry.header.isError = Boolean(result?.isError);
        }
        else {
            queue(path.join(base, 'output.gz'), version, { content: message.content ?? '', isError: Boolean(message.isError), toolUseResult: message.toolUseResult });
            entry.header.isError = Boolean(message.isError);
            if (message.status)
                entry.header.status = message.status;
            else if (!entry.explicitStatus || entry.header.status !== 'in_progress' || message.isError)
                entry.header.status = message.isError ? 'failed' : 'completed';
        }
        persistHeader(run, entry);
        if (entry.parent) {
            const parentId = run.byNative.get(entry.parent), parent = parentId ? run.entries.get(parentId) : undefined;
            if (parent) {
                parent.children.add(id);
                parent.header.version++;
                persistHeader(run, parent);
                queue(path.join(files(run, parent.header.id), 'children.gz'), parent.header.version, [...parent.children].slice(-200));
                return wire(run, parent);
            }
            return null;
        }
        if (Date.now() - lastPrune > 60000) {
            lastPrune = Date.now();
            void prune().catch(() => { });
        }
        return wire(run, entry);
    }
    async function headers(sessionId: string, revision: string, ids: string[]) {
        if (ids.length > 100)
            throw new AppError('At most 100 tool headers can be loaded at once.', { code: 'INVALID_TOOL_IDS', statusCode: 400 });
        return Promise.all(ids.map(async (id) => {
            const base = location(sessionId, revision, id), run = runs.get(runKey(sessionId, revision));
            const known = run?.entries.get(id);
            if (known)
                return { ...known.header };
            const stored = await read(path.join(base, 'header.gz'));
            if (!stored)
                expired();
            return stored.value as Header;
        }));
    }
    async function detail(sessionId: string, revision: string, id: string, depth = 0): Promise<NormalizedMessage> {
        if (depth > 2)
            expired();
        const base = location(sessionId, revision, id);
        const [input, output, storedHeader, children] = await Promise.all(['input.gz', 'output.gz', 'header.gz', 'children.gz'].map(name => read(path.join(base, name))));
        if (!input && !output)
            expired();
        const header = storedHeader?.value as Header | undefined;
        let message: NormalizedMessage = { ...(input?.value ?? { id: `live_${id}`, kind: 'tool_use', sessionId, provider: 'codex', timestamp: header?.timestamp ?? new Date().toISOString(), toolName: header?.name ?? 'Tool', toolId: id }), sessionId, ...(output ? { toolResult: output.value } : {}), status: header?.status,
            historyToolDetail: { sessionId, revision, id, version: Math.max(input?.version ?? 0, output?.version ?? 0) } };
        if (children?.value?.length) {
            const activity = await Promise.all((children.value as string[]).slice(-200).map(async (childId) => { try {
                const child = await detail(sessionId, revision, childId, depth + 1);
                return child.kind === 'text' || child.kind === 'thinking' ? { kind: child.kind === 'thinking' ? 'thinking' as const : 'text' as const, content: child.content, timestamp: child.timestamp } : { kind: 'tool' as const, toolName: child.toolName, toolInput: child.toolInput, toolResult: child.toolResult, toolCallId: child.toolId, timestamp: child.timestamp, isError: child.toolResult?.isError };
            }
            catch {
                return null;
            } }));
            message = { ...message, subagent: message.subagent ?? { id: message.toolId ?? id, status: header?.status === 'completed' ? 'completed' : 'running', activityCount: children.value.length }, subagentTools: activity.filter(value => value !== null), historyToolDetail: { sessionId, revision, id, version: Math.max(children.version, header?.version ?? 0) } };
        }
        return message;
    }
    async function asset(sessionId: string, revision: string, id: string) {
        const value = await read(path.join(location(sessionId, revision, id), 'asset.gz'));
        const data = value?.value;
        if (typeof data !== 'string' || !/^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,/i.test(data))
            expired();
        return { mime: data.slice(5, data.indexOf(';')), body: Buffer.from(data.slice(data.indexOf(',') + 1), 'base64') };
    }
    return { project, headers, detail, asset, release(sessionId: string, runId: string) { const run = runs.get(runKey(sessionId, `live_${digest(runId)}`)); if (run) {
            run.retained = false;
            run.touched = Date.now();
        } }, async flushPending() { for (const file of writes.keys())
            await ensure(file); } };
}
/** Shared gateway/Providers instance; payloads never enter the outbound event buffer. */
export const liveToolHistory = createLiveToolHistory();
