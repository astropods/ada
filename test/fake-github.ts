import { generateKeyPairSync } from "node:crypto";
import { createAdaGitHubApp, type GitHubAppConfig } from "../agent/auth/github-app.ts";

export const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

export interface Call {
  method: string;
  path: string;
  auth: string | null;
  body?: unknown;
}

export type Reply = { status?: number; body: unknown; headers?: Record<string, string> };

/** A GitHub that answers by "METHOD path" and records every call. */
export function fakeGitHub(routes: Record<string, Reply | (() => Reply)>) {
  const calls: Call[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const auth = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? null;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const call = { method: init?.method ?? "GET", path: url.pathname, auth, body };
    calls.push(call);
    const route = routes[`${call.method} ${call.path}`];
    if (!route) return Response.json({ message: "Not Found" }, { status: 404 });
    const reply = typeof route === "function" ? route() : route;
    return Response.json(reply.body, { status: reply.status ?? 200, headers: reply.headers });
  }) as typeof fetch;
  return { impl, calls };
}

export const INSTALLATION_TOKEN = "ghs_installation";

export function installedRoutes(repos: () => string[]) {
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
    "GET /repos/acme/widgets": { body: { full_name: "acme/widgets", default_branch: "main" } },
    "GET /repos/acme/widgets/rules/branches/main": {
      body: [{ type: "pull_request", ruleset_id: 7, parameters: { required_approving_review_count: 1, dismiss_stale_reviews_on_push: true } }],
    },
    "GET /repos/acme/widgets/rulesets/7": { body: { enforcement: "active", current_user_can_bypass: "never" } },
  };
}

export const config: GitHubAppConfig = {
  owner: "acme",
  ownerType: "organization",
  credentials: { clientId: "Iv23.test", privateKey },
  storeFile: "/unused",
  publicUrl: "https://ada.example",
  appName: "ada-acme",
};

export function appWith(routes: Record<string, Reply | (() => Reply)>, cfg: GitHubAppConfig = config) {
  const github = fakeGitHub(routes);
  const app = createAdaGitHubApp(cfg, { authorize: () => true, fetch: github.impl });
  return { app, calls: github.calls };
}
