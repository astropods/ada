/**
 * Ada's application tools — the capabilities that aren't just "a shell".
 *
 * The file and shell verbs (`read`/`write`/`edit`/`bash`/`grep`/`glob`) come
 * free from `useSandbox()`, so this module only carries work that needs a
 * credential or a server-side decision the model must not make itself.
 *
 * Security note (the reason `checkout_repo` exists at all): the model could
 * `bash git clone` on its own, but then the clone URL — and therefore the host
 * a credential helper would answer to — is model-controlled. Here the model
 * supplies only `owner/repo`; Ada resolves the token and the host. That follows
 * Flue's guidance that the APPLICATION, not the model, decides which repository
 * and which credential a tool may use.
 */

import { defineTool } from "@flue/runtime";
import * as v from "valibot";
import { cloneCommand, parseRepoSpec, pushCommand } from "../session/repo.ts";
import { getCheckoutDir, getSessionEnv, setCheckoutDir, setSessionEnv } from "./session-env.ts";
import { getGitHubApp, roomProtectionRefusal, SETUP_PATH, type AdaGitHubApp } from "../auth/github-app.ts";
import { attribution, withAttribution, type AccessVerdict, type Requester } from "../auth/repo-access.ts";
import { signInMessage } from "../auth/sign-in.ts";
import type { RepoSpec } from "../session/repo.ts";
import { resolveBaseUrl } from "../auth/base-url.ts";
import { readRepoRules, renderRules, sandboxExec } from "./repo-rules.ts";

/** The app, the repository and its token, once the person asking may push to it. */
async function authorizedRepo(
  instanceId: string,
  repo: string,
): Promise<{ github: AdaGitHubApp; spec: RepoSpec; token: string; login?: string }> {
  const asked = parseRepoSpec(repo);
  if (!asked) {
    throw new Error(`"${repo}" is not a valid repository. Use the form owner/repo.`);
  }
  const github = getGitHubApp();
  if (!github) {
    throw new Error(
      "GitHub isn't set up on this agent, so repositories are unreachable. " +
        `An admin sets up Ada's GitHub App at ${resolveBaseUrl()}${SETUP_PATH}.`,
    );
  }
  const env = getSessionEnv(instanceId);
  const bound = env.repo;
  const same = (a: RepoSpec, b: RepoSpec) => `${a.owner}/${a.repo}`.toLowerCase() === `${b.owner}/${b.repo}`.toLowerCase();
  const spec = bound && same(bound, asked) ? bound : asked;
  if (bound && !same(bound, spec)) {
    throw new Error(
      env.requester?.kind === "room"
        ? `This room task is bound to ${bound.owner}/${bound.repo}, so I won't work on ${spec.owner}/${spec.repo} in it.`
        : `This conversation works on ${bound.owner}/${bound.repo}. Start a new one to work on ${spec.owner}/${spec.repo}.`,
    );
  }
  // Claimed before the first await, so a parallel call for another repository sees it and is refused.
  if (!bound) setSessionEnv(instanceId, { ...env, repo: spec });
  let access: AccessVerdict;
  let token: string;
  try {
    access = await github.checkAccess(env.requester, spec);
    if (!access.ok) throw new Error(access.message);
    token = await github.tokenFor(spec);
    if (env.requester?.kind === "room" && !(await github.defaultBranchRequiresPullRequest(spec))) {
      throw new Error(roomProtectionRefusal(spec));
    }
  } catch (err) {
    if (!bound) setSessionEnv(instanceId, { ...getSessionEnv(instanceId), repo: undefined });
    throw err;
  }
  {
    // Every call, not only the one that claimed: the stored binding is the authority.
    const effective = (await env.bindRepo?.(spec)) ?? spec;
    if (!same(effective, spec)) {
      setSessionEnv(instanceId, { ...getSessionEnv(instanceId), repo: effective });
      throw new Error(
        env.requester?.kind === "room"
          ? `This room task is bound to ${effective.owner}/${effective.repo}, so I won't work on ${spec.owner}/${spec.repo} in it.`
          : `This conversation works on ${effective.owner}/${effective.repo}. Start a new one to work on ${spec.owner}/${spec.repo}.`,
      );
    }
  }
  return { github, spec, token, login: access.login };
}

/**
 * Clone (or reuse) a GitHub repository with the GitHub App's installation
 * token, and hand back the project's own conventions along with it. A
 * repository the installation doesn't cover fails with how to add it.
 */
export function checkoutRepo(instanceId: string) {
  return defineTool({
    name: "checkout_repo",
    description:
      "Clone a GitHub repository into the working directory so you can read and edit it. " +
      "Reuses the existing checkout if it is already present (work in progress is preserved). " +
      "Also returns the repository's own conventions, which you must follow. " +
      "Takes owner/repo — you never supply a URL or a credential.",
    input: v.object({
      repo: v.pipe(
        v.string(),
        v.description("The repository as owner/repo, e.g. astropods/ada."),
      ),
    }),
    output: v.object({
      dir: v.string(),
      cloned: v.boolean(),
      conventions: v.optional(v.string()),
    }),
    // Harness access so the clone runs in the agent's OWN sandbox — the same
    // filesystem its shell and file tools see. Branching on local-vs-remote
    // here is what previously put a clone in the control-plane container that
    // the agent could never reach.
    harness: true,
    async run({ data, log, harness }) {
      const { github, spec, token } = await authorizedRepo(instanceId, data.repo);

      const sandbox = harness.sandbox;
      const dir = spec.repo;
      const cloned = !(await sandbox.exists(`${dir}/.git`));
      if (cloned) {
        log.info(`Cloning ${spec.owner}/${spec.repo}…`);
        // owner/repo have been through parseRepoSpec, whose pattern excludes
        // every shell metacharacter — they are safe to interpolate here.
        const result = await sandbox.exec(cloneCommand(spec, dir), {
          env: { GH_TOKEN: token, GITHUB_TOKEN: token },
          timeoutMs: 10 * 60 * 1000,
        });
        if (result.exitCode !== 0) {
          throw new Error(`clone failed: ${(result.stderr || result.stdout).trim().slice(0, 300)}`);
        }
      } else {
        log.info(`Reusing existing checkout at ${dir}`);
      }

      // Surface the project's conventions HERE, with the clone.
      //
      // The start-of-turn hook cannot help a repository that does not exist
      // yet: on a first turn the workspace is empty, the agent clones
      // mid-turn, and it would otherwise branch, commit and open a pull
      // request without ever having read the rules. That is exactly how a PR
      // shipped with no changelog entry against a repo whose `agents.md`
      // requires one. Flue's own AGENTS.md discovery has the same blind spot,
      // for the same reason — it reads at submission start.
      const rules = await readRepoRules(sandboxExec(sandbox));
      const conventions = renderRules(rules);
      if (conventions) {
        log.info(`Read repository conventions: ${rules.map((r) => r.path).join(", ")}`);
      }

      // Root the NEXT turn inside the checkout, so Flue's own workspace
      // discovery sees the repo rather than the directory it sits in.
      setCheckoutDir(instanceId, dir);
      return { output: { dir, cloned, conventions } };
    },
  });
}

/** A GitHub sign-in link for the person asking, or who they're already signed in as. */
export function githubSignIn(instanceId: string) {
  return defineTool({
    name: "github_sign_in",
    description:
      "Get a GitHub sign-in link for the person asking, or who they're already signed in as. Use it when they ask to sign in, " +
      "connect or link GitHub, or when another tool says they must sign in. Pass the message on as it is.",
    input: v.object({}),
    output: v.object({ message: v.string() }),
    async run() {
      return { output: { message: await signInMessage(getSessionEnv(instanceId).requester) } };
    },
  });
}

export const ROOM_BRANCH_PREFIX = "ada/";

/**
 * Why a branch may not be pushed, or null. Changes to the default branch go
 * through a pull request; a room task, which no person was checked for, keeps
 * to Ada's own branches so it can't advance anyone else's.
 */
async function branchRefusal(github: AdaGitHubApp, spec: RepoSpec, branch: string, requester: Requester | undefined): Promise<string | null> {
  const main = await github.defaultBranch(spec);
  if (branch.toLowerCase() === main.toLowerCase()) {
    return `I don't push to ${main}, the default branch of ${spec.owner}/${spec.repo}. Push a new branch and open a pull request instead.`;
  }
  if (requester?.kind === "room" && !branch.startsWith(ROOM_BRANCH_PREFIX)) {
    return `A room task pushes only its own branches. Name the branch ${ROOM_BRANCH_PREFIX}<topic>, such as ${ROOM_BRANCH_PREFIX}${branch.replace(/^.*\//, "")}.`;
  }
  return null;
}

const BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._\/-]{1,200}(?<![./])$/;

/**
 * Push a branch as the app, after checking the person asking may push to the
 * repository. It pushes to the repository's own URL, not `origin`.
 */
export function pushBranch(instanceId: string) {
  return defineTool({
    name: "push_branch",
    description:
      "Push a local branch of a checked-out repository to GitHub, for a pull request. Use this instead of `git push`. " +
      "It checks that the person asking can push, never pushes the repository's default branch, and for a room task " +
      `pushes only branches named ${ROOM_BRANCH_PREFIX}<topic>.`,
    input: v.object({
      repo: v.pipe(v.string(), v.description("The repository as owner/repo.")),
      branch: v.pipe(v.string(), v.description("The local branch to push.")),
    }),
    output: v.object({ branch: v.string(), url: v.string() }),
    harness: true,
    async run({ data, harness }) {
      if (!BRANCH.test(data.branch)) throw new Error(`"${data.branch}" is not a branch name I can push.`);
      // Read before authorizedRepo claims the repository: only a binding the turn started with was cloned at `.`.
      const startedOn = getSessionEnv(instanceId).repo;
      const { github, spec, token } = await authorizedRepo(instanceId, data.repo);
      const refusal = await branchRefusal(github, spec, data.branch, getSessionEnv(instanceId).requester);
      if (refusal) throw new Error(refusal);
      const sandbox = harness.sandbox;
      const here =
        getCheckoutDir(instanceId)?.toLowerCase() === spec.repo.toLowerCase() ||
        `${startedOn?.owner}/${startedOn?.repo}`.toLowerCase() === `${spec.owner}/${spec.repo}`.toLowerCase();
      const dir = (await sandbox.exists(`${spec.repo}/.git`))
        ? spec.repo
        : here && (await sandbox.exists(".git"))
          ? "."
          : null;
      if (!dir) throw new Error(`There's no checkout of ${spec.owner}/${spec.repo}. Clone it with checkout_repo first.`);
      // owner, repo and branch are validated above, so they hold no shell metacharacters.
      const result = await sandbox.exec(pushCommand(spec, dir, data.branch), {
        env: { GH_TOKEN: token, GITHUB_TOKEN: token },
        timeoutMs: 5 * 60 * 1000,
      });
      if (result.exitCode !== 0) {
        throw new Error(`push failed: ${(result.stderr || result.stdout).trim().slice(0, 300)}`);
      }
      return { output: { branch: data.branch, url: `https://github.com/${spec.owner}/${spec.repo}/tree/${data.branch}` } };
    },
  });
}

/**
 * Open a pull request as the app, after checking the person asking may push to
 * the repository. The body ends with who asked for it.
 */
export function openPullRequest(instanceId: string) {
  return defineTool({
    name: "open_pull_request",
    description:
      "Open a pull request on GitHub from a branch you have already pushed. " +
      "Use this instead of `gh pr create`. It credits the person who asked at the end of the body.",
    input: v.object({
      repo: v.pipe(v.string(), v.description("The repository as owner/repo.")),
      head: v.pipe(v.string(), v.description("The pushed branch with your changes.")),
      base: v.optional(v.pipe(v.string(), v.description("The branch to merge into. Defaults to the repository's default branch."))),
      title: v.string(),
      body: v.string(),
      draft: v.optional(v.boolean()),
    }),
    output: v.object({ number: v.number(), url: v.string() }),
    async run({ data }) {
      const { github, spec, login } = await authorizedRepo(instanceId, data.repo);
      const body = withAttribution(data.body, attribution(getSessionEnv(instanceId).requester, login));
      const pr = await github.createPullRequest(spec, {
        head: data.head,
        base: data.base,
        title: data.title,
        body,
        draft: data.draft,
      });
      return { output: pr };
    },
  });
}
