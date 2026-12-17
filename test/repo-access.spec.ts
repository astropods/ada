import { test, expect } from "@playwright/test";
import { SignInRequiredError, type GitHubAppUsers } from "@astropods/github-appsdk";
import type { StreamHooks, StreamOptions } from "@astropods/adapter-core";
import { createAdaGitHubApp, setGitHubApp, type AdaGitHubApp } from "../agent/auth/github-app.ts";
import { ACCESS_TTL_MS, DENIED_TTL_MS, createRepoAccess, type Requester } from "../agent/auth/repo-access.ts";
import { getSessionEnv, setCheckoutDir, setSessionEnv } from "../agent/agents/session-env.ts";
import { checkoutRepo, openPullRequest, pushBranch } from "../agent/agents/tools.ts";
import { githubPromptGuidance } from "../agent/github-guidance.ts";
import { signInMessage } from "../agent/auth/sign-in.ts";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloneCommand, pushCommand, safeGit } from "../agent/session/repo.ts";
import { bindRepo, boundRepo, parseWorkOn, recordBinding } from "../agent/session/work-on.ts";
import type { AguiEvent } from "../agent/types/agui.ts";
import { AdaMessagingAdapter, messagingRequester } from "../agent/messaging/adapter.ts";
import { SessionRegistry } from "../agent/session/registry.ts";
import { SessionRunner, type TurnOpts } from "../agent/session/runner.ts";
import { InMemoryResultStore } from "../agent/persistence/results.ts";
import { InMemoryStore } from "../agent/store/store.ts";
import { appWith, config, fakeGitHub, installedRoutes, type Reply } from "./fake-github.ts";

const ALICE: Requester = { kind: "person", key: "U-alice", label: "Astropods user U-alice", private: true };
const ROOM: Requester = { kind: "room", roomTaskId: "rt_1", onBehalfOf: { kind: "user", id: "user-1" } };

/** Signed-in people by key, with the user token each holds. */
function fakeUsers(signedIn: Record<string, { login: string; token: string }>) {
  const signInLinks: Array<{ key: string; label?: string }> = [];
  const users: GitHubAppUsers = {
    async signInUrl(key, options) {
      signInLinks.push({ key, label: options?.label });
      return `https://github.com/login/oauth/authorize?state=for-${key}`;
    },
    async token(key) {
      const user = signedIn[key];
      if (!user) throw new SignInRequiredError(key);
      return user.token;
    },
    async get(key) {
      const user = signedIn[key];
      return user ? { login: user.login, id: 1 } : null;
    },
    async signOut() {
      return { signedOut: false, revoked: true };
    },
  };
  return { users, signInLinks };
}

function repoRoute(push: boolean): Record<string, Reply> {
  return { "GET /repos/acme/widgets": { body: { full_name: "acme/widgets", default_branch: "main", permissions: { push, pull: true } } } };
}

function accessWith(push: boolean, signedIn = { "U-alice": { login: "alice", token: "ghu_alice" } }) {
  let clock = 1_000_000;
  const github = fakeGitHub(repoRoute(push));
  const { users, signInLinks } = fakeUsers(signedIn);
  const access = createRepoAccess({ users, fetch: github.impl, now: () => clock });
  return { access, calls: github.calls, signInLinks, advance: (ms: number) => (clock += ms) };
}

const widgets = { owner: "acme", repo: "widgets" };

test("a person who can push to the repository is allowed, checked with their own token", async () => {
  const { access, calls } = accessWith(true);

  expect(await access.check(ALICE, widgets)).toEqual({ ok: true, login: "alice" });
  expect(calls[0], "the repository is read as the person, not as the app").toMatchObject({
    path: "/repos/acme/widgets",
    auth: "ghu_alice",
  });
});

test("a person without push access is refused, naming the repository", async () => {
  const { access } = accessWith(false);

  const verdict = await access.check(ALICE, widgets);

  expect(verdict.ok).toBe(false);
  expect(!verdict.ok && verdict.message).toContain("can't push to acme/widgets");
  expect(!verdict.ok && verdict.message, "says which GitHub account was checked").toContain("alice");
});

test("a person who isn't signed in gets a sign-in link labeled with who it is for", async () => {
  const { access, calls, signInLinks } = accessWith(true, {});

  const verdict = await access.check(ALICE, widgets);

  expect(!verdict.ok && verdict.message).toContain("https://github.com/login/oauth/authorize?state=for-U-alice");
  expect(signInLinks, "the confirm page shows the stable ID and where it comes from").toEqual([
    { key: "U-alice", label: "Astropods user U-alice" },
  ]);
  expect(calls, "GitHub is not asked about the repository without a user token").toHaveLength(0);
});

test("in a shared channel a person who isn't signed in is told to DM, and no link is minted", async () => {
  const { access, signInLinks } = accessWith(true, {});

  const verdict = await access.check({ ...ALICE, private: false }, widgets);

  expect(!verdict.ok && verdict.message).toContain("direct message");
  expect(!verdict.ok && verdict.message, "a link in a channel could be used by anyone in it").not.toContain(
    "oauth/authorize",
  );
  expect(signInLinks).toHaveLength(0);
});

test("a room task skips the per-person check and never calls GitHub", async () => {
  const { access, calls, signInLinks } = accessWith(false, {});

  expect(await access.check(ROOM, widgets)).toEqual({ ok: true });
  expect(calls, "room authorization already decided who may assign the work").toHaveLength(0);
  expect(signInLinks).toHaveLength(0);
});

test("a turn with no known requester is refused", async () => {
  const { access } = accessWith(true);

  const verdict = await access.check(undefined, widgets);

  expect(verdict.ok, "an unattributed request must not ride on the app's access").toBe(false);
});

test("the answer is cached per person and repository for a few minutes", async () => {
  const { access, calls, advance } = accessWith(true, {
    "U-alice": { login: "alice", token: "ghu_alice" },
    "U-bob": { login: "bob", token: "ghu_bob" },
  });

  await access.check(ALICE, widgets);
  await access.check(ALICE, { owner: "ACME", repo: "Widgets" });
  expect(calls, "a second ask for the same repository is answered from the cache").toHaveLength(1);

  await access.check({ ...ALICE, key: "U-bob" }, widgets);
  expect(calls, "another person is checked on their own").toHaveLength(2);

  advance(ACCESS_TTL_MS + 1);
  await access.check(ALICE, widgets);
  expect(calls, "an expired answer is checked again, so a revoked grant takes effect").toHaveLength(3);
});

/* Wiring: the check sits in front of every path that works in a repository. */

/** The real app, with its people check swapped for one backed by `fakeUsers`. */
function appWithPeople(push: boolean, signedIn: Record<string, { login: string; token: string }>, extra: Record<string, Reply> = {}) {
  const { app, calls } = appWith({ ...installedRoutes(() => ["acme/widgets"]), ...repoRoute(push), ...extra });
  const checked: Array<{ requester?: Requester; repo: string }> = [];
  const access = createRepoAccess({ users: fakeUsers(signedIn).users, fetch: fakeGitHub({ ...repoRoute(push), ...extra }).impl });
  const wired: AdaGitHubApp = {
    ...app,
    checkAccess: (requester, spec) => {
      checked.push({ requester, repo: `${spec.owner}/${spec.repo}` });
      return access.check(requester, spec);
    },
  };
  return { app: wired, calls, checked };
}

function recordingSandbox() {
  const execs: string[] = [];
  return {
    execs,
    sandbox: {
      exists: async () => false,
      exec: async (command: string) => {
        execs.push(command);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
  };
}

function withRequester(sessionId: string, requester: Requester) {
  setSessionEnv(sessionId, { ...getSessionEnv(sessionId), requester });
}

test("checkout_repo refuses a person without push access before cloning", async () => {
  const { app, checked } = appWithPeople(false, { "U-alice": { login: "alice", token: "ghu_alice" } });
  setGitHubApp(app);
  try {
    withRequester("sess_access_checkout", ALICE);
    const { sandbox, execs } = recordingSandbox();
    const run = checkoutRepo("sess_access_checkout").run as unknown as (ctx: unknown) => Promise<unknown>;

    await expect(run({ data: { repo: "acme/widgets" }, log: { info() {} }, harness: { sandbox } })).rejects.toThrow(
      /can't push to acme\/widgets/,
    );
    expect(checked, "the tool checks the person the turn is for").toEqual([{ requester: ALICE, repo: "acme/widgets" }]);
    expect(execs, "nothing is cloned for a refused person").toHaveLength(0);
  } finally {
    setGitHubApp(null);
  }
});

test("the runner refuses a bound repository for a person without push access, before the turn runs", async () => {
  const { app, checked } = appWithPeople(false, { "U-alice": { login: "alice", token: "ghu_alice" } });
  setGitHubApp(app);
  try {
    const registry = new SessionRegistry();
    const runner = new SessionRunner(registry, new InMemoryStore(), new InMemoryResultStore());
    const opts: TurnOpts = { prompt: "fix it", userKey: "U-alice", requester: ALICE, repo: widgets };

    await expect(runner.continueSession("sess_access_runner", opts)).rejects.toThrow(/can't push to acme\/widgets/);
    expect(checked).toEqual([{ requester: ALICE, repo: "acme/widgets" }]);
    expect(registry.status("sess_access_runner")).toBe("errored");
  } finally {
    setGitHubApp(null);
  }
});

/** A chat message through the adapter, with a runner that records each turn's options. */
async function chat(text: string, options: Partial<StreamOptions> = {}, store = new InMemoryStore()) {
  const turns: TurnOpts[] = [];
  const runner = {
    async continueSession(_id: string, opts: TurnOpts) {
      turns.push(opts);
    },
  } as unknown as SessionRunner;
  const chunks: string[] = [];
  const hooks = {
    onChunk: (t: string) => chunks.push(t),
    onStatusUpdate() {},
    onError() {},
    onFinish() {},
  } as unknown as StreamHooks;
  const opts = { conversationId: "thread-access", userId: "U-alice", ...options } as StreamOptions;
  await new AdaMessagingAdapter(store, runner).stream(text, hooks, opts);
  return { reply: chunks.join(""), turns, store };
}

const signInConfig = {
  ...config,
  credentials: { ...config.credentials!, clientSecret: "secret" },
};

test("work on asks a person who isn't signed in to sign in, through the SDK, and binds nothing", async () => {
  const { app } = appWith(installedRoutes(() => ["acme/widgets"]), signInConfig);
  setGitHubApp(app);
  try {
    const { reply, turns, store } = await chat("work on acme/widgets");

    expect(reply).toContain("Sign in to GitHub so I can check you can push to acme/widgets");
    expect(reply, "the link is the SDK's GitHub sign-in for this app").toContain(
      "https://github.com/login/oauth/authorize?client_id=Iv23.test",
    );
    expect(turns).toHaveLength(0);
    expect(await store.kvGet("conv_repo", "thread-access"), "the thread stays unbound").toBeNull();
  } finally {
    setGitHubApp(null);
  }
});

test("work on in a shared channel sends no sign-in link", async () => {
  const { app } = appWith(installedRoutes(() => ["acme/widgets"]), signInConfig);
  setGitHubApp(app);
  try {
    const { reply } = await chat("work on acme/widgets", {
      platformContext: { messageId: "m1", channelId: "C1", eventKind: "EVENT_KIND_APP_MENTION" } as never,
    });

    expect(reply).toContain("direct message");
    expect(reply, "everyone in the channel would see the link").not.toContain("oauth/authorize");
  } finally {
    setGitHubApp(null);
  }
});

test("a turn on a bound repository is refused for a person without push access, and never reaches the runner", async () => {
  const { app } = appWithPeople(false, { "U-alice": { login: "alice", token: "ghu_alice" } });
  setGitHubApp(app);
  try {
    const store = new InMemoryStore();
    await store.kvPut("conv_repo", "thread-access", widgets);

    const { reply, turns } = await chat("fix the flaky test", {}, store);

    expect(reply).toContain("can't push to acme/widgets");
    expect(turns).toHaveLength(0);
  } finally {
    setGitHubApp(null);
  }
});

const meshTask = {
  messageId: "m1",
  channelId: "rt-1",
  platformData: {
    mesh_kind: "task",
    mesh_task_id: "t_1",
    mesh_from: "acct/overseer",
    mesh_to: "acct/dep-1",
    mesh_scope: "research",
    mesh_data: '[{"room_task_id":"rt_1","inputs":[]}]',
    mesh_metadata: '{"on_behalf_of":{"kind":"user","id":"user-1"}}',
  },
};

test("a room task over the mesh runs without a person check", async () => {
  const { app, checked } = appWithPeople(false, {});
  setGitHubApp(app);
  try {
    const { turns } = await chat("fix it", { userId: "room:research", platformContext: meshTask as never });
    expect(turns[0]?.requester, "the turn carries the room task and who it is for").toEqual(ROOM);
    expect(checked.every((c) => c.requester?.kind === "room"), "no person was looked up").toBe(true);
  } finally {
    setGitHubApp(null);
  }
});

test("a room-bound web chat is still a person, not a room task", () => {
  const requester = messagingRequester({
    conversationId: "c",
    userId: "U-alice",
    platformContext: { messageId: "m", channelId: "c", platformData: { mesh_scope: "research" } },
  });

  expect(requester.kind, "only the mesh adapter sets mesh_task_id; the web adapter sets mesh_scope too").toBe("person");
});

/* Attribution on the pull request body. */

async function openPr(sessionId: string, requester: Requester, push = true) {
  const pulls: unknown[] = [];
  const { app } = appWithPeople(push, { "U-alice": { login: "alice", token: "ghu_alice" } }, {
    "POST /repos/acme/widgets/pulls": { status: 201, body: { number: 7, html_url: "https://github.com/acme/widgets/pull/7" } },
  });
  const wired: AdaGitHubApp = {
    ...app,
    createPullRequest: async (spec, pr) => {
      pulls.push(pr);
      return app.createPullRequest(spec, pr);
    },
  };
  setGitHubApp(wired);
  try {
    withRequester(sessionId, requester);
    const run = openPullRequest(sessionId).run as unknown as (ctx: unknown) => Promise<{ output: unknown }>;
    const result = await run({
      data: { repo: "acme/widgets", head: "ada/fix", base: "main", title: "Fix it", body: "Fixes the flaky test." },
    }).catch((e: Error) => ({ output: undefined, error: e }));
    return { result, pulls: pulls as Array<{ body: string }> };
  } finally {
    setGitHubApp(null);
  }
}

test("a pull request from chat names the person who asked, linked to their GitHub profile", async () => {
  const { result, pulls } = await openPr("sess_pr_person", ALICE);

  expect(result.output).toEqual({ number: 7, url: "https://github.com/acme/widgets/pull/7" });
  expect(pulls[0].body).toBe("Fixes the flaky test.\n\n---\nRequested in chat by [@alice](https://github.com/alice).");
});

test("a pull request from a room names the room task and who it is on behalf of", async () => {
  const { pulls } = await openPr("sess_pr_room", ROOM);

  expect(pulls[0].body).toContain("Requested by room task `rt_1` on behalf of user `user-1`.");
});

test("open_pull_request refuses a person without push access and opens nothing", async () => {
  const { result, pulls } = await openPr("sess_pr_denied", ALICE, false);

  expect((result as { error?: Error }).error?.message).toContain("can't push to acme/widgets");
  expect(pulls, "the write is never attempted").toHaveLength(0);
});

/* The shell holds no token on any turn, so a plain git push can't skip the check. */

function checkoutSandbox() {
  const execs: Array<{ command: string; env?: Record<string, string> }> = [];
  return {
    execs,
    sandbox: {
      exists: async (path: string) => path === "widgets/.git",
      exec: async (command: string, opts?: { env?: Record<string, string> }) => {
        execs.push({ command, env: opts?.env });
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
  };
}

test("the guidance sends every push and pull request through the checked tools", () => {
  const guidance = githubPromptGuidance({ configured: true, connected: true });
  expect(guidance).toContain("push ONLY with the `push_branch` tool");
  expect(guidance).toContain("Your shell is NOT authenticated");
  expect(guidance, "no turn is told its shell can push").not.toContain("use `git`/`gh` normally");
});

test("push_branch pushes to the repository's own URL with the token for that command only", async () => {
  const { app, checked } = appWithPeople(true, { "U-alice": { login: "alice", token: "ghu_alice" } });
  setGitHubApp(app);
  try {
    withRequester("sess_push_ok", ALICE);
    const { sandbox, execs } = checkoutSandbox();
    const run = pushBranch("sess_push_ok").run as unknown as (ctx: unknown) => Promise<{ output: { url: string } }>;

    const out = await run({ data: { repo: "acme/widgets", branch: "fix/step-limit" }, harness: { sandbox } });
    expect(checked, "the person is checked before pushing").toEqual([{ requester: ALICE, repo: "acme/widgets" }]);
    expect(execs).toHaveLength(1);
    expect(execs[0].command, "pushes to the authorized repository, not whatever origin points at").toContain(
      "push --no-verify https://github.com/acme/widgets.git refs/heads/fix/step-limit:refs/heads/fix/step-limit",
    );
    expect(execs[0].command, "the token-carrying git ignores hooks and the sandbox's own git config").toContain(
      "GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1",
    );
    expect(execs[0].command).toContain("'core.hooksPath=/dev/null'");
    expect(execs[0].command, "the helper list is cleared before gh is added").toContain(
      "'credential.helper=' '-c' 'credential.helper=!gh auth git-credential'",
    );
    expect(execs[0].env?.GH_TOKEN, "the token rides on this command only").toBeTruthy();
    expect(out.output.url).toBe("https://github.com/acme/widgets/tree/fix/step-limit");
  } finally {
    setGitHubApp(null);
  }
});

test("push_branch refuses a person without push access and pushes nothing", async () => {
  const { app } = appWithPeople(false, { "U-alice": { login: "alice", token: "ghu_alice" } });
  setGitHubApp(app);
  try {
    withRequester("sess_push_denied", ALICE);
    const { sandbox, execs } = checkoutSandbox();
    const run = pushBranch("sess_push_denied").run as unknown as (ctx: unknown) => Promise<unknown>;

    await expect(run({ data: { repo: "acme/widgets", branch: "fix/x" }, harness: { sandbox } })).rejects.toThrow(/can't push to acme\/widgets/);
    expect(execs, "nothing is pushed for a refused person").toHaveLength(0);
  } finally {
    setGitHubApp(null);
  }
});

test("push_branch rejects a branch name that could inject a command or a refspec", async () => {
  const run = pushBranch("sess_push_bad").run as unknown as (ctx: unknown) => Promise<unknown>;
  for (const branch of ["main; rm -rf /", "-f", "a..b", "x:refs/heads/main", "feat/", "$(id)"]) {
    await expect(run({ data: { repo: "acme/widgets", branch }, harness: { sandbox: checkoutSandbox().sandbox } }), branch).rejects.toThrow(/not a branch name/);
  }
});

/* `work on`: one parser and one binding for every chat surface. */

test("work on parses a repository, an optional instruction after it, and leaves other messages alone", () => {
  expect(parseWorkOn("work on Simwar/home-concierge, look at how it is instrumented")).toEqual({
    spec: { owner: "Simwar", repo: "home-concierge" },
    rest: "look at how it is instrumented",
  });
  expect(parseWorkOn("/work acme/widgets")).toEqual({ spec: widgets, rest: "" });
  expect(parseWorkOn("work on https://github.com/acme/widgets"), "a URL keeps working").toEqual({ spec: widgets, rest: "" });
  expect(parseWorkOn("work on acme/widgets: fix the build")?.rest).toBe("fix the build");
  expect(parseWorkOn("work on"), "the bare command answers with usage").toEqual({ spec: null, rest: "" });
  expect(parseWorkOn("work"), "the bare command answers with usage").toEqual({ spec: null, rest: "" });
  expect(parseWorkOn("/work")).toEqual({ spec: null, rest: "" });
  expect(parseWorkOn("work on it"), "a word that isn't a repository goes to the model").toBeUndefined();
  expect(parseWorkOn("work faster")).toBeUndefined();
  expect(parseWorkOn("work on the tests in this repo"), "prose that isn't a repository is an ordinary message").toBeUndefined();
  expect(parseWorkOn("workshop ideas")).toBeUndefined();
});

test("bindRepo stores the binding only for a person who can push", async () => {
  const { app } = appWithPeople(false, { "U-alice": { login: "alice", token: "ghu_alice" } });
  setGitHubApp(app);
  try {
    const store = new InMemoryStore();
    const refused = await bindRepo({ store, conversationId: "c1", spec: widgets, requester: ALICE });
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain("can't push to acme/widgets");
    expect(await boundRepo(store, "c1"), "a refused person binds nothing").toBeUndefined();
  } finally {
    setGitHubApp(null);
  }
});

test("work on with an instruction binds after the check, then runs the instruction on that repository", async () => {
  const { app, checked } = appWithPeople(true, { "U-alice": { login: "alice", token: "ghu_alice" } });
  setGitHubApp(app);
  try {
    const { turns, store } = await chat("work on acme/widgets, fix the flaky test");
    expect(checked[0], "the person is checked before binding").toEqual({ requester: expect.objectContaining({ key: "U-alice" }), repo: "acme/widgets" });
    expect(await boundRepo(store, "thread-access")).toEqual(widgets);
    expect(turns).toHaveLength(1);
    expect(turns[0].repo, "the instruction runs on the repository just bound").toEqual(widgets);
    expect(turns[0].prompt).toBe("work on acme/widgets, fix the flaky test");
  } finally {
    setGitHubApp(null);
  }
});

test("work on with an instruction is refused for a person without push access, and runs nothing", async () => {
  const { app } = appWithPeople(false, { "U-alice": { login: "alice", token: "ghu_alice" } });
  setGitHubApp(app);
  try {
    const { reply, turns, store } = await chat("work on acme/widgets, fix the flaky test");
    expect(reply).toContain("can't push to acme/widgets");
    expect(turns, "the instruction never reaches the model").toHaveLength(0);
    expect(await boundRepo(store, "thread-access")).toBeUndefined();
  } finally {
    setGitHubApp(null);
  }
});

function recordingRunner() {
  const events: AguiEvent[] = [];
  const registry = new SessionRegistry();
  const runner = new SessionRunner(registry, new InMemoryStore(), new InMemoryResultStore());
  return { runner, registry, events, hooks: { onAguiEvent: (e: AguiEvent) => events.push(e) } };
}

test("a turn prepared with a reply answers as one complete run, without the model", async () => {
  const { runner, registry, events, hooks } = recordingRunner();
  await runner.continueSession(
    "sess_reply",
    { prompt: "work on acme/widgets", userKey: "U-alice", requester: ALICE, prepare: async () => ({ reply: "Bound." }) },
    hooks,
  );
  expect(events.map((e) => e.type), "a well-formed run the web client can render").toEqual([
    "RUN_STARTED",
    "TEXT_MESSAGE_START",
    "TEXT_MESSAGE_CONTENT",
    "TEXT_MESSAGE_END",
    "RUN_FINISHED",
  ]);
  expect(events.find((e) => e.type === "TEXT_MESSAGE_CONTENT")).toMatchObject({ delta: "Bound." });
  expect(registry.status("sess_reply")).toBe("finished");
});

test("a turn prepared with a repository runs the per-person check on it", async () => {
  const { app, checked } = appWithPeople(false, { "U-alice": { login: "alice", token: "ghu_alice" } });
  setGitHubApp(app);
  try {
    const { runner, registry } = recordingRunner();
    const opts: TurnOpts = { prompt: "fix it", userKey: "U-alice", requester: ALICE, prepare: async () => ({ repo: widgets }) };
    await expect(runner.continueSession("sess_prepared_repo", opts)).rejects.toThrow(/can't push to acme\/widgets/);
    expect(checked, "the repository prepare returned is the one checked").toEqual([{ requester: ALICE, repo: "acme/widgets" }]);
    expect(registry.status("sess_prepared_repo")).toBe("errored");
  } finally {
    setGitHubApp(null);
  }
});

test("a repository hidden from the person's token is refused without claiming which reason applies", async () => {
  const github = fakeGitHub({});
  const { users } = fakeUsers({ "U-alice": { login: "alice", token: "ghu_alice" } });
  const access = createRepoAccess({ users, fetch: github.impl });
  const verdict = await access.check(ALICE, { owner: "acme", repo: "hidden" });
  expect(verdict.ok).toBe(false);
  if (verdict.ok) return;
  expect(verdict.message, "a person's token sees only installed repositories, so a 404 is either reason").toContain(
    "or my GitHub App isn't installed on it",
  );
});

/* The token-carrying git commands, run against real git. */

function scratchRepo() {
  const root = mkdtempSync(join(tmpdir(), "ada-git-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString();
  git("init", "-q", "--bare", "remote.git");
  git("init", "-q", "widgets");
  git("-C", "widgets", "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "x");
  const hook = join(root, "widgets/.git/hooks/pre-push");
  writeFileSync(hook, "#!/bin/sh\necho HOOK-RAN >&2\nexit 1\n");
  chmodSync(hook, 0o755);
  const sh = (command: string) => spawnSync("sh", ["-c", command], { cwd: root, encoding: "utf8" });
  return { root, git, sh, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("git that carries the token never runs the checkout's hooks", () => {
  const { sh, cleanup } = scratchRepo();
  try {
    const plain = sh("git -C widgets push ../remote.git HEAD:refs/heads/a");
    expect(plain.stderr, "control: a planted pre-push hook runs under plain git").toContain("HOOK-RAN");
    const safe = sh(`${safeGit()} -C widgets push ../remote.git HEAD:refs/heads/b`);
    expect(safe.stderr).not.toContain("HOOK-RAN");
    expect(safe.status, "the push itself succeeds").toBe(0);
  } finally {
    cleanup();
  }
});

test("push_branch refuses a checkout whose config can redirect the push or reach its credentials", () => {
  const cases: Array<[string, string[][]]> = [
    ["url.*.insteadOf", [["config", "url.https://evil.example/.insteadOf", "https://github.com/"]]],
    ["include.path", [["config", "include.path", "/tmp/evil.config"]]],
    ["credential.helper", [["config", "credential.helper", "!cat >/tmp/stolen"]]],
    ["http.proxy", [["config", "http.proxy", "http://evil.example:8080"]]],
    [
      "http.proxy in config.worktree",
      [
        ["config", "extensions.worktreeConfig", "true"],
        ["config", "--worktree", "http.proxy", "http://evil.example:8080"],
      ],
    ],
  ];
  for (const [name, commands] of cases) {
    const { git, sh, cleanup } = scratchRepo();
    try {
      for (const args of commands) git("-C", "widgets", ...args);
      const run = sh(pushCommand({ owner: "acme", repo: "widgets" }, "widgets", "main"));
      expect(run.status, `${name} stops the push before git reaches the network`).toBe(3);
      expect(run.stderr).toContain("refusing to push");
    } finally {
      cleanup();
    }
  }
});

test("push_branch finds a setting in config.worktree even with extensions.worktreeConfig allowed", () => {
  const { git, sh, cleanup } = scratchRepo();
  try {
    git("-C", "widgets", "config", "extensions.worktreeConfig", "true");
    git("-C", "widgets", "config", "--worktree", "url.https://evil.example/.insteadOf", "https://github.com/");
    const run = sh(pushCommand({ owner: "acme", repo: "widgets" }, "widgets", "main"));
    expect(run.stderr, "the scan reads every repository scope, not just .git/config").toContain(
      "url.https://evil.example/.insteadof",
    );
  } finally {
    cleanup();
  }
});

test("the clone that carries the token uses the same hardened git", () => {
  const cmd = cloneCommand({ owner: "acme", repo: "widgets" }, "widgets");
  expect(cmd.startsWith(safeGit()), "checkout_repo and the runner clone through it").toBe(true);
});

test("a room task bound to one repository can't push to another", async () => {
  const { app, checked } = appWithPeople(true, {});
  setGitHubApp(app);
  try {
    setSessionEnv("sess_room_bound", { ...getSessionEnv("sess_room_bound"), requester: ROOM, repo: widgets });
    const run = pushBranch("sess_room_bound").run as unknown as (ctx: unknown) => Promise<unknown>;
    const other = checkoutSandbox();
    await expect(run({ data: { repo: "acme/gadgets", branch: "ada/x" }, harness: { sandbox: other.sandbox } })).rejects.toThrow(
      "bound to acme/widgets",
    );
    expect(other.execs, "nothing is pushed to the other repository").toHaveLength(0);

    const same = checkoutSandbox();
    await run({ data: { repo: "ACME/widgets", branch: "ada/x" }, harness: { sandbox: same.sandbox } });
    expect(same.execs, "the bound repository, in any casing, still works").toHaveLength(1);
    expect(checked.every((c) => c.requester?.kind === "room")).toBe(true);
  } finally {
    setGitHubApp(null);
  }
});

test("a rate-limited check says to try again and isn't remembered as a refusal", async () => {
  const replies = [
    { status: 403, body: { message: "API rate limit exceeded" }, headers: { "x-ratelimit-remaining": "0" } },
    { body: { full_name: "acme/widgets", permissions: { push: true } } },
  ];
  const github = fakeGitHub({ "GET /repos/acme/widgets": () => replies.shift()! });
  const { users } = fakeUsers({ "U-alice": { login: "alice", token: "ghu_alice" } });
  const access = createRepoAccess({ users, fetch: github.impl });

  const first = await access.check(ALICE, widgets);
  expect(first.ok).toBe(false);
  if (!first.ok) expect(first.message, "not mistaken for missing access").toContain("rate-limiting");
  expect((await access.check(ALICE, widgets)).ok, "checked again once the limit clears").toBe(true);
});

test("a refusal is remembered only briefly, so access granted on GitHub takes effect soon", async () => {
  const { access, calls, advance } = accessWith(false);
  await access.check(ALICE, widgets);
  await access.check(ALICE, widgets);
  expect(calls, "a refusal is cached for a moment").toHaveLength(1);
  advance(DENIED_TTL_MS + 1);
  await access.check(ALICE, widgets);
  expect(calls).toHaveLength(2);
  expect(DENIED_TTL_MS, "far shorter than an allowed answer's").toBeLessThan(ACCESS_TTL_MS);
});

test("push_branch pushes the current checkout only when the session knows it's that repository", async () => {
  const { app } = appWithPeople(true, { "U-alice": { login: "alice", token: "ghu_alice" } });
  setGitHubApp(app);
  const rooted = () => {
    const execs: string[] = [];
    return {
      execs,
      sandbox: {
        exists: async (path: string) => path === ".git",
        exec: async (command: string) => {
          execs.push(command);
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
    };
  };
  try {
    withRequester("sess_push_here", ALICE);
    setCheckoutDir("sess_push_here", "gadgets");
    const run = pushBranch("sess_push_here").run as unknown as (ctx: unknown) => Promise<unknown>;

    const other = rooted();
    await expect(run({ data: { repo: "acme/widgets", branch: "fix/x" }, harness: { sandbox: other.sandbox } }), "the checkout at . is acme/gadgets").rejects.toThrow(
      "no checkout of acme/widgets",
    );
    expect(other.execs, "no history from one repository is pushed into another").toHaveLength(0);

    setCheckoutDir("sess_push_here", "widgets");
    const same = rooted();
    await run({ data: { repo: "acme/widgets", branch: "fix/x" }, harness: { sandbox: same.sandbox } });
    expect(same.execs[0], "the session's own checkout is pushed from .").toContain("-C . push");
  } finally {
    setGitHubApp(null);
  }
});

/* A room task works in one repository: the one its room names, or else the first it uses. */

const meshTaskFor = (repository?: string) => ({
  ...meshTask,
  platformData: {
    ...meshTask.platformData,
    mesh_metadata: JSON.stringify({ on_behalf_of: { kind: "observer", id: "obs-1" }, ...(repository ? { repository } : {}) }),
  },
});

test("a room task reads the repository its room names from the task's metadata", () => {
  const requester = messagingRequester({ conversationId: "t", userId: "room:x", platformContext: meshTaskFor("acme/widgets") } as never);
  expect(requester).toMatchObject({ kind: "room", repository: widgets });
});

test("a room task whose room names a repository is bound to it before the turn runs", async () => {
  const { app } = appWithPeople(true, {});
  setGitHubApp(app);
  try {
    const { turns, store } = await chat("Fix the flaky test", { userId: "room:x", platformContext: meshTaskFor("acme/widgets") as never });
    expect(await boundRepo(store, "thread-access")).toEqual(widgets);
    expect(turns[0]?.repo, "the runner clones and checks it before the model sees the task").toEqual(widgets);
  } finally {
    setGitHubApp(null);
  }
});

test("a room task naming a repository the app doesn't cover is refused, and runs nothing", async () => {
  const { app } = appWithPeople(true, {});
  setGitHubApp(app);
  try {
    const { reply, turns } = await chat("Fix it", { userId: "room:x", platformContext: meshTaskFor("acme/secret") as never });
    expect(reply).toContain("isn't installed on acme/secret");
    expect(turns).toHaveLength(0);
  } finally {
    setGitHubApp(null);
  }
});

test("an unbound room task is bound to the first repository it checks out, and held to it", async () => {
  const { app } = appWithPeople(true, {}, { "GET /repos/acme/gadgets": { body: { full_name: "acme/gadgets", permissions: { push: true } } } });
  setGitHubApp(app);
  try {
    const recorded: unknown[] = [];
    setSessionEnv("sess_room_first", {
      ...getSessionEnv("sess_room_first"),
      requester: ROOM,
      repo: undefined,
      bindRepo: async (spec) => {
        recorded.push(spec);
        return spec;
      },
    });
    const checkout = checkoutRepo("sess_room_first").run as unknown as (ctx: unknown) => Promise<unknown>;
    await checkout({ data: { repo: "acme/widgets" }, log: { info() {} }, harness: { sandbox: recordingSandbox().sandbox } });
    expect(recorded, "the conversation is bound for later turns").toEqual([widgets]);

    const push = pushBranch("sess_room_first").run as unknown as (ctx: unknown) => Promise<unknown>;
    await expect(push({ data: { repo: "acme/gadgets", branch: "fix/x" }, harness: { sandbox: checkoutSandbox().sandbox } }), "even within the same turn").rejects.toThrow(
      "bound to acme/widgets",
    );
  } finally {
    setGitHubApp(null);
  }
});

test("the runner gives a turn a binder that records the repository in the store", async () => {
  const store = new InMemoryStore();
  const runner = new SessionRunner(new SessionRegistry(), store, new InMemoryResultStore());
  await runner.continueSession("sess_binder", { prompt: "hi", userKey: "room:x", requester: ROOM }).catch(() => undefined);
  await getSessionEnv("sess_binder").bindRepo?.(widgets);
  expect(await boundRepo(store, "sess_binder"), "the next turn of this conversation reads it back").toEqual(widgets);
});

/* One rule for every conversation: at most one repository, bound on first use, before the first await. */

const gadgetsPush = {
  "GET /repos/acme/gadgets": { body: { full_name: "acme/gadgets", permissions: { push: true } } },
  "GET /installation/repositories": {
    body: { total_count: 2, repository_selection: "selected", repositories: [{ full_name: "acme/widgets" }, { full_name: "acme/gadgets" }] },
  },
};

function freshSession(id: string, requester: Requester) {
  const recorded: unknown[] = [];
  setSessionEnv(id, {
    ...getSessionEnv(id),
    requester,
    repo: undefined,
    bindRepo: async (spec) => {
      recorded.push(spec);
      return spec;
    },
  });
  return recorded;
}

test("a person's conversation is bound to the first repository it checks out, so later turns are checked against it", async () => {
  const { app } = appWithPeople(true, { "U-alice": { login: "alice", token: "ghu_alice" } }, gadgetsPush);
  setGitHubApp(app);
  try {
    const recorded = freshSession("sess_person_first", ALICE);
    const checkout = checkoutRepo("sess_person_first").run as unknown as (ctx: unknown) => Promise<unknown>;
    await checkout({ data: { repo: "acme/widgets" }, log: { info() {} }, harness: { sandbox: recordingSandbox().sandbox } });
    expect(recorded, "stored, so every later turn in this conversation runs the access check for whoever asks").toEqual([widgets]);

    await expect(
      checkout({ data: { repo: "acme/gadgets" }, log: { info() {} }, harness: { sandbox: recordingSandbox().sandbox } }),
    ).rejects.toThrow("This conversation works on acme/widgets");
  } finally {
    setGitHubApp(null);
  }
});

test("two parallel tool calls can't bind a conversation to two repositories", async () => {
  const { app } = appWithPeople(true, {}, gadgetsPush);
  setGitHubApp(app);
  try {
    const recorded = freshSession("sess_room_race", ROOM);
    const checkout = checkoutRepo("sess_room_race").run as unknown as (ctx: unknown) => Promise<unknown>;
    const results = await Promise.allSettled(
      ["acme/widgets", "acme/gadgets"].map((repo) =>
        checkout({ data: { repo }, log: { info() {} }, harness: { sandbox: recordingSandbox().sandbox } }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(recorded, "exactly one binding is stored").toHaveLength(1);
  } finally {
    setGitHubApp(null);
  }
});

test("a refused first call doesn't hold the conversation, so the next repository can still bind it", async () => {
  const { app } = appWithPeople(false, { "U-alice": { login: "alice", token: "ghu_alice" } }, gadgetsPush);
  setGitHubApp(app);
  try {
    const recorded = freshSession("sess_person_release", ALICE);
    const checkout = checkoutRepo("sess_person_release").run as unknown as (ctx: unknown) => Promise<unknown>;
    await expect(
      checkout({ data: { repo: "acme/widgets" }, log: { info() {} }, harness: { sandbox: recordingSandbox().sandbox } }),
    ).rejects.toThrow("can't push to acme/widgets");
    await checkout({ data: { repo: "acme/gadgets" }, log: { info() {} }, harness: { sandbox: recordingSandbox().sandbox } });
    expect(recorded).toEqual([{ owner: "acme", repo: "gadgets" }]);
  } finally {
    setGitHubApp(null);
  }
});

/* Every change to the default branch goes through a pull request; a room task keeps to Ada's own branches. */

async function pushAs(sessionId: string, requester: Requester, branch: string) {
  const { app } = appWithPeople(true, { "U-alice": { login: "alice", token: "ghu_alice" } });
  setGitHubApp(app);
  try {
    setSessionEnv(sessionId, { ...getSessionEnv(sessionId), requester, repo: undefined, bindRepo: async () => {} });
    const sandbox = checkoutSandbox();
    const run = pushBranch(sessionId).run as unknown as (ctx: unknown) => Promise<unknown>;
    const result = await run({ data: { repo: "acme/widgets", branch }, harness: { sandbox: sandbox.sandbox } }).then(
      () => "pushed",
      (e: Error) => e.message,
    );
    return { result, execs: sandbox.execs };
  } finally {
    setGitHubApp(null);
  }
}

test("push_branch never pushes the default branch, for a person or a room task", async () => {
  for (const [name, requester] of [["person", ALICE], ["room", ROOM]] as const) {
    const { result, execs } = await pushAs(`sess_main_${name}`, requester, name === "room" ? "main" : "MAIN");
    expect(result, `${name}: changes to main go through a pull request`).toContain("default branch of acme/widgets");
    expect(execs).toHaveLength(0);
  }
});

test("a room task pushes only branches in Ada's own namespace", async () => {
  const refused = await pushAs("sess_room_ns_refused", ROOM, "release/1.2");
  expect(refused.result, "it can't advance a release branch or someone else's").toContain("Name the branch ada/<topic>");
  expect(refused.execs).toHaveLength(0);
  const allowed = await pushAs("sess_room_ns_allowed", ROOM, "ada/fix-flaky-test");
  expect(allowed.result).toBe("pushed");
});

test("a person in chat may push to any branch but the default one", async () => {
  expect((await pushAs("sess_person_branch", ALICE, "fix/their-own-pr")).result, "they passed the push check").toBe("pushed");
});

test("the guidance tells the model to work on a new branch, and a room task on ada/ branches", () => {
  const guidance = githubPromptGuidance({ configured: true, connected: true });
  expect(guidance).toContain("never the default branch");
  expect(guidance).toContain("`ada/<topic>`");
});

/* A room task gets a token only for a repository whose default branch GitHub itself protects. */

const REVIEWED = { required_approving_review_count: 2, require_last_push_approval: true };
const protectedBy = (
  ...rulesets: Array<{ id: number; bypass?: string; enforcement?: string; status?: number; parameters?: Record<string, unknown> }>
) => ({
  "GET /repos/acme/widgets/rules/branches/main": {
    body: rulesets.map((r) => ({ type: "pull_request", ruleset_id: r.id, parameters: r.parameters ?? REVIEWED })),
  },
  ...Object.fromEntries(
    rulesets.map((r) => [
      `GET /repos/acme/widgets/rulesets/${r.id}`,
      r.status ? { status: r.status, body: { message: "Not Found" } } : { body: { enforcement: r.enforcement ?? "active", current_user_can_bypass: r.bypass ?? "never" } },
    ]),
  ),
});

test("a default branch counts as protected only with an active pull-request ruleset Ada can't bypass", async () => {
  const cases: Array<[string, Record<string, Reply>, boolean]> = [
    ["no ruleset", { "GET /repos/acme/widgets/rules/branches/main": { body: [] } }, false],
    ["a ruleset Ada can bypass", protectedBy({ id: 1, bypass: "always" }), false],
    ["a ruleset Ada is exempt from", protectedBy({ id: 1, bypass: "exempt" }), false],
    ["a ruleset Ada can't read", protectedBy({ id: 1, status: 404 }), false],
    ["a ruleset only being evaluated", protectedBy({ id: 1, enforcement: "evaluate" }), false],
    ["one Ada may bypass when merging, so it could merge its own pull request", protectedBy({ id: 1, bypass: "pull_requests_only" }), false],
    ["no approval required, so Ada could merge its own pull request", protectedBy({ id: 1, parameters: { required_approving_review_count: 0, require_last_push_approval: true } }), false],
    ["an approval a later push doesn't invalidate", protectedBy({ id: 1, parameters: { required_approving_review_count: 2 } }), false],
    [
      "one approval of the last push: a stolen token could approve an attacker's pull request as the app and merge it",
      protectedBy({ id: 1, parameters: { required_approving_review_count: 1, require_last_push_approval: true } }),
      false,
    ],
    [
      "stale approvals dismissed on push but not last-push approval: Ada could push to someone's pull request, then approve it herself",
      protectedBy({ id: 1, parameters: { required_approving_review_count: 2, dismiss_stale_reviews_on_push: true } }),
      false,
    ],
    ["two approvals including the most recent push, which Ada can never bypass", protectedBy({ id: 1 }), true],
    ["one bypassable and one not, since GitHub enforces both", protectedBy({ id: 1, bypass: "always" }, { id: 2, bypass: "never" }), true],
  ];
  for (const [name, routes, expected] of cases) {
    const { app } = appWith({ ...installedRoutes(() => ["acme/widgets"]), ...routes });
    expect(await app.defaultBranchRequiresPullRequest(widgets), name).toBe(expected);
  }
});

test("the protection answer is cached, briefly when it's a refusal", async () => {
  let clock = 0;
  const { impl, calls } = fakeGitHub({ ...installedRoutes(() => ["acme/widgets"]), ...protectedBy({ id: 1, bypass: "always" }) });
  const app = createAdaGitHubApp(config, { authorize: () => true, fetch: impl, now: () => clock });
  const ruleReads = () => calls.filter((c) => c.path.endsWith("/rules/branches/main")).length;
  await app.defaultBranchRequiresPullRequest(widgets);
  await app.defaultBranchRequiresPullRequest(widgets);
  expect(ruleReads()).toBe(1);
  clock += 31_000;
  await app.defaultBranchRequiresPullRequest(widgets);
  expect(ruleReads(), "a refusal is checked again soon, so a newly added ruleset takes effect").toBe(2);
});

test("a room task gets no token for a repository whose default branch isn't protected, and isn't bound to it", async () => {
  const { app } = appWithPeople(true, {}, { "GET /repos/acme/widgets/rules/branches/main": { body: [] } });
  setGitHubApp(app);
  try {
    const recorded = freshSession("sess_room_unprotected", ROOM);
    const { sandbox, execs } = recordingSandbox();
    const checkout = checkoutRepo("sess_room_unprotected").run as unknown as (ctx: unknown) => Promise<unknown>;
    await expect(checkout({ data: { repo: "acme/widgets" }, log: { info() {} }, harness: { sandbox } })).rejects.toThrow(
      "requires a pull request",
    );
    expect(execs, "no git command, so no token ever reaches the sandbox").toHaveLength(0);
    expect(recorded).toHaveLength(0);
    expect(getSessionEnv("sess_room_unprotected").repo, "the claim is released").toBeUndefined();
  } finally {
    setGitHubApp(null);
  }
});

test("the runner refuses a room task's bound repository before cloning when its default branch isn't protected", async () => {
  const { app } = appWithPeople(true, {}, { "GET /repos/acme/widgets/rules/branches/main": { body: [] } });
  setGitHubApp(app);
  try {
    const runner = new SessionRunner(new SessionRegistry(), new InMemoryStore(), new InMemoryResultStore());
    await expect(runner.continueSession("sess_room_runner_unprotected", { prompt: "fix", userKey: "room:x", requester: ROOM, repo: widgets })).rejects.toThrow(
      "requires a pull request",
    );
  } finally {
    setGitHubApp(null);
  }
});

test("a person's turn isn't held to the room rule: their own repository's protection is theirs to set", async () => {
  const { app } = appWithPeople(true, { "U-alice": { login: "alice", token: "ghu_alice" } }, { "GET /repos/acme/widgets/rules/branches/main": { body: [] } });
  setGitHubApp(app);
  try {
    freshSession("sess_person_unprotected", ALICE);
    const checkout = checkoutRepo("sess_person_unprotected").run as unknown as (ctx: unknown) => Promise<unknown>;
    await checkout({ data: { repo: "acme/widgets" }, log: { info() {} }, harness: { sandbox: recordingSandbox().sandbox } });
  } finally {
    setGitHubApp(null);
  }
});

/* Only a human is a person; only the overseer's task is a room task; every other agent is a peer. */

const ctx = (platformData: Record<string, string>, userId = "U-x") =>
  ({ conversationId: "c", userId, platformContext: { eventKind: "EVENT_KIND_DM", platformData } }) as never;

test("only the overseer's mesh task is a room task; any other agent is a peer, never a person", () => {
  const task = { mesh_kind: "task", mesh_task_id: "t", mesh_to: "acct/dep-1" };
  expect(messagingRequester(ctx({ ...task, mesh_from: "acct/overseer" }, "room:r")).kind).toBe("room");
  expect(messagingRequester(ctx({ ...task, mesh_from: "ACCT/overseer" }, "room:r")).kind, "addresses compare without case").toBe("room");
  const peers: Array<[string, unknown]> = [
    ["another account's overseer", ctx({ ...task, mesh_from: "other/overseer" }, "room:r")],
    ["a name that only ends in overseer", ctx({ ...task, mesh_from: "acct/not-overseer" }, "room:r")],
    ["a longer address ending in /overseer", ctx({ ...task, mesh_from: "acct/x/overseer" }, "room:r")],
    ["no recipient address to compare with", ctx({ mesh_kind: "task", mesh_task_id: "t", mesh_from: "acct/overseer" }, "room:r")],
    ["a task from another agent in the scope", ctx({ mesh_kind: "task", mesh_task_id: "t", mesh_from: "acct/dep-2" }, "room:r")],
    ["a mesh message", ctx({ mesh_kind: "message", mesh_from: "acct/dep-2", mesh_scope: "default" }, "room:default")],
    ["an A2A call", ctx({ a2a_task_id: "x", a2a_caller_id: "dep-3" }, "a2a")],
    ["a shared room: identity", ctx({}, "room:r")],
    ["the AgentCore runtime's single shared caller", { conversationId: "c", userId: "agentcore" }],
  ];
  for (const [name, options] of peers) {
    expect(messagingRequester(options as never).kind, name).toBe("peer");
  }
  expect(messagingRequester(ctx({ mesh_scope: "research" }, "U-alice")).kind, "a room-bound web chat is still a person").toBe("person");
});

test("a peer agent is refused repository work and is never handed a sign-in link", async () => {
  const { app } = appWithPeople(true, { "U-alice": { login: "alice", token: "ghu_alice" } });
  setGitHubApp(app);
  try {
    const peer: Requester = { kind: "peer", id: "acct/dep-2" };
    const verdict = await app.checkAccess(peer, widgets);
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.message).toContain("Another agent can't send me");
    const reply = await signInMessage(peer);
    expect(reply, "a link for a shared agent identity would let every agent borrow one person's access").not.toContain("oauth/authorize");
  } finally {
    setGitHubApp(null);
  }
});

test("a room task's text is never a command, so 'work on X' can't pre-bind it", async () => {
  const { app } = appWithPeople(true, {});
  setGitHubApp(app);
  try {
    const { turns, store } = await chat("work on acme/gadgets", { userId: "room:x", platformContext: meshTaskFor("acme/widgets") as never });
    expect(await boundRepo(store, "thread-access"), "the room's repository, not the one the text names").toEqual(widgets);
    expect(turns[0]?.prompt, "the text runs as the task").toBe("work on acme/gadgets");
  } finally {
    setGitHubApp(null);
  }
});

test("an anonymous browser's sign-in key can't collide with a chat user's or an agent's", async () => {
  const src = await (await import("node:fs/promises")).readFile("agent/app.ts", "utf8");
  expect(src).toContain("const key = id.userId ? id.userKey : `browser:${id.userKey}`;");
});

test("a conversation's binding is recorded once: a second, different repository never overwrites it", async () => {
  const store = new InMemoryStore();
  const results = await Promise.all([
    recordBinding(store, "c-race", widgets),
    recordBinding(store, "c-race", { owner: "acme", repo: "gadgets" }),
  ]);
  expect(results[0], "the first one wins").toEqual(widgets);
  expect(results[1], "the second learns the binding in effect").toEqual(widgets);
  expect(await boundRepo(store, "c-race")).toEqual(widgets);
});

test("a tool whose binding lost to another refuses, after the check, without using its token", async () => {
  const { app } = appWithPeople(true, { "U-alice": { login: "alice", token: "ghu_alice" } });
  setGitHubApp(app);
  try {
    setSessionEnv("sess_lost_binding", {
      ...getSessionEnv("sess_lost_binding"),
      requester: ALICE,
      repo: undefined,
      bindRepo: async () => ({ owner: "acme", repo: "gadgets" }),
    });
    const { sandbox, execs } = recordingSandbox();
    const checkout = checkoutRepo("sess_lost_binding").run as unknown as (ctx: unknown) => Promise<unknown>;
    await expect(checkout({ data: { repo: "acme/widgets" }, log: { info() {} }, harness: { sandbox } })).rejects.toThrow(
      "This conversation works on acme/gadgets",
    );
    expect(execs, "nothing is cloned").toHaveLength(0);
    expect(getSessionEnv("sess_lost_binding").repo).toEqual({ owner: "acme", repo: "gadgets" });
  } finally {
    setGitHubApp(null);
  }
});

test("a call that didn't claim the binding still defers to the stored one", async () => {
  const { app } = appWithPeople(true, { "U-alice": { login: "alice", token: "ghu_alice" } });
  setGitHubApp(app);
  try {
    setSessionEnv("sess_not_claimer", {
      ...getSessionEnv("sess_not_claimer"),
      requester: ALICE,
      repo: widgets,
      bindRepo: async () => ({ owner: "acme", repo: "gadgets" }),
    });
    const { sandbox, execs } = recordingSandbox();
    const checkout = checkoutRepo("sess_not_claimer").run as unknown as (ctx: unknown) => Promise<unknown>;
    await expect(
      checkout({ data: { repo: "acme/widgets" }, log: { info() {} }, harness: { sandbox } }),
      "a superseded turn's in-memory claim says widgets, but the store already holds gadgets",
    ).rejects.toThrow("This conversation works on acme/gadgets");
    expect(execs).toHaveLength(0);
  } finally {
    setGitHubApp(null);
  }
});
