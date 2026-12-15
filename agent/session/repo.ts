/**
 * Per-thread repo checkout.
 *
 * A conversation (Slack thread / web session) is one task on one repo. The user
 * binds it with `work on <owner/repo>`; we clone that repo once into the thread's
 * workspace and reuse it across turns. This is the read-WRITE analog of
 * cruise-line's per-PR clone dirs: cruise-line shares a read-only clone and
 * `git clean`s between runs, but Ada edits/commits, so every thread gets its own
 * isolated checkout that is NOT reset between turns (work-in-progress is kept).
 *
 * Auth uses the image's git credential helper (`gh auth git-credential`) fed by
 * GH_TOKEN, so the token is never written into `.git/config` (unlike embedding it
 * in the clone URL). Private repos require the user to have connected GitHub and
 * installed the App on the repo.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

import { shellQuote } from "../agents/shell.ts";

const exec = promisify(execFile);

export interface RepoSpec {
  owner: string;
  repo: string;
}

/** Parse `owner/repo`, a full GitHub URL, or `github.com/owner/repo`. */
export function parseRepoSpec(input: string): RepoSpec | null {
  const t = input.trim().replace(/\.git$/i, "");
  const m = t.match(/^(?:https?:\/\/)?(?:github\.com\/)?([A-Za-z0-9][\w.-]*)\/([A-Za-z0-9][\w.-]*)$/);
  if (!m) return null;
  return { owner: m[1], repo: m[2] };
}

/** Directory the repo is checked out to inside a workspace (one repo per thread). */
/**
 * The clone command, shared by every path that checks a repo out.
 *
 * `pack.threads=1` is a MEMORY control, not a speed one. `git index-pack`
 * resolves deltas on one thread per detected CPU (capped at 3), and its own
 * documentation notes that "the required amount of memory for the delta search
 * window is multiplied by the number of threads". Inside a CPU-quota'd
 * container that detection reads the HOST's cores, so it takes up to 3 windows'
 * worth of memory to do work a tenth of a core cannot do in parallel anyway.
 */
export function cloneCommand(spec: RepoSpec, dir: string): string {
  return `${safeGit()} -c pack.threads=1 clone --depth=1 https://github.com/${spec.owner}/${spec.repo}.git ${dir}`;
}

/** Environment for a git command that carries the app's token: no user or system config, no prompts. */
export const SAFE_GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" } as const;

/**
 * Its options: no hooks, and credentials only from gh. The empty helper clears
 * the list, which a repository's own `credential.helper` would otherwise lead.
 */
export const SAFE_GIT_ARGS = [
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false",
  "-c", "credential.helper=",
  "-c", "credential.helper=!gh auth git-credential",
] as const;

/** `git` with `SAFE_GIT_ENV` only, as a shell prefix, on a PATH a sandbox user can't write to. */
function envGit(): string {
  const env = Object.entries(SAFE_GIT_ENV).map(([k, v]) => `${k}=${v}`).join(" ");
  return `env ${env} PATH=/usr/local/bin:/usr/bin:/bin git`;
}

/** `git` with those settings, as a shell prefix. */
export function safeGit(): string {
  return `${envGit()} ${SAFE_GIT_ARGS.map(shellQuote).join(" ")}`;
}

/**
 * Keys in a checkout's own config (`.git/config`, `config.worktree`, or a file
 * either includes) that can redirect a push or reach its credentials, which
 * `-c` can't override: `url.*.insteadOf`, includes, helpers, proxies.
 */
const UNSAFE_REPO_CONFIG =
  "^(url|include|includeif|credential|http|protocol)\\.|^core\\.(hookspath|sshcommand|askpass|fsmonitor|gitproxy)$|^extensions\\.worktreeconfig$";

/** Push `branch` of the checkout in `dir` to the repository's own URL, refusing a checkout configured to divert it. */
export function pushCommand(spec: RepoSpec, dir: string, branch: string): string {
  const ref = `refs/heads/${branch}`;
  // Every repository scope: user and system config are already off, and the -c flags would show up here.
  return (
    `unsafe=$(${envGit()} -C ${dir} config --name-only --get-regexp '${UNSAFE_REPO_CONFIG}'); ` +
    `if [ -n "$unsafe" ]; then echo "refusing to push: the checkout sets $unsafe" >&2; exit 3; fi; ` +
    `${safeGit()} -C ${dir} push --no-verify https://github.com/${spec.owner}/${spec.repo}.git ${ref}:${ref}`
  );
}

export function repoDir(workspaceDir: string, spec: RepoSpec): string {
  return join(workspaceDir, spec.repo);
}

async function isGitRepo(dir: string): Promise<boolean> {
  if (!existsSync(dir)) return false;
  try {
    await exec("git", ["-C", dir, "rev-parse", "--git-dir"]);
    return true;
  } catch {
    return false;
  }
}

// One clone at a time per workspace: a second turn arriving mid-clone waits for
// the first rather than racing a half-cloned tree.
const cloneLocks = new Map<string, Promise<unknown>>();

async function withCloneLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prior = cloneLocks.get(key);
  const run = (async () => {
    if (prior) await prior.catch(() => {});
    return fn();
  })();
  cloneLocks.set(key, run);
  try {
    return await run;
  } finally {
    if (cloneLocks.get(key) === run) cloneLocks.delete(key);
  }
}

export interface EnsureRepoResult {
  /** Absolute path to the checked-out repo — use as the Claude `cwd`. */
  dir: string;
  /** True when it was freshly cloned this call (vs reused from a prior turn). */
  cloned: boolean;
}

/**
 * Ensure `spec` is checked out in `workspaceDir` and return its path. Clones on
 * first use, reuses the existing checkout on later turns (no reset — WIP is
 * preserved). `githubToken` is passed to git via GH_TOKEN for private repos.
 */
export async function ensureRepo(
  workspaceDir: string,
  spec: RepoSpec,
  opts: { githubToken?: string } = {},
): Promise<EnsureRepoResult> {
  const dir = repoDir(workspaceDir, spec);
  return withCloneLock(dir, async () => {
    if (await isGitRepo(dir)) return { dir, cloned: false };
    const env = { ...process.env, ...SAFE_GIT_ENV } as NodeJS.ProcessEnv;
    if (opts.githubToken) env.GH_TOKEN = opts.githubToken;
    await exec("git", [...SAFE_GIT_ARGS, "clone", "--depth=1", `https://github.com/${spec.owner}/${spec.repo}.git`, dir], {
      env,
      cwd: workspaceDir,
    });
    return { dir, cloned: true };
  });
}
