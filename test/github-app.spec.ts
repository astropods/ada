import { test, expect } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAdaGitHubApp,
  readGitHubAppConfig,
  RepoNotInstalledError,
  setGitHubApp,
  type GitHubAppConfig,
} from "../agent/auth/github-app.ts";
import { sandboxEnv } from "../agent/config/model.ts";
import { githubPromptGuidance } from "../agent/github-guidance.ts";
import { getSessionEnv } from "../agent/agents/session-env.ts";
import { checkoutRepo } from "../agent/agents/tools.ts";
import { AdaMessagingAdapter } from "../agent/messaging/adapter.ts";
import type { StreamHooks, StreamOptions } from "@astropods/adapter-core";
import { SessionRegistry } from "../agent/session/registry.ts";
import { SessionRunner } from "../agent/session/runner.ts";
import { InMemoryResultStore } from "../agent/persistence/results.ts";
import { InMemoryStore } from "../agent/store/store.ts";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

interface Call {
  method: string;
  path: string;
  auth: string | null;
}

type Reply = { status?: number; body: unknown };

/** A GitHub that answers by "METHOD path" and records every call. */
function fakeGitHub(routes: Record<string, Reply | (() => Reply)>) {
  const calls: Call[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const auth = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? null;
    const call = { method: init?.method ?? "GET", path: url.pathname, auth };
    calls.push(call);
    const route = routes[`${call.method} ${call.path}`];
    if (!route) return Response.json({ message: "Not Found" }, { status: 404 });
    const reply = typeof route === "function" ? route() : route;
    return Response.json(reply.body, { status: reply.status ?? 200 });
  }) as typeof fetch;
  return { impl, calls };
}

const INSTALLATION_TOKEN = "ghs_installation";

function installedRoutes(repos: () => string[]) {
  return {
    "GET /app": { body: { id: 1, slug: "ada-acme", permissions: { contents: "write" } } },
    "GET /orgs/acme/installation": { body: { id: 42, account: { login: "acme" } } },
    "GET /app/installations/42": { body: { id: 42, account: { login: "acme" }, permissions: { contents: "write" } } },
    "POST /app/installations/42/access_tokens": {
      status: 201,
      body: { token: INSTALLATION_TOKEN, expires_at: new Date(Date.now() + 3_600_000).toISOString() },
    },
    "GET /installation/repositories": () => ({
      body: {
        total_count: repos().length,
        repository_selection: "selected",
        repositories: repos().map((full_name) => ({ full_name })),
      },
    }),
    "GET /users/ada-acme%5Bbot%5D": { body: { id: 9001, login: "ada-acme[bot]" } },
  };
}

const config: GitHubAppConfig = {
  owner: "acme",
  ownerType: "organization",
  credentials: { clientId: "Iv23.test", privateKey },
  storeFile: "/unused",
  publicUrl: "https://ada.example",
  appName: "ada-acme",
};

function appWith(routes: Record<string, Reply | (() => Reply)>) {
  const github = fakeGitHub(routes);
  const app = createAdaGitHubApp(config, { authorize: () => true, fetch: github.impl });
  return { app, calls: github.calls };
}

test("repository operations use the app's installation token and its bot as the git author", async () => {
  const { app, calls } = appWith(installedRoutes(() => ["acme/widgets"]));

  const turn = await app.forTurn({ owner: "acme", repo: "widgets" });

  expect(turn.token, "the turn carries the installation token, not a user token").toBe(INSTALLATION_TOKEN);
  expect(turn.gitIdentity).toEqual({
    name: "ada-acme[bot]",
    email: "9001+ada-acme[bot]@users.noreply.github.com",
  });
  const mint = calls.find((c) => c.path === "/app/installations/42/access_tokens");
  expect(mint?.auth?.split("."), "the token is minted with the app's JWT").toHaveLength(3);
  const listing = calls.find((c) => c.path === "/installation/repositories");
  expect(listing?.auth, "the coverage check asks GitHub as the installation").toBe(INSTALLATION_TOKEN);

  const env = sandboxEnv({ githubToken: turn.token, gitIdentity: turn.gitIdentity }, {});
  expect(env.GH_TOKEN).toBe(INSTALLATION_TOKEN);
  expect(env.GITHUB_TOKEN).toBe(INSTALLATION_TOKEN);
  expect(env.GIT_AUTHOR_NAME).toBe("ada-acme[bot]");
  expect(env.GIT_COMMITTER_EMAIL).toBe("9001+ada-acme[bot]@users.noreply.github.com");
});

test("a repository the installation doesn't cover fails with how to install the app on it", async () => {
  const { app, calls } = appWith(installedRoutes(() => ["acme/widgets"]));

  const failure = await app.tokenFor({ owner: "acme", repo: "secret" }).catch((e: unknown) => e);

  expect(failure).toBeInstanceOf(RepoNotInstalledError);
  const message = (failure as Error).message;
  expect(message).toContain("isn't installed on acme/secret");
  expect(message, "names where an owner adds the repository").toContain(
    "https://github.com/apps/ada-acme/installations/new",
  );
  expect(
    calls.filter((c) => c.path === "/installation/repositories"),
    "a cached list is re-read before refusing, so a just-added repository works",
  ).toHaveLength(2);
});

test("a repository added to the installation is found without waiting for the cache", async () => {
  const repos = ["acme/widgets"];
  const { app } = appWith(installedRoutes(() => repos));
  await app.tokenFor({ owner: "acme", repo: "widgets" });

  repos.push("acme/gears");

  expect(await app.tokenFor({ owner: "acme", repo: "gears" })).toBe(INSTALLATION_TOKEN);
});

test("a repository outside the app's owner fails before minting a token", async () => {
  const { app, calls } = appWith(installedRoutes(() => ["acme/widgets"]));

  const failure = await app.tokenFor({ owner: "someone-else", repo: "widgets" }).catch((e: unknown) => e);

  expect(failure).toBeInstanceOf(RepoNotInstalledError);
  expect((failure as Error).message).toContain("installed on acme only");
  expect(calls, "no GitHub call for a repository the app can never reach").toHaveLength(0);
});

test("before the app is installed a turn runs without a token, and a repo says to finish setup", async () => {
  const { app } = appWith({ "GET /app": { body: { id: 1, slug: "ada-acme" } } });

  const turn = await app.forTurn();
  expect(turn.token).toBeUndefined();
  expect(turn.app?.owner).toBe("acme");

  const failure = await app.tokenFor({ owner: "acme", repo: "widgets" }).catch((e: unknown) => e);
  expect(failure).toBeInstanceOf(RepoNotInstalledError);
  expect((failure as Error).message).toContain("https://ada.example/github-app");
});

test("the runner refuses a bound repository the app doesn't cover, with the install message", async () => {
  const { app } = appWith(installedRoutes(() => ["acme/widgets"]));
  setGitHubApp(app);
  try {
    const registry = new SessionRegistry();
    const runner = new SessionRunner(registry, new InMemoryStore(), new InMemoryResultStore());
    const turn = runner.continueSession("sess_gh_uncovered", {
      prompt: "fix it",
      userKey: "u",
      repo: { owner: "acme", repo: "secret" },
    });
    await expect(turn).rejects.toThrow(/isn't installed on acme\/secret/);
    expect(registry.status("sess_gh_uncovered")).toBe("errored");
  } finally {
    setGitHubApp(null);
  }
});

test("the runner hands the app's installation token to the turn's sandbox", async () => {
  const { app } = appWith(installedRoutes(() => ["acme/widgets"]));
  setGitHubApp(app);
  try {
    const runner = new SessionRunner(new SessionRegistry(), new InMemoryStore(), new InMemoryResultStore());
    await runner.continueSession("sess_gh_token", { prompt: "hello", userKey: "u" }).catch(() => undefined);
    const env = getSessionEnv("sess_gh_token");
    expect(env.sandboxEnv.GH_TOKEN, "published before dispatch, whatever the model does next").toBe(
      INSTALLATION_TOKEN,
    );
    expect(env.sandboxEnv.GIT_AUTHOR_NAME).toBe("ada-acme[bot]");
    expect(env.githubConnected).toBe(true);
    expect(env.githubApp?.slug).toBe("ada-acme");
  } finally {
    setGitHubApp(null);
  }
});

/** A sandbox that records the commands checkout_repo runs, with the env each got. */
function recordingSandbox() {
  const execs: Array<{ command: string; env?: Record<string, string> }> = [];
  const sandbox = {
    exists: async () => false,
    exec: async (command: string, opts?: { env?: Record<string, string> }) => {
      execs.push({ command, env: opts?.env });
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  return { sandbox, execs };
}

async function runCheckout(repo: string, sandbox: ReturnType<typeof recordingSandbox>["sandbox"]) {
  const tool = checkoutRepo("sess_gh_checkout");
  const run = tool.run as unknown as (ctx: unknown) => Promise<unknown>;
  return run({ data: { repo }, log: { info: () => undefined }, harness: { sandbox } });
}

test("checkout_repo clones with the app's installation token", async () => {
  const { app } = appWith(installedRoutes(() => ["acme/widgets"]));
  setGitHubApp(app);
  try {
    const { sandbox, execs } = recordingSandbox();
    await runCheckout("acme/widgets", sandbox);
    const clone = execs.find((e) => e.command.includes("git -c pack.threads=1 clone"));
    expect(clone?.command).toContain("https://github.com/acme/widgets.git");
    expect(clone?.env?.GH_TOKEN).toBe(INSTALLATION_TOKEN);
  } finally {
    setGitHubApp(null);
  }
});

test("checkout_repo refuses a repository the app isn't installed on, before cloning", async () => {
  const { app } = appWith(installedRoutes(() => ["acme/widgets"]));
  setGitHubApp(app);
  try {
    const { sandbox, execs } = recordingSandbox();
    await expect(runCheckout("acme/secret", sandbox)).rejects.toThrow(
      /isn't installed on acme\/secret.*installations\/new/,
    );
    expect(execs, "nothing runs in the sandbox for a refused repository").toHaveLength(0);
  } finally {
    setGitHubApp(null);
  }
});

/** Runs a chat message through the adapter with a runner that records turns. */
async function chat(text: string) {
  const turns: string[] = [];
  const runner = {
    async continueSession(_id: string, opts: { prompt: string }) {
      turns.push(opts.prompt);
    },
  } as unknown as SessionRunner;
  const store = new InMemoryStore();
  const chunks: string[] = [];
  const hooks = {
    onChunk: (t: string) => chunks.push(t),
    onStatusUpdate() {},
    onError() {},
    onFinish() {},
  } as unknown as StreamHooks;
  const options = { conversationId: "thread-gh", userId: "U1" } as unknown as StreamOptions;
  await new AdaMessagingAdapter(store, runner).stream(text, hooks, options);
  return { reply: chunks.join(""), turns, store };
}

test("work on a repository the app isn't installed on replies with how to install it, and binds nothing", async () => {
  const { app } = appWith(installedRoutes(() => ["acme/widgets"]));
  setGitHubApp(app);
  try {
    const { reply, turns, store } = await chat("work on acme/secret");
    expect(reply).toContain("isn't installed on acme/secret");
    expect(reply).toContain("https://github.com/apps/ada-acme/installations/new");
    expect(turns).toHaveLength(0);
    expect(await store.kvGet("conv_repo", "thread-gh"), "the thread stays unbound").toBeNull();
  } finally {
    setGitHubApp(null);
  }
});

test("connect github explains that Ada works as its own app", async () => {
  const { app } = appWith(installedRoutes(() => ["acme/widgets"]));
  setGitHubApp(app);
  try {
    const { reply, turns } = await chat("connect github");
    expect(reply).toContain("nothing to connect");
    expect(reply).toContain("ada-acme[bot] on acme");
    expect(reply, "no per-user link is handed out any more").not.toContain("/auth/github/login");
    expect(turns).toHaveLength(0);
  } finally {
    setGitHubApp(null);
  }
});

test("config is off without an owner, and names what's missing when half set", () => {
  expect(readGitHubAppConfig({})).toBeNull();
  expect(readGitHubAppConfig({ GITHUB_APP_OWNER: "acme", GITHUB_APP_CLIENT_ID: "Iv23.x" })).toEqual({
    error: expect.stringContaining("GITHUB_APP_PRIVATE_KEY"),
  });
  expect(readGitHubAppConfig({ GITHUB_APP_OWNER: "acme" }), "creating an app needs somewhere durable to keep it").toEqual({
    error: expect.stringContaining("GITHUB_APP_STORE_KEY"),
  });
});

test("config keeps the store on the data disk and takes the public URL from the platform", () => {
  const cfg = readGitHubAppConfig({
    GITHUB_APP_OWNER: "Acme",
    GITHUB_APP_CLIENT_ID: "Iv23.x",
    GITHUB_APP_PRIVATE_KEY: privateKey,
    WORKSPACE_ROOT: "/data",
    ASTRO_EXTERNAL_AGENT_URL: "https://ada.acme.example/",
  });
  expect(cfg).toMatchObject({
    owner: "Acme",
    ownerType: "organization",
    storeFile: "/data/github-app/secrets.json",
    publicUrl: "https://ada.acme.example",
    appName: "ada-acme",
  });
});

test("guidance names the bot and where to install the app, and never asks anyone to connect", () => {
  const app = {
    owner: "acme",
    slug: "ada-acme",
    installUrl: "https://github.com/apps/ada-acme/installations/new",
    setupUrl: "https://ada.example/github-app",
  };
  const ready = githubPromptGuidance({ configured: true, connected: true, app });
  expect(ready).toContain("ada-acme[bot]");
  expect(ready).toContain(app.installUrl);
  expect(ready, "a 403 is an installation problem").toMatch(/needs installing on that repository/);
  expect(ready).toMatch(/Do NOT fork/);

  const notInstalled = githubPromptGuidance({ configured: true, connected: false, app });
  expect(notInstalled).toContain(app.setupUrl);

  for (const text of [ready, notInstalled, githubPromptGuidance({ configured: false, connected: false })]) {
    expect(text, "the one instruction that has to survive every rewrite").toMatch(/NEVER ask the user to paste/);
    expect(text).not.toMatch(/connect github/);
  }
});

/* The setup page, against a real server process so the mounting is covered too. */

const ADMIN = "admin@example.com";
const PORT = 8139;
const BASE = `http://127.0.0.1:${PORT}`;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

let server: ChildProcess | undefined;
let workspace: string;

function oidcData(email: string): string {
  const payload = Buffer.from(JSON.stringify({ email, email_verified: true })).toString("base64url");
  return `header.${payload}.sig`;
}

const as = (email?: string): Record<string, string> => (email ? { "x-amzn-oidc-data": oidcData(email) } : {});

test.describe("the setup page", () => {
  test.beforeAll(async () => {
    workspace = mkdtempSync(join(tmpdir(), "ada-github-app-"));
    server = spawn("node", ["agent/index.ts"], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(PORT),
        ADMIN_EMAILS: ADMIN,
        ADA_LOCAL_ADMIN: "0",
        WORKSPACE_ROOT: workspace,
        PUBLIC_BASE_URL: BASE,
        GITHUB_APP_OWNER: "acme",
        GITHUB_APP_STORE_KEY: randomBytes(32).toString("base64"),
      },
      stdio: "ignore",
    });
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        await fetch(BASE, { signal: AbortSignal.timeout(1000) });
        return;
      } catch {
        if (Date.now() > deadline) throw new Error("github-app test server did not start");
        await new Promise((r) => setTimeout(r, 150));
      }
    }
  });

  test.afterAll(() => {
    server?.kill("SIGKILL");
    rmSync(workspace, { recursive: true, force: true });
  });

  test("an admin gets the page that creates the app", async () => {
    const res = await fetch(`${BASE}/github-app`, { headers: as(ADMIN) });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Create the GitHub App");
  });

  test("a signed-in non-admin is refused on every setup route", async () => {
    const page = await fetch(`${BASE}/github-app`, { headers: as("someone@example.com") });
    expect(page.status).toBe(403);
    await page.body?.cancel();
    const create = await fetch(`${BASE}/github-app/create`, {
      method: "POST",
      headers: { ...as("someone@example.com"), origin: BASE },
      redirect: "manual",
    });
    expect(create.status, "creating an app is the route that matters most").toBe(403);
    await create.body?.cancel();
  });

  test("a caller with no verified identity is refused on a deployment's rules", async () => {
    const res = await fetch(`${BASE}/github-app`);
    expect(res.status).toBe(403);
    await res.body?.cancel();
  });

  test("whoami reports the app as configured but not installed, and lets an admin set it up", async () => {
    const admin = await (await fetch(`${BASE}/api/whoami`, { headers: as(ADMIN) })).json();
    expect(admin).toMatchObject({ canSetup: true, githubConfigured: true, githubConnected: false, setupUrl: "/github-app" });
    const other = await (await fetch(`${BASE}/api/whoami`, { headers: as("someone@example.com") })).json();
    expect(other.canSetup).toBe(false);
  });
});

test("with GitHub off, the setup page says which inputs to set", async ({ request }) => {
  const res = await request.get("/github-app");
  expect(res.status()).toBe(503);
  expect(await res.text()).toContain("GITHUB_APP_OWNER");
});
