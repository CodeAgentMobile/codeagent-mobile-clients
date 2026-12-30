import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isOwnerOnly } from '../src/lib/restrict-to-owner';

// Capture the args/options every `git clone` is invoked with. `execFile` is
// promisified inside workspace.ts, so the mock must follow the
// (file, args, options, callback) Node signature.
const execFileCalls: Array<{ file: string; args: string[]; options: Record<string, unknown> }> = [];
let execFileBehavior: 'ok' | 'fail' = 'ok';
/** What the clone's credentials file held while git ran (null = no such file). */
let credentialsDuringClone: { text: string; ownerOnly: boolean } | null = null;

/** The git subcommand, past any leading `-C <dir>` / `-c <key=value>`. */
function subcommandOf(args: string[]): string {
  let i = 0;
  while (args[i] === '-C' || args[i] === '-c') i += 2;
  return args[i];
}

// Only `execFile` (git) is faked; `execFileSync` passes through to the real
// module so restrictToOwner/isOwnerOnly can run the real `icacls` on Windows
// — a mock module without it leaves execFileSync undefined, which turns
// every owner-only check into a silent `false` on win32.
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: (
    file: string,
    args: string[],
    options: Record<string, unknown>,
    callback: (err: Error | null, out: { stdout: string; stderr: string }) => void,
  ) => {
    execFileCalls.push({ file, args, options });
    if (subcommandOf(args) === 'clone') {
      const cred = `${args[args.length - 1]}.credentials`;
      credentialsDuringClone = fs.existsSync(cred)
        ? { text: fs.readFileSync(cred, 'utf8'), ownerOnly: isOwnerOnly(cred) }
        : null;
    }
    if (execFileBehavior === 'fail') {
      // Only the clone fails; surface the token itself so we prove it's masked.
      if (subcommandOf(args) === 'clone') {
        const url = args[args.length - 2];
        callback(new Error(`fatal: could not read from ${url} with ghs_SUPERSECRET`), { stdout: '', stderr: '' });
        return;
      }
    }
    // Simulate a successful `git clone` by creating the dest .git dir. Other
    // subcommands (config / remote set-url, issued by configureGitCredentials)
    // just record + succeed.
    if (subcommandOf(args) === 'clone') {
      const dest = args[args.length - 1];
      fs.mkdirSync(path.join(dest, '.git'), { recursive: true });
    }
    callback(null, { stdout: '', stderr: '' });
  },
}));

/**
 * Filter helper: the git subcommands prepareWorkspace issued, by name.
 */
function gitCalls(sub: string): Array<{ file: string; args: string[] }> {
  return execFileCalls.filter((c) => c.file === 'git' && subcommandOf(c.args) === sub);
}

import {
  prepareWorkspace,
  repoCloneUrl,
  isAbsolutePathTarget,
} from '../src/commands/host/workspace';

let tmpHome: string;
let origHome: string | undefined;
let origUserProfile: string | undefined;

beforeEach(() => {
  execFileCalls.length = 0;
  execFileBehavior = 'ok';
  credentialsDuringClone = null;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codeam-ws-home-'));
  origHome = process.env.HOME;
  origUserProfile = process.env.USERPROFILE;
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
});

afterEach(() => {
  process.env.HOME = origHome;
  process.env.USERPROFILE = origUserProfile;
  vi.restoreAllMocks();
  try {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

describe('repoCloneUrl — an https URL that never carries a token', () => {
  it.each([
    ['owner/repo', 'github', 'https://github.com/owner/repo.git'],
    ['https://github.com/owner/repo.git', 'github', 'https://github.com/owner/repo.git'],
    ['https://gitlab.com/owner/repo.git', 'github', 'https://gitlab.com/owner/repo.git'],
    ['group/sub/web', 'gitlab', 'https://gitlab.com/group/sub/web.git'],
    ['https://gitlab.com/group/sub/web.git', 'gitlab', 'https://gitlab.com/group/sub/web.git'],
  ] as const)('%s (%s)', (ref, provider, url) => {
    expect(repoCloneUrl(ref, provider)).toBe(url);
  });
});

describe('prepareWorkspace — clone auth + no-hang env', () => {
  it('clones a private repo with the token in a 0600 file, never in argv, and a non-interactive git env', async () => {
    await prepareWorkspace('owner/repo', 'deploy-A', 'ghs_TOKEN');

    const clones = execFileCalls.filter(
      (c) => c.file === 'git' && subcommandOf(c.args) === 'clone',
    );
    expect(clones).toHaveLength(1);
    const call = clones[0];
    expect(call.args[call.args.length - 2]).toBe('https://github.com/owner/repo.git');
    // argv (and any env) is where another user of the machine could read it.
    for (const c of execFileCalls) {
      expect(c.args.join(' ')).not.toContain('ghs_TOKEN');
    }
    expect(JSON.stringify(call.options.env)).not.toContain('ghs_TOKEN');
    expect(credentialsDuringClone).toEqual({
      text: 'https://x-access-token:ghs_TOKEN@github.com\n',
      ownerOnly: true,
    });
    // Gone once the clone is over.
    expect(fs.readdirSync(path.join(os.homedir(), '.codeam', 'self-hosted'))).toEqual(['deploy-A']);

    // Non-interactive env so a bad/missing credential FAILS FAST, never hangs.
    const env = call.options.env as NodeJS.ProcessEnv;
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(env.GIT_ASKPASS).toBe('');
    expect(env.GCM_INTERACTIVE).toBe('never');
  });

  it('authenticates a GitLab clone as oauth2, and keeps a GitHub token away from another host', async () => {
    await prepareWorkspace('group/sub/web', 'deploy-gl', 'glpat_T', 'gitlab');
    expect(credentialsDuringClone?.text).toBe('https://oauth2:glpat_T@gitlab.com\n');

    await prepareWorkspace('https://gitlab.com/owner/repo.git', 'deploy-other', 'ghs_TOKEN');
    expect(credentialsDuringClone).toBeNull();
  });

  it('installs a persistent workspace-local credential helper + strips the token from origin', async () => {
    await prepareWorkspace('owner/repo', 'deploy-cred', 'ghs_TOKEN');

    // A repo-LOCAL `store` helper is configured (so push/pull authenticate
    // after the token would have expired from the remote URL).
    const cfg = gitCalls('config').map((c) => c.args.join(' '));
    expect(cfg.some((a) => a.includes('--local') && a.includes('credential.helper store --file='))).toBe(
      true,
    );

    // The token is STRIPPED from the origin remote — no secret left in .git/config.
    const setUrl = gitCalls('remote').find((c) => c.args.includes('set-url'));
    expect(setUrl).toBeTruthy();
    expect(setUrl!.args[setUrl!.args.length - 1]).toBe('https://github.com/owner/repo.git');
    expect(setUrl!.args.join(' ')).not.toContain('ghs_TOKEN');

    // The on-disk credentials file holds the token at 0600.
    const credFile = path.join(
      os.homedir(),
      '.codeam',
      'self-hosted',
      'deploy-cred',
      '.git',
      'codeam-credentials',
    );
    expect(fs.readFileSync(credFile, 'utf8')).toContain(
      'https://x-access-token:ghs_TOKEN@github.com',
    );
    expect(isOwnerOnly(credFile)).toBe(true);
  });

  it('still sets the non-interactive env when no cloneToken is supplied (and configures NO helper)', async () => {
    await prepareWorkspace('owner/repo', 'deploy-B');

    const clone = execFileCalls.find((c) => subcommandOf(c.args) === 'clone')!;
    const env = clone.options.env as NodeJS.ProcessEnv;
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(env.GIT_ASKPASS).toBe('');
    expect(env.GCM_INTERACTIVE).toBe('never');
    // No token in the URL.
    const url = clone.args[clone.args.length - 2];
    expect(url).toBe('https://github.com/owner/repo.git');
    // With no token there is nothing to persist — no credential helper config.
    expect(gitCalls('config')).toHaveLength(0);
  });

  it('masks the token in the error message when the clone fails (never logs the token)', async () => {
    execFileBehavior = 'fail';
    let thrown: Error | null = null;
    try {
      await prepareWorkspace('owner/repo', 'deploy-C', 'ghs_SUPERSECRET');
    } catch (e) {
      thrown = e as Error;
    }
    expect(thrown).not.toBeNull();
    // The token must NOT appear anywhere in the surfaced error.
    expect(thrown!.message).not.toContain('ghs_SUPERSECRET');
    expect(thrown!.message).toContain('***');
    expect(thrown!.message).toContain('github.com/owner/repo.git');
    // A failed clone leaves no credentials behind either.
    expect(fs.readdirSync(path.join(os.homedir(), '.codeam', 'self-hosted'))).toEqual([]);
  });

  it('returns an absolute path verbatim without cloning', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeam-abs-'));
    expect(isAbsolutePathTarget(dir)).toBe(true);
    const result = await prepareWorkspace(dir, 'deploy-D', 'ghs_TOKEN');
    expect(result).toBe(dir);
    expect(execFileCalls).toHaveLength(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reuses an existing clone for the same deployId (idempotent, no re-clone) but refreshes creds', async () => {
    await prepareWorkspace('owner/repo', 'deploy-E', 'ghs_TOKEN');
    expect(gitCalls('clone')).toHaveLength(1);
    // Second call for the same deployId finds the .git dir and skips cloning…
    await prepareWorkspace('owner/repo', 'deploy-E', 'ghs_TOKEN');
    expect(gitCalls('clone')).toHaveLength(1); // still only ONE clone
    // …but re-runs the credential setup so a re-deploy gets a fresh token.
    expect(gitCalls('config').length).toBeGreaterThanOrEqual(2);
  });
});
