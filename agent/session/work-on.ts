/** `work on owner/repo`: binds a conversation to one repository, for every chat surface. */

import { getGitHubApp, RepoNotInstalledError } from "../auth/github-app.ts";
import type { Requester } from "../auth/repo-access.ts";
import type { Store } from "../store/store.ts";
import { parseRepoSpec, type RepoSpec } from "./repo.ts";

const REPO_NS = "conv_repo";

export const WORK_ON_USAGE =
  "Tell me which repo to work on in this thread: `work on owner/repo`. " +
  "One repo per thread. Start a new thread for a different repo or task.";

export interface WorkOn {
  /** The repository named, or null for the bare `work` / `work on` (answer with usage). */
  spec: RepoSpec | null;
  /** An instruction after the repository, run once the binding succeeds. */
  rest: string;
}

/** `work on owner/repo`, optionally followed by an instruction; undefined for any other message. */
export function parseWorkOn(text: string): WorkOn | undefined {
  const m = text.trim().match(/^\/?work(?:\s+on)?(?:\s+(\S+?)[,;:]?(?=\s|$))?(?:\s+([\s\S]*))?$/i);
  if (!m) return undefined;
  if (!m[1]) return m[2]?.trim() ? undefined : { spec: null, rest: "" };
  const spec = parseRepoSpec(m[1]);
  if (!spec) return undefined;
  return { spec, rest: (m[2] ?? "").trim() };
}

export async function boundRepo(store: Store, conversationId: string): Promise<RepoSpec | undefined> {
  return ((await store.kvGet(REPO_NS, conversationId)) as RepoSpec | null) ?? undefined;
}

const sameRepo = (a: RepoSpec, b: RepoSpec) => `${a.owner}/${a.repo}`.toLowerCase() === `${b.owner}/${b.repo}`.toLowerCase();

const pending = new Map<string, Promise<unknown>>();

/**
 * Binds the conversation to `spec` unless it's already bound to another
 * repository, and returns the binding in effect. Calls for one conversation
 * run one at a time, so two can't both find it unbound.
 */
export function recordBinding(store: Store, conversationId: string, spec: RepoSpec): Promise<RepoSpec> {
  const run = (pending.get(conversationId) ?? Promise.resolve()).then(async () => {
    const existing = await boundRepo(store, conversationId);
    if (existing) return existing;
    await store.kvPut(REPO_NS, conversationId, spec);
    return spec;
  });
  const tail = run.catch(() => undefined);
  pending.set(conversationId, tail);
  void tail.then(() => {
    if (pending.get(conversationId) === tail) pending.delete(conversationId);
  });
  return run;
}

export async function unbindRepo(store: Store, conversationId: string): Promise<void> {
  await store.kvDelete(REPO_NS, conversationId);
}

/** Why the app can't work on `spec`, or null when it can or GitHub can't say. */
export async function repoRefusal(spec: RepoSpec): Promise<string | null> {
  const github = getGitHubApp();
  if (!github) return null;
  try {
    await github.tokenFor(spec);
    return null;
  } catch (err) {
    return err instanceof RepoNotInstalledError ? err.message : null;
  }
}

export type Binding = { ok: true; spec: RepoSpec; message: string } | { ok: false; message: string };

/** Bind the conversation to `spec` if allowed, with the reply for the person. */
export async function bindRepo(opts: {
  store: Store;
  conversationId: string;
  spec: RepoSpec | null;
  requester: Requester;
}): Promise<Binding> {
  const { store, conversationId, spec } = opts;
  if (!spec) return { ok: false, message: WORK_ON_USAGE };
  const existing = await boundRepo(store, conversationId);
  if (existing && !sameRepo(existing, spec)) {
    return {
      ok: false,
      message:
        `This thread is already working on \`${existing.owner}/${existing.repo}\`. ` +
        `One repo per thread. Start a **new** thread to work on \`${spec.owner}/${spec.repo}\`.`,
    };
  }
  const github = getGitHubApp();
  if (github) {
    const access = await github.checkAccess(opts.requester, spec);
    if (!access.ok) return { ok: false, message: access.message };
  }
  const refusal = await repoRefusal(spec);
  if (refusal) return { ok: false, message: refusal };
  const effective = await recordBinding(store, conversationId, spec);
  if (!sameRepo(effective, spec)) {
    return {
      ok: false,
      message: `This thread is already working on \`${effective.owner}/${effective.repo}\`. One repo per thread. Start a **new** thread to work on \`${spec.owner}/${spec.repo}\`.`,
    };
  }
  return {
    ok: true,
    spec,
    message: `This thread is now working on \`${spec.owner}/${spec.repo}\`. Ask me to read code, make changes, or open a PR.`,
  };
}
