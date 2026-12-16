/**
 * Ada's GitHub identity: its own GitHub App, through @astropods/github-appsdk.
 *
 * Every repository operation (clone, push, pull request, comment) uses an
 * installation token, so the work shows as `<slug>[bot]`. The app is either
 * brought as credentials (GITHUB_APP_CLIENT_ID + GITHUB_APP_PRIVATE_KEY) or
 * created from the setup page at SETUP_PATH, and is installed on one account,
 * GITHUB_APP_OWNER.
 */

import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  NotReadyError,
  SignInRequiredError,
  createGitHubApp,
  encryptedFileStore,
  memorySecretStore,
  type GitHubApp,
  type OwnerType,
  type Permission,
  type SecretStore,
} from "@astropods/github-appsdk";
import type { RepoSpec } from "../session/repo.ts";
import { resolveBaseUrl } from "./base-url.ts";
import { createRepoAccess, type AccessVerdict, type Requester } from "./repo-access.ts";

export const SETUP_PATH = "/github-app";

export const APP_PERMISSIONS: Record<string, Permission> = {
  contents: "write",
  pull_requests: "write",
  issues: "write",
  actions: "read",
  checks: "read",
};

const API_URL = "https://api.github.com";
const WEB_URL = "https://github.com";
const REPO_LIST_TTL_MS = 60_000;
const PROTECTION_TTL_MS = 5 * 60_000;
const PROTECTION_RECHECK_MS = 30_000;

/** The parameters of a `pull_request` rule, as `GET /repos/{o}/{r}/rules/branches/{branch}` returns them. */
interface PullRequestRule {
  required_approving_review_count?: number;
  require_last_push_approval?: boolean;
  dismiss_stale_reviews_on_push?: boolean;
}
const MAX_REPO_PAGES = 10;

export interface GitHubAppConfig {
  owner: string;
  ownerType: OwnerType;
  credentials?: { clientId: string; privateKey: string; clientSecret?: string };
  storeKey?: string;
  storeFile: string;
  publicUrl: string;
  appName: string;
}

/**
 * The app's configuration from env, `null` when GitHub is off, or an `error`
 * naming what to set.
 */
export function readGitHubAppConfig(
  env: NodeJS.ProcessEnv = process.env,
): GitHubAppConfig | { error: string } | null {
  const owner = env.GITHUB_APP_OWNER?.trim();
  if (!owner) return null;
  const clientId = env.GITHUB_APP_CLIENT_ID?.trim();
  const privateKey = env.GITHUB_APP_PRIVATE_KEY?.trim();
  if (Boolean(clientId) !== Boolean(privateKey)) {
    return { error: "set both GITHUB_APP_CLIENT_ID and GITHUB_APP_PRIVATE_KEY to bring an app, or neither to create one" };
  }
  const storeKey = env.GITHUB_APP_STORE_KEY?.trim() || undefined;
  if (!clientId && !storeKey) {
    return { error: "creating an app from the setup page needs GITHUB_APP_STORE_KEY, so the app survives a restart" };
  }
  return {
    owner,
    ownerType: env.GITHUB_APP_OWNER_TYPE?.trim().toLowerCase() === "user" ? "user" : "organization",
    credentials:
      clientId && privateKey
        ? { clientId, privateKey, clientSecret: env.GITHUB_APP_CLIENT_SECRET?.trim() || undefined }
        : undefined,
    storeKey,
    storeFile: join(env.WORKSPACE_ROOT || tmpdir(), "github-app", "secrets.json"),
    publicUrl: resolveBaseUrl(undefined, env),
    appName: env.GITHUB_APP_NAME?.trim() || `ada-${owner}`.toLowerCase(),
  };
}

/** A repository the app can't reach. The message tells the user how to fix it. */
export class RepoNotInstalledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RepoNotInstalledError";
  }
}

export interface GitIdentity {
  name: string;
  email: string;
}

export interface AppSummary {
  owner: string;
  slug?: string;
  installUrl: string;
  setupUrl: string;
}

/** What a turn needs to work on GitHub as the app. */
export interface TurnGitHub {
  token?: string;
  gitIdentity?: GitIdentity;
  app?: AppSummary;
}

export interface AppStatusSummary extends AppSummary {
  /** `none` until the app exists: brought as credentials, or created from the setup page. */
  source: "provided" | "created" | "none";
  ready: boolean;
  installationId?: number;
  /** The installation's settings on GitHub, where an owner adds or removes repositories. */
  manageUrl?: string;
  error?: string;
}

export const CHAT_SIGN_IN_PATH = `${SETUP_PATH}/chat-sign-in`;
const SIGN_IN_RECORD = "ada-chat-sign-in";

/**
 * Whether people in chat can sign in to GitHub through the app. GitHub has no
 * API to read an app's callback URLs, so `ready` means the callback was
 * registered when Ada created the app at this public URL, or a sign-in at this
 * URL has succeeded.
 */
export type ChatSignInState = "ready" | "needs_callback" | "needs_secret" | "unavailable";

export interface ChatSignInStatus {
  state: ChatSignInState;
  /** The URL GitHub must list as the app's callback for sign-in to work. */
  callbackUrl: string;
  /** The app's settings page on GitHub, once its slug is known. */
  settingsUrl?: string;
  /** Ada's page with this status and the fix. */
  pageUrl: string;
}

interface SignInRecord {
  /** The callback URL the app was created with from the setup page. */
  registered?: string;
  /** The callback URL a sign-in last succeeded through. */
  verified?: string;
}

export interface InstallationRepos {
  selection: string | null;
  repos: string[];
  total: number;
}

export interface AdaGitHubApp {
  readonly owner: string;
  readonly sdk: GitHubApp;
  handle(req: Request): Promise<Response | null>;
  status(): Promise<AppStatusSummary>;
  /** Token and identity for a turn, with the bound repository checked first. */
  forTurn(repo?: RepoSpec): Promise<TurnGitHub>;
  /** An installation token for `spec` alone, once the app covers it. */
  tokenFor(spec: RepoSpec): Promise<string>;
  /** Every repository the installation covers: for admins only. */
  repositories(): Promise<InstallationRepos>;
  /** The installation's repositories one person's GitHub account reaches, or null when they aren't signed in. */
  repositoriesFor(userKey: string): Promise<InstallationRepos | null>;
  /** Whether `requester` may have Ada work in `spec`: push access for a person, always for a room task. */
  checkAccess(requester: Requester | undefined, spec: RepoSpec): Promise<AccessVerdict>;
  chatSignIn(): Promise<ChatSignInStatus>;
  /** A line for a sign-in link while sign-in isn't confirmed to work, else null. */
  chatSignInHint(): Promise<string | null>;
  /** Opens a pull request as the app. */
  createPullRequest(spec: RepoSpec, pr: PullRequestInput): Promise<{ number: number; url: string }>;
  defaultBranch(spec: RepoSpec): Promise<string>;
  /** Whether the default branch requires a reviewed pull request Ada's app can never bypass (an active, readable ruleset). */
  defaultBranchRequiresPullRequest(spec: RepoSpec): Promise<boolean>;
}

export interface PullRequestInput {
  head: string;
  base?: string;
  title: string;
  body: string;
  draft?: boolean;
}

export interface GitHubAppDeps {
  authorize: (req: Request) => boolean | Promise<boolean>;
  fetch?: typeof fetch;
  now?: () => number;
  secrets?: SecretStore;
}

export function createAdaGitHubApp(config: GitHubAppConfig, deps: GitHubAppDeps): AdaGitHubApp {
  const fetchImpl = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const secrets =
    deps.secrets ??
    (config.storeKey ? encryptedFileStore({ file: config.storeFile, key: config.storeKey }) : memorySecretStore());
  const callbackUrl = `${config.publicUrl}${SETUP_PATH}/user/callback`;
  const sdk = createGitHubApp({
    owner: config.owner,
    ownerType: config.ownerType,
    credentials: config.credentials,
    manifest: {
      name: config.appName,
      description: "Ada, a coding agent that opens pull requests.",
      permissions: APP_PERMISSIONS,
    },
    store: secrets,
    publicUrl: config.publicUrl,
    authorize: deps.authorize,
    basePath: SETUP_PATH,
    userSignIn: true,
    onUserSignIn: () => writeSignInRecord({ verified: callbackUrl }),
    fetch: fetchImpl,
    now,
  });
  const access = createRepoAccess({ users: sdk.users, fetch: fetchImpl, now, signInHint: chatSignInHint });

  const setupUrl = `${config.publicUrl}${SETUP_PATH}`;
  const sameOwner = (login: string) => login.toLowerCase() === config.owner.toLowerCase();

  let slug: string | undefined;
  let gitIdentity: GitIdentity | undefined;
  let repoCache: { at: number; list: InstallationRepos } | null = null;

  const installUrl = () => (slug ? `${WEB_URL}/apps/${slug}/installations/new` : setupUrl);
  const summary = (): AppSummary => ({ owner: config.owner, slug, installUrl: installUrl(), setupUrl });

  async function status(): Promise<AppStatusSummary> {
    const s = await sdk.status();
    if (s.slug) slug = s.slug;
    const manageUrl =
      s.installationId == null
        ? undefined
        : config.ownerType === "organization"
          ? `${WEB_URL}/organizations/${config.owner}/settings/installations/${s.installationId}`
          : `${WEB_URL}/settings/installations/${s.installationId}`;
    return {
      ...summary(),
      source: s.source,
      ready: s.ready,
      installationId: s.installationId,
      manageUrl,
      error: s.error,
    };
  }

  async function readSignInRecord(): Promise<SignInRecord> {
    try {
      return JSON.parse((await secrets.get(SIGN_IN_RECORD)) ?? "{}") as SignInRecord;
    } catch {
      return {};
    }
  }

  async function writeSignInRecord(patch: SignInRecord): Promise<void> {
    await secrets.set(SIGN_IN_RECORD, JSON.stringify({ ...(await readSignInRecord()), ...patch }));
  }

  /** The SDK's setup routes; finishing creation records the sign-in callback the manifest registered. */
  async function handle(req: Request): Promise<Response | null> {
    const res = await sdk.handle(req);
    if (res && res.status < 400 && new URL(req.url).pathname === `${SETUP_PATH}/callback`) {
      const s = await sdk.status().catch(() => null);
      if (s?.source === "created") await writeSignInRecord({ registered: callbackUrl });
    }
    return res;
  }

  async function chatSignIn(): Promise<ChatSignInStatus> {
    const s = await status();
    const settingsUrl = s.slug
      ? config.ownerType === "organization"
        ? `${WEB_URL}/organizations/${config.owner}/settings/apps/${s.slug}`
        : `${WEB_URL}/settings/apps/${s.slug}`
      : undefined;
    const base = { callbackUrl, settingsUrl, pageUrl: `${config.publicUrl}${CHAT_SIGN_IN_PATH}` };
    if (s.source === "none") return { state: "unavailable", ...base };
    if (s.source === "provided" && !config.credentials?.clientSecret) return { state: "needs_secret", ...base };
    const record = await readSignInRecord();
    const works = record.verified === callbackUrl || (s.source === "created" && record.registered === callbackUrl);
    return { state: works ? "ready" : "needs_callback", ...base };
  }

  async function chatSignInHint(): Promise<string | null> {
    const s = await chatSignIn().catch(() => null);
    if (!s || s.state === "ready") return null;
    return `If GitHub shows an error instead of signing you in, an admin finishes chat sign-in at ${s.pageUrl}.`;
  }

  async function ghGet<T>(path: string, token: string): Promise<T> {
    return ghCall<T>("GET", path, token);
  }

  async function ghCall<T>(method: string, path: string, token: string, body?: unknown): Promise<T> {
    const res = await fetchImpl(`${API_URL}${path}`, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "ada",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`GitHub ${method} ${path}: HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  async function listRepos(token: string, path = "/installation/repositories"): Promise<InstallationRepos> {
    const repos: string[] = [];
    let total = 0;
    let selection: string | null = null;
    for (let page = 1; page <= MAX_REPO_PAGES; page++) {
      const body = await ghGet<{
        total_count?: number;
        repository_selection?: string;
        repositories?: Array<{ full_name?: string }>;
      }>(`${path}?per_page=100&page=${page}`, token);
      total = body.total_count ?? total;
      selection = body.repository_selection ?? selection;
      const batch = (body.repositories ?? []).map((r) => r.full_name).filter((n): n is string => Boolean(n));
      repos.push(...batch);
      if (batch.length < 100 || repos.length >= total) break;
    }
    return { selection, repos, total };
  }

  /** The installation's repositories this person's GitHub account can reach, or null when they aren't signed in. */
  async function repositoriesFor(userKey: string): Promise<InstallationRepos | null> {
    let userToken: string;
    try {
      userToken = await sdk.users.token(userKey);
    } catch (err) {
      if (err instanceof SignInRequiredError) return null;
      throw err;
    }
    const s = await status();
    if (s.installationId == null) return { selection: null, repos: [], total: 0 };
    return listRepos(userToken, `/user/installations/${s.installationId}/repositories`);
  }

  async function coveredRepos(token: string, fresh: boolean): Promise<InstallationRepos> {
    if (!fresh && repoCache && now() - repoCache.at < REPO_LIST_TTL_MS) return repoCache.list;
    const list = await listRepos(token);
    repoCache = { at: now(), list };
    return list;
  }

  async function installationToken(): Promise<string> {
    try {
      return await sdk.token();
    } catch (err) {
      if (err instanceof NotReadyError) {
        throw new RepoNotInstalledError(
          `Ada's GitHub App isn't installed on ${config.owner} yet. An admin finishes setup at ${setupUrl}.`,
        );
      }
      throw err;
    }
  }

  async function tokenFor(spec: RepoSpec): Promise<string> {
    const name = `${spec.owner}/${spec.repo}`;
    if (!sameOwner(spec.owner)) {
      throw new RepoNotInstalledError(
        `Ada works on GitHub as its own app, which is installed on ${config.owner} only, so it can't work on ${name}. ` +
          `Use a repository in ${config.owner}, or deploy an Ada whose GITHUB_APP_OWNER is ${spec.owner}.`,
      );
    }
    const token = await installationToken();
    if (!slug) await status().catch(() => undefined);
    const covers = (list: InstallationRepos) => list.repos.some((r) => r.toLowerCase() === name.toLowerCase());
    if (covers(await coveredRepos(token, false)) || covers(await coveredRepos(token, true))) {
      return sdk.token({ repositories: [spec.repo] });
    }
    throw new RepoNotInstalledError(
      `Ada's GitHub App${slug ? ` (${slug})` : ""} isn't installed on ${name}. ` +
        `An owner of ${config.owner} can add the repository at ${installUrl()}, then ask again.`,
    );
  }

  async function identity(token: string): Promise<GitIdentity | undefined> {
    if (gitIdentity) return gitIdentity;
    if (!slug) await status().catch(() => undefined);
    if (!slug) return undefined;
    try {
      const bot = await ghGet<{ id: number }>(`/users/${encodeURIComponent(`${slug}[bot]`)}`, token);
      gitIdentity = { name: `${slug}[bot]`, email: `${bot.id}+${slug}[bot]@users.noreply.github.com` };
    } catch (err) {
      console.warn(`[github] bot identity lookup failed: ${(err as Error).message}`);
    }
    return gitIdentity;
  }

  async function forTurn(repo?: RepoSpec): Promise<TurnGitHub> {
    if (repo) {
      const token = await tokenFor(repo);
      return { token, gitIdentity: await identity(token), app: summary() };
    }
    let token: string;
    try {
      token = await sdk.token();
    } catch (err) {
      if (!(err instanceof NotReadyError)) {
        console.warn(`[github] installation token failed: ${(err as Error).message}`);
      }
      return { app: summary() };
    }
    return { token, gitIdentity: await identity(token), app: summary() };
  }

  async function repositories(): Promise<InstallationRepos> {
    return coveredRepos(await installationToken(), true);
  }

  const repoPath = (spec: RepoSpec) => `/repos/${encodeURIComponent(spec.owner)}/${encodeURIComponent(spec.repo)}`;

  async function defaultBranch(spec: RepoSpec): Promise<string> {
    return (await ghGet<{ default_branch: string }>(repoPath(spec), await tokenFor(spec))).default_branch;
  }

  const protection = new Map<string, { at: number; ok: boolean }>();

  /**
   * Whether `spec`'s default branch has an active ruleset that Ada's app can
   * never bypass, requiring a pull request with at least one approval that a
   * later push invalidates. The app can't approve its own pull request, so a
   * token taken from the sandbox can't land code there unreviewed. GitHub
   * enforces every ruleset that applies, so one is enough; a ruleset Ada can't
   * read doesn't count.
   */
  async function defaultBranchRequiresPullRequest(spec: RepoSpec): Promise<boolean> {
    const key = `${spec.owner}/${spec.repo}`.toLowerCase();
    const hit = protection.get(key);
    if (hit && now() - hit.at < (hit.ok ? PROTECTION_TTL_MS : PROTECTION_RECHECK_MS)) return hit.ok;
    const token = await tokenFor(spec);
    const branch = (await ghGet<{ default_branch: string }>(repoPath(spec), token)).default_branch;
    const rules = await ghGet<Array<{ type?: string; ruleset_id?: number; parameters?: PullRequestRule }>>(
      `${repoPath(spec)}/rules/branches/${branch.split("/").map(encodeURIComponent).join("/")}`,
      token,
    );
    const reviewed = (p?: PullRequestRule) =>
      (p?.required_approving_review_count ?? 0) >= 1 && (p?.require_last_push_approval === true || p?.dismiss_stale_reviews_on_push === true);
    const rulesets = [
      ...new Set(rules.filter((r) => r.type === "pull_request" && r.ruleset_id != null && reviewed(r.parameters)).map((r) => r.ruleset_id)),
    ];
    let ok = false;
    for (const id of rulesets) {
      try {
        const rs = await ghGet<{ enforcement?: string; current_user_can_bypass?: string }>(`${repoPath(spec)}/rulesets/${id}`, token);
        if (rs.enforcement === "active" && rs.current_user_can_bypass === "never") {
          ok = true;
          break;
        }
      } catch {
        // Unreadable: it can't confirm the protection.
      }
    }
    protection.set(key, { at: now(), ok });
    return ok;
  }

  async function createPullRequest(spec: RepoSpec, pr: PullRequestInput): Promise<{ number: number; url: string }> {
    const token = await tokenFor(spec);
    const path = repoPath(spec);
    const base = pr.base || (await defaultBranch(spec));
    const created = await ghCall<{ number: number; html_url: string }>("POST", `${path}/pulls`, token, {
      head: pr.head,
      base,
      title: pr.title,
      body: pr.body,
      draft: pr.draft ?? false,
    });
    return { number: created.number, url: created.html_url };
  }

  return {
    owner: config.owner,
    sdk,
    handle,
    status,
    forTurn,
    tokenFor,
    repositories,
    repositoriesFor,
    checkAccess: (requester, spec) => access.check(requester, spec),
    chatSignIn,
    chatSignInHint,
    createPullRequest,
    defaultBranch,
    defaultBranchRequiresPullRequest,
  };
}

let current: AdaGitHubApp | null = null;
let configError: string | null = null;

/** Builds the app from env at boot. Returns a line for the startup log. */
export function configureGitHubApp(deps: GitHubAppDeps, env: NodeJS.ProcessEnv = process.env): string {
  current = null;
  configError = null;
  const config = readGitHubAppConfig(env);
  if (!config) return "off, GITHUB_APP_OWNER is not set";
  if ("error" in config) {
    configError = config.error;
    return `off, ${config.error}`;
  }
  try {
    current = createAdaGitHubApp(config, deps);
  } catch (err) {
    configError = (err as Error).message;
    return `off, ${configError}`;
  }
  const source = config.credentials ? "brought credentials" : `setup page at ${config.publicUrl}${SETUP_PATH}`;
  const signIn =
    config.credentials && !config.credentials.clientSecret
      ? `chat users can't sign in until GITHUB_APP_CLIENT_SECRET is set, so they can't work on repositories (${config.publicUrl}${CHAT_SIGN_IN_PATH})`
      : `chat users sign in through ${config.publicUrl}${SETUP_PATH}/user/callback; status at ${config.publicUrl}${CHAT_SIGN_IN_PATH}`;
  return `GitHub App on ${config.owner} (${source}); ${signIn}`;
}

export function getGitHubApp(): AdaGitHubApp | null {
  return current;
}

export function setGitHubApp(app: AdaGitHubApp | null): void {
  current = app;
}

export function githubConfigured(): boolean {
  return current != null;
}

/** Why GitHub is off when its env is set but incomplete. */
export function githubConfigError(): string | null {
  return configError;
}

/** Why a room task can't get a token for `spec` until its default branch is protected. */
export function roomProtectionRefusal(spec: RepoSpec): string {
  return (
    `A room task works only in a repository whose default branch requires a reviewed pull request, and ${spec.owner}/${spec.repo}'s doesn't, as far as I can confirm. ` +
    "An admin adds an active ruleset on the default branch that requires a pull request with at least one approval, dismisses " +
    "or re-requires approval after new commits, and has no bypass for Ada's app."
  );
}
