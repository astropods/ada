import { test, expect } from "@playwright/test";
import { SignInRequiredError } from "@astropods/github-appsdk";
import { repoListFor } from "../agent/auth/repo-list.ts";
import { appWith, installedRoutes } from "./fake-github.ts";

function setup(signedIn: boolean) {
  const { app, calls } = appWith({
    ...installedRoutes(() => ["acme/widgets", "acme/secret-roadmap", "acme/gadgets"]),
    "GET /user/installations/42/repositories": {
      body: { total_count: 1, repositories: [{ full_name: "acme/widgets" }] },
    },
  });
  app.sdk.users = {
    ...app.sdk.users,
    token: async (key: string) => {
      if (!signedIn) throw new SignInRequiredError(key);
      return "ghu_bob";
    },
  };
  return { app, calls };
}

test("an admin sees every repository the installation covers, with where to manage it", async () => {
  const { app } = setup(false);
  const res = await repoListFor(app, await app.status(), { admin: true, userKey: "admin" });
  expect(res.scope).toBe("installation");
  expect(res.installations[0].repos).toEqual(["acme/widgets", "acme/secret-roadmap", "acme/gadgets"]);
  expect(res.installations[0].manageUrl).toBeTruthy();
});

test("a signed-in person sees only the repositories their own GitHub account reaches through the app", async () => {
  const { app, calls } = setup(true);
  const res = await repoListFor(app, await app.status(), { admin: false, userKey: "U-bob" });
  expect(res.scope).toBe("yours");
  expect(res.installations[0].repos, "a private repository they can't see on GitHub isn't named").toEqual(["acme/widgets"]);
  expect(res.installations[0].manageUrl, "managing the installation is for admins").toBeUndefined();
  const listing = calls.find((c) => c.path === "/user/installations/42/repositories");
  expect(listing?.auth, "listed with the person's token, so GitHub applies their access").toBe("ghu_bob");
});

test("a person who isn't signed in is told to sign in, and no repository is named", async () => {
  const { app } = setup(false);
  const res = await repoListFor(app, await app.status(), { admin: false, userKey: "U-anon" });
  expect(res.signInRequired).toBe(true);
  expect(res.installations).toEqual([]);
});

test("the repository list route applies these rules for the caller", async () => {
  const src = await (await import("node:fs/promises")).readFile("agent/app.ts", "utf8");
  expect(src, "the route must not list the whole installation to every authorized user").toMatch(
    /repoListFor\(github, await githubStatus\(github\), \{ admin: mayAdminister\(id\), userKey \}\)/,
  );
  expect(src, "and looks the person up under the same key their sign-in is kept under").toMatch(
    /const viewer = browserRequester\(id\);\s*const userKey = viewer\.kind === "person" \? viewer\.key : "";/,
  );
});
