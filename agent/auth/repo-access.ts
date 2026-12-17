/**
 * Who may have Ada work in a repository. Ada does the work as its GitHub App,
 * so a person in chat must show they can push to the repository themselves:
 * they sign in to GitHub through the app, and Ada reads the repository with
 * their user token. A room task skips the check, since room authorization
 * already decided who may assign Ada work.
 */

import { SignInRequiredError, type GitHubAppUsers } from "@astropods/github-appsdk";
import type { RepoSpec } from "../session/repo.ts";

export const ACCESS_TTL_MS = 5 * 60_000;
/** A refusal is remembered briefly, so access granted on GitHub takes effect soon. */
export const DENIED_TTL_MS = 30_000;

const API_URL = "https://api.github.com";
const WEB_URL = "https://github.com";

export const SIGN_IN_DIRECTIVE = "sign in github";

export type Requester =
  | {
      kind: "person";
      /** The messaging `userId`, or the browser identity; the key their sign-in is kept under. */
      key: string;
      /** Shown on the sign-in confirm page: a stable ID plus where it comes from. */
      label: string;
      /** Whether a reply reaches this person only, so a sign-in link may go in it. */
      private: boolean;
    }
  /** Another agent over the mesh or A2A: never a person, and never sent to a repository. */
  | { kind: "peer"; id: string }
  | {
      kind: "room";
      roomTaskId?: string;
      onBehalfOf?: { kind: string; id: string };
      /** The repository the room names for this task: its observer's, or its chain's. */
      repository?: RepoSpec;
    };

export type AccessVerdict = { ok: true; login?: string } | { ok: false; message: string };

export class RepoAccessDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RepoAccessDeniedError";
  }
}

export interface RepoAccess {
  check(requester: Requester | undefined, spec: RepoSpec): Promise<AccessVerdict>;
}

export interface RepoAccessDeps {
  users: GitHubAppUsers;
  fetch?: typeof fetch;
  now?: () => number;
  /** A line added to a sign-in link, e.g. who fixes sign-in if GitHub refuses it. */
  signInHint?: () => Promise<string | null>;
}

export function createRepoAccess(deps: RepoAccessDeps): RepoAccess {
  const fetchImpl = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const cache = new Map<string, { at: number; push: boolean; login?: string; hidden?: boolean }>();

  async function signInVerdict(person: Extract<Requester, { kind: "person" }>, name: string): Promise<AccessVerdict> {
    if (!person.private) {
      return {
        ok: false,
        message:
          `Sign in to GitHub so I can check you can push to ${name}. ` +
          `Send me \`${SIGN_IN_DIRECTIVE}\` in a direct message, then ask again here.`,
      };
    }
    const url = await deps.users.signInUrl(person.key, { label: person.label });
    const hint = (await deps.signInHint?.()) ?? null;
    return {
      ok: false,
      message: `Sign in to GitHub so I can check you can push to ${name}, then ask again: ${url}${hint ? `\n\n${hint}` : ""}`,
    };
  }

  async function check(requester: Requester | undefined, spec: RepoSpec): Promise<AccessVerdict> {
    if (requester?.kind === "room") return { ok: true };
    if (requester?.kind === "peer") {
      return { ok: false, message: `Another agent can't send me to work in ${spec.owner}/${spec.repo}. A person or a room task can.` };
    }
    const name = `${spec.owner}/${spec.repo}`;
    if (!requester) return { ok: false, message: `I can't tell who asked, so I won't work on ${name}.` };

    const cacheKey = `${requester.key}\n${name.toLowerCase()}`;
    const hit = cache.get(cacheKey);
    if (hit && now() - hit.at < (hit.push ? ACCESS_TTL_MS : DENIED_TTL_MS)) return verdict(hit.push, hit.login, name, hit.hidden);

    let token: string;
    let login: string | undefined;
    try {
      token = await deps.users.token(requester.key);
      login = (await deps.users.get(requester.key))?.login;
    } catch (err) {
      if (err instanceof SignInRequiredError) return signInVerdict(requester, name);
      return {
        ok: false,
        message: `I can't check your GitHub access to ${name}, so I won't work on it. An admin needs to fix GitHub sign-in: ${(err as Error).message}`,
      };
    }

    const res = await fetchImpl(`${API_URL}/repos/${encodeURIComponent(spec.owner)}/${encodeURIComponent(spec.repo)}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "ada",
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 401) {
      await res.body?.cancel();
      return signInVerdict(requester, name);
    }
    const rateLimited =
      (res.status === 403 || res.status === 429) &&
      (res.headers.get("x-ratelimit-remaining") === "0" || res.headers.has("retry-after"));
    if (rateLimited) {
      await res.body?.cancel();
      return { ok: false, message: `GitHub is rate-limiting me, so I couldn't check your access to ${name}. Try again in a minute.` };
    }
    let push: boolean;
    let hidden = false;
    if (res.ok) {
      push = Boolean(((await res.json()) as { permissions?: { push?: boolean } }).permissions?.push);
    } else if (res.status === 403 || res.status === 404) {
      await res.body?.cancel();
      push = false;
      hidden = true;
    } else {
      await res.body?.cancel();
      return { ok: false, message: `I couldn't check your GitHub access to ${name} (HTTP ${res.status}). Try again.` };
    }
    cache.set(cacheKey, { at: now(), push, login, hidden });
    return verdict(push, login, name, hidden);
  }

  /** A person's token sees only repositories the app is installed on, so a hidden repository may be either. */
  function verdict(push: boolean, login: string | undefined, name: string, hidden = false): AccessVerdict {
    if (push) return { ok: true, login };
    const account = `Your GitHub account${login ? ` (${login})` : ""}`;
    return {
      ok: false,
      message: hidden
        ? `${account} can't push to ${name}, or my GitHub App isn't installed on it, so I won't work on it for you.`
        : `${account} can't push to ${name}, so I won't work on it for you.`,
    };
  }

  return { check };
}

/** The line a pull request body ends with, naming who asked for it. */
export function attribution(requester: Requester | undefined, login?: string): string | null {
  if (requester?.kind === "person" && login) {
    return `Requested in chat by [@${login}](${WEB_URL}/${encodeURIComponent(login)}).`;
  }
  if (requester?.kind === "room") {
    const task = requester.roomTaskId ? `room task \`${requester.roomTaskId}\`` : "a room task";
    const who = requester.onBehalfOf ? ` on behalf of ${requester.onBehalfOf.kind} \`${requester.onBehalfOf.id}\`` : "";
    return `Requested by ${task}${who}.`;
  }
  return null;
}

export function withAttribution(body: string, line: string | null): string {
  if (!line) return body;
  return body.trim() ? `${body.trimEnd()}\n\n---\n${line}` : line;
}
