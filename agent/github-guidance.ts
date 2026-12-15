/**
 * System-prompt guidance so the model uses Ada's GitHub App instead of
 * improvising credential advice such as `gh auth login` or a pasted token.
 */

import type { AppSummary } from "./auth/github-app.ts";

export function githubPromptGuidance(opts: {
  configured: boolean;
  connected: boolean;
  app?: AppSummary;
}): string {
  const base =
    "GitHub access on this agent (called Ada) is managed for the user. " +
    "NEVER ask the user to paste a Personal Access Token, never run `gh auth login`, " +
    "never tell them to set GH_TOKEN, and never accept a token pasted into the conversation. " +
    "Ada works on GitHub as its own GitHub App, not as the person asking. " +
    "People sign in to GitHub once, only so Ada can check they can push to a repository before she works in it; " +
    "signing in never gives Ada their access. When someone asks to sign in, connect or link GitHub, or for a sign-in link, " +
    "call the `github_sign_in` tool and pass its message on as it is. Never tell them signing in isn't needed.";
  const owner = opts.app?.owner ?? "the organization it is installed on";
  const installUrl = opts.app?.installUrl ?? "the GitHub App's installation page";
  if (!opts.configured) {
    return (
      base +
      " GitHub is not set up on this agent yet. An administrator sets up Ada's GitHub App first. " +
      "If the task needs GitHub, tell the user it isn't available yet rather than suggesting any manual auth."
    );
  }
  if (!opts.connected) {
    return (
      base +
      ` Ada's GitHub App is not installed on ${owner} yet, so \`git\`/\`gh\` are unauthenticated. ` +
      `If the task needs GitHub, tell the user that an admin finishes setup at ` +
      `${opts.app?.setupUrl ?? installUrl}. Do not attempt any other authentication method.`
    );
  }
  const bot = opts.app?.slug ? `${opts.app.slug}[bot]` : "the app's bot account";
  return (
    base +
    ` Ada's GitHub App is installed, and commits, pushes, pull requests and comments show as ${bot}. ` +
    "Your shell is NOT authenticated to GitHub: clone with `checkout_repo`, commit locally with `git`, push ONLY with the " +
    "`push_branch` tool, and open pull requests ONLY with the `open_pull_request` tool, never `git push` or `gh pr create`. " +
    "Work on a new branch, never the default branch: `push_branch` refuses the default branch, and in a room task it " +
    "pushes only branches named `ada/<topic>`. " +
    "Each checks that the person asking can push to the repository, and `open_pull_request` credits them in the body. " +
    "Public repositories stay readable with plain `git` and `gh`. " +
    "If `checkout_repo`, `push_branch` or `open_pull_request` asks the person to sign in or says they can't push, " +
    "pass that message on as it is and stop. Do not work around it. " +
    `Your access is limited to the repositories in ${owner} that the app is INSTALLED on. ` +
    "Do NOT fork: the app can't create forks. " +
    "If `checkout_repo` says the app isn't installed on a repository, do NOT retry, fork, or suggest a PAT. " +
    `Tell the user that the app needs installing on that repository by an owner of ${owner}, at ${installUrl}. ` +
    "Signing in doesn't fix this: the app itself needs installing."
  );
}
