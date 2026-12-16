/** A person signing in to GitHub through Ada's app, from any chat surface or tool. */

import { getGitHubApp } from "./github-app.ts";
import { SIGN_IN_DIRECTIVE, type Requester } from "./repo-access.ts";

const DIRECTIVES = new Set(["connect-github", "connect github", SIGN_IN_DIRECTIVE, "sign in"]);

/** Whether a whole message asks to sign in, e.g. `sign in github` or `/connect-github`. */
export function isSignInDirective(text: string): boolean {
  return DIRECTIVES.has(text.trim().toLowerCase().replace(/^\//, ""));
}

const WHY =
  "I work on GitHub as my own app. Signing in only lets me check you can push to a repository before I work on it.";

/** The reply to a sign-in request: who they're signed in as, or a link sent only where they alone see it. */
export async function signInMessage(requester: Requester | undefined): Promise<string> {
  const github = getGitHubApp();
  if (!github) return "GitHub isn't set up on this agent yet, so there's nothing to sign in to.";
  if (!requester) return "I can't tell who's asking, so I can't make a sign-in link.";
  if (requester.kind === "room") return "A room task doesn't need a GitHub sign-in.";
  if (requester.kind === "peer") return "Agents don't sign in to GitHub through me. A person signs in in their own chat with me.";
  try {
    const user = await github.sdk.users.get(requester.key);
    if (user) return `You're signed in to GitHub as ${user.login}. ${WHY}`;
    if (!requester.private) {
      return `Send me \`${SIGN_IN_DIRECTIVE}\` in a direct message. A sign-in link posted here would be visible to everyone.`;
    }
    const url = await github.sdk.users.signInUrl(requester.key, { label: requester.label });
    const hint = await github.chatSignInHint();
    return `${WHY} Sign in here (the link works once, for 10 minutes): ${url}${hint ? `\n\n${hint}` : ""}`;
  } catch (err) {
    return `GitHub sign-in isn't available on this agent: ${(err as Error).message}`;
  }
}
