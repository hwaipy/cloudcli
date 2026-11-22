import path from 'node:path';
import type { spawn as SpawnProcess } from 'node:child_process';
import type { access, mkdir } from 'node:fs/promises';

type CloneDependencies = {
  fileSystem: { access: typeof access; mkdir: typeof mkdir };
  spawnProcess: typeof SpawnProcess;
  getGitRemoteUrl(repoPath: string): Promise<string>;
  normalizeGitHubUrl(url: string): string;
};

/** Agent routes use this service to validate and clone a repository without async Promise executors. */
export async function cloneAgentRepository(
  dependencies: CloneDependencies,
  githubUrl: string,
  githubToken: string | null,
  projectPath: string,
): Promise<{ path: string; created: boolean }> {
  const { fileSystem: fs, spawnProcess: spawn, getGitRemoteUrl, normalizeGitHubUrl } = dependencies;
  // Validate the host before using credentials or invoking Git.
  let parsedGithubUrl;
  try {
    parsedGithubUrl = new URL(githubUrl);
  } catch {
    throw new Error('Invalid GitHub URL');
  }
  if (
    parsedGithubUrl.protocol !== 'https:'
    || parsedGithubUrl.hostname !== 'github.com'
    || parsedGithubUrl.username
    || parsedGithubUrl.password
  ) {
    throw new Error('Invalid GitHub URL');
  }
  const cloneUrl = parsedGithubUrl.toString();

  const cloneDir = path.resolve(projectPath);

  // Check if directory already exists
  try {
    await fs.access(cloneDir);
    // Directory exists - check if it's a git repo with the same URL
    try {
      const existingUrl = await getGitRemoteUrl(cloneDir);
      const normalizedExisting = normalizeGitHubUrl(existingUrl);
      const normalizedRequested = normalizeGitHubUrl(cloneUrl);

      if (normalizedExisting === normalizedRequested) {
        console.log('✅ Repository already exists at path with correct URL');
        return { path: cloneDir, created: false };
      } else {
        throw new Error(`Directory ${cloneDir} already exists with a different repository (${existingUrl}). Expected: ${githubUrl}`);
      }
    } catch (gitError) {
      throw new Error(`Directory ${cloneDir} already exists but is not a valid git repository or git command failed`);
    }
  } catch (accessError) {
    // Directory doesn't exist - proceed with clone
  }

  // Ensure parent directory exists
  await fs.mkdir(path.dirname(cloneDir), { recursive: true });

  console.log('🔄 Cloning repository:', githubUrl);
  console.log('📁 Destination:', cloneDir);

  // Execute git clone. The host was validated above; the helper is
  // still scoped to github.com over https so the token can answer no
  // other challenge (a redirect, say).
  const gitEnvironment = githubToken ? {
    ...process.env,
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: 'credential.https://github.com.helper',
    GIT_CONFIG_VALUE_1: '!f() { echo username=x-access-token; echo "password=$CLOUDCLI_GITHUB_TOKEN"; }; f',
    CLOUDCLI_GITHUB_TOKEN: githubToken,
    GIT_TERMINAL_PROMPT: '0'
  } : process.env;
  return new Promise<{ path: string; created: boolean }>((resolve, reject) => {
    const gitProcess = spawn('git', ['clone', '--depth', '1', '--', cloneUrl, cloneDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: gitEnvironment
    });

    // Git normally writes progress to stderr, but stdout still needs draining.
    gitProcess.stdout?.resume();
    let stderr = '';

    gitProcess.stderr?.on('data', (data) => {
      stderr += data.toString();
      console.log('Git stderr:', data.toString());
    });

    gitProcess.on('close', (code) => {
      if (code === 0) {
        console.log('✅ Repository cloned successfully');
        resolve({ path: cloneDir, created: true });
      } else {
        console.error('❌ Git clone failed:', stderr);
        reject(new Error(`Git clone failed: ${stderr}`));
      }
    });

    gitProcess.on('error', (error) => {
      reject(new Error(`Failed to execute git: ${error.message}`));
    });
  });
}
