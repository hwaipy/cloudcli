import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

import type { createGitRouter } from './git.routes.js';

const execute = promisify(execFile);
type ContainerRunner = (command: string, args: string[], options: { encoding: 'utf8'; timeout: number; maxBuffer: number }) => Promise<{ stdout: string; stderr: string }>;
type Launch = { command: string; args: string[] };
type Runtime = Pick<Parameters<typeof createGitRouter>[0], 'fileSystem' | 'runCommand'>;

// This script executes inside the container, including canonical-path checks.
// No filesystem operation on a repository path is performed by the host backend.
const CONTAINER_OPERATION = `
const fs=require('fs'),p=require('path'),cp=require('child_process');
(async()=>{
 const r=JSON.parse(process.argv[1]),root=fs.realpathSync(r.root);
 const checked=(f)=>{const abs=p.resolve(f);if(abs!==root&&!abs.startsWith(root+p.sep)&&abs!==p.resolve(r.root)&&!abs.startsWith(p.resolve(r.root)+p.sep))throw Object.assign(new Error('Path outside project'),{code:'EACCES'});const real=fs.realpathSync(abs);if(real!==root&&!real.startsWith(root+p.sep))throw Object.assign(new Error('Symlink outside project'),{code:'EACCES'});return abs};
 if(r.operation==='git'){
  const cwd=checked(r.cwd);
  const child=cp.spawn('git',r.args,{cwd,stdio:'inherit',env:{...process.env,GIT_TERMINAL_PROMPT:'0',GIT_CEILING_DIRECTORIES:p.dirname(root)}});
  child.on('error',e=>{console.error(e.message);process.exitCode=1});
  child.on('exit',code=>{process.exitCode=code??1});return;
 }
 const file=checked(r.file);let value=null;
 if(r.operation==='access')fs.accessSync(file);
 else if(r.operation==='stat'){const s=fs.statSync(file);value={size:s.size,directory:s.isDirectory()};}
 else if(r.operation==='readFile')value=fs.readFileSync(file).toString('base64');
 else if(r.operation==='rm'){if(fs.realpathSync(file)===root)throw Object.assign(new Error('Cannot delete project root'),{code:'EACCES'});fs.rmSync(file,{recursive:!!r.recursive,force:!!r.force});}
 else if(r.operation==='unlink'){if(fs.realpathSync(file)===root)throw Object.assign(new Error('Cannot delete project root'),{code:'EACCES'});fs.unlinkSync(file);}
 else throw new Error('Unsupported file operation');
 console.log(JSON.stringify(value));
})().catch(e=>{console.error(JSON.stringify({code:e.code,message:e.message}));process.exitCode=1});
`;

/** Git module uses these request-local adapters so strict routes cannot fall back to host processes or files. */
export function createIsolatedGitRuntime(launch: Launch, root: string, run: ContainerRunner = execute, identity?: { name?: string | null; email?: string | null }): Runtime {
  const invoke = async (operation: string, data: Record<string, unknown>) => {
    try {
      return await run(launch.command, [...launch.args, '/usr/local/bin/node', '-e', CONTAINER_OPERATION, JSON.stringify({ root, operation, ...data })], { encoding: 'utf8', timeout: 120000, maxBuffer: 32 * 1024 * 1024 });
    } catch (error) {
      const failure = error as Error & { stderr?: string; code?: string | number };
      try {
        const detail = JSON.parse(failure.stderr?.trim() ?? '') as { code?: string; message?: string };
        if (detail.code) failure.code = detail.code;
      } catch { /* Preserve Docker/Git diagnostics when stderr is not a filesystem error. */ }
      throw error;
    }
  };
  const fileOperation = async (operation: string, file: unknown, options: Record<string, unknown> = {}) => {
    if (typeof file !== 'string') throw new Error('Strict Git requires string file paths');
    const relative = path.relative(root, path.resolve(file));
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('Path outside project');
    const result = await invoke(operation, { file, ...options });
    return JSON.parse(result.stdout) as unknown;
  };
  return {
    runCommand: async (command, args, options) => {
      if (command !== 'git') throw new Error('Strict Git only runs git');
      const config = [...(identity?.name ? ['-c', `user.name=${identity.name}`] : []), ...(identity?.email ? ['-c', `user.email=${identity.email}`] : [])];
      const result = await invoke('git', { args: [...config, ...args], cwd: options?.cwd ?? root });
      return { stdout: result.stdout, stderr: result.stderr };
    },
    fileSystem: {
      access: (async file => { await fileOperation('access', file); }) as Runtime['fileSystem']['access'],
      stat: (async file => {
        const value = await fileOperation('stat', file) as { size: number; directory: boolean };
        return { size: value.size, isDirectory: () => value.directory, isFile: () => !value.directory };
      }) as Runtime['fileSystem']['stat'],
      readFile: (async (file, encoding) => {
        const value = Buffer.from(await fileOperation('readFile', file) as string, 'base64');
        return encoding ? value.toString(typeof encoding === 'string' ? encoding : encoding.encoding ?? 'utf8') : value;
      }) as Runtime['fileSystem']['readFile'],
      rm: (async (file, options) => { await fileOperation('rm', file, { recursive: options?.recursive, force: options?.force }); }) as Runtime['fileSystem']['rm'],
      unlink: (async file => { await fileOperation('unlink', file); }) as Runtime['fileSystem']['unlink'],
    },
  };
}
