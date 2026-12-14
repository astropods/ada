import { test, expect } from "@playwright/test";
import { memorySecretStore } from "@astropods/github-appsdk";
import { CHAT_SIGN_IN_PATH, createAdaGitHubApp, type ChatSignInStatus } from "../agent/auth/github-app.ts";
import { chatSignInPage } from "../agent/transport/pages.ts";
import { appWith, config, fakeGitHub, installedRoutes, privateKey } from "./fake-github.ts";

const BASE = "https://ada.example";
const CALLBACK = `${BASE}/github-app/user/callback`;
const sameSite = { Origin: BASE, "Sec-Fetch-Site": "same-origin" };
const withSecret = { ...config, credentials: { ...config.credentials!, clientSecret: "client-secret" } };
const created = { ...config, credentials: undefined };

const signInRoutes = {
  ...installedRoutes(() => ["acme/widgets"]),
  "POST /login/oauth/access_token": { body: { access_token: "ghu_alice", token_type: "bearer" } },
  "GET /user": { body: { login: "alice", id: 7 } },
};

function hidden(html: string, name: string): string {
  const value = html.match(new RegExp(`name="${name}" value="([^"]+)"`))?.[1];
  if (!value) throw new Error(`no hidden ${name} in the page`);
  return value;
}

test("a brought app needs the callback until a person signs in, then sign-in is ready", async () => {
  const { app } = appWith(signInRoutes, withSecret);
  const before = await app.chatSignIn();
  expect(before.state, "GitHub can't tell Ada whether the callback is set").toBe("needs_callback");
  expect(before.callbackUrl).toBe(CALLBACK);
  expect(before.settingsUrl, "an org-owned app's settings page").toBe("https://github.com/organizations/acme/settings/apps/ada-acme");
  expect(await app.chatSignInHint(), "the sign-in link says who fixes a GitHub error").toContain(`${BASE}${CHAT_SIGN_IN_PATH}`);

  const state = new URL(await app.sdk.users.signInUrl("U-alice", { label: "Alice" })).searchParams.get("state")!;
  const confirm = await (await app.handle(new Request(`${CALLBACK}?code=c1&state=${encodeURIComponent(state)}`)))!.text();
  const linked = await app.handle(
    new Request(`${BASE}/github-app/user/confirm`, {
      method: "POST",
      headers: { ...sameSite, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ n: hidden(confirm, "n"), c: hidden(confirm, "c"), decision: "link" }).toString(),
    }),
  );
  expect(linked!.status).toBe(200);
  expect((await app.chatSignIn()).state, "a completed sign-in proves GitHub knows the callback").toBe("ready");
  expect(await app.chatSignInHint(), "no hint once sign-in works").toBeNull();
});

test("an app created from the setup page is ready: its manifest registered the callback", async () => {
  const github = fakeGitHub({
    ...installedRoutes(() => []),
    "POST /app-manifests/m1/conversions": {
      status: 201,
      body: { id: 5, slug: "ada-acme", pem: privateKey, client_id: "Iv23.new", client_secret: "s", owner: { login: "acme" } },
    },
  });
  const app = createAdaGitHubApp(created, { authorize: () => true, fetch: github.impl });
  expect((await app.chatSignIn()).state, "no app yet").toBe("unavailable");

  const start = await app.handle(new Request(`${BASE}/github-app/create`, { method: "POST", headers: sameSite }));
  const cookie = start!.headers.get("set-cookie")!.split(";")[0];
  const state = (await start!.text()).match(/state=([^"&]+)/)![1];
  const done = await app.handle(new Request(`${BASE}/github-app/callback?code=m1&state=${state}`, { headers: { cookie } }));
  expect(done!.status, "GitHub's redirect back finishes creation").toBeLessThan(400);

  expect((await app.chatSignIn()).state).toBe("ready");
});

test("a brought app without its client secret needs the secret before anything else", async () => {
  const { app } = appWith(installedRoutes(() => []));
  expect((await app.chatSignIn()).state).toBe("needs_secret");
});

test("a sign-in confirmed at an earlier public URL no longer counts once the URL changes", async () => {
  const github = fakeGitHub(installedRoutes(() => []));
  const secrets = memorySecretStore({ "ada-chat-sign-in": JSON.stringify({ verified: "https://old.example/github-app/user/callback" }) });
  const app = createAdaGitHubApp(withSecret, { authorize: () => true, fetch: github.impl, secrets });
  expect((await app.chatSignIn()).state, "GitHub still points at the old address").toBe("needs_callback");
});

test("a person who isn't signed in gets the hint with their link while sign-in is unconfirmed", async () => {
  const { app } = appWith(signInRoutes, withSecret);
  const verdict = await app.checkAccess({ kind: "person", key: "U-bob", label: "Bob", private: true }, { owner: "acme", repo: "widgets" });
  expect(verdict.ok).toBe(false);
  if (verdict.ok) return;
  expect(verdict.message).toContain("login/oauth/authorize");
  expect(verdict.message, "they know who to ask if GitHub refuses the link").toContain(`${BASE}${CHAT_SIGN_IN_PATH}`);
});

const status = (state: ChatSignInStatus["state"]): ChatSignInStatus => ({
  state,
  callbackUrl: CALLBACK,
  settingsUrl: "https://github.com/settings/apps/ada-simwar",
  pageUrl: `${BASE}${CHAT_SIGN_IN_PATH}`,
});

test("the chat sign-in page gives the exact URL to paste and where to paste it", () => {
  const page = chatSignInPage(status("needs_callback"));
  expect(page).toContain("One step left");
  expect(page).toContain(`<code>${CALLBACK}</code>`);
  expect(page).toContain('href="https://github.com/settings/apps/ada-simwar"');
  expect(page, "names the error people see, so an admin recognizes it").toContain("must be configured with a callback URL");
});

test("the chat sign-in page asks a brought app for its client secret and the callback", () => {
  const page = chatSignInPage(status("needs_secret"));
  expect(page).toContain("GITHUB_APP_CLIENT_SECRET");
  expect(page).toContain(CALLBACK);
});

test("the chat sign-in page says ready when sign-in works", () => {
  expect(chatSignInPage(status("ready"))).toContain("Chat sign-in: Ready");
});

test("the chat sign-in route is served by Ada, not the SDK's setup routes", async ({ request }) => {
  const res = await request.get(CHAT_SIGN_IN_PATH, { maxRedirects: 0 });
  expect(res.status(), "with GitHub off it sends the admin to set up the app first").toBe(302);
  expect(res.headers()["location"]).toBe("/github-app");
});
