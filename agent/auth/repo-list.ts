/** What the Settings panel may list about the app's repositories, for one viewer. */

import type { AdaGitHubApp, AppStatusSummary, InstallationRepos } from "./github-app.ts";

export interface RepoListResponse {
  configured: boolean;
  connected: boolean;
  installations: Array<{
    account: string;
    repositorySelection: string | null;
    repos: string[];
    totalRepos: number;
    manageUrl?: string;
  }>;
  appSlug: string | null;
  /** `installation` for an admin; `yours` for anyone else, limited to what their GitHub account reaches. */
  scope?: "installation" | "yours";
  /** Set when a non-admin must sign in to GitHub before any repository is named to them. */
  signInRequired?: boolean;
  error?: string;
}

/**
 * The whole installation for an admin, who manages it. Anyone else sees only
 * the repositories their own GitHub account reaches through the app, so the
 * list never tells them about a repository they can't see on GitHub.
 */
export async function repoListFor(
  github: AdaGitHubApp | null,
  status: AppStatusSummary | null,
  viewer: { admin: boolean; userKey: string },
): Promise<RepoListResponse> {
  const appSlug = status?.slug ?? null;
  if (!github || !status?.ready) return { configured: github != null, connected: false, installations: [], appSlug };
  const entry = (list: InstallationRepos, manageUrl?: string) => ({
    account: status.owner,
    repositorySelection: list.selection,
    repos: list.repos,
    totalRepos: list.total,
    ...(manageUrl ? { manageUrl } : {}),
  });
  try {
    if (viewer.admin) {
      const list = await github.repositories();
      return {
        configured: true,
        connected: true,
        installations: [entry(list, status.manageUrl ?? status.installUrl)],
        appSlug,
        scope: "installation",
      };
    }
    const list = await github.repositoriesFor(viewer.userKey);
    if (!list) return { configured: true, connected: true, installations: [], appSlug, scope: "yours", signInRequired: true };
    return { configured: true, connected: true, installations: [entry(list)], appSlug, scope: "yours" };
  } catch (e) {
    return { configured: true, connected: false, installations: [], appSlug, error: (e as Error).message };
  }
}
