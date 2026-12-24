import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { executeIsolationDocker } from './isolation-docker.service.js';

type Runtime = {
  version: string;
  packageRoot: string;
  nativeRoot: string;
  nativeName: string;
  execute: (args: string[]) => Promise<{ stdout: string }>;
};
const publishing = new Map<string, Promise<void>>();
const containerLauncher = '/run/cloudcli-egress/codex-runtime/current/node_modules/@openai/codex';

async function bundledRuntime(): Promise<Runtime> {
  const require = createRequire(import.meta.url);
  const packageRoot = path.dirname(require.resolve('@openai/codex/package.json'));
  const pkg = JSON.parse(await fs.readFile(path.join(packageRoot, 'package.json'), 'utf8'));
  const nativeName = `codex-linux-${process.arch === 'arm64' ? 'arm64' : 'x64'}`;
  return {
    version: String(pkg.version), packageRoot, nativeName,
    nativeRoot: path.dirname(require.resolve(`@openai/${nativeName}/package.json`)),
    execute: (args) => executeIsolationDocker(args, { timeout: 120_000, maxBuffer: 1024 * 1024 }),
  };
}

async function publishRuntime(stateRoot: string, runtime: Runtime): Promise<void> {
  const root = path.join(stateRoot, '.egress', 'codex-runtime');
  const key = `${root}:${runtime.version}`;
  const pending = publishing.get(key);
  if (pending) return pending;
  const work = (async () => {
    await fs.mkdir(path.join(root, 'versions'), { recursive: true, mode: 0o700 });
    const target = path.join(root, 'versions', runtime.version);
    const ready = path.join(target, '.ready');
    if (!await fs.stat(ready).then(() => true).catch(() => false)) {
      const stage = path.join(root, 'versions', `.install-${randomUUID()}`);
      try {
        const packages = path.join(stage, 'node_modules', '@openai');
        await fs.mkdir(packages, { recursive: true, mode: 0o700 });
        await fs.cp(runtime.packageRoot, path.join(packages, 'codex'), { recursive: true });
        await fs.cp(runtime.nativeRoot, path.join(packages, runtime.nativeName), { recursive: true });
        await fs.writeFile(path.join(stage, '.ready'), runtime.version, { mode: 0o600 });
        await fs.rename(stage, target);
      } finally { await fs.rm(stage, { recursive: true, force: true }); }
    }
    // Validate the published files before changing the shared pointer.
    const probe = await promisify(execFile)(process.execPath, [path.join(target, 'node_modules/@openai/codex/bin/codex.js'), '--version'], { timeout: 30_000, maxBuffer: 1024 * 1024 });
    if (probe.stdout.trim() !== `codex-cli ${runtime.version}`) throw new Error('Published Codex runtime verification failed');
    const link = path.join(root, `.current-${randomUUID()}`);
    try {
      await fs.symlink(`versions/${runtime.version}`, link);
      await fs.rename(link, path.join(root, 'current'));
    } finally { await fs.rm(link, { force: true }); }
  })();
  publishing.set(key, work);
  try { await work; } finally { publishing.delete(key); }
}

/** Project preparation uses the existing read-only egress mount to share CLI updates without changing container identity or environment. */
export async function ensureIsolationCodex(container: string, stateRoot: string, supplied?: Runtime): Promise<void> {
  if (!/^cloudcli-isolated-[a-zA-Z0-9-]+$/.test(container)) throw new Error('Invalid isolated container name');
  const runtime = supplied ?? await bundledRuntime();
  if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(runtime.version)
    || !/^codex-linux-(arm64|x64)$/.test(runtime.nativeName)) throw new Error('Invalid bundled Codex runtime');
  await publishRuntime(stateRoot, runtime);
  const launcher = '/opt/cloudcli/node_modules/@openai/codex';
  const current = await runtime.execute(['exec', container, 'readlink', launcher]).catch(() => ({ stdout: '' }));
  if (current.stdout.trim() !== containerLauncher) {
    // Only the launcher package changes. Native binaries are resolved from the
    // shared read-only runtime; existing app-server processes are left running.
    const script = `set -eu
cd /opt/cloudcli/node_modules/@openai
rm -rf .codex-previous
if [ -e codex ] || [ -L codex ]; then mv codex .codex-previous; fi
if ! ln -s ${containerLauncher} codex; then
  [ ! -e .codex-previous ] || mv .codex-previous codex; exit 1
fi
if [ "$(codex --version)" != "codex-cli ${runtime.version}" ]; then
  rm -f codex
  [ ! -e .codex-previous ] || mv .codex-previous codex; exit 1
fi
rm -rf .codex-previous
`;
    await runtime.execute(['exec', container, 'sh', '-c', script]);
  }
  const verified = await runtime.execute(['exec', container, 'codex', '--version']);
  if (verified.stdout.trim() !== `codex-cli ${runtime.version}`) throw new Error('Isolated Codex version verification failed');
}
